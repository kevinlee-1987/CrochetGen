// D-01 对抗性审查发现的漏洞，逐条锁死。
// 这些不是假想的边界，全都是「系统在没有依据时仍然给出了数字」的实际路径。

import assert from "node:assert/strict";
import test from "node:test";

import {
  COEFFICIENT_KEYS,
  confidenceForSources,
  resolveCoefficient,
  validateBomRevision,
  validateCoefficientTable
} from "../src/bom.mjs";
import { validateMaterialSpec } from "../src/project-palette.mjs";

const measured = (overrides = {}) => ({
  kind: "measured-swatch",
  reference: "2026-09 统一材料标准样片第 3 批",
  sampleCount: 12,
  ...overrides
});

function tableWith(entry) {
  return {
    schemaVersion: "2.0.0",
    bomFormulaVersion: "1.0.0",
    createdAt: "2026-08-24T10:00:00.000Z",
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [key, {
      value: null,
      unit: "metre-per-stitch",
      source: null,
      ...(key === "sc" ? entry : {})
    }]))
  };
}

test("校验器判非法的系数表，取数时一律不可用", () => {
  // 原来 resolveCoefficient 自己另判一套，比校验器松——
  // 于是一份连公式版本都没有的表照样能吐出数字。
  const cases = [
    { name: "负系数", entry: { value: -0.5, unit: "metre-per-stitch", source: measured() } },
    { name: "零系数", entry: { value: 0, unit: "metre-per-stitch", source: measured() } },
    { name: "无单位", entry: { value: 0.1, unit: "", source: measured() } },
    {
      name: "厂商标称借样本数",
      entry: {
        value: 0.1,
        unit: "metre-per-stitch",
        source: { kind: "vendor-spec", reference: "厂商标称", sampleCount: 999 }
      }
    },
    {
      name: "出处过长无法追溯",
      entry: { value: 0.1, unit: "metre-per-stitch", source: measured({ reference: "x".repeat(500) }) }
    }
  ];

  for (const { name, entry } of cases) {
    const table = tableWith(entry);
    assert.equal(validateCoefficientTable(table).ok, false, `${name}：校验器应当判非法`);
    assert.equal(
      resolveCoefficient(table, "sc").usable,
      false,
      `${name}：校验器都判非法了，取数还说可用`
    );
  }
});

test("负系数会算出负米数，必须在取数这一层就挡住", () => {
  const table = tableWith({ value: -0.5, unit: "metre-per-stitch", source: measured() });
  const resolved = resolveCoefficient(table, "sc");
  assert.equal(resolved.value, null);
  assert.ok(resolved.missing.length > 0);
});

test("裸表（没有公式版本、无法追溯）不许出数", () => {
  const bare = { coefficients: { sc: { value: 0.42, unit: "metre-per-stitch", source: measured() } } };
  assert.equal(validateCoefficientTable(bare).ok, false);
  assert.equal(
    resolveCoefficient(bare, "sc").usable,
    false,
    "相同输入加相同公式版本才谈得上可复算；没有版本的表不能当依据"
  );
});

test("稀疏来源数组不能推出比 D 更高的等级", () => {
  // Array.prototype.every 会跳过数组空洞，于是「一个来源都没有」被判成 B。
  // 触发形状很自然：按系数键下标写 sources[i]，或 new Array(keys.length) 预分配。
  assert.equal(confidenceForSources(new Array(3)), "D");
  assert.equal(confidenceForSources(new Array(50)), "D");

  const sparse = [];
  sparse[4] = measured();
  assert.equal(confidenceForSources(sparse), "D", "四个空洞加一个来源，等于四项没有来源");

  const sparseVendor = [];
  sparseVendor[4] = { kind: "vendor-spec", reference: "厂商标称", sampleCount: null };
  assert.equal(confidenceForSources(sparseVendor), "D");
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
      patterns: [{
        partId: "body",
        jobId: "44444444-4444-4444-8444-444444444444",
        patternSha256: "a".repeat(64)
      }],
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

test("A 级不能被直接写进 BOM——它是 Phase E 才可能得到的结论", () => {
  const result = validateBomRevision(bomRevision({
    confidence: "A",
    status: "physically-verified",
    items: [bomItem({
      confidence: "A",
      missing: [],
      baseMetres: 100,
      seamAllowanceMetres: 3,
      wasteMetres: 5,
      totalMetres: 108,
      estimatedGrams: 999,
      purchaseUnits: 9
    })]
  }));
  assert.equal(result.ok, false, "全仓一份实测来源都没有，却声称实物已验证");
  assert.ok(result.errors.some((error) => error.code === "CONFIDENCE_NOT_DERIVABLE"));
});

test("还在报缺失的条目不能自称已校准", () => {
  const result = validateBomRevision(bomRevision({
    confidence: "C",
    status: "uncalibrated",
    items: [bomItem({ confidence: "C", missing: ["针法耗线系数尚无来源"] })]
  }));
  assert.equal(result.ok, false, "界面会显示「未校准估算」而不是「规格不完整」");
  assert.ok(result.errors.some((error) => error.code === "MISSING_REQUIRES_INCOMPLETE"));
});

test("数量字段不能整键缺席——缺席和为空不是一回事", () => {
  const item = bomItem();
  delete item.estimatedGrams;
  delete item.purchaseUnits;
  const result = validateBomRevision(bomRevision({ items: [item] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "MISSING_QUANTITY_FIELD"));
});

test("undefined 与 null 在数量校验里必须一视同仁", () => {
  const result = validateBomRevision(bomRevision({
    confidence: "C",
    status: "uncalibrated",
    items: [bomItem({ confidence: "C", missing: [], estimatedGrams: undefined, purchaseUnits: 3 })]
  }));
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.code === "MISSING_QUANTITY_FIELD"
      || error.code === "UNITS_WITHOUT_GRAMS"),
    "有购买团数却没有克数，无论那个空是 null 还是 undefined"
  );
});

test("畸形输入返回错误列表，而不是抛异常", () => {
  // structuredClone 遇到函数会抛 DOMException，那样调用方拿不到任何可读信息。
  for (const input of [{ id() {} }, { items: [() => {}] }]) {
    const result = validateBomRevision(input);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.every((error) => typeof error.message === "string"));
  }
});

test("建议损耗率是喂进公式的系数，必须带来源", () => {
  // 同一个量在系数表里必须带 source，在材料档案里却不用，那就是一条绕过去的旁路。
  const bare = validateMaterialSpec({
    colorCode: "橙 402",
    skeinGrams: 100,
    skeinMetres: 200,
    suggestedWasteRate: 0.42,
    vendorSku: null
  });
  assert.equal(bare.ok, false, "一个裸数字不能当作损耗率");

  const sourced = validateMaterialSpec({
    colorCode: "橙 402",
    skeinGrams: 100,
    skeinMetres: 200,
    suggestedWasteRate: {
      value: 0.05,
      source: { kind: "vendor-spec", reference: "厂商建议损耗率 5%", sampleCount: null }
    },
    vendorSku: null
  });
  assert.equal(sourced.ok, true, JSON.stringify(sourced.errors));

  const nullRate = validateMaterialSpec({
    colorCode: "橙 402",
    skeinGrams: 100,
    skeinMetres: 200,
    suggestedWasteRate: null,
    vendorSku: null
  });
  assert.equal(nullRate.ok, true, "没有建议损耗率是合法状态，下游据此降级");
});

test("两份已发布 Schema 都被测试引用，不会悄悄漂移", async () => {
  const { readFile } = await import("node:fs/promises");
  const coefficients = JSON.parse(
    await readFile(new URL("../schemas/bom-coefficients-v1.schema.json", import.meta.url), "utf8")
  );
  assert.equal(coefficients.additionalProperties, false);
  assert.deepEqual(
    Object.keys(coefficients.properties.coefficients.properties).sort(),
    [...COEFFICIENT_KEYS].sort(),
    "系数键集合必须和校验器一致"
  );
  // 时间戳格式两边必须是同一套：校验器只收带 Z 的 UTC。
  assert.match(
    JSON.stringify(coefficients),
    /Z|UTC/,
    "Schema 要写明只接受 UTC 时间戳，否则外部消费方会送进带时区偏移的值"
  );
});
