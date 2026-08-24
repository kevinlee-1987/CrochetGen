// E-04：估算 / 实际 / 误差三列。
//
// 这一层只做减法和除法，却是整个 Phase E 里最容易悄悄骗人的地方：
// 一个误差百分比看起来永远是可信的，无论它下面那两个数是不是可比的。
//
// 所以下面这些测试大半不是在测算术，是在测**什么时候拒绝给出一个数**。

import assert from "node:assert/strict";
import test from "node:test";

import { compareWeighing, summariseErrors } from "../src/weighing-comparison.mjs";

const ORANGE_PROFILE = "33333333-3333-4333-8333-333333333333";
const CREAM_PROFILE = "77777777-7777-4777-8777-777777777777";

const color = (overrides = {}) => ({
  paletteId: "orange",
  materialProfileId: ORANGE_PROFILE,
  startGrams: 100,
  remainingGrams: 42.6,
  consumedGrams: 57.4,
  consumedMetres: null,
  includesSeaming: true,
  reworkGrams: 0,
  ...overrides
});

const weighing = (overrides = {}) => ({
  lockedInputs: { bomRevision: 3 },
  colors: [color()],
  stuffing: { consumedGrams: 31.2, stuffingLevel: "standard" },
  ...overrides
});

const yarnItem = (overrides = {}) => ({
  kind: "yarn",
  paletteId: "orange",
  materialProfileId: ORANGE_PROFILE,
  colorCode: "橙 402",
  partIds: ["body"],
  estimatedGrams: 50,
  purchaseUnits: 1,
  confidence: "C",
  missing: [],
  ...overrides
});

const bom = (overrides = {}) => ({
  revision: 3,
  confidence: "C",
  items: [yarnItem(), { kind: "stuffing", partIds: ["body"], volumeCm3: 900, estimatedGrams: 27, confidence: "C", missing: [] }],
  ...overrides
});

// ---- 最要紧的一条：估算为空时不许倒推 ----

test("估算为空时误差留空，绝不拿实际值倒推一个估算", () => {
  // 当前仓库状态走的就是这一支：系数没有来源，所以 BOM 的克数是 null。
  const result = compareWeighing({
    weighing: weighing(),
    bom: bom({ items: [yarnItem({ estimatedGrams: null, confidence: "D", missing: ["短针耗线系数（sc）尚无来源"] })] })
  });
  const row = result.colors[0];
  assert.equal(row.estimatedGrams, null);
  assert.equal(row.actualGrams, 57.4, "实际值照给——它是量出来的");
  assert.equal(row.errorPercent, null, "把实际值填进估算列会让误差显示成 0%，那是最坏的一种谎");
  assert.ok(row.notes.some((note) => /尚无依据|D 级/.test(note)));
});

test("估算为空时合计也不给，但实际值的合计照给", () => {
  const result = compareWeighing({
    weighing: weighing(),
    bom: bom({ items: [yarnItem({ estimatedGrams: null })] })
  });
  assert.equal(result.total.estimatedGrams, null);
  assert.equal(result.total.errorPercent, null);
  assert.equal(result.total.actualGrams, 57.4);
  assert.equal(result.total.partial, true, "要说清楚这个合计是不完整的");
});

// ---- 口径 ----

test("称重不含缝合用线时不给误差——估算里含，两者不是同一件事", () => {
  const result = compareWeighing({
    weighing: weighing({ colors: [color({ includesSeaming: false })] }),
    bom: bom()
  });
  const row = result.colors[0];
  assert.equal(row.estimatedGrams, 50, "估算照样列出来");
  assert.equal(row.actualGrams, 57.4);
  assert.equal(row.errorPercent, null, "口径不同就不给百分比");
  assert.ok(row.notes.some((note) => /口径/.test(note)));
});

test("返工的线单独列，不并进实际值", () => {
  const result = compareWeighing({
    weighing: weighing({ colors: [color({ reworkGrams: 6.3 })] }),
    bom: bom()
  });
  const row = result.colors[0];
  // 估算算的是一次做对的用量。把返工加进去比，误差会变成「这次钩错了多少」。
  assert.equal(row.actualGrams, 57.4);
  assert.equal(row.reworkGrams, 6.3);
  assert.equal(row.errorPercent, 14.8, "(57.4 − 50) / 50 = 14.8%");
});

// ---- 版本 ----

test("拿错版本的 BOM 时拒绝比较，并说清楚差在哪一版", () => {
  const result = compareWeighing({ weighing: weighing(), bom: bom({ revision: 5 }) });
  assert.equal(result.comparable, false);
  assert.match(result.reason, /第 3 版/);
  assert.match(result.reason, /第 5 版/);
  assert.deepEqual(result.colors, []);
});

test("找不到对照的 BOM 时也拒绝，不当成零", () => {
  const result = compareWeighing({ weighing: weighing(), bom: null });
  assert.equal(result.comparable, false);
  assert.match(result.reason, /第 3 版/);
  assert.equal(result.total.errorPercent, null);
});

test("称重记录缺锁定输入时直接抛错", () => {
  assert.throws(() => compareWeighing({ weighing: { colors: [] }, bom: bom() }), TypeError);
});

// ---- 正常算术 ----

test("估算齐全且口径一致时给出有符号误差", () => {
  const result = compareWeighing({ weighing: weighing(), bom: bom() });
  assert.equal(result.comparable, true);
  assert.equal(result.colors[0].estimatedGrams, 50);
  assert.equal(result.colors[0].actualGrams, 57.4);
  assert.equal(result.colors[0].errorPercent, 14.8);
  assert.equal(result.colors[0].colorCode, "橙 402", "色号从 BOM 带过来，照着买线的人要看它");
});

test("低估时误差是负的——符号告诉你偏向哪一边", () => {
  const result = compareWeighing({
    weighing: weighing({ colors: [color({ consumedGrams: 40, remainingGrams: 60 })] }),
    bom: bom()
  });
  assert.equal(result.colors[0].errorPercent, -20);
});

test("多种颜色各算各的，合计在全部可比时才给", () => {
  const result = compareWeighing({
    weighing: weighing({
      colors: [
        color(),
        color({ paletteId: "cream", materialProfileId: CREAM_PROFILE, consumedGrams: 20, remainingGrams: 80 })
      ]
    }),
    bom: bom({
      items: [
        yarnItem(),
        yarnItem({ paletteId: "cream", materialProfileId: CREAM_PROFILE, colorCode: "米 101", estimatedGrams: 25 })
      ]
    })
  });
  assert.equal(result.colors.length, 2);
  assert.equal(result.total.estimatedGrams, 75);
  assert.equal(result.total.actualGrams, 77.4);
  assert.equal(result.total.errorPercent, 3.2);
  assert.equal(result.total.partial, false);
});

test("只要有一项不可比，合计就留空——少一项的合计是另一个数", () => {
  const result = compareWeighing({
    weighing: weighing({
      colors: [
        color(),
        color({ paletteId: "cream", materialProfileId: CREAM_PROFILE, consumedGrams: 20, remainingGrams: 80 })
      ]
    }),
    bom: bom({
      items: [yarnItem(), yarnItem({ materialProfileId: CREAM_PROFILE, estimatedGrams: null })]
    })
  });
  assert.equal(result.total.estimatedGrams, null);
  assert.equal(result.total.partial, true);
  assert.equal(result.colors[0].errorPercent, 14.8, "能算的那一项照样算");
});

test("BOM 里没有这团线的估算项时点明，而不是当成 0 克", () => {
  const result = compareWeighing({
    weighing: weighing({ colors: [color({ materialProfileId: CREAM_PROFILE })] }),
    bom: bom()
  });
  assert.equal(result.colors[0].estimatedGrams, null);
  assert.equal(result.colors[0].errorPercent, null);
  assert.ok(result.colors[0].notes.some((note) => /没有这团线/.test(note)));
});

// ---- 填充 ----

test("填充棉同样三列，估算为空时误差留空", () => {
  const withEstimate = compareWeighing({ weighing: weighing(), bom: bom() });
  assert.equal(withEstimate.stuffing.estimatedGrams, 27);
  assert.equal(withEstimate.stuffing.actualGrams, 31.2);
  assert.equal(withEstimate.stuffing.errorPercent, 15.56);
  assert.equal(withEstimate.stuffing.stuffingLevel, "standard");

  const without = compareWeighing({
    weighing: weighing(),
    bom: bom({ items: [yarnItem(), { kind: "stuffing", partIds: ["body"], volumeCm3: null, estimatedGrams: null, confidence: "D", missing: ["x"] }] })
  });
  assert.equal(without.stuffing.errorPercent, null);
  assert.ok(without.stuffing.notes.some((note) => /尚无依据/.test(note)));
});

test("没称填充时那一节就是空的，不是一行零", () => {
  const result = compareWeighing({ weighing: weighing({ stuffing: null }), bom: bom() });
  assert.equal(result.stuffing, null);
});

// ---- 汇总 ----

test("汇总只收可比的样本，并同时给绝对与有符号平均", () => {
  const summary = summariseErrors([
    { total: { errorPercent: 20 } },
    { total: { errorPercent: -10 } },
    { total: { errorPercent: null } }
  ]);
  assert.equal(summary.sampleCount, 2, "不可比的不是权重低，是不能进来");
  assert.equal(summary.meanAbsoluteErrorPercent, 15);
  // 只看绝对值会漏掉「每次都低估」这种最该被发现的模式。
  assert.equal(summary.meanSignedErrorPercent, 5);
});

test("一个可比样本都没有时如实说没有，不给一个 0", () => {
  const summary = summariseErrors([{ total: { errorPercent: null } }]);
  assert.equal(summary.sampleCount, 0);
  assert.equal(summary.meanAbsoluteErrorPercent, null);
  assert.equal(summary.meanSignedErrorPercent, null);
  assert.deepEqual(summariseErrors([]), {
    sampleCount: 0,
    meanAbsoluteErrorPercent: null,
    meanSignedErrorPercent: null
  });
});

test("系统性低估会在有符号平均里露出来", () => {
  const summary = summariseErrors([
    { total: { errorPercent: 18 } },
    { total: { errorPercent: 22 } },
    { total: { errorPercent: 20 } }
  ]);
  assert.equal(summary.meanAbsoluteErrorPercent, 20);
  assert.equal(summary.meanSignedErrorPercent, 20, "三次都偏同一边，这不是随机误差");
});

test("相同输入产出相同结果，逐字段一致", () => {
  const once = compareWeighing({ weighing: weighing(), bom: bom() });
  const twice = compareWeighing({ weighing: weighing(), bom: bom() });
  assert.deepEqual(once, twice);
});
