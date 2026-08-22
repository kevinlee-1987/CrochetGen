import { readFile } from "node:fs/promises";

const NODE_PATTERN = /^"(\d+),(\d+)\|(\d+)"$/;
const EDGE_PATTERN = /^"(\d+),(\d+)\|(\d+)" -- "(\d+),(\d+)\|(\d+)"(?:\s+.*)?$/;

function nodeFromMatch(match, offset = 0) {
  return {
    round: Number(match[1 + offset]),
    index: Number(match[2 + offset]),
    id: Number(match[3 + offset])
  };
}

function nodeKey(node) {
  return `${node.round},${node.index}|${node.id}`;
}

export async function buildStitchReport(dotPath, instructionsPath) {
  const [text, instructionsText] = await Promise.all([
    readFile(dotPath, "utf8"),
    readFile(instructionsPath, "utf8")
  ]);
  const nodes = new Map();
  const crossRoundEdges = [];
  let skippedRoundEdges = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const nodeMatch = line.match(NODE_PATTERN);
    if (nodeMatch) {
      const node = nodeFromMatch(nodeMatch);
      nodes.set(nodeKey(node), node);
      continue;
    }
    const edgeMatch = line.match(EDGE_PATTERN);
    if (!edgeMatch) continue;
    const left = nodeFromMatch(edgeMatch);
    const right = nodeFromMatch(edgeMatch, 3);
    const distance = Math.abs(left.round - right.round);
    if (distance === 1) {
      crossRoundEdges.push(left.round < right.round
        ? { previous: left, current: right }
        : { previous: right, current: left });
    } else if (distance > 1) {
      skippedRoundEdges += 1;
    }
  }

  if (nodes.size === 0) {
    throw new Error("stitch conservation failed: validator DOT contains no stitch nodes");
  }
  const grouped = Map.groupBy([...nodes.values()], (node) => node.round);
  const roundNumbers = [...grouped.keys()].sort((left, right) => left - right);
  const instructionLines = instructionsText.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("COLOR:") && !line.startsWith("DEF:"));
  if (instructionLines.length !== roundNumbers.length) {
    throw new Error(`stitch conservation failed: found ${instructionLines.length} instruction rounds but ${roundNumbers.length} DOT rounds`);
  }
  const skippedByRound = new Map(roundNumbers.map((round, index) => {
    const skipped = instructionLines[index].split(",").reduce((total, token) => {
      const match = token.trim().match(/^(\d*)sk$/i);
      if (!match) return total;
      return total + (match[1] ? Number(match[1]) : 1);
    }, 0);
    return [round, skipped];
  }));
  const rounds = roundNumbers.map((round) => ({
    round,
    stitchCount: grouped.get(round).length
  }));
  const transitions = [];
  let consecutiveRounds = true;
  let fullCoverage = skippedRoundEdges === 0;

  for (let index = 1; index < roundNumbers.length; index += 1) {
    const fromRound = roundNumbers[index - 1];
    const toRound = roundNumbers[index];
    if (toRound !== fromRound + 1) consecutiveRounds = false;
    const attachments = crossRoundEdges.filter((edge) => (
      edge.previous.round === fromRound && edge.current.round === toRound
    ));
    const previousCovered = new Set(attachments.map((edge) => nodeKey(edge.previous))).size;
    const currentCovered = new Set(attachments.map((edge) => nodeKey(edge.current))).size;
    const previousStitches = grouped.get(fromRound).length;
    const currentStitches = grouped.get(toRound).length;
    const skippedPrevious = skippedByRound.get(toRound) ?? 0;
    const status = previousCovered + skippedPrevious === previousStitches
      && currentCovered === currentStitches
      && attachments.length > 0
      ? "pass"
      : "fail";
    if (status === "fail") fullCoverage = false;
    transitions.push({
      fromRound,
      toRound,
      previousStitches,
      currentStitches,
      attachmentCount: attachments.length,
      previousCovered,
      skippedPrevious,
      currentCovered,
      status
    });
  }

  const status = consecutiveRounds && fullCoverage ? "pass" : "fail";
  const report = {
    schemaVersion: "0.1.0",
    status,
    roundCount: rounds.length,
    rounds,
    transitions,
    checks: {
      consecutiveRounds: consecutiveRounds ? "pass" : "fail",
      noSkippedRoundAttachments: skippedRoundEdges === 0 ? "pass" : "fail",
      completePreviousConsumptionAndChildCoverage: fullCoverage ? "pass" : "fail"
    }
  };
  if (status !== "pass") {
    const failed = transitions.find((transition) => transition.status === "fail");
    const detail = failed
      ? `round ${failed.fromRound} -> ${failed.toRound} covers ${failed.previousCovered} parents + ${failed.skippedPrevious} skips / ${failed.previousStitches} previous and ${failed.currentCovered}/${failed.currentStitches} current stitches`
      : "round numbering or cross-round attachments are invalid";
    throw new Error(`stitch conservation failed: ${detail}`);
  }
  return report;
}
