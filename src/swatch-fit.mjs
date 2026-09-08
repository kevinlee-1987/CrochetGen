// 标准样片 → 耗线系数的拟合（`docs/swatch-protocol-v1.md`）。
//
// 这一层不碰文件、不碰命令行，只做算术与校验，理由是它算错了没有任何人看得出来：
// 一个偏了 30% 的耗线系数产出的 BOM 与一个正确的长得一模一样，
// 而用户会照着它去买线。所以这里的每一步都要能被测试逐条钉住。
//
// 三条纪律：
//
// 1. **消耗克数由人填，系统只校验对得上**（ADR-006 同一条）。自动相减省一次输入，
//    代价是一次抄错的剩余重量会变成一个看起来完全正常的消耗量，
//    而且再也没有任何东西能发现它。
// 2. **解不开就说解不开**，不给一个凑出来的解。样片配比不足以分离四个系数时，
//    正规方程是奇异的；那时返回一个「看起来正常」的数是这份代码能犯的最坏错误。
// 3. **常数项是模型自检，不是一个要用的系数**。它对应每片起止那两个线头，
//    解出来与声明值差多少要报出来——差很远说明线性模型在这套数据上不成立。

/** 引擎认识的四种针法。多一种说明图解引擎变了，系数表必须跟着变。 */
export const STITCH_KEYS = Object.freeze(["mr", "sc", "inc", "dec"]);

/** 拟合的未知量：一个常数项（两个线头）加四个针法系数。 */
export const FIT_TERMS = Object.freeze(["tail", ...STITCH_KEYS]);

/**
 * 五种标准样片的针法计数（规程 §3.2）。
 *
 * 两条约束决定了这几个数，都不是随便定的：
 *
 * 1. **C 片的起针数必须与其它片不同。** 否则 mr 那一列与常数项成比例，
 *    两者分不开，方程组奇异——那时解出来的 mr 是一个纯粹的数值噪声。
 * 2. **每种针法的针数必须足够多**，多到秤的精度在它面前可以忽略。
 *    第一版把 inc / dec 定成 6 针，实测演算下来：一台 0.01 克的秤，
 *    dec 的不确定度是 **69%**——那个系数填进去和没填一样，
 *    而它看起来完全正常。加针片与球把 inc / dec 提到 30 至 54 针之后，
 *    同一台秤上降到 1% 出头。
 */
export const SWATCH_TYPES = Object.freeze({
  A: Object.freeze({ label: "短管", mr: 6, sc: 90, inc: 0, dec: 0 }),
  B: Object.freeze({ label: "长管", mr: 6, sc: 270, inc: 0, dec: 0 }),
  C: Object.freeze({ label: "宽管", mr: 12, sc: 180, inc: 0, dec: 0 }),
  D: Object.freeze({ label: "平圆片", mr: 6, sc: 216, inc: 54, dec: 0 }),
  E: Object.freeze({ label: "小球", mr: 6, sc: 120, inc: 30, dec: 30 })
});

/**
 * 系数自身的不确定度超过这个比例就拒绝写入。
 *
 * **这个数不是随手挑的**：25% 正是 Phase E 数据侧那条门槛
 * 「总线材克数平均绝对误差 ≤ 25%」。一个自身不确定度就超过门槛的系数，
 * 永远帮不了你通过那条门槛——它只会让你拿着一份看起来正常的估算去比，
 * 然后在误差里看到自己秤的噪声。
 */
export const MAX_UNCERTAINTY_RATIO = 0.25;

/** 50 mm 球的体积，立方厘米。填充密度用它，不用人去量体积。 */
export const TRIAL_SPHERE_VOLUME_CM3 = (4 / 3) * Math.PI * 25 ** 3 / 1000;

/** 起止两次称重各自带一次精度误差，所以容差是两倍精度（ADR-006）。 */
export const WEIGHINGS_PER_SWATCH = 2;

/** 主元小于这个数就当作奇异。样片配比不足时正规方程的主元会塌到数值噪声量级。 */
const SINGULAR_PIVOT = 1e-9;

export class SwatchFitError extends Error {
  constructor(code, message, { details = [] } = {}) {
    super(message);
    this.name = "SwatchFitError";
    this.code = code;
    this.details = details;
  }
}

const isPositive = (value) => Number.isFinite(value) && value > 0;
const round = (value, digits) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/**
 * 校验一条三列称重，并回传消耗克数。
 *
 * 对不上就**说明差了多少克**——只说「对不上」的话，人不知道是抄错了一位
 * 还是秤飘了一点。
 */
export function checkWeighing(entry, { precisionGrams, at }) {
  const problems = [];
  for (const field of ["startGrams", "remainingGrams", "consumedGrams"]) {
    if (!Number.isFinite(entry?.[field]) || entry[field] < 0) {
      problems.push(`${at}.${field} 必须是不小于 0 的数值。`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  if (entry.remainingGrams > entry.startGrams) {
    problems.push(`${at}：剩余 ${entry.remainingGrams} 克大于开始 ${entry.startGrams} 克。`);
    return { ok: false, problems };
  }

  const tolerance = precisionGrams * WEIGHINGS_PER_SWATCH;
  const derived = entry.startGrams - entry.remainingGrams;
  const difference = Math.abs(derived - entry.consumedGrams);
  if (difference > tolerance) {
    problems.push(
      `${at}：开始 ${entry.startGrams} 克减去剩余 ${entry.remainingGrams} 克得 ${round(derived, 3)} 克，`
      + `与填写的消耗 ${entry.consumedGrams} 克相差 ${round(difference, 3)} 克，`
      + `超出称的精度容许的 ${round(tolerance, 3)} 克。请核对这三个数。`
    );
    return { ok: false, problems };
  }
  return { ok: true, problems: [], consumedGrams: entry.consumedGrams };
}

/**
 * 最小二乘：解 `Ax = b`，并回传伪逆 `P = (AᵀA)⁻¹Aᵀ` 的各行。
 *
 * 要伪逆是为了算**不确定度**：每次称重带 ε 米的误差时，系数 i 会被推偏
 * `ε × ‖P[i]‖`。没有这个数就没法回答「这台秤配这套样片够不够」——
 * 而那个问题的答案在第一版里是「不够，差得远」，却要到把系数填进去、
 * 拿它算出一份看起来完全正常的 BOM 之后才会显形。
 *
 * 不引任何线性代数库：五个未知量的正规方程手写一遍比引一个包更容易审。
 */
function solveLeastSquares(rows, targets) {
  const width = rows[0].length;
  // 增广成 [AᵀA | I]，消元之后左边是单位阵、右边是 (AᵀA)⁻¹。
  const matrix = Array.from({ length: width }, (_unused, i) => {
    const line = new Array(width * 2).fill(0);
    for (let j = 0; j < width; j += 1) {
      let sum = 0;
      for (let k = 0; k < rows.length; k += 1) sum += rows[k][i] * rows[k][j];
      line[j] = sum;
    }
    line[width + i] = 1;
    return line;
  });

  for (let column = 0; column < width; column += 1) {
    let pivotRow = column;
    for (let row = column + 1; row < width; row += 1) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivotRow][column])) pivotRow = row;
    }
    if (Math.abs(matrix[pivotRow][column]) < SINGULAR_PIVOT) return null;
    [matrix[column], matrix[pivotRow]] = [matrix[pivotRow], matrix[column]];
    for (let row = 0; row < width; row += 1) {
      if (row === column) continue;
      const factor = matrix[row][column] / matrix[column][column];
      for (let col = column; col < width * 2; col += 1) matrix[row][col] -= factor * matrix[column][col];
    }
  }

  const inverse = matrix.map((line, index) => line.slice(width).map((value) => value / line[index]));
  // P[i] = inverse[i] · Aᵀ，也就是对每一次观测的权重。
  const pseudoInverse = inverse.map((row) => rows.map(
    (observation) => row.reduce((total, value, j) => total + value * observation[j], 0)
  ));
  const solution = pseudoInverse.map(
    (weights) => weights.reduce((total, weight, k) => total + weight * targets[k], 0)
  );
  return { solution, pseudoInverse };
}

/**
 * 从样片称重拟合出四个针法系数。
 *
 * `linearDensityMetresPerGram` 是材料档案的 `skeinMetres ÷ skeinGrams`。
 * 厂商标称不准没关系——引擎把米换回克时用的是同一个数，误差原样抵消
 * （规程 §1.1）。前提是**用的是同一份材料档案**，而置信 B 本来就要求这一点。
 */
export function fitStitchCoefficients({ swatches, precisionGrams, linearDensityMetresPerGram }) {
  if (!Array.isArray(swatches) || swatches.length === 0) {
    throw new SwatchFitError("NO_SWATCHES", "一片样片都没有，没有东西可以拟合。");
  }
  if (!isPositive(precisionGrams)) {
    throw new SwatchFitError(
      "INVALID_PRECISION",
      "必须写明称的精度，否则无法判断差额是误差还是事实。"
    );
  }
  if (!isPositive(linearDensityMetresPerGram)) {
    throw new SwatchFitError(
      "INVALID_LINEAR_DENSITY",
      "材料档案缺少每团克数或每团米数，换算不出米/针。"
    );
  }

  const problems = [];
  const rows = [];
  const targets = [];
  const observations = [];

  swatches.forEach((swatch, index) => {
    const at = `swatches[${index}]（${swatch?.id ?? "未命名"}）`;
    const type = SWATCH_TYPES[swatch?.type];
    if (!type) {
      problems.push(`${at}：不认识的样片编号「${swatch?.type}」，只有 ${Object.keys(SWATCH_TYPES).join(" / ")}。`);
      return;
    }
    const checked = checkWeighing(swatch, { precisionGrams, at });
    if (!checked.ok) {
      problems.push(...checked.problems);
      return;
    }
    const consumedMetres = checked.consumedGrams * linearDensityMetresPerGram;
    rows.push([1, ...STITCH_KEYS.map((key) => type[key])]);
    targets.push(consumedMetres);
    observations.push({ id: swatch.id, type: swatch.type, label: type.label, consumedMetres });
  });

  if (problems.length > 0) {
    throw new SwatchFitError("WEIGHING_MISMATCH", "样片称重记录对不上，没有拟合。", { details: problems });
  }

  const solved = solveLeastSquares(rows, targets);
  if (solved === null) {
    // 奇异的原因几乎总是同一个：所有样片的起针数相同，于是 mr 那一列与常数项
    // 成比例。这时报「解不开」并指出该补哪一种，比给一个数值噪声强得多。
    const startCounts = new Set(observations.map((entry) => SWATCH_TYPES[entry.type].mr));
    throw new SwatchFitError(
      "SINGULAR_DESIGN",
      "这几片样片的针法配比分不开四个系数，方程组无解。"
      + (startCounts.size < 2
        ? "所有样片的起针数都一样，mr 与线头常数项分不开——需要补一片起针数不同的（C 宽管）。"
        : "需要补充针法配比不同的样片；五种编号各钩两片是能解开的最小一组。"),
      { details: [`当前样片：${observations.map((entry) => entry.type).sort().join("、") || "无"}`] }
    );
  }
  const { solution, pseudoInverse } = solved;

  const coefficients = Object.fromEntries(FIT_TERMS.map((term, index) => [term, solution[index]]));

  const negative = STITCH_KEYS.filter((key) => coefficients[key] <= 0);
  if (negative.length > 0) {
    // 负的耗线没有物理含义。这不是「结果不好看」，是数据里有东西错了——
    // 填进去会产出一份看起来正常、实际能把某个颜色算成负米数的 BOM。
    throw new SwatchFitError(
      "NEGATIVE_COEFFICIENT",
      `拟合出了不为正的系数：${negative.join("、")}。负的耗线没有物理含义，`
      + "说明称重或钩法有出入，请先核对再重算。",
      { details: negative.map((key) => `${key} = ${round(coefficients[key], 6)} 米/针`) }
    );
  }

  /**
   * 系数自身的不确定度。
   *
   * 每次称重带 ε 米的误差（起止各称一次，取 √2 倍精度换成米），
   * 系数 i 就被推偏 `ε × ‖P[i]‖`。**这个数才是「这台秤配这套样片够不够」的答案**，
   * 而不是看残差——残差只说明线性模型贴不贴，说不出秤的噪声被放大了多少倍。
   *
   * 第一版的小样片在一台 0.01 克的秤上把 dec 放大到 69%：那个系数填进去
   * 和没填一样，而它看起来完全正常。这一项就是为了让那种情况当场显形。
   */
  const epsilonMetres = precisionGrams * Math.SQRT2 * linearDensityMetresPerGram;
  const uncertainty = Object.fromEntries(FIT_TERMS.map((term, index) => {
    const norm = Math.sqrt(pseudoInverse[index].reduce((total, weight) => total + weight * weight, 0));
    const metres = epsilonMetres * norm;
    return [term, { metres, ratio: coefficients[term] === 0 ? null : Math.abs(metres / coefficients[term]) }];
  }));

  // 线头常数项是自检指标，不是要用的系数，所以不参与这道拦截。
  const tooNoisy = STITCH_KEYS.filter((key) => (uncertainty[key].ratio ?? Infinity) > MAX_UNCERTAINTY_RATIO);
  if (tooNoisy.length > 0) {
    throw new SwatchFitError(
      "UNCERTAINTY_TOO_HIGH",
      `这几个系数的不确定度超过 ${MAX_UNCERTAINTY_RATIO * 100}%：${tooNoisy.join("、")}。`
      + "自身不确定度就超过 Phase E 那条 25% 门槛的系数，永远帮不了你通过那条门槛——"
      + "填进去只会让你在误差里看到自己秤的噪声。换一台精度更高的秤，或把样片钩大。",
      {
        details: STITCH_KEYS.map((key) => (
          `${key}：${round(coefficients[key], 6)} ± ${round(uncertainty[key].metres, 6)} 米/针`
          + `（${round((uncertainty[key].ratio ?? 0) * 100, 1)}%）`
        ))
      }
    );
  }

  // 逐片的预测与残差：线性模型是引擎的假设，不是事实。残差大就说明
  // 这套系数只在与样片相近的尺寸上可靠，而那件事必须让人看见。
  const residuals = observations.map((entry, index) => {
    const predicted = rows[index].reduce(
      (total, factor, term) => total + factor * solution[term],
      0
    );
    return {
      ...entry,
      predictedMetres: predicted,
      residualMetres: entry.consumedMetres - predicted,
      residualRatio: entry.consumedMetres === 0 ? null : (entry.consumedMetres - predicted) / entry.consumedMetres
    };
  });

  const maxAbsRatio = residuals.reduce(
    (worst, entry) => Math.max(worst, Math.abs(entry.residualRatio ?? 0)),
    0
  );

  return {
    coefficients: Object.fromEntries(STITCH_KEYS.map((key) => [key, coefficients[key]])),
    /** 常数项：每片起止两个线头。是自检指标，不进系数表。 */
    tailMetres: coefficients.tail,
    uncertainty,
    residuals,
    maxAbsResidualRatio: maxAbsRatio,
    sampleCount: observations.length
  };
}

/**
 * 缝合与藏线余量：一次缝合＝一个部件的余量（规程 §4）。
 * 取平均，因为引擎按部件数直乘。
 */
export function fitSeamAllowance({ seams, precisionGrams, linearDensityMetresPerGram }) {
  if (!Array.isArray(seams) || seams.length === 0) {
    throw new SwatchFitError("NO_SEAMS", "没有缝合记录，算不出缝合与藏线余量。");
  }
  const problems = [];
  const metres = [];
  seams.forEach((seam, index) => {
    const at = `seams[${index}]（${seam?.id ?? "未命名"}）`;
    const checked = checkWeighing(seam, { precisionGrams, at });
    if (!checked.ok) {
      problems.push(...checked.problems);
      return;
    }
    metres.push(checked.consumedGrams * linearDensityMetresPerGram);
  });
  if (problems.length > 0) {
    throw new SwatchFitError("WEIGHING_MISMATCH", "缝合记录对不上，没有拟合。", { details: problems });
  }
  const value = metres.reduce((total, entry) => total + entry, 0) / metres.length;
  if (!isPositive(value)) {
    throw new SwatchFitError("NEGATIVE_COEFFICIENT", "缝合余量必须为正。");
  }
  return { value, sampleCount: metres.length, samples: metres };
}

/**
 * 填充棉密度：克 ÷ 立方厘米（规程 §5）。
 *
 * 体积由球的直径算，不让人去量——量一个填了棉的球的体积没有可复现的做法。
 * **档位必须一致**：`light` 与 `firm` 差得远，而档位之间的换算规则不存在。
 */
export function fitStuffingDensity({ samples, precisionGrams }) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new SwatchFitError("NO_STUFFING_SAMPLES", "没有填充记录，算不出填充棉密度。");
  }
  const levels = new Set(samples.map((sample) => sample?.stuffingLevel));
  if (levels.size !== 1) {
    throw new SwatchFitError(
      "MIXED_STUFFING_LEVELS",
      `这几个样本的填充程度不一致（${[...levels].join("、")}），档位之间没有换算规则，不能混在一起取平均。`
    );
  }
  const stuffingLevel = [...levels][0];
  if (!["light", "standard", "firm"].includes(stuffingLevel)) {
    throw new SwatchFitError("INVALID_STUFFING_LEVEL", "填充程度必须是 light、standard 或 firm。");
  }

  const problems = [];
  const densities = [];
  samples.forEach((sample, index) => {
    const at = `stuffing[${index}]（${sample?.id ?? "未命名"}）`;
    const volumeCm3 = sample?.volumeCm3 ?? TRIAL_SPHERE_VOLUME_CM3;
    if (!isPositive(volumeCm3)) {
      problems.push(`${at}.volumeCm3 必须是正数。`);
      return;
    }
    const checked = checkWeighing(sample, { precisionGrams, at });
    if (!checked.ok) {
      problems.push(...checked.problems);
      return;
    }
    densities.push(checked.consumedGrams / volumeCm3);
  });
  if (problems.length > 0) {
    throw new SwatchFitError("WEIGHING_MISMATCH", "填充记录对不上，没有拟合。", { details: problems });
  }

  const value = densities.reduce((total, entry) => total + entry, 0) / densities.length;
  if (!isPositive(value)) {
    throw new SwatchFitError("NEGATIVE_COEFFICIENT", "填充密度必须为正。");
  }
  return { value, stuffingLevel, sampleCount: densities.length, samples: densities };
}

/** 系数表不可变：改一个数值就是一个新版本。这里只升次版本号。 */
export function bumpFormulaVersion(version) {
  const parts = String(version ?? "").split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    throw new SwatchFitError("INVALID_FORMULA_VERSION", `现有 bomFormulaVersion「${version}」不是三段版本号。`);
  }
  return `${parts[0]}.${parts[1] + 1}.0`;
}
