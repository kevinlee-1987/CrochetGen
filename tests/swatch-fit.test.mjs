// 标准样片 → 耗线系数的拟合（`docs/swatch-protocol-v1.md`）。
//
// 这个文件存在的理由很直接：**这里算错了没有任何人看得出来。**
// 一个偏了 30% 的耗线系数产出的 BOM 与一个正确的长得一模一样，
// 而用户会照着它去买线，然后发现不够。所以每一步都在这里被钉住。
//
// 三条最要紧的：
//
// 1. 拿一组**已知系数**造出来的假称重，必须原样解回那组系数——这是唯一能证明
//    那个最小二乘真的在解方程、而不是在返回一堆看起来合理的数的办法；
// 2. **解不开就说解不开**，绝不给一个凑出来的解；
// 3. 三列称重对不上就拒绝，并说明差多少克（ADR-006 同一条）。

import assert from "node:assert/strict";
import test from "node:test";

import {
  STITCH_KEYS,
  SWATCH_TYPES,
  MAX_UNCERTAINTY_RATIO,
  SwatchFitError,
  TRIAL_SPHERE_VOLUME_CM3,
  bumpFormulaVersion,
  checkWeighing,
  fitSeamAllowance,
  fitStitchCoefficients,
  fitStuffingDensity
} from "../src/swatch-fit.mjs";

// 一组「真值」，单位米/针。数量级取自常见 4 号线的经验值，具体数字不重要——
// 重要的是拟合必须把它们原样解回来。
const TRUTH = { tail: 0.30, mr: 0.075, sc: 0.062, inc: 0.118, dec: 0.104 };

/** 每克多少米。取 100 克 300 米的线：3 米/克。 */
const DENSITY = 3;
// 0.01 克，也就是一台珠宝秤。**0.1 克的厨房秤过不了不确定度那道闸**——
// 那正是这套规程从演算里学到的东西，下面有一条测试专门钉着它。
const PRECISION = 0.01;

/** 按真值造一片样片的称重记录。消耗克数由「真值」倒推，再拼出三列。 */
function swatch(id, type, { drift = 0 } = {}) {
  const counts = SWATCH_TYPES[type];
  const metres = TRUTH.tail + STITCH_KEYS.reduce((total, key) => total + counts[key] * TRUTH[key], 0);
  const consumedGrams = metres / DENSITY + drift;
  const startGrams = 50;
  return {
    id,
    type,
    startGrams,
    remainingGrams: startGrams - consumedGrams,
    consumedGrams
  };
}

/** 规程 §3.2 那十片：五种编号各两片。 */
const tenSwatches = () => ["A", "B", "C", "D", "E"]
  .flatMap((type) => [swatch(`${type}1`, type), swatch(`${type}2`, type)]);

const fit = (swatches) => fitStitchCoefficients({
  swatches,
  precisionGrams: PRECISION,
  linearDensityMetresPerGram: DENSITY
});

const caught = (run) => {
  try { run(); return null; } catch (error) { return error; }
};

// ---- 最要紧的一条 ----

test("**已知系数造出来的样片，必须原样解回那组系数**", () => {
  const result = fit(tenSwatches());
  for (const key of STITCH_KEYS) {
    assert.ok(
      Math.abs(result.coefficients[key] - TRUTH[key]) < 1e-9,
      `${key}：解出 ${result.coefficients[key]}，真值 ${TRUTH[key]}`
    );
  }
  // 常数项是模型自检：它对应每片起止那两个线头。
  assert.ok(Math.abs(result.tailMetres - TRUTH.tail) < 1e-9);
  assert.equal(result.sampleCount, 10);
  assert.ok(result.maxAbsResidualRatio < 1e-9, "无噪声的数据残差必须是零");
});

test("五种各一片（共五片）就已经解得开——十片是为了 sampleCount 的下限", () => {
  const five = ["A", "B", "C", "D", "E"].map((type) => swatch(`${type}1`, type));
  const result = fit(five);
  for (const key of STITCH_KEYS) {
    assert.ok(Math.abs(result.coefficients[key] - TRUTH[key]) < 1e-9, key);
  }
});

test("逐片的预测与残差都报出来——线性模型是引擎的假设，不是事实", () => {
  const withNoise = tenSwatches();
  withNoise[0] = swatch("A1", "A", { drift: 0.015 });
  const result = fit(withNoise);
  assert.equal(result.residuals.length, 10);
  for (const entry of result.residuals) {
    assert.ok(Number.isFinite(entry.predictedMetres));
    assert.ok(Number.isFinite(entry.residualMetres));
    assert.equal(entry.label, SWATCH_TYPES[entry.type].label);
  }
  assert.ok(result.maxAbsResidualRatio > 0, "有噪声就该报出非零残差");
});

// ---- 解不开就说解不开 ----

test("**所有样片起针数相同时拒绝，并指出该补哪一种**", () => {
  // 少了 C：A / B / D / E 的起针数都是 6，mr 那一列与常数项成比例。
  const withoutC = ["A", "B", "D", "E"].flatMap((type) => [swatch(`${type}1`, type), swatch(`${type}2`, type)]);
  const error = caught(() => fit(withoutC));
  assert.ok(error instanceof SwatchFitError);
  assert.equal(error.code, "SINGULAR_DESIGN");
  assert.match(error.message, /起针数都一样/);
  assert.match(error.message, /C 宽管/, "要指名该补哪一种，不能只说解不开");
});

test("只有两种样片时同样拒绝，不给一个凑出来的解", () => {
  const error = caught(() => fit([swatch("A1", "A"), swatch("B1", "B")]));
  assert.equal(error.code, "SINGULAR_DESIGN");
});

test("拟合出不为正的系数时拒绝——负的耗线没有物理含义", () => {
  const broken = tenSwatches();
  // 把两片长管的消耗压到极低：短针系数会被拉成负数。
  for (const id of ["B1", "B2"]) {
    const target = broken.find((entry) => entry.id === id);
    target.consumedGrams = 0.5;
    target.remainingGrams = target.startGrams - 0.5;
  }
  const error = caught(() => fit(broken));
  assert.equal(error.code, "NEGATIVE_COEFFICIENT");
  assert.match(error.message, /sc/);
});

// ---- 三列称重（ADR-006 同一条）----

test("消耗克数由人填、系统只校验对得上，对不上说明差多少克", () => {
  const entry = { startGrams: 50, remainingGrams: 45, consumedGrams: 8 };
  const result = checkWeighing(entry, { precisionGrams: 0.1, at: "swatches[0]" });
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /相差 3 克/);
  assert.match(result.problems[0], /容许的 0.2 克/, "容差是两倍精度——起止各称了一次");
});

test("差在两倍精度之内时接受", () => {
  const entry = { startGrams: 50, remainingGrams: 45, consumedGrams: 5.15 };
  assert.equal(checkWeighing(entry, { precisionGrams: 0.1, at: "x" }).ok, true);
});

test("剩余大于开始时拒绝——那是抄反了，不是一次小误差", () => {
  const entry = { startGrams: 45, remainingGrams: 50, consumedGrams: 5 };
  const result = checkWeighing(entry, { precisionGrams: 0.1, at: "x" });
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /大于开始/);
});

test("一片对不上就整批不拟合，并指名是哪一片", () => {
  const swatches = tenSwatches();
  swatches[3].consumedGrams += 5;
  const error = caught(() => fit(swatches));
  assert.equal(error.code, "WEIGHING_MISMATCH");
  assert.match(error.details.join("\n"), new RegExp(swatches[3].id));
});

test("不认识的样片编号直接拒绝，不静默跳过", () => {
  const error = caught(() => fit([...tenSwatches(), { id: "X1", type: "X", startGrams: 1, remainingGrams: 0, consumedGrams: 1 }]));
  assert.equal(error.code, "WEIGHING_MISMATCH");
  assert.match(error.details.join("\n"), /不认识的样片编号/);
});

test("缺精度或缺线密度时拒绝，不替它猜一个", () => {
  assert.equal(
    caught(() => fitStitchCoefficients({
      swatches: tenSwatches(),
      precisionGrams: 0,
      linearDensityMetresPerGram: DENSITY
    })).code,
    "INVALID_PRECISION"
  );
  assert.equal(
    caught(() => fitStitchCoefficients({
      swatches: tenSwatches(),
      precisionGrams: PRECISION,
      linearDensityMetresPerGram: null
    })).code,
    "INVALID_LINEAR_DENSITY"
  );
});

// ---- 缝合余量 ----

test("缝合余量取平均，单位是米/部件", () => {
  const seams = [
    { id: "S1", startGrams: 10, remainingGrams: 9, consumedGrams: 1 },
    { id: "S2", startGrams: 10, remainingGrams: 8.6, consumedGrams: 1.4 }
  ];
  const result = fitSeamAllowance({ seams, precisionGrams: PRECISION, linearDensityMetresPerGram: DENSITY });
  assert.equal(result.sampleCount, 2);
  assert.ok(Math.abs(result.value - (1 * DENSITY + 1.4 * DENSITY) / 2) < 1e-9);
});

test("没有缝合记录时拒绝，不当成零", () => {
  assert.equal(
    caught(() => fitSeamAllowance({ seams: [], precisionGrams: PRECISION, linearDensityMetresPerGram: DENSITY })).code,
    "NO_SEAMS"
  );
});

// ---- 填充密度 ----

test("填充密度是克除以体积，体积默认取 50 mm 球算出来的那个数", () => {
  assert.ok(Math.abs(TRIAL_SPHERE_VOLUME_CM3 - 65.4498) < 0.001);
  const samples = [
    { id: "F1", stuffingLevel: "standard", startGrams: 30, remainingGrams: 29, consumedGrams: 1 },
    { id: "F2", stuffingLevel: "standard", startGrams: 30, remainingGrams: 28.8, consumedGrams: 1.2 }
  ];
  const result = fitStuffingDensity({ samples, precisionGrams: PRECISION });
  assert.equal(result.stuffingLevel, "standard");
  assert.equal(result.sampleCount, 2);
  assert.ok(Math.abs(result.value - 1.1 / TRIAL_SPHERE_VOLUME_CM3) < 1e-9);
});

test("**档位不一致时拒绝**——light 与 firm 之间没有换算规则", () => {
  const samples = [
    { id: "F1", stuffingLevel: "standard", startGrams: 30, remainingGrams: 29, consumedGrams: 1 },
    { id: "F2", stuffingLevel: "firm", startGrams: 30, remainingGrams: 28, consumedGrams: 2 }
  ];
  const error = caught(() => fitStuffingDensity({ samples, precisionGrams: PRECISION }));
  assert.equal(error.code, "MIXED_STUFFING_LEVELS");
});

test("档位必须是三档之一", () => {
  const samples = [{ id: "F1", stuffingLevel: "很紧", startGrams: 30, remainingGrams: 29, consumedGrams: 1 }];
  assert.equal(caught(() => fitStuffingDensity({ samples, precisionGrams: PRECISION })).code, "INVALID_STUFFING_LEVEL");
});

// ---- 版本号 ----

test("系数表不可变：写一次就升一次次版本号", () => {
  assert.equal(bumpFormulaVersion("1.0.0"), "1.1.0");
  assert.equal(bumpFormulaVersion("1.4.2"), "1.5.0");
  assert.equal(caught(() => bumpFormulaVersion("1.0")).code, "INVALID_FORMULA_VERSION");
});

// ---- 不确定度：这台秤配这套样片够不够 ----

test("**0.1 克的厨房秤过不了这道闸**——那种系数填进去和没填一样", () => {
  // 演算过：0.1 克精度下 mr 的不确定度是 81.6%，dec 是 12.9%。
  // 一个自身不确定度就超过 Phase E 那条 25% 门槛的系数，永远帮不了你通过它。
  const error = caught(() => fitStitchCoefficients({
    swatches: tenSwatches(),
    precisionGrams: 0.1,
    linearDensityMetresPerGram: DENSITY
  }));
  assert.ok(error instanceof SwatchFitError);
  assert.equal(error.code, "UNCERTAINTY_TOO_HIGH");
  assert.match(error.message, /mr/);
  assert.equal(MAX_UNCERTAINTY_RATIO, 0.25, "这个数就是 Phase E 数据侧那条门槛，不是随手挑的");
  // 要把每一项的数字都报出来，人才知道该换秤还是该钩大
  assert.match(error.details.join(" "), /米\/针/);
});

test("0.01 克的珠宝秤配这套样片，四个系数都在闸内", () => {
  const result = fit(tenSwatches());
  for (const key of STITCH_KEYS) {
    assert.ok(
      result.uncertainty[key].ratio < MAX_UNCERTAINTY_RATIO,
      `${key} 的不确定度 ${result.uncertainty[key].ratio}`
    );
  }
  // 用量最大的短针必须远好于门槛——它决定了总克数的大头。
  assert.ok(result.uncertainty.sc.ratio < 0.01, `sc = ${result.uncertainty.sc.ratio}`);
});

test("不确定度随秤的精度线性放大——它算的确实是秤的噪声", () => {
  const coarse = fitStitchCoefficients({
    swatches: tenSwatches(), precisionGrams: 0.02, linearDensityMetresPerGram: DENSITY
  });
  const fine = fit(tenSwatches());
  assert.ok(Math.abs(coarse.uncertainty.sc.metres / fine.uncertainty.sc.metres - 2) < 1e-9);
});

// ---- 样片定义本身 ----

test("五种样片里必须有一种起针数不同，否则 mr 与线头常数项分不开", () => {
  const starts = new Set(Object.values(SWATCH_TYPES).map((type) => type.mr));
  assert.ok(starts.size >= 2, `起针数只有 ${[...starts].join("、")}，方程组会是奇异的`);
});

test("样片定义与规程文档里那张表一致", () => {
  assert.deepEqual(SWATCH_TYPES.A, { label: "短管", mr: 6, sc: 90, inc: 0, dec: 0 });
  assert.deepEqual(SWATCH_TYPES.B, { label: "长管", mr: 6, sc: 270, inc: 0, dec: 0 });
  assert.deepEqual(SWATCH_TYPES.C, { label: "宽管", mr: 12, sc: 180, inc: 0, dec: 0 });
  assert.deepEqual(SWATCH_TYPES.D, { label: "平圆片", mr: 6, sc: 216, inc: 54, dec: 0 });
  assert.deepEqual(SWATCH_TYPES.E, { label: "小球", mr: 6, sc: 120, inc: 30, dec: 30 });
});
