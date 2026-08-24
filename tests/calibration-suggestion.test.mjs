// E-05：项目级校准建议。
//
// 这一层要守的第一条不是「算得准」，是**不假装解得出**：
// 一次整件称重给出一个方程，而 mr/sc/inc/dec 是四个未知数。
// 无论采多少件，只要称的都是整件用量，这个方程组就永远欠定。
//
// 第二条是「建议不是系数」：这里产出的数不被任何引擎读取，
// 采纳只能是人工把它抄进系数表并写上 source。

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  UNSEPARABLE_COEFFICIENT_KEYS,
  buildCalibrationSuggestion,
  hasUsableSuggestion
} from "../src/calibration-suggestion.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ORANGE = "33333333-3333-4333-8333-333333333333";
const CREAM = "77777777-7777-4777-8777-777777777777";

const sample = (overrides = {}) => ({
  weighingId: "aaaaaaaa-0000-4000-8000-000000000000",
  materialProfileId: ORANGE,
  includesSeaming: true,
  consumedGrams: 57.4,
  totalStitches: 1200,
  estimatedGrams: null,
  ...overrides
});

const build = (overrides = {}) => buildCalibrationSuggestion({
  id: "22222222-2222-4222-8222-222222222222",
  projectId: "11111111-1111-4111-8111-111111111111",
  revision: 1,
  gauge: { stitchesPer10cm: 20, roundsPer10cm: 22, hookSizeMm: 3 },
  createdAt: "2026-08-25T10:00:00.000Z",
  ...overrides
});

// ---- 最要紧的一条：不假装解得出 ----

test("绝不产出 mr/sc/inc/dec 中的任何一个，并说清为什么", () => {
  const suggestion = build({
    samples: [sample(), sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000" })]
  });
  const group = suggestion.groups[0];
  for (const key of UNSEPARABLE_COEFFICIENT_KEYS) {
    assert.equal(group[key], undefined, `${key} 不该出现在建议里`);
  }
  assert.deepEqual(suggestion.cannotSeparate.keys, ["mr", "sc", "inc", "dec"]);
  // 「推不出」也是一份产出：不写出来，读的人会以为是忘了做。
  assert.match(suggestion.cannotSeparate.reason, /一个方程解不出四个未知数/);
  assert.match(suggestion.cannotSeparate.reason, /标准样片/);
});

test("整件称重能支撑的是一针平均多少克，它不能替代任何一个针法系数", () => {
  const suggestion = build({
    samples: [
      sample({ consumedGrams: 60, totalStitches: 1200 }),
      sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000", consumedGrams: 40, totalStitches: 800 })
    ]
  });
  const blended = suggestion.groups[0].blendedGramsPerStitch;
  assert.equal(blended.value, 0.05, "(60+40) / (1200+800)");
  assert.equal(blended.unit, "gram-per-stitch");
  assert.equal(blended.totalStitches, 2000);
});

test("按总量算而不是逐样本平均——否则小件会被过度加权", () => {
  // 大件 100 克 / 5000 针 = 0.02；小件 6 克 / 100 针 = 0.06。
  // 逐样本平均得 0.04，按总量得 106/5100 ≈ 0.020784。
  const suggestion = build({
    samples: [
      sample({ consumedGrams: 100, totalStitches: 5000 }),
      sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000", consumedGrams: 6, totalStitches: 100 })
    ]
  });
  const value = suggestion.groups[0].blendedGramsPerStitch.value;
  assert.ok(Math.abs(value - 106 / 5100) < 1e-6, `实际 ${value}`);
  assert.ok(Math.abs(value - 0.04) > 0.01, "不能是逐样本平均");
});

// ---- 样本量 ----

test("样本不足时不产出建议，只报还差几个", () => {
  const suggestion = build({ samples: [sample()] });
  const group = suggestion.groups[0];
  assert.equal(group.blendedGramsPerStitch, null, "一个样本是一次观测，不是一个系数");
  assert.equal(group.sampleCount, 1);
  assert.ok(group.missing.some((reason) => /还差 1 个/.test(reason)));
  assert.equal(hasUsableSuggestion(suggestion), false);
});

test("一个样本都没有时也是一份合法的建议，只是空的", () => {
  const suggestion = build({ samples: [] });
  assert.deepEqual(suggestion.groups, []);
  assert.equal(suggestion.basedOn.sampleCount, 0);
  assert.equal(hasUsableSuggestion(suggestion), false);
  // 「推不出四个系数」这条与样本量无关，任何时候都要说。
  assert.equal(suggestion.cannotSeparate.keys.length, 4);
});

test("针数或消耗量为零的样本不参与计算，并被点出来", () => {
  const suggestion = build({
    samples: [
      sample(),
      sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000" }),
      sample({ weighingId: "cccccccc-0000-4000-8000-000000000000", totalStitches: 0 })
    ]
  });
  const group = suggestion.groups[0];
  assert.equal(group.sampleCount, 2, "第三个不算数");
  assert.ok(group.missing.some((reason) => /1 个样本没有可用的针数/.test(reason)));
});

// ---- 口径分组 ----

test("含缝合线与不含缝合线的样本分成两组，绝不合并", () => {
  const suggestion = build({
    samples: [
      sample({ includesSeaming: true }),
      sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000", includesSeaming: true }),
      sample({ weighingId: "cccccccc-0000-4000-8000-000000000000", includesSeaming: false }),
      sample({ weighingId: "dddddddd-0000-4000-8000-000000000000", includesSeaming: false })
    ]
  });
  assert.equal(suggestion.groups.length, 2);
  const scopes = suggestion.groups.map((group) => group.includesSeaming);
  assert.deepEqual(scopes, [true, false]);
  // 合起来凑够样本，凑出来的是一个不属于任何口径的数。
  for (const group of suggestion.groups) assert.equal(group.sampleCount, 2);
});

test("不同材料档案分成不同组", () => {
  const suggestion = build({
    samples: [
      sample({ materialProfileId: ORANGE }),
      sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000", materialProfileId: CREAM })
    ]
  });
  assert.equal(suggestion.groups.length, 2);
  assert.deepEqual(
    suggestion.groups.map((group) => group.materialProfileId).sort(),
    [ORANGE, CREAM].sort()
  );
});

// ---- 修正系数 ----

test("估算为空时算不出修正系数，并说明是因为 BOM 是 D 级", () => {
  // 当前仓库状态走的就是这一支。
  const suggestion = build({
    samples: [sample(), sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000" })]
  });
  const group = suggestion.groups[0];
  assert.equal(group.correctionFactor, null);
  assert.ok(group.missing.some((reason) => /D 级/.test(reason)));
  // 但一针平均多少克照样算得出——它不依赖估算。
  assert.ok(group.blendedGramsPerStitch !== null);
});

test("估算齐全时给出修正系数与平均绝对误差", () => {
  const suggestion = build({
    samples: [
      sample({ consumedGrams: 60, estimatedGrams: 50 }),
      sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000", consumedGrams: 40, estimatedGrams: 50 })
    ]
  });
  const factor = suggestion.groups[0].correctionFactor;
  assert.equal(factor.value, 1, "(60+40) / (50+50)");
  assert.equal(factor.sampleCount, 2);
  // 修正系数是 1 但两次都偏了 20%——平均绝对误差要把这件事说出来。
  assert.equal(factor.meanAbsoluteErrorPercent, 20);
});

test("有估算的样本不够时不给修正系数", () => {
  const suggestion = build({
    samples: [
      sample({ estimatedGrams: 50 }),
      sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000", estimatedGrams: null })
    ]
  });
  const group = suggestion.groups[0];
  assert.equal(group.correctionFactor, null);
  assert.ok(group.missing.some((reason) => /只有 1 个/.test(reason)));
});

// ---- 契约与纪律 ----

test("建议不带 source，也不长得像一份系数表", () => {
  const suggestion = build({
    samples: [sample(), sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000" })]
  });
  assert.equal(suggestion.coefficients, undefined, "不能长得像系数表，会被人当成一份来用");
  assert.equal(suggestion.bomFormulaVersion, undefined);
  assert.equal(suggestion.adoptedAt, null, "采纳是人的动作，这里只记录他什么时候做了决定");
});

test("测量条件跟着建议走——一个系数离开它的条件就没有意义", () => {
  const suggestion = build({
    samples: [sample(), sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000" })]
  });
  assert.deepEqual(suggestion.appliesTo.gauge, {
    stitchesPer10cm: 20,
    roundsPer10cm: 22,
    hookSizeMm: 3
  });
});

test("每组记下它是由哪几次称重算出来的", () => {
  const suggestion = build({
    samples: [sample(), sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000" })]
  });
  assert.deepEqual(suggestion.groups[0].weighings, [
    "aaaaaaaa-0000-4000-8000-000000000000",
    "bbbbbbbb-0000-4000-8000-000000000000"
  ]);
  assert.equal(suggestion.basedOn.sampleCount, 2);
});

test("相同样本产出逐字段相同的建议，顺序不影响结果", () => {
  const a = sample();
  const b = sample({ weighingId: "bbbbbbbb-0000-4000-8000-000000000000", materialProfileId: CREAM });
  assert.deepEqual(build({ samples: [a, b] }).groups, build({ samples: [b, a] }).groups);
});

test("缺 id、修订号或时间戳时直接拒绝", () => {
  assert.throws(() => build({ id: null, samples: [] }), TypeError);
  assert.throws(() => build({ revision: 0, samples: [] }), TypeError);
  assert.throws(() => build({ createdAt: undefined, samples: [] }), TypeError);
});

test("**建议不被任何引擎读取**——这是 ADR-005 的头号风险", async () => {
  // 一个自动生效的系数会在某天悄悄改变所有历史项目的解读方式。
  // 采纳只能是人工把它抄进 configs/bom-coefficients-v1.json 并写上 source。
  const engines = [
    "bom.mjs", "bom-coefficients.mjs", "bom-assembly.mjs", "bom-service.mjs",
    "yarn-usage.mjs", "stuffing-usage.mjs", "stitch-usage.mjs"
  ];
  for (const name of engines) {
    const source = await readFile(path.join(projectRoot, "src", name), "utf8");
    assert.ok(
      !source.includes("calibration-suggestion"),
      `${name} 引用了校准建议——建议不是系数，引擎不该读它`
    );
  }
  // 反过来也确认一下：确实存在这么一份引擎清单，不是因为文件名写错了才通过。
  const files = await readdir(path.join(projectRoot, "src"));
  for (const name of engines) assert.ok(files.includes(name), `${name} 不存在`);
});
