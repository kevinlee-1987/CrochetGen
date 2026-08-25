// D-01：BOM 数据契约。
// 这一组测试要锁死的不是字段拼写，而是「系数没有来源就不许给数字」这条规则——
// 它是整个 Phase D 得以在阻断项未确认的情况下开工的全部依据。

import assert from "node:assert/strict";
import test from "node:test";

import {
  BOM_STATUSES,
  CONFIDENCE_LEVELS,
  COEFFICIENT_KEYS,
  SOURCE_KINDS,
  confidenceForSources,
  resolveCoefficient,
  statusForConfidence,
  validateBomRevision,
  validateCoefficientTable
} from "../src/bom.mjs";

// 实测样片要说清是拿哪一团线量的：不写清楚就到不了 B（PRD 13.5 要求同材料）。
const MEASURED_PROFILE_ID = "33333333-3333-4333-8333-333333333333";

const measured = (overrides = {}) => ({
  kind: "measured-swatch",
  reference: "2026-09 统一材料标准样片第 3 批",
  sampleCount: 12,
  materialProfileId: MEASURED_PROFILE_ID,
  ...overrides
});

function coefficientTable({ source = null, value = null } = {}) {
  return {
    schemaVersion: "2.0.0",
    bomFormulaVersion: "1.0.0",
    createdAt: "2026-08-24T10:00:00.000Z",
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [key, {
      value,
      unit: key.endsWith("Rate") ? "ratio" : "metre-per-stitch",
      source
    }]))
  };
}

const codesOf = (result) => result.errors.map((error) => error.code);

test("枚举集合就是契约里写死的那几个", () => {
  assert.deepEqual(CONFIDENCE_LEVELS, ["D", "C", "B", "A"]);
  assert.deepEqual(BOM_STATUSES, [
    "spec-incomplete",
    "uncalibrated",
    "profile-calibrated",
    "physically-verified"
  ]);
  assert.deepEqual(SOURCE_KINDS, ["measured-swatch", "research-baseline", "vendor-spec"]);
  assert.ok(COEFFICIENT_KEYS.includes("sc"));
  assert.ok(COEFFICIENT_KEYS.includes("wasteRate"));
  assert.ok(COEFFICIENT_KEYS.includes("stuffingDensityGramsPerCm3"));
});

test("来源为空的占位系数表是合法的——阻断项未确认时就该长这样", () => {
  const result = validateCoefficientTable(coefficientTable());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test("填了数值却没有来源，直接判非法", () => {
  // 这正是「想给某个系数填一个差不多的默认值让流程跑通」的形态。
  const result = validateCoefficientTable(coefficientTable({ value: 0.0123, source: null }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("COEFFICIENT_WITHOUT_SOURCE"));
});

test("有来源却没有数值，同样判非法", () => {
  const result = validateCoefficientTable(coefficientTable({ value: null, source: measured() }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("SOURCE_WITHOUT_VALUE"));
});

test("来源必须说清楚是实测、研究基线还是厂商标称", () => {
  const bogus = validateCoefficientTable(coefficientTable({
    value: 0.0123,
    source: measured({ kind: "guess" })
  }));
  assert.equal(bogus.ok, false);
  assert.ok(codesOf(bogus).includes("INVALID_SOURCE_KIND"));

  const noReference = validateCoefficientTable(coefficientTable({
    value: 0.0123,
    source: measured({ reference: "" })
  }));
  assert.equal(noReference.ok, false, "来源必须能被追回去，不能只写一个类别");
});

test("实测来源必须记样本数量，一个样本不能当作实测结论", () => {
  for (const sampleCount of [null, 0, -1, 1.5]) {
    const result = validateCoefficientTable(coefficientTable({
      value: 0.0123,
      source: measured({ sampleCount })
    }));
    assert.equal(result.ok, false, `sampleCount=${sampleCount} 应当被拒绝`);
  }
});

test("研究基线不需要样本数量，但必须写明出处", () => {
  const result = validateCoefficientTable(coefficientTable({
    value: 0.0123,
    source: { kind: "research-baseline", reference: "CrochetPARADE 研究基线 v1", sampleCount: null }
  }));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test("系数表版本必须是一个明确的版本号", () => {
  const result = validateCoefficientTable({ ...coefficientTable(), bomFormulaVersion: "" });
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("INVALID_FORMULA_VERSION"));
});

test("缺少任何一个约定的系数键都判非法，不允许悄悄少一项", () => {
  const table = coefficientTable();
  delete table.coefficients.sc;
  const result = validateCoefficientTable(table);
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("MISSING_COEFFICIENT"));
});

test("取系数时来源为空就是不可用，并说明缺的是哪一项", () => {
  const table = coefficientTable();
  const resolved = resolveCoefficient(table, "sc");
  assert.equal(resolved.usable, false);
  assert.equal(resolved.value, null);
  assert.ok(resolved.missing.length > 0);
  assert.match(resolved.missing, /sc|短针/, "缺失项要指名道姓");
});

test("取系数时有来源才可用", () => {
  const table = coefficientTable({ value: 0.0123, source: measured() });
  const resolved = resolveCoefficient(table, "sc");
  assert.equal(resolved.usable, true);
  assert.equal(resolved.value, 0.0123);
  assert.equal(resolved.missing, null);
});

test("取一个不存在的系数键是错误，不是返回不可用", () => {
  assert.throws(() => resolveCoefficient(coefficientTable(), "nonsense"), /nonsense/);
});

test("任何一项来源为空，整体置信等级就是 D", () => {
  assert.equal(confidenceForSources([measured(), null]), "D");
  assert.equal(confidenceForSources([null]), "D");
  assert.equal(confidenceForSources([]), "D", "一项都没有时也是 D");
});

test("全部是研究基线时是 C；全部是实测样片且**同材料**时才是 B", () => {
  const baseline = { kind: "research-baseline", reference: "x", sampleCount: null };
  const ids = [MEASURED_PROFILE_ID];
  assert.equal(confidenceForSources([baseline, baseline], { materialProfileIds: ids }), "C");
  assert.equal(confidenceForSources([measured(), measured()], { materialProfileIds: ids }), "B");
  // 混合时取最弱的那一档：一项没校准，整体就没校准。
  assert.equal(confidenceForSources([measured(), baseline], { materialProfileIds: ids }), "C");
});

test("**不知道是拿哪一团线量的就到不了 B**——PRD 13.5 的 B 要求同材料", () => {
  const anonymous = { kind: "measured-swatch", reference: "某次样片", sampleCount: 12 };
  // 只看来源类型就判 B，等于让一个在棉线上量出来的系数替腈纶项目背书。
  assert.equal(
    confidenceForSources([anonymous, anonymous], { materialProfileIds: [MEASURED_PROFILE_ID] }),
    "C"
  );
  // 调用方压根没给材料时同样只到 C：宁可少说一档，也不说一句没有依据的话。
  assert.equal(confidenceForSources([measured(), measured()]), "C");
});

test("拿另一团线量的系数也到不了 B", () => {
  assert.equal(
    confidenceForSources([measured(), measured()], {
      materialProfileIds: ["99999999-9999-4999-8999-999999999999"]
    }),
    "C"
  );
});

test("厂商标称不比研究基线更可信", () => {
  const vendor = { kind: "vendor-spec", reference: "厂商标称 100g/200m", sampleCount: null };
  assert.equal(confidenceForSources([vendor, vendor]), "C");
});

test("A 级永远不能从系数来源推出来", () => {
  // A 是「当前锁定项目版本已完成合格称重和复核」，那是 Phase E 的事。
  assert.notEqual(confidenceForSources([measured(), measured()]), "A");
});

test("置信等级各自对应一个明确的展示状态", () => {
  assert.equal(statusForConfidence("D"), "spec-incomplete");
  assert.equal(statusForConfidence("C"), "uncalibrated");
  assert.equal(statusForConfidence("B"), "profile-calibrated");
  assert.equal(statusForConfidence("A"), "physically-verified");
});

function bomItem(overrides = {}) {
  return {
    kind: "yarn",
    materialProfileId: "11111111-1111-4111-8111-111111111111",
    colorCode: "橙 402",
    baseMetres: null,
    seamAllowanceMetres: null,
    wasteMetres: null,
    totalMetres: null,
    estimatedGrams: null,
    purchaseUnits: null,
    confidence: "D",
    missing: ["针法耗线系数尚无来源"],
    ...overrides
  };
}

function bomRevision(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    id: "22222222-2222-4222-8222-222222222222",
    projectId: "33333333-3333-4333-8333-333333333333",
    revision: 1,
    bomFormulaVersion: "1.0.0",
    lockedInputs: {
      partPlanRevision: 6,
      patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }],
      materialProfiles: [{ id: "11111111-1111-4111-8111-111111111111", revision: 2 }],
      paletteRevision: 3, coefficientsSha256: "c".repeat(64)
    },
    items: [bomItem()],
    confidence: "D",
    status: "spec-incomplete",
    createdAt: "2026-08-24T10:00:00.000Z",
    ...overrides
  };
}

test("系数无来源时的 BOM——每项都是空值加缺失说明——是合法的", () => {
  const result = validateBomRevision(bomRevision());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test("数值为空却不说缺什么，判非法", () => {
  const result = validateBomRevision(bomRevision({ items: [bomItem({ missing: [] })] }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("MISSING_WITHOUT_REASON"));
});

test("置信等级 D 却给出了克数或购买团数，判非法", () => {
  // 这是「加了免责声明照样显示购买量」的形态，必须在契约层就堵死。
  const grams = validateBomRevision(bomRevision({
    items: [bomItem({ estimatedGrams: 86.4, missing: ["针法耗线系数尚无来源"] })]
  }));
  assert.equal(grams.ok, false);
  assert.ok(codesOf(grams).includes("VALUE_AT_INCOMPLETE_CONFIDENCE"));

  const units = validateBomRevision(bomRevision({
    items: [bomItem({ purchaseUnits: 2, missing: ["针法耗线系数尚无来源"] })]
  }));
  assert.equal(units.ok, false);
});

test("有了数值就不该再声称缺东西", () => {
  const result = validateBomRevision(bomRevision({
    confidence: "C",
    status: "uncalibrated",
    items: [bomItem({
      confidence: "C",
      baseMetres: 120.5,
      seamAllowanceMetres: 3,
      wasteMetres: 6.03,
      totalMetres: 129.53,
      estimatedGrams: 64.8,
      purchaseUnits: 1,
      missing: ["针法耗线系数尚无来源"]
    })]
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("VALUE_WITH_MISSING"));
});

test("一份数值齐全的 C 级 BOM 是合法的", () => {
  const result = validateBomRevision(bomRevision({
    confidence: "C",
    status: "uncalibrated",
    items: [bomItem({
      confidence: "C",
      baseMetres: 120.5,
      seamAllowanceMetres: 3,
      wasteMetres: 6.03,
      totalMetres: 129.53,
      estimatedGrams: 64.8,
      purchaseUnits: 1,
      missing: []
    })]
  }));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test("购买团数必须是向上取整后的整数", () => {
  for (const purchaseUnits of [1.5, 0, -1]) {
    const result = validateBomRevision(bomRevision({
      confidence: "C",
      status: "uncalibrated",
      items: [bomItem({
        confidence: "C",
        baseMetres: 120.5,
        seamAllowanceMetres: 3,
        wasteMetres: 6.03,
        totalMetres: 129.53,
        estimatedGrams: 64.8,
        purchaseUnits,
        missing: []
      })]
    }));
    assert.equal(result.ok, false, `purchaseUnits=${purchaseUnits} 应当被拒绝`);
  }
});

test("有购买团数就必须有克数——包装取整得有个被取整的对象", () => {
  const result = validateBomRevision(bomRevision({
    confidence: "C",
    status: "uncalibrated",
    items: [bomItem({ confidence: "C", purchaseUnits: 2, estimatedGrams: null, missing: [] })]
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("UNITS_WITHOUT_GRAMS"));
});

test("整体置信等级不能比最弱的那一项还高", () => {
  const result = validateBomRevision(bomRevision({
    confidence: "C",
    status: "uncalibrated",
    items: [
      bomItem({ confidence: "C", missing: [], baseMetres: 1, seamAllowanceMetres: 0, wasteMetres: 0, totalMetres: 1, estimatedGrams: 1, purchaseUnits: 1 }),
      bomItem({ confidence: "D" })
    ]
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("CONFIDENCE_ABOVE_WEAKEST"));
});

test("status 必须与 confidence 对应，不能各说各的", () => {
  const result = validateBomRevision(bomRevision({ confidence: "D", status: "uncalibrated" }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("STATUS_CONFIDENCE_MISMATCH"));
});

test("锁定输入必须完整，否则这份 BOM 无从复现", () => {
  for (const patch of [
    { lockedInputs: { ...bomRevision().lockedInputs, patterns: [] } },
    { lockedInputs: { ...bomRevision().lockedInputs, partPlanRevision: 0 } },
    { lockedInputs: { ...bomRevision().lockedInputs, paletteRevision: null } }
  ]) {
    const result = validateBomRevision(bomRevision(patch));
    assert.equal(result.ok, false, JSON.stringify(patch));
  }
});

test("图解必须带哈希，只有 jobId 不足以锁定内容", () => {
  const result = validateBomRevision(bomRevision({
    lockedInputs: {
      ...bomRevision().lockedInputs,
      patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "nope" }]
    }
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("INVALID_HASH"));
});

test("不支持的字段一律拒绝", () => {
  const result = validateBomRevision({ ...bomRevision(), vendorQuote: { currency: "CNY" } });
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("UNKNOWN_FIELD"), "采购集成不在本阶段范围内");
});

test("每个错误都带路径、代码和可读信息", () => {
  const result = validateBomRevision({ schemaVersion: "1.0.0" });
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
  for (const error of result.errors) {
    assert.equal(typeof error.path, "string");
    assert.ok(error.code.length > 0);
    assert.ok(error.message.length > 0);
  }
});

test("发布的 Schema 与运行时校验器保持一致", async () => {
  const { readFile } = await import("node:fs/promises");
  const schema = JSON.parse(
    await readFile(new URL("../schemas/bom-revision-v2.schema.json", import.meta.url), "utf8")
  );
  assert.equal(schema.additionalProperties, false);
  // Schema 里可写的置信等级刻意少一档：A 需要实物称重与复核，本阶段推不出也不许直接写。
  // 已发布的 Schema 必须和契约说同样的话，否则外部消费方会接受一份自称实物已验证的 BOM。
  assert.deepEqual(schema.properties.confidence.enum, CONFIDENCE_LEVELS.filter((level) => level !== "A"));
  assert.deepEqual(schema.properties.status.enum, BOM_STATUSES);

  const accepted = Object.keys(bomRevision());
  assert.deepEqual([...schema.required].sort(), accepted.sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), accepted.sort());
});

test("锁定输入必须带系数表指纹——少了它「这份 BOM 是拿哪套系数算的」答不出来", () => {
  const base = bomRevision();
  const { coefficientsSha256, ...withoutHash } = base.lockedInputs;
  const missing = validateBomRevision({ ...base, lockedInputs: withoutHash });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((error) => (
    error.path === "lockedInputs.coefficientsSha256" && error.code === "INVALID_HASH"
  )), JSON.stringify(missing.errors));

  const short = validateBomRevision({
    ...base,
    lockedInputs: { ...base.lockedInputs, coefficientsSha256: "abc" }
  });
  assert.equal(short.ok, false);
});

// ---- 辅料：两种 null 必须分得开 ----

const notionItem = (overrides = {}) => ({
  kind: "notion",
  accessoryId: "safety-eyes",
  name: "安全眼",
  quantity: 2,
  specification: "12mm 黑色",
  purchasedBy: "piece",
  totalLengthMm: null,
  confidence: "C",
  missing: [],
  ...overrides
});

const withNotion = (item) => bomRevision({ items: [item], confidence: "C", status: "uncalibrated" });

test("按个数买的辅料没有长度可言——null 不算缺依据", () => {
  const result = validateBomRevision(withNotion(notionItem()));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test("按长度买却没量长度时必须说明缺什么，否则那个 null 谁也看不懂", () => {
  const silent = validateBomRevision(withNotion(notionItem({
    purchasedBy: "length",
    totalLengthMm: null,
    confidence: "D"
  })));
  assert.equal(silent.ok, false);
  assert.ok(silent.errors.some((error) => (
    error.path === "items[0].totalLengthMm" && error.code === "MISSING_WITHOUT_REASON"
  )), JSON.stringify(silent.errors));

  const explained = validateBomRevision(bomRevision({
    items: [notionItem({
      purchasedBy: "length",
      totalLengthMm: null,
      confidence: "D",
      missing: ["按长度购买，但没有记录每件用多长。"]
    })],
    confidence: "D",
    status: "spec-incomplete"
  }));
  assert.equal(explained.ok, true, JSON.stringify(explained.errors));
});

test("不是按长度买的却带着长度——那等于声称量过，而根本没人量过", () => {
  const result = validateBomRevision(withNotion(notionItem({ totalLengthMm: 600 })));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "LENGTH_WITHOUT_PURCHASE_UNIT"));

  // 还没声明购买方式的同样不许带长度。
  const undeclared = validateBomRevision(withNotion(notionItem({
    purchasedBy: null,
    totalLengthMm: 600
  })));
  assert.equal(undeclared.ok, false);
});

test("按长度买且量过时通过，但长度必须是正数", () => {
  assert.equal(
    validateBomRevision(withNotion(notionItem({ purchasedBy: "length", totalLengthMm: 600 }))).ok,
    true
  );
  assert.equal(
    validateBomRevision(withNotion(notionItem({ purchasedBy: "length", totalLengthMm: 0 }))).ok,
    false
  );
});

test("购买方式只认 piece / length / null", () => {
  const result = validateBomRevision(withNotion(notionItem({ purchasedBy: "meter" })));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "INVALID_PURCHASE_UNIT"));
});
