// D-05：线材用量引擎。第一次把针法计数、系数表和颜色映射真正乘起来。
//
// 在占位系数表下，这一层应当一个数字都给不出来——那正是它做对了的样子。
// 所以这组测试大半在验「算不出来时它说了什么」，而不是「算出来是多少」。

import assert from "node:assert/strict";
import test from "node:test";

import { COEFFICIENT_KEYS } from "../src/bom.mjs";
import { computeYarnItems } from "../src/yarn-usage.mjs";

// 实测样片要说清是拿哪一团线量的：PRD 13.5 的 B 要求同材料。
// 这里量的正是本项目在用的那份档案，所以能到 B。
const measured = (reference) => ({
  kind: "measured-swatch",
  reference,
  sampleCount: 12,
  materialProfileId: "11111111-1111-4111-8111-111111111111"
});

const REFERENCE_CONDITIONS = {
  stitchesPer10cm: 20,
  roundsPer10cm: 22,
  hookSizeMm: 3,
  source: measured("2026-09 统一材料标准样片")
};

/** 一份系数齐全的表。真实数值仍然是编出来的，只用于验算术，不代表任何领域结论。 */
function readyTable({ referenceConditions = REFERENCE_CONDITIONS, overrides = {} } = {}) {
  const values = {
    mr: 0.02,
    sc: 0.018,
    inc: 0.033,
    dec: 0.03,
    seamAllowanceMetres: 0.3,
    wasteRate: 0.05,
    stuffingDensityGramsPerCm3: 0.03
  };
  return {
    schemaVersion: "2.0.0",
    bomFormulaVersion: "1.0.0",
    createdAt: "2026-08-24T10:00:00.000Z",
    referenceConditions,
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [key, {
      value: values[key],
      unit: key === "wasteRate" ? "ratio" : "metre-per-stitch",
      source: measured("样片 A"),
      ...(overrides[key] ?? {})
    }]))
  };
}

function placeholderTable() {
  return {
    schemaVersion: "2.0.0",
    bomFormulaVersion: "1.0.0",
    createdAt: "2026-08-24T10:00:00.000Z",
    referenceConditions: null,
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [key, {
      value: null,
      unit: "metre-per-stitch",
      source: null
    }]))
  };
}

// 与 summariseStitches 的契约一致：counts 是已经按数量倍乘之后的值。
const usage = (counts, quantity = 1) => ({
  counts: Object.fromEntries(
    Object.entries({ mr: 0, sc: 0, inc: 0, dec: 0, ...counts })
      .map(([stitch, value]) => [stitch, value * quantity])
  ),
  totalStitches: Object.values({ mr: 0, sc: 0, inc: 0, dec: 0, ...counts })
    .reduce((sum, value) => sum + value, 0) * quantity,
  quantity,
  roundCount: 1,
  finish: { method: "fasten-off-and-sew-front-loops", remainingStitches: 6, tailLengthCm: 15 }
});

const PROFILE = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "橙色棉线",
  materialSpec: { colorCode: "橙 402", skeinGrams: 100, skeinMetres: 200 },
  packagingComplete: true
};

function palette({ mapped = true } = {}) {
  return {
    revision: 1,
    entries: [{
      designPaletteId: "orange",
      designHex: "#c96832",
      materialProfileId: mapped ? PROFILE.id : null,
      colorCode: mapped ? "橙 402" : null,
      mappedBy: "user",
      mappedAt: mapped ? "2026-08-24T11:00:00.000Z" : null
    }],
    unmapped: mapped ? [] : ["orange"]
  };
}

const PROJECT_GAUGE = { stitchesPer10cm: 20, roundsPer10cm: 22, hookSizeMm: 3 };

function run(overrides = {}) {
  return computeYarnItems({
    contributions: [{ partId: "body", paletteId: "orange", usage: usage({ sc: 100 }) }],
    table: readyTable(),
    palette: palette(),
    profilesById: new Map([[PROFILE.id, PROFILE]]),
    projectGauge: PROJECT_GAUGE,
    ...overrides
  });
}

test("占位系数表下一个数字都给不出来，整条 D 并列出缺失项", () => {
  const items = run({ table: placeholderTable() });
  assert.equal(items.length, 1);
  const [item] = items;

  assert.equal(item.kind, "yarn");
  assert.equal(item.confidence, "D");
  for (const field of ["baseMetres", "seamAllowanceMetres", "wasteMetres", "totalMetres", "estimatedGrams", "purchaseUnits"]) {
    assert.equal(item[field], null, `${field} 不该有值`);
  }
  assert.ok(item.missing.length > 0);
  assert.ok(item.missing.some((reason) => reason.includes("尚无来源")));
});

test("系数齐全时按 PRD 13.2 的公式算，且逐项可核对", () => {
  const [item] = run();
  // 100 针短针 × 0.018 = 1.8 米基础用线。中间值不取整，所以按容差比。
  assert.ok(Math.abs(item.baseMetres - 1.8) < 1e-9);
  assert.ok(Math.abs(item.seamAllowanceMetres - 0.3) < 1e-9);
  // 损耗按基础用线算：1.8 × 0.05 = 0.09。
  assert.ok(Math.abs(item.wasteMetres - 0.09) < 1e-9);
  assert.ok(Math.abs(item.totalMetres - (1.8 + 0.3 + 0.09)) < 1e-9);
  // 每团 200 米 / 100 克 → 每米 0.5 克。
  assert.ok(Math.abs(item.estimatedGrams - 2.19 * 0.5) < 1e-9);
  assert.equal(item.confidence, "B");
  assert.deepEqual(item.missing, []);
});

test("各针法用各自的系数，不混用一个平均值", () => {
  const [item] = run({
    contributions: [{ partId: "body", paletteId: "orange", usage: usage({ mr: 6, sc: 10, inc: 4, dec: 2 }) }]
  });
  const expected = 6 * 0.02 + 10 * 0.018 + 4 * 0.033 + 2 * 0.03;
  assert.ok(Math.abs(item.baseMetres - expected) < 1e-9);
});

test("重复部件按数量累计", () => {
  const [single] = run();
  const [doubled] = run({
    contributions: [{ partId: "body", paletteId: "orange", usage: usage({ sc: 100 }, 2) }]
  });
  assert.ok(Math.abs(doubled.baseMetres - single.baseMetres * 2) < 1e-9);
});

test("计算过程保留未取整值，只有购买团数向上取整", () => {
  const [item] = run({
    contributions: [{ partId: "body", paletteId: "orange", usage: usage({ sc: 100_000 }) }]
  });
  assert.notEqual(item.estimatedGrams, Math.round(item.estimatedGrams), "克数不该被取整");
  assert.ok(Number.isInteger(item.purchaseUnits));
  assert.equal(item.purchaseUnits, Math.ceil(item.estimatedGrams / 100));
});

test("同色同规格跨部件汇总成一项", () => {
  const items = run({
    contributions: [
      { partId: "body", paletteId: "orange", usage: usage({ sc: 100 }) },
      { partId: "head", paletteId: "orange", usage: usage({ sc: 50 }) }
    ]
  });
  assert.equal(items.length, 1, "同一份材料档案的用量要合并");
  assert.ok(Math.abs(items[0].baseMetres - 150 * 0.018) < 1e-9);
  assert.deepEqual(items[0].partIds.sort(), ["body", "head"]);
  // 缝合余量是每个部件都要留的，不能只算一份。
  assert.ok(Math.abs(items[0].seamAllowanceMetres - 0.6) < 1e-9);
});

test("不同材料档案即使颜色看着一样也分成两项", () => {
  const other = { ...PROFILE, id: "22222222-2222-4222-8222-222222222222", name: "橙色棉线（另一批）" };
  const items = computeYarnItems({
    contributions: [
      { partId: "body", paletteId: "orange", usage: usage({ sc: 100 }) },
      { partId: "head", paletteId: "cream", usage: usage({ sc: 50 }) }
    ],
    table: readyTable(),
    palette: {
      revision: 1,
      entries: [
        { ...palette().entries[0] },
        {
          designPaletteId: "cream",
          designHex: "#f2e4ce",
          materialProfileId: other.id,
          colorCode: "橙 402",
          mappedBy: "user",
          mappedAt: "2026-08-24T11:00:00.000Z"
        }
      ],
      unmapped: []
    },
    profilesById: new Map([[PROFILE.id, PROFILE], [other.id, other]]),
    projectGauge: PROJECT_GAUGE
  });
  assert.equal(items.length, 2, "不同批次默认不合并");
});

test("未映射的设计色标为未映射，绝不按设计色估算", () => {
  const [item] = run({ palette: palette({ mapped: false }), profilesById: new Map() });
  assert.equal(item.materialProfileId, null);
  assert.equal(item.confidence, "D");
  assert.equal(item.estimatedGrams, null);
  assert.ok(item.missing.some((reason) => reason.includes("未映射") || reason.includes("线材")));
});

test("包装规格不全时给得出米数，但给不出克数与团数", () => {
  const incomplete = {
    ...PROFILE,
    materialSpec: { colorCode: "橙 402", skeinGrams: null, skeinMetres: null },
    packagingComplete: false
  };
  const [item] = run({ profilesById: new Map([[PROFILE.id, incomplete]]) });
  // 米数只依赖系数，与包装无关；克数和团数依赖每团克数与米数。
  assert.equal(item.confidence, "D");
  assert.equal(item.estimatedGrams, null);
  assert.equal(item.purchaseUnits, null);
  assert.ok(item.missing.some((reason) => reason.includes("包装") || reason.includes("每团")));
});

test("系数是在某个 gauge 下测的，与本次不同就必须说出来", () => {
  // PRD 13.2 的公式里有 gauge 修正与钩针修正两项。修正规则本身是领域决策，
  // 在系数有来源之前无从定义——所以这里不静默按 1 处理，而是明说算不了。
  const [item] = run({ projectGauge: { stitchesPer10cm: 24, roundsPer10cm: 26, hookSizeMm: 2.5 } });
  assert.equal(item.confidence, "D");
  assert.equal(item.baseMetres, null);
  assert.ok(
    item.missing.some((reason) => reason.includes("gauge") || reason.includes("换算")),
    "必须说清楚是 gauge 对不上，而不是笼统说算不出来"
  );
});

test("系数表没写它是在什么条件下测的，同样算不出来", () => {
  const [item] = run({ table: readyTable({ referenceConditions: null }) });
  assert.equal(item.confidence, "D");
  assert.ok(item.missing.some((reason) => reason.includes("条件") || reason.includes("gauge")));
});

test("参考条件必须带来源，否则它只是一句声称", () => {
  const [item] = run({
    table: readyTable({ referenceConditions: { ...REFERENCE_CONDITIONS, source: null } })
  });
  assert.equal(item.confidence, "D");
});

test("相同输入产出相同结果，逐字段一致", () => {
  assert.deepEqual(run(), run());
});

test("没有任何用量时返回空清单，而不是一条全零的项", () => {
  assert.deepEqual(run({ contributions: [] }), []);
});

test("置信等级取该条目实际依赖的那几项里最弱的一档", () => {
  const baseline = { kind: "research-baseline", reference: "研究基线 v1", sampleCount: null };
  const [item] = run({ table: readyTable({ overrides: { wasteRate: { source: baseline } } }) });
  assert.equal(item.confidence, "C", "混进一个研究基线，整条就是 C");
  assert.ok(item.estimatedGrams > 0, "但仍然算得出来");
});
