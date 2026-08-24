// E-01：TrialWeighing 数据契约。
//
// 这一层守的是 ADR-006 的三条，每一条都对应一种「看起来正常但其实错了」的数字：
// 1. 口径由记录者显式声明——两种口径的样本混进同一次汇总，产出的系数
//    不属于其中任何一种口径。
// 2. 消耗克数由人填、系统只校验对得上——自动相减会让一次抄错的剩余重量
//    变成一个看起来完全正常的消耗量，而且再没有东西能发现它。
// 3. 保存不等于采信——只有 accepted 能进汇总，这条锁在契约层而不是汇总那一端。

import assert from "node:assert/strict";
import test from "node:test";

import {
  TRIAL_OUTCOMES,
  TRIAL_WEIGHING_STATUSES,
  validateTrialWeighing
} from "../src/trial-weighing.mjs";

const PROFILE_ID = "33333333-3333-4333-8333-333333333333";

const LOCKED_INPUTS = {
  bomRevision: 3,
  partPlanRevision: 6,
  paletteRevision: 4,
  patterns: [
    { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }
  ],
  materialProfiles: [{ id: PROFILE_ID, revision: 2 }]
};

const color = (overrides = {}) => ({
  paletteId: "orange",
  materialProfileId: PROFILE_ID,
  startGrams: 100,
  remainingGrams: 42.6,
  consumedGrams: 57.4,
  consumedMetres: null,
  includesSeaming: true,
  reworkGrams: 0,
  ...overrides
});

const weighing = (overrides = {}) => ({
  schemaVersion: "1.0.0",
  id: "22222222-2222-4222-8222-222222222222",
  projectId: "11111111-1111-4111-8111-111111111111",
  revision: 1,
  lockedInputs: LOCKED_INPUTS,
  testerName: "王老师",
  weighedAt: "2026-08-24T10:00:00.000Z",
  scale: { precisionGrams: 0.1, model: "某电子秤" },
  colors: [color()],
  stuffing: { consumedGrams: 31.2, stuffingLevel: "standard" },
  outcome: "completed",
  status: "pending-review",
  notes: "",
  createdAt: "2026-08-24T10:00:00.000Z",
  ...overrides
});

function expectError(value, path, code) {
  const result = validateTrialWeighing(value);
  assert.equal(result.ok, false, "本该判为不合法");
  const matched = result.errors.find((error) => error.path === path && error.code === code);
  assert.ok(matched, `期望 ${path} 上的 ${code}，实际：${JSON.stringify(result.errors)}`);
  return matched;
}

test("一条完整记录通过校验，且原样返回", () => {
  const result = validateTrialWeighing(weighing());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.value, weighing());
});

test("未知字段一律拒绝，不静默丢弃", () => {
  expectError(weighing({ humidity: 60 }), "humidity", "UNKNOWN_FIELD");
  expectError(weighing({ colors: [color({ brand: "某牌" })] }), "colors[0].brand", "UNKNOWN_FIELD");
  expectError(weighing({ scale: { precisionGrams: 0.1, model: "秤", serial: "x" } }), "scale.serial", "UNKNOWN_FIELD");
});

// ---- ADR-006 第 2 条：消耗克数由人填，系统只校验 ----

test("起止重量与消耗量对不上时拒绝，并说明差了多少克", () => {
  // 剩余重量抄错了一位：42.6 抄成 24.6。自动相减会把它变成一个正常的消耗量。
  const error = expectError(
    weighing({ colors: [color({ remainingGrams: 24.6 })] }),
    "colors[0].consumedGrams",
    "WEIGHT_MISMATCH"
  );
  assert.match(error.message, /18/, "要说清楚差了多少克，而不只是「对不上」");
});

test("差额在两倍称精度以内时接受——起止各带一次误差", () => {
  // 0.1 克精度，容差 0.2 克。
  assert.equal(validateTrialWeighing(weighing({
    colors: [color({ consumedGrams: 57.2 })]
  })).ok, true, "差 0.2 克应当接受");
  expectError(
    weighing({ colors: [color({ consumedGrams: 57.1 })] }),
    "colors[0].consumedGrams",
    "WEIGHT_MISMATCH"
  );
});

test("称的精度必填——没有精度就无从判断差 0.3 克是误差还是事实", () => {
  expectError(weighing({ scale: { model: "某电子秤" } }), "scale.precisionGrams", "INVALID_PRECISION");
  expectError(weighing({ scale: null }), "scale", "INVALID_SCALE");
  expectError(
    weighing({ scale: { precisionGrams: 0, model: "秤" } }),
    "scale.precisionGrams",
    "INVALID_PRECISION"
  );
});

test("精度更粗时同一份记录仍然通过——容差跟着精度走，不是写死的", () => {
  const coarse = weighing({
    scale: { precisionGrams: 1, model: "厨房秤" },
    colors: [color({ consumedGrams: 56 })]
  });
  assert.equal(validateTrialWeighing(coarse).ok, true, "1 克精度下差 1.4 克在容差内");
});

test("消耗量不能是负数，剩余也不能比开始还多", () => {
  expectError(
    weighing({ colors: [color({ consumedGrams: -1 })] }),
    "colors[0].consumedGrams",
    "INVALID_GRAMS"
  );
  expectError(
    weighing({ colors: [color({ startGrams: 40, remainingGrams: 60, consumedGrams: -20 })] }),
    "colors[0].remainingGrams",
    "REMAINING_EXCEEDS_START"
  );
});

// ---- ADR-006 第 1 条：口径显式声明 ----

test("缝合口径必须显式声明，没有默认值", () => {
  const { includesSeaming, ...withoutFlag } = color();
  expectError(
    weighing({ colors: [withoutFlag] }),
    "colors[0].includesSeaming",
    "MISSING_SEAMING_SCOPE"
  );
  // 给它默认 false 等于替记录者声明了一件他没说过的事。
  expectError(
    weighing({ colors: [color({ includesSeaming: null })] }),
    "colors[0].includesSeaming",
    "MISSING_SEAMING_SCOPE"
  );
});

test("返工克数必须显式给出，且独立于消耗量", () => {
  const { reworkGrams, ...withoutRework } = color();
  expectError(weighing({ colors: [withoutRework] }), "colors[0].reworkGrams", "MISSING_REWORK_GRAMS");

  // 有返工时消耗量的一致性校验不受影响：返工的线是额外用掉的，
  // 把它算进耗线系数等于把「这次钩错了」变成「这个针法就是费线」。
  assert.equal(validateTrialWeighing(weighing({
    colors: [color({ reworkGrams: 4.2 })]
  })).ok, true, "返工不参与起止差额的校验");
});

test("返工克数不能是负数", () => {
  expectError(weighing({ colors: [color({ reworkGrams: -1 })] }), "colors[0].reworkGrams", "INVALID_GRAMS");
});

// ---- ADR-006 第 4 条：保存不等于采信 ----

test("状态只有三种，且默认那一档是待复核", () => {
  assert.deepEqual(TRIAL_WEIGHING_STATUSES, ["pending-review", "accepted", "rejected"]);
  for (const status of TRIAL_WEIGHING_STATUSES) {
    assert.equal(validateTrialWeighing(weighing({ status })).ok, true, status);
  }
  expectError(weighing({ status: "approved" }), "status", "INVALID_STATUS");
});

test("结果只有完成与受阻两种", () => {
  assert.deepEqual(TRIAL_OUTCOMES, ["completed", "blocked"]);
  expectError(weighing({ outcome: "partial" }), "outcome", "INVALID_OUTCOME");
});

test("受阻的试钩也能保存——它照样是一次真实发生过的称重", () => {
  const blocked = weighing({
    outcome: "blocked",
    stuffing: null,
    notes: "钩到第 12 圈发现收口不上，停下了。"
  });
  assert.equal(validateTrialWeighing(blocked).ok, true, JSON.stringify(validateTrialWeighing(blocked).errors));
});

// ---- 结构与绑定 ----

test("锁定输入记全每一样依据，少一项这次称重就没法复核", () => {
  for (const field of ["bomRevision", "partPlanRevision", "paletteRevision"]) {
    expectError(
      weighing({ lockedInputs: { ...LOCKED_INPUTS, [field]: 0 } }),
      `lockedInputs.${field}`,
      "INVALID_REVISION"
    );
  }
  expectError(
    weighing({ lockedInputs: { ...LOCKED_INPUTS, patterns: [] } }),
    "lockedInputs.patterns",
    "MISSING_LOCKED_PATTERNS"
  );
  expectError(
    weighing({
      lockedInputs: {
        ...LOCKED_INPUTS,
        patterns: [{ ...LOCKED_INPUTS.patterns[0], patternSha256: "短" }]
      }
    }),
    "lockedInputs.patterns[0].patternSha256",
    "INVALID_HASH"
  );
});

test("称的是哪团线必须指明——材料档案 id 不能为空", () => {
  expectError(
    weighing({ colors: [color({ materialProfileId: null })] }),
    "colors[0].materialProfileId",
    "INVALID_UUID"
  );
});

test("同一个设计色不能记两次", () => {
  expectError(
    weighing({ colors: [color(), color()] }),
    "colors[1].paletteId",
    "DUPLICATE_COLOR"
  );
});

test("一条颜色记录都没有时不是一次有效称重", () => {
  expectError(weighing({ colors: [] }), "colors", "EMPTY_COLORS");
});

test("测试者必填——这次称重是谁做的是可追溯性的一部分", () => {
  expectError(weighing({ testerName: "" }), "testerName", "INVALID_TESTER");
  expectError(weighing({ testerName: null }), "testerName", "INVALID_TESTER");
});

test("实际米数可以没有，但填了就必须是正数", () => {
  assert.equal(validateTrialWeighing(weighing({
    colors: [color({ consumedMetres: null })]
  })).ok, true);
  assert.equal(validateTrialWeighing(weighing({
    colors: [color({ consumedMetres: 114.8 })]
  })).ok, true);
  expectError(
    weighing({ colors: [color({ consumedMetres: 0 })] }),
    "colors[0].consumedMetres",
    "INVALID_METRES"
  );
});

test("填充记录可以没有，有就必须带填充程度", () => {
  assert.equal(validateTrialWeighing(weighing({ stuffing: null })).ok, true);
  expectError(
    weighing({ stuffing: { consumedGrams: 31.2 } }),
    "stuffing.stuffingLevel",
    "INVALID_STUFFING_LEVEL"
  );
  expectError(
    weighing({ stuffing: { consumedGrams: -1, stuffingLevel: "standard" } }),
    "stuffing.consumedGrams",
    "INVALID_GRAMS"
  );
});

test("修订号、时间戳与 id 按既有规矩校验", () => {
  expectError(weighing({ revision: 0 }), "revision", "INVALID_REVISION");
  expectError(weighing({ schemaVersion: "2.0.0" }), "schemaVersion", "INVALID_SCHEMA_VERSION");
  expectError(weighing({ weighedAt: "2026-08-24" }), "weighedAt", "INVALID_TIMESTAMP");
  expectError(weighing({ createdAt: "" }), "createdAt", "INVALID_TIMESTAMP");
  expectError(weighing({ id: "not-a-uuid" }), "id", "INVALID_UUID");
});

// ---- ADR-006 第 5 条：不做「这个数看起来不对」的判断 ----

test("离谱但内部自洽的数字照样收下——容许误差还没有来源", () => {
  // 100 克的线钩掉 99.9 克做一只小狐狸，很可能是哪里记错了。
  // 但「多少算离谱」是领域顾问还没给出的规范，现在替他定一个阈值，
  // 那个数字半年后会被当成既成事实。如实记录，标为待复核。
  const extreme = weighing({
    colors: [color({ startGrams: 100, remainingGrams: 0.1, consumedGrams: 99.9 })]
  });
  const result = validateTrialWeighing(extreme);
  assert.equal(result.ok, true, "契约层不做合理性判断");
  assert.equal(result.value.status, "pending-review");
});

test("契约里没有任何误差阈值常量", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/trial-weighing.mjs", import.meta.url), "utf8");
  const code = source.split("\n").map((line) => line.replace(/\/\/.*$/, "")).join("\n");
  // 容差只能由称的精度推出来，不能是写死的数。
  assert.ok(
    !/(tolerance|threshold|maxError|errorPercent)\s*[:=]\s*\d/i.test(code),
    "阈值必须来自数据，不能写在代码里"
  );
});
