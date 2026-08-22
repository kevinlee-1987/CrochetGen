import assert from "node:assert/strict";
import test from "node:test";

import { buildAxisLine } from "../web/preview.js";

test("preview axis line starts at the selected seed end and finishes at the opposite end", () => {
  const bounds = {
    minimum: [0, -4, -8],
    maximum: [10, 16, 22],
    center: [5, 6, 7],
    extent: [10, 20, 30]
  };
  assert.deepEqual(
    [...buildAxisLine(bounds, [-1, 0, 0])],
    [0, 6, 7, 10, 6, 7]
  );
  assert.deepEqual(
    [...buildAxisLine(bounds, [0, 1, 0])],
    [5, 16, 7, 5, -4, 7]
  );
});
