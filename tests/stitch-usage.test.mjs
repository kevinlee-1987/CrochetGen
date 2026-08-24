// D-02：针法计数汇总。
// PRD 13.1 与计划第 6.1 节定死了唯一来源：通过校验的 Pattern JSON 的 rounds[].tokens[]。
// 这一层的职责就是把那份产物变成一张计数表，不做任何用量换算。

import assert from "node:assert/strict";
import test from "node:test";

import { StitchUsageError, summariseStitches } from "../src/stitch-usage.mjs";

function pattern(overrides = {}) {
  return {
    schemaVersion: "1.0.0",
    status: "ready-for-physical-trial",
    rounds: [
      {
        round: 1,
        startCount: 0,
        endCount: 6,
        tokens: [{ type: "mr", stitch: "sc", count: 6, consumes: 0, produces: 6 }]
      },
      {
        round: 2,
        startCount: 6,
        endCount: 12,
        tokens: [{ type: "inc", stitch: "sc", count: 6, consumes: 6, produces: 12 }]
      },
      {
        round: 3,
        startCount: 12,
        endCount: 12,
        tokens: [{ type: "sc", stitch: "sc", count: 12, consumes: 12, produces: 12 }]
      },
      {
        round: 4,
        startCount: 12,
        endCount: 6,
        tokens: [{ type: "dec", stitch: "sc", count: 6, consumes: 12, produces: 6 }]
      }
    ],
    finish: { method: "fasten-off-and-sew-front-loops", remainingStitches: 6, tailLengthCm: 15 },
    ...overrides
  };
}

function expectRejection(run, code) {
  let error = null;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof StitchUsageError, `期望 ${code}，但没有抛出 StitchUsageError`);
  assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}：${error.message}`);
  return error;
}

test("按针法类型汇总每种 token 的数量", () => {
  const usage = summariseStitches(pattern());
  assert.deepEqual(usage.counts, { mr: 6, sc: 12, inc: 6, dec: 6 });
});

test("同一类型跨圈累加", () => {
  const usage = summariseStitches(pattern({
    rounds: [
      { round: 1, startCount: 0, endCount: 6, tokens: [{ type: "mr", stitch: "sc", count: 6, consumes: 0, produces: 6 }] },
      { round: 2, startCount: 6, endCount: 6, tokens: [{ type: "sc", stitch: "sc", count: 6, consumes: 6, produces: 6 }] },
      { round: 3, startCount: 6, endCount: 6, tokens: [{ type: "sc", stitch: "sc", count: 6, consumes: 6, produces: 6 }] }
    ]
  }));
  assert.equal(usage.counts.sc, 12);
});

test("一圈里的多个 token 分别计入各自的类型", () => {
  const usage = summariseStitches(pattern({
    rounds: [{
      round: 1,
      startCount: 6,
      endCount: 9,
      tokens: [
        { type: "sc", stitch: "sc", count: 3, consumes: 3, produces: 3 },
        { type: "inc", stitch: "sc", count: 3, consumes: 3, produces: 6 }
      ]
    }]
  }));
  assert.deepEqual(usage.counts, { mr: 0, sc: 3, inc: 3, dec: 0 });
});

test("收尾单独计一项，它要用的线和针法不是一回事", () => {
  const usage = summariseStitches(pattern());
  // FO 不在 rounds 里，但它确实消耗线：留线尾、穿前半针、藏线。
  assert.equal(usage.finish.remainingStitches, 6);
  assert.equal(usage.finish.tailLengthCm, 15);
});

test("总针数只数真正钩出来的针，收尾不算", () => {
  const usage = summariseStitches(pattern());
  assert.equal(usage.totalStitches, 6 + 12 + 6 + 6);
  assert.equal(usage.roundCount, 4);
});

test("汇总结果是确定性的：同一份图解永远得到同一张计数表", () => {
  assert.deepEqual(summariseStitches(pattern()), summariseStitches(pattern()));
});

test("认不出的针法类型直接拒绝，不静默丢掉", () => {
  // 悄悄跳过一个不认识的 token，会得到一份少算了线量、却看起来很正常的 BOM。
  const error = expectRejection(() => summariseStitches(pattern({
    rounds: [{
      round: 1,
      startCount: 0,
      endCount: 6,
      tokens: [{ type: "hdc", stitch: "hdc", count: 6, consumes: 0, produces: 6 }]
    }]
  })), "UNSUPPORTED_STITCH");
  assert.match(error.message, /hdc/, "要指名是哪个针法");
});

test("没有通过校验的图解一律不接", () => {
  expectRejection(
    () => summariseStitches(pattern({ status: "failed" })),
    "PATTERN_NOT_VALIDATED"
  );
  expectRejection(
    () => summariseStitches(pattern({ status: undefined })),
    "PATTERN_NOT_VALIDATED"
  );
});

test("结构不完整的图解给出明确错误，不返回一张空表", () => {
  for (const [patch, code] of [
    [{ rounds: [] }, "EMPTY_PATTERN"],
    [{ rounds: null }, "EMPTY_PATTERN"],
    [{ rounds: [{ round: 1, startCount: 0, endCount: 6, tokens: [] }] }, "EMPTY_ROUND"]
  ]) {
    expectRejection(() => summariseStitches(pattern(patch)), code);
  }
  expectRejection(() => summariseStitches(null), "INVALID_PATTERN");
});

test("token 数量必须是正整数，负数或小数一律拒绝", () => {
  for (const count of [0, -3, 1.5, "6", null]) {
    expectRejection(() => summariseStitches(pattern({
      rounds: [{
        round: 1,
        startCount: 0,
        endCount: 6,
        tokens: [{ type: "sc", stitch: "sc", count, consumes: 0, produces: 6 }]
      }]
    })), "INVALID_STITCH_COUNT");
  }
});

test("重复部件按数量倍乘，且不改动原始计数", () => {
  const single = summariseStitches(pattern());
  const doubled = summariseStitches(pattern(), { quantity: 2 });
  assert.equal(doubled.counts.sc, single.counts.sc * 2);
  assert.equal(doubled.totalStitches, single.totalStitches * 2);
  assert.equal(doubled.quantity, 2);
  assert.equal(single.counts.sc, 12, "原始计数不被倍乘污染");
});

test("数量必须是正整数", () => {
  for (const quantity of [0, -1, 1.5, "2"]) {
    expectRejection(() => summariseStitches(pattern(), { quantity }), "INVALID_QUANTITY");
  }
});
