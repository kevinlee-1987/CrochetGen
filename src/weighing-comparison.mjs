// 估算 / 实际 / 误差三列（E-04）。
//
// 这一层只做减法和除法，但它是整个 Phase E 里最容易**悄悄骗人**的地方：
// 一个误差百分比看起来永远是可信的，无论它下面那两个数是不是可比的。
//
// 所以这里的规矩比算术本身重要：
//
// 1. **估算为空时误差就是空**，绝不拿实际值倒推一个估算。当前所有 BOM 都是 D 级、
//    克数全为 null；这时如实给出「实际 57.4 克，估算尚无依据」，
//    而不是把实际值填进估算列让误差显示成 0%——那是最坏的一种谎，
//    因为它看起来正好是「估得很准」。
//
// 2. **口径不同就不给误差**。BOM 的估算里含缝合与藏线余量；如果这次称重
//    声明了不含缝合用线，两个数不是同一件事的两次测量。给一个百分比等于
//    把系统性偏差伪装成随机误差。
//
// 3. **返工的线单独列，不并进实际值**。估算算的是一次做对的用量；
//    把返工用掉的线加进去比，误差会变成「这次钩错了多少」，不是「估得准不准」。

/** 误差百分比保留两位：再多的位数是浮点噪声，不是精度。 */
function percentError(actual, estimate) {
  if (!(estimate > 0) || !Number.isFinite(actual)) return null;
  return Math.round(((actual - estimate) / estimate) * 100 * 100) / 100;
}

const round = (value) => (Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null);

/**
 * 一次称重与它所对照的那一版 BOM 的逐项比较。
 *
 * `bom` 必须是 `weighing.lockedInputs.bomRevision` 指的那一版——
 * 拿别的版本比，比出来的误差属于另一次估算。调用方负责取对版本，
 * 这里校验它对不对得上，对不上就拒绝比较。
 */
export function compareWeighing({ weighing, bom }) {
  if (!weighing?.lockedInputs) {
    throw new TypeError("称重记录缺少锁定输入，无从确定它对照的是哪一版估算。");
  }
  if (!bom) {
    return {
      comparable: false,
      reason: `找不到第 ${weighing.lockedInputs.bomRevision} 版 BOM，这次称重没有可对照的估算。`,
      colors: [],
      stuffing: null,
      total: { estimatedGrams: null, actualGrams: null, errorPercent: null }
    };
  }
  if (bom.revision !== weighing.lockedInputs.bomRevision) {
    // 拿别的版本比，比出来的误差属于另一次估算。这不是「差不多能看」，是错的。
    return {
      comparable: false,
      reason: `这次称重对照的是第 ${weighing.lockedInputs.bomRevision} 版 BOM，`
        + `拿到的是第 ${bom.revision} 版，不能比较。`,
      colors: [],
      stuffing: null,
      total: { estimatedGrams: null, actualGrams: null, errorPercent: null }
    };
  }

  const yarnByProfile = new Map(
    (bom.items ?? [])
      .filter((item) => item.kind === "yarn" && item.materialProfileId)
      .map((item) => [item.materialProfileId, item])
  );

  const colors = weighing.colors.map((entry) => {
    const estimate = yarnByProfile.get(entry.materialProfileId) ?? null;
    const estimatedGrams = estimate?.estimatedGrams ?? null;
    const notes = [];

    if (!estimate) {
      notes.push("这一版 BOM 里没有这团线的估算项。");
    } else if (estimatedGrams === null || estimatedGrams === undefined) {
      // 当前仓库状态下走的就是这一支：系数没有来源，所以克数是空的。
      notes.push("估算尚无依据（BOM 这一项是 D 级，没有给出克数）。");
    }

    // 口径不同就不给误差：估算里含缝合与藏线余量。
    const scopeMatches = entry.includesSeaming === true;
    if (!scopeMatches) {
      notes.push("这次称重不含缝合与藏线用掉的线，而估算里含，两者口径不同。");
    }

    const errorPercent = scopeMatches ? percentError(entry.consumedGrams, estimatedGrams) : null;

    return {
      paletteId: entry.paletteId,
      materialProfileId: entry.materialProfileId,
      colorCode: estimate?.colorCode ?? null,
      estimatedGrams: estimatedGrams ?? null,
      actualGrams: round(entry.consumedGrams),
      // 返工单独列：估算算的是一次做对的用量。
      reworkGrams: round(entry.reworkGrams),
      includesSeaming: entry.includesSeaming,
      errorPercent,
      notes
    };
  });

  const stuffingEstimate = (bom.items ?? []).find((item) => item.kind === "stuffing") ?? null;
  const stuffing = weighing.stuffing
    ? {
      estimatedGrams: stuffingEstimate?.estimatedGrams ?? null,
      actualGrams: round(weighing.stuffing.consumedGrams),
      stuffingLevel: weighing.stuffing.stuffingLevel,
      errorPercent: percentError(
        weighing.stuffing.consumedGrams,
        stuffingEstimate?.estimatedGrams ?? null
      ),
      notes: stuffingEstimate
        ? (stuffingEstimate.estimatedGrams === null || stuffingEstimate.estimatedGrams === undefined
          ? ["估算尚无依据（填充密度系数没有来源）。"]
          : [])
        : ["这一版 BOM 里没有填充棉估算项。"]
    }
    : null;

  // 总计只在**每一项**都可比时才给：少一项的合计不是「差一点」，是另一个数。
  const comparableColors = colors.filter((row) => row.errorPercent !== null);
  const allComparable = colors.length > 0 && comparableColors.length === colors.length;
  const estimatedTotal = allComparable
    ? colors.reduce((sum, row) => sum + row.estimatedGrams, 0)
    : null;
  const actualTotal = colors.reduce((sum, row) => sum + (row.actualGrams ?? 0), 0);

  return {
    comparable: true,
    reason: null,
    colors,
    stuffing,
    total: {
      estimatedGrams: round(estimatedTotal),
      actualGrams: round(actualTotal),
      errorPercent: estimatedTotal === null ? null : percentError(actualTotal, estimatedTotal),
      // 说清楚这个合计是不是完整的：部分可比时合计留空，但实际值仍然给得出。
      partial: !allComparable
    }
  };
}

/**
 * 把多次已采信的称重汇成一份误差概览（PRD 第 22 节的「平均绝对误差」）。
 *
 * 只收 `accepted` 且可比的那些。不可比的不是「权重低一点」，是不能进来——
 * 混进一个口径不同的样本，算出来的平均值不属于任何一种口径。
 */
export function summariseErrors(comparisons = []) {
  const usable = comparisons.filter((entry) => entry?.total?.errorPercent !== null);
  if (usable.length === 0) {
    return { sampleCount: 0, meanAbsoluteErrorPercent: null, meanSignedErrorPercent: null };
  }
  const absolute = usable.reduce((sum, entry) => sum + Math.abs(entry.total.errorPercent), 0);
  const signed = usable.reduce((sum, entry) => sum + entry.total.errorPercent, 0);
  return {
    sampleCount: usable.length,
    meanAbsoluteErrorPercent: Math.round((absolute / usable.length) * 100) / 100,
    // 有符号的平均值单独给：绝对值告诉你偏了多少，符号告诉你系统性地偏向哪一边。
    // 只看绝对值会漏掉「每次都低估 20%」这种最该被发现的模式。
    meanSignedErrorPercent: Math.round((signed / usable.length) * 100) / 100
  };
}
