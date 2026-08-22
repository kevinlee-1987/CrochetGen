import assert from "node:assert/strict";
import test from "node:test";

import { estimateRegeneratedPattern, formatDirection } from "../web/parameters.js";

test("parameter changes produce a scale-aware stitch and round estimate", () => {
  assert.deepEqual(estimateRegeneratedPattern({
    baselineParameters: { targetLongestMm: 50, stitchesPer10cm: 20, roundsPer10cm: 22 },
    baselineRoundCount: 10,
    baselineMaximumStitches: 30,
    nextParameters: { targetLongestMm: 75, stitchesPer10cm: 24, roundsPer10cm: 25 }
  }), {
    roundCount: 17,
    maximumStitches: 54
  });
});

test("direction label makes the selected start and finish ends explicit", () => {
  assert.equal(formatDirection("x", "negative"), "起针 −X → 收口 +X");
  assert.equal(formatDirection("z", "positive"), "起针 +Z → 收口 −Z");
});
