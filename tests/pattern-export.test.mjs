import assert from "node:assert/strict";
import test from "node:test";

import { buildHumanPattern, renderChinesePattern } from "../src/pattern-export.mjs";

const SPHERE_COUNTS = [1, 5, 11, 17, 21, 25, 28, 30, 31, 31, 30, 27, 24, 19, 14, 8, 2];

test("normalizes a CrochetPARADE count profile into an executable SC pattern", () => {
  const stitchReport = {
    status: "pass",
    rounds: SPHERE_COUNTS.map((stitchCount, round) => ({ round, stitchCount }))
  };

  const { pattern, validation } = buildHumanPattern({
    stitchReport,
    sourcePattern: "ch\nch,sc4inc\n",
    dimensionsReport: {
      target: { longestMm: 50 },
      gauge: { stitchesPer10cm: 20, roundsPer10cm: 22 }
    }
  });

  assert.equal(pattern.schemaVersion, "1.0.0");
  assert.equal(pattern.status, "ready-for-physical-trial");
  assert.deepEqual(pattern.rounds.map((round) => round.endCount), [
    6, 11, 17, 21, 25, 28, 30, 31, 31, 30, 27, 24, 19, 14, 8
  ]);
  assert.deepEqual(pattern.rounds[0].tokens, [
    { type: "mr", stitch: "sc", count: 6, consumes: 0, produces: 6 }
  ]);
  assert.equal(pattern.finish.remainingStitches, 8);
  assert.equal(pattern.finish.method, "fasten-off-and-sew-front-loops");
  assert.equal(validation.status, "pass");
  assert.deepEqual(Object.values(validation.checks), [
    "pass", "pass", "pass", "pass", "pass", "pass", "pass"
  ]);
  assert.deepEqual(pattern.warnings.map(({ code }) => code), [
    "SOURCE_FOUNDATION_REMOVED",
    "INITIAL_ROUND_ADJUSTED",
    "FINAL_EXTREME_DECREASE_REPLACED",
    "SPATIAL_DISTRIBUTION_NORMALIZED"
  ]);

  for (const round of pattern.rounds.slice(1)) {
    assert.equal(round.tokens.reduce((sum, token) => sum + token.consumes, 0), round.startCount);
    assert.equal(round.tokens.reduce((sum, token) => sum + token.produces, 0), round.endCount);
    assert.ok(round.tokens.every((token) => ["sc", "inc", "dec"].includes(token.type)));
  }

  const markdown = renderChinesePattern(pattern);
  assert.match(markdown, /^# 50 mm 小球试钩图纸/m);
  assert.match(markdown, /R1 \| MR，6 sc \| 6/);
  assert.match(markdown, /剪线并保留约 15 cm 线尾/);
});

test("fails closed when a non-final round cannot be expressed with sc, inc and dec", () => {
  assert.throws(
    () => buildHumanPattern({
      stitchReport: {
        status: "pass",
        rounds: [1, 12, 3, 12].map((stitchCount, round) => ({ round, stitchCount }))
      },
      sourcePattern: "ch\na\nb\nc\n"
    }),
    /cannot normalize round 2 from 12 to 3 stitches/i
  );
});
