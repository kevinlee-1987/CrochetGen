import { createHash } from "node:crypto";

const SUPPORTED_STITCHES = new Set(["sc", "inc", "dec"]);
const MAX_SEWN_CLOSURE_STITCHES = 8;

function warning(code, message, details = {}) {
  return { code, message, ...details };
}

function evenlyDistributedOperations(totalOperations, specialCount, specialType) {
  if (specialCount === 0) return Array(totalOperations).fill("sc");
  const specialPositions = new Set();
  for (let index = 0; index < specialCount; index += 1) {
    specialPositions.add(Math.floor(((index + 0.5) * totalOperations) / specialCount));
  }
  return Array.from(
    { length: totalOperations },
    (_, index) => specialPositions.has(index) ? specialType : "sc"
  );
}

function collapseOperations(operations) {
  const tokens = [];
  for (const type of operations) {
    const previous = tokens.at(-1);
    if (previous?.type === type) {
      previous.count += 1;
      previous.consumes += type === "dec" ? 2 : 1;
      previous.produces += type === "inc" ? 2 : 1;
      continue;
    }
    tokens.push({
      type,
      count: 1,
      consumes: type === "dec" ? 2 : 1,
      produces: type === "inc" ? 2 : 1
    });
  }
  return tokens;
}

function transitionTokens(previousCount, currentCount) {
  if (currentCount > previousCount) {
    const increaseCount = currentCount - previousCount;
    return collapseOperations(evenlyDistributedOperations(previousCount, increaseCount, "inc"));
  }
  if (currentCount < previousCount) {
    const decreaseCount = previousCount - currentCount;
    const singleCrochetCount = previousCount - (2 * decreaseCount);
    return collapseOperations(evenlyDistributedOperations(
      decreaseCount + singleCrochetCount,
      decreaseCount,
      "dec"
    ));
  }
  return [{
    type: "sc",
    count: previousCount,
    consumes: previousCount,
    produces: previousCount
  }];
}

function tokenInstruction(token) {
  if (token.type === "sc") return `${token.count} sc`;
  if (token.count === 1) return token.type;
  return `${token.type} × ${token.count}`;
}

function roundInstruction(tokens) {
  return tokens.map(tokenInstruction).join("，");
}

function sourceHasChainFoundation(sourcePattern) {
  const firstInstruction = String(sourcePattern ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("COLOR:") && !line.startsWith("DEF:"));
  return /^ch$/i.test(firstInstruction ?? "");
}

function validatePattern(pattern) {
  const roundsAfterFirst = pattern.rounds.slice(1);
  const checks = {
    startsWithMagicRing: pattern.rounds[0]?.tokens[0]?.type === "mr" ? "pass" : "fail",
    endsWithFastenOff: pattern.finish?.method === "fasten-off-and-sew-front-loops" ? "pass" : "fail",
    consecutiveRounds: pattern.rounds.every((round, index) => round.round === index + 1)
      ? "pass" : "fail",
    positiveRoundCounts: pattern.rounds.every((round) => Number.isInteger(round.endCount) && round.endCount > 0)
      ? "pass" : "fail",
    supportedVocabulary: roundsAfterFirst.every((round) => (
      round.tokens.every((token) => SUPPORTED_STITCHES.has(token.type))
    )) ? "pass" : "fail",
    exactPreviousRoundConsumption: roundsAfterFirst.every((round) => (
      round.tokens.reduce((sum, token) => sum + token.consumes, 0) === round.startCount
    )) ? "pass" : "fail",
    exactRoundProduction: pattern.rounds.every((round) => (
      round.tokens.reduce((sum, token) => sum + token.produces, 0) === round.endCount
    )) ? "pass" : "fail"
  };
  const failedChecks = Object.entries(checks)
    .filter(([, status]) => status === "fail")
    .map(([name]) => name);
  return {
    schemaVersion: "1.0.0",
    status: failedChecks.length === 0 ? "pass" : "fail",
    checks,
    errors: failedChecks.map((check) => ({
      code: "PATTERN_VALIDATION_FAILED",
      check,
      message: `Human pattern validation failed: ${check}`
    }))
  };
}

export function buildHumanPattern({ stitchReport, sourcePattern, dimensionsReport = null }) {
  if (stitchReport?.status !== "pass" || !Array.isArray(stitchReport.rounds)) {
    throw new Error("cannot export human pattern without a passing stitch report");
  }
  const sourceCounts = stitchReport.rounds.map(({ stitchCount }) => stitchCount);
  if (sourceCounts.some((count) => !Number.isInteger(count) || count <= 0)) {
    throw new Error("cannot export human pattern with non-positive or non-integer round counts");
  }
  const normalizedCounts = [...sourceCounts];
  const warnings = [];
  if (normalizedCounts[0] === 1 && sourceHasChainFoundation(sourcePattern)) {
    normalizedCounts.shift();
    warnings.push(warning(
      "SOURCE_FOUNDATION_REMOVED",
      "The CrochetPARADE chain foundation was replaced with a standard magic ring."
    ));
  }
  if (normalizedCounts.length === 0) {
    throw new Error("cannot export human pattern without at least one crochet round");
  }

  if (normalizedCounts.length > 1 && normalizedCounts[1] > normalizedCounts[0] * 2) {
    const adjusted = Math.ceil(normalizedCounts[1] / 2);
    warnings.push(warning(
      "INITIAL_ROUND_ADJUSTED",
      "The first round count was raised to avoid a non-standard multi-increase.",
      { sourceCount: normalizedCounts[0], normalizedCount: adjusted }
    ));
    normalizedCounts[0] = adjusted;
  }

  for (let index = 1; index < normalizedCounts.length; index += 1) {
    const previous = normalizedCounts[index - 1];
    const current = normalizedCounts[index];
    const canIncrease = current <= previous * 2;
    const canDecrease = current >= Math.ceil(previous / 2);
    if (canIncrease && canDecrease) continue;
    const isFinalTransition = index === normalizedCounts.length - 1;
    if (isFinalTransition && current < Math.ceil(previous / 2)
      && previous <= MAX_SEWN_CLOSURE_STITCHES) {
      normalizedCounts.splice(index);
      warnings.push(warning(
        "FINAL_EXTREME_DECREASE_REPLACED",
        "The final extreme decrease was replaced with a sewn front-loop closure.",
        { remainingStitches: previous, omittedSourceCount: current }
      ));
      break;
    }
    throw new Error(
      `cannot normalize round ${index + 1} from ${previous} to ${current} stitches using sc, inc and dec`
    );
  }

  const finalCount = normalizedCounts.at(-1);
  if (finalCount > MAX_SEWN_CLOSURE_STITCHES) {
    throw new Error(
      `cannot safely close ${finalCount} remaining stitches; maximum sewn closure is ${MAX_SEWN_CLOSURE_STITCHES}`
    );
  }

  const rounds = normalizedCounts.map((endCount, index) => {
    if (index === 0) {
      const tokens = [{ type: "mr", stitch: "sc", count: endCount, consumes: 0, produces: endCount }];
      return {
        round: 1,
        sourceRound: sourceCounts[0] === 1 && sourceHasChainFoundation(sourcePattern) ? 1 : 0,
        startCount: 0,
        endCount,
        tokens,
        instructionZh: `MR，${endCount} sc`
      };
    }
    const startCount = normalizedCounts[index - 1];
    const tokens = transitionTokens(startCount, endCount);
    return {
      round: index + 1,
      sourceRound: index + (sourceCounts[0] === 1 ? 1 : 0),
      startCount,
      endCount,
      tokens,
      instructionZh: roundInstruction(tokens)
    };
  });

  warnings.push(warning(
    "SPATIAL_DISTRIBUTION_NORMALIZED",
    "Increase and decrease positions were redistributed evenly from the validated count profile."
  ));
  const pattern = {
    schemaVersion: "1.0.0",
    status: "ready-for-physical-trial",
    terminology: "US",
    technique: "continuous-spiral",
    source: {
      format: "CrochetPARADE",
      patternSha256: createHash("sha256").update(String(sourcePattern ?? "")).digest("hex"),
      countProfile: sourceCounts
    },
    normalized: { countProfile: normalizedCounts },
    dimensions: dimensionsReport ? {
      targetLongestMm: dimensionsReport.target?.longestMm ?? null,
      stitchesPer10cm: dimensionsReport.gauge?.stitchesPer10cm ?? null,
      roundsPer10cm: dimensionsReport.gauge?.roundsPer10cm ?? null
    } : null,
    glossary: {
      MR: "magic ring / 魔术环",
      sc: "single crochet / 短针",
      inc: "2 single crochet in one stitch / 加针",
      dec: "invisible decrease over 2 stitches / 隐形减针",
      FO: "fasten off / 断线收尾"
    },
    rounds,
    finish: {
      method: "fasten-off-and-sew-front-loops",
      remainingStitches: finalCount,
      tailLengthCm: 15,
      instructionZh: `剪线并保留约 15 cm 线尾，依次穿过剩余 ${finalCount} 针的前半针，拉紧闭合并藏线。`
    },
    warnings
  };
  const validation = validatePattern(pattern);
  if (validation.status !== "pass") {
    throw new Error(validation.errors.map(({ message }) => message).join("; "));
  }
  return { pattern, validation };
}

export function renderChinesePattern(pattern) {
  const size = pattern.dimensions?.targetLongestMm;
  const title = size ? `${size} mm 小球试钩图纸` : "钩织试钩图纸";
  const lines = [
    `# ${title}`,
    "",
    `状态：${pattern.status}；针法术语：${pattern.terminology}；钩法：连续螺旋钩。`,
    "",
    "## 针法",
    "",
    "- `MR`：魔术环",
    "- `sc`：短针",
    "- `inc`：在同一针目钩 2 个短针",
    "- `dec`：隐形减针，合并接下来 2 个针目",
    "- `FO`：断线收尾",
    "",
    "## 逐圈图纸",
    "",
    "| 圈 | 指令 | 圈末针数 |",
    "|---:|---|---:|",
    ...pattern.rounds.map((round) => (
      `| R${round.round} | ${round.instructionZh} | ${round.endCount} |`
    )),
    "",
    "## 收口",
    "",
    pattern.finish.instructionZh,
    ""
  ];
  return lines.join("\n");
}
