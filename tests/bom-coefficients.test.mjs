// D-02：系数表作为数据文件，以及「无来源即降级」的判定。
// 这一层回答的是「这一项现在算不算得出来」，不回答「算出来是多少」。

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  BOM_ITEM_REQUIREMENTS,
  CoefficientTableError,
  PLACEHOLDER_TABLE_PATH,
  assessAvailability,
  loadCoefficientTable
} from "../src/bom-coefficients.mjs";
import { COEFFICIENT_KEYS, validateCoefficientTable } from "../src/bom.mjs";

// 实测样片必须说清是拿哪一团线量的，否则 PRD 13.5 的 B（同材料）就没有依据。
const YARN_PROFILE = "33333333-3333-4333-8333-333333333333";
const measured = (reference, materialProfileId = YARN_PROFILE) => ({
  kind: "measured-swatch",
  reference,
  sampleCount: 12,
  materialProfileId
});

async function placeholder() {
  return loadCoefficientTable(PLACEHOLDER_TABLE_PATH);
}

function tableWith(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    bomFormulaVersion: "1.0.0",
    createdAt: "2026-08-24T10:00:00.000Z",
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [key, {
      value: null,
      unit: "metre-per-stitch",
      source: null,
      ...(overrides[key] ?? {})
    }]))
  };
}

test("仓库里的占位系数表是一份合法的、全部无来源的表", async () => {
  const table = await placeholder();
  assert.equal(validateCoefficientTable(table).ok, true);
  assert.match(table.bomFormulaVersion, /^\d+\.\d+\.\d+$/);

  for (const key of COEFFICIENT_KEYS) {
    assert.equal(table.coefficients[key].source, null, `${key} 在阻断项确认之前不该有来源`);
    assert.equal(table.coefficients[key].value, null, `${key} 不该有数值`);
    assert.ok(table.coefficients[key].unit.length > 0, `${key} 必须写明单位`);
  }
});

test("占位表里写明了它为什么是空的", async () => {
  const text = await readFile(PLACEHOLDER_TABLE_PATH, "utf8");
  assert.match(text, /领域顾问|PRD 24\.1|阻断/, "读到这份文件的人要能立刻知道这不是遗漏");
});

test("加载时就校验，不合法直接抛而不是让它流到下游", async () => {
  let error = null;
  try {
    await loadCoefficientTable(new URL("./fixtures/nonexistent-table.json", import.meta.url));
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof CoefficientTableError);
  assert.equal(error.code, "COEFFICIENT_TABLE_NOT_FOUND");
});

test("每类 BOM 条目依赖哪些系数是写死的，不由调用方临时决定", () => {
  // 依赖清单是冻结的：让调用方能随手 sort 掉它，等于让它可以被临时改小。
  assert.throws(() => BOM_ITEM_REQUIREMENTS.yarn.sort(), TypeError);
  assert.deepEqual([...BOM_ITEM_REQUIREMENTS.yarn].sort(), [
    "dec", "inc", "mr", "sc", "seamAllowanceMetres", "wasteRate"
  ].sort());
  assert.deepEqual(BOM_ITEM_REQUIREMENTS.stuffing, ["stuffingDensityGramsPerCm3"]);
  assert.deepEqual(BOM_ITEM_REQUIREMENTS.notion, [], "离散辅料按设计规格计数，不用系数");
});

test("占位表下线材条目算不出来，并逐项指名缺什么", async () => {
  const availability = assessAvailability(await placeholder(), "yarn");
  assert.equal(availability.usable, false);
  assert.equal(availability.confidence, "D");
  assert.equal(availability.missing.length, BOM_ITEM_REQUIREMENTS.yarn.length);
  for (const reason of availability.missing) {
    assert.ok(reason.length > 0);
    assert.match(reason, /尚无来源/);
  }
});

test("离散辅料不依赖任何系数，占位表下照样算得出", async () => {
  const availability = assessAvailability(await placeholder(), "notion");
  assert.equal(availability.usable, true, "按设计规格数个数，不需要耗线系数");
  assert.deepEqual(availability.missing, []);
});

test("降级的粒度是条目：缺填充棉密度只让填充棉那项降 D", () => {
  const table = tableWith({
    mr: { value: 0.02, source: measured("样片 A") },
    sc: { value: 0.018, source: measured("样片 A") },
    inc: { value: 0.033, source: measured("样片 A") },
    dec: { value: 0.03, source: measured("样片 A") },
    seamAllowanceMetres: { value: 0.3, unit: "metre", source: measured("样片 A") },
    wasteRate: { value: 0.05, unit: "ratio", source: measured("样片 A") }
    // stuffingDensityGramsPerCm3 仍然没有来源
  });
  assert.equal(validateCoefficientTable(table).ok, true);

  const yarn = assessAvailability(table, "yarn", { materialProfileIds: [YARN_PROFILE] });
  assert.equal(yarn.usable, true, "线材条目的依赖齐了，就该算得出");
  assert.equal(yarn.confidence, "B", "全部实测样片");

  const stuffing = assessAvailability(table, "stuffing");
  assert.equal(stuffing.usable, false);
  assert.equal(stuffing.confidence, "D");
  assert.match(stuffing.missing[0], /填充/);
});

test("只缺一项也算不出整条——条目要么整条算得出，要么整条是空的", () => {
  const table = tableWith({
    mr: { value: 0.02, source: measured("样片 A") },
    sc: { value: 0.018, source: measured("样片 A") },
    inc: { value: 0.033, source: measured("样片 A") },
    dec: { value: 0.03, source: measured("样片 A") },
    seamAllowanceMetres: { value: 0.3, unit: "metre", source: measured("样片 A") }
    // 少了 wasteRate
  });
  const yarn = assessAvailability(table, "yarn", { materialProfileIds: [YARN_PROFILE] });
  assert.equal(yarn.usable, false);
  assert.equal(yarn.missing.length, 1);
  assert.match(yarn.missing[0], /wasteRate|损耗/);
});

test("置信等级取该条目实际依赖的那几项里最弱的一档", () => {
  const baseline = { kind: "research-baseline", reference: "研究基线 v1", sampleCount: null };
  const table = tableWith({
    mr: { value: 0.02, source: measured("样片 A") },
    sc: { value: 0.018, source: measured("样片 A") },
    inc: { value: 0.033, source: measured("样片 A") },
    dec: { value: 0.03, source: measured("样片 A") },
    seamAllowanceMetres: { value: 0.3, unit: "metre", source: measured("样片 A") },
    wasteRate: { value: 0.05, unit: "ratio", source: baseline },
    stuffingDensityGramsPerCm3: { value: 0.03, unit: "gram-per-cm3", source: measured("样片 B") }
  });
  // 线材依赖里混进一个研究基线，整条就是 C。
  assert.equal(
    assessAvailability(table, "yarn", { materialProfileIds: [YARN_PROFILE] }).confidence,
    "C"
  );
  // 填充棉只依赖那一项实测，所以是 B——不该被线材那边的基线拖下去。
  // 填充棉那一项的系数也来自实测样片；这里传的是它所依赖的那份材料。
  assert.equal(
    assessAvailability(table, "stuffing", { materialProfileIds: [YARN_PROFILE] }).confidence,
    "B"
  );
});

test("认不出的条目类型是程序错误，不是「暂时算不出」", () => {
  assert.throws(() => assessAvailability(tableWith(), "nonsense"), /nonsense/);
});

test("不合法的系数表一律算不出，且说清楚是表本身有问题", () => {
  const broken = tableWith({ sc: { value: 0.018, source: null } });
  assert.equal(validateCoefficientTable(broken).ok, false);
  const availability = assessAvailability(broken, "yarn");
  assert.equal(availability.usable, false);
  assert.equal(availability.confidence, "D");
  assert.ok(
    availability.missing.some((reason) => reason.includes("系数表")),
    "表本身不合法时要说是表的问题，而不是逐项报缺来源"
  );
});

test("容许误差可以没有，有就必须带来源——没出处的阈值就是一个猜出来的数", async () => {
  const base = await loadCoefficientTable();
  assert.equal(validateCoefficientTable(base).ok, true, "占位表里没有容许误差，仍然合法");

  const withoutSource = validateCoefficientTable({
    ...base,
    verificationTolerance: { maxMeanAbsoluteErrorPercent: 25, source: null }
  });
  assert.equal(withoutSource.ok, false);
  assert.ok(withoutSource.errors.some((error) => error.path.startsWith("verificationTolerance.source")));

  const outOfRange = validateCoefficientTable({
    ...base,
    verificationTolerance: {
      maxMeanAbsoluteErrorPercent: 0,
      source: { kind: "measured-swatch", reference: "x", sampleCount: 3 }
    }
  });
  assert.equal(outOfRange.ok, false);

  const valid = validateCoefficientTable({
    ...base,
    verificationTolerance: {
      maxMeanAbsoluteErrorPercent: 25,
      source: { kind: "research-baseline", reference: "PRD 第 22 节", sampleCount: null }
    }
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
});

test("仓库里那份占位表还没有容许误差——这一条同样等领域顾问", async () => {
  const table = await loadCoefficientTable();
  // 没有它就判不了置信 A，而不是退而求其次挑一个 25%。
  assert.equal(table.verificationTolerance, undefined);
});

test("测量条件可以记下它是拿哪份材料档案量的，填了就必须是 UUID", async () => {
  const base = await loadCoefficientTable();
  const conditions = {
    stitchesPer10cm: 20,
    roundsPer10cm: 22,
    hookSizeMm: 3,
    source: { kind: "measured-swatch", reference: "x", sampleCount: 3 }
  };
  assert.equal(
    validateCoefficientTable({ ...base, referenceConditions: conditions }).ok,
    true,
    "不填材料也合法——很多研究基线确实说不清是哪一团线"
  );
  assert.equal(
    validateCoefficientTable({
      ...base,
      referenceConditions: { ...conditions, materialProfileId: "33333333-3333-4333-8333-333333333333" }
    }).ok,
    true
  );
  assert.equal(
    validateCoefficientTable({ ...base, referenceConditions: { ...conditions, materialProfileId: "not-a-uuid" } }).ok,
    false
  );
});

test("只到 C 时说清是「来源类型不够」还是「不知道那是哪一团线」", async () => {
  const base = await placeholder();
  const anonymous = { kind: "measured-swatch", reference: "某次样片", sampleCount: 12 };
  const table = {
    ...base,
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [
      key,
      { ...base.coefficients[key], value: 0.01, source: anonymous }
    ]))
  };

  // 两者要补的东西完全不同：一个要补记录，一个要重新量。
  const unknown = assessAvailability(table, "yarn", { materialProfileIds: [YARN_PROFILE] });
  assert.equal(unknown.confidence, "C");
  assert.match(unknown.caveats[0], /没有说明是拿哪一团线量的/);

  const wrongYarn = assessAvailability(
    { ...table, coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [
      key,
      { ...base.coefficients[key], value: 0.01, source: { ...anonymous, materialProfileId: YARN_PROFILE } }
    ])) },
    "yarn",
    { materialProfileIds: ["99999999-9999-4999-8999-999999999999"] }
  );
  assert.equal(wrongYarn.confidence, "C");
  assert.match(wrongYarn.caveats[0], /另一团线/);
});

test("研究基线到 C 时不挂材料提醒——它本来就不声称同材料", async () => {
  const base = await placeholder();
  const table = {
    ...base,
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [
      key,
      {
        ...base.coefficients[key],
        value: 0.01,
        source: { kind: "research-baseline", reference: "某研究", sampleCount: null }
      }
    ]))
  };
  const result = assessAvailability(table, "yarn", { materialProfileIds: [YARN_PROFILE] });
  assert.equal(result.confidence, "C");
  assert.deepEqual(result.caveats, [], "补材料身份对研究基线没有用，别给一条做不到的提示");
});
