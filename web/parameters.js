export function estimateRegeneratedPattern({
  baselineParameters,
  baselineRoundCount,
  baselineMaximumStitches,
  nextParameters
}) {
  const sizeRatio = nextParameters.targetLongestMm / baselineParameters.targetLongestMm;
  const stitchGaugeRatio = nextParameters.stitchesPer10cm / baselineParameters.stitchesPer10cm;
  const roundGaugeRatio = nextParameters.roundsPer10cm / baselineParameters.roundsPer10cm;
  return {
    roundCount: Math.max(1, Math.round(baselineRoundCount * sizeRatio * roundGaugeRatio)),
    maximumStitches: Math.max(1, Math.round(baselineMaximumStitches * sizeRatio * stitchGaugeRatio))
  };
}

export function formatDirection(mainAxis, startSide) {
  const axis = String(mainAxis ?? "z").toUpperCase();
  const start = startSide === "negative" ? "−" : "+";
  const finish = startSide === "negative" ? "+" : "−";
  return `起针 ${start}${axis} → 收口 ${finish}${axis}`;
}
