// 针法计数汇总（D-02）：把一份通过校验的 Pattern JSON 变成一张计数表。
//
// PRD 13.1 定死了唯一来源——线材针数只能来自通过校验的 Pattern JSON，
// 不能由 AI 对话直接提供。所以这一层刻意只做一件事：数针。
// 任何换算、系数、余量都不在这里，那是 D-05 拿着系数表去做的事。
//
// 这里最要紧的纪律是「不认识就报错」：悄悄跳过一个不认识的 token，
// 会得到一份少算了线量、却看起来完全正常的 BOM——用户照着它买线，会买少。

// 与 pattern-export.mjs 的可执行词汇表一致。多出来的类型说明图解引擎变了，
// 那时耗线系数也必须跟着变，不能靠这里默默兼容过去。
export const SUPPORTED_STITCH_TYPES = ["mr", "sc", "inc", "dec"];

export class StitchUsageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StitchUsageError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new StitchUsageError(code, message);
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 汇总一份图解的针法计数。
 *
 * `quantity` 是这个部件在项目里的数量，重复部件按倍乘累计（PRD 13.2）。
 * 返回的计数表包含全部受支持的针法键，没出现过的是 0 而不是缺席——
 * 下游据此判断「这个针法一针都没有」，而不是「这个键忘了写」。
 */
export function summariseStitches(pattern, { quantity = 1 } = {}) {
  if (!Number.isInteger(quantity) || quantity < 1) {
    fail("INVALID_QUANTITY", "部件数量必须是不小于 1 的整数。");
  }
  if (!isPlainObject(pattern)) {
    fail("INVALID_PATTERN", "图解必须是结构化对象。");
  }
  // 只接通过校验的图解。一份没通过校验的图解，针数本身就不可信。
  if (pattern.status !== "ready-for-physical-trial") {
    fail(
      "PATTERN_NOT_VALIDATED",
      "只有通过校验的图解才能用来计算用量；当前图解状态不是「可开始实物试钩」。"
    );
  }
  if (!Array.isArray(pattern.rounds) || pattern.rounds.length === 0) {
    fail("EMPTY_PATTERN", "图解里没有任何圈数。");
  }

  const counts = Object.fromEntries(SUPPORTED_STITCH_TYPES.map((type) => [type, 0]));
  let totalStitches = 0;

  pattern.rounds.forEach((round, index) => {
    if (!isPlainObject(round) || !Array.isArray(round.tokens) || round.tokens.length === 0) {
      fail("EMPTY_ROUND", `第 ${index + 1} 圈没有任何针法。`);
    }
    for (const token of round.tokens) {
      if (!isPlainObject(token) || !SUPPORTED_STITCH_TYPES.includes(token.type)) {
        fail(
          "UNSUPPORTED_STITCH",
          `第 ${index + 1} 圈出现了不支持的针法「${token?.type ?? "未知"}」，无法计算它的用量。`
        );
      }
      if (!Number.isInteger(token.count) || token.count < 1) {
        fail("INVALID_STITCH_COUNT", `第 ${index + 1} 圈的针数必须是正整数。`);
      }
      counts[token.type] += token.count;
      totalStitches += token.count;
    }
  });

  return {
    // 计数在倍乘之前是这个部件本身的针数；倍乘之后才是项目要钩的总量。
    counts: Object.fromEntries(
      SUPPORTED_STITCH_TYPES.map((type) => [type, counts[type] * quantity])
    ),
    totalStitches: totalStitches * quantity,
    roundCount: pattern.rounds.length,
    quantity,
    // 收尾单独列出来：它消耗的线（留尾、穿前半针、藏线）与针法用量是两码事，
    // 系数表里也是分开的两项。
    finish: {
      method: pattern.finish?.method ?? null,
      remainingStitches: pattern.finish?.remainingStitches ?? null,
      tailLengthCm: pattern.finish?.tailLengthCm ?? null
    }
  };
}
