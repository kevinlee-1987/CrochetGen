// F-09：AI 建议轮廓的 provider 契约。
//
// 这一层守的和创意那一层是同一条：**模型返回的东西一律不可信**。
// 轮廓比创意规格更要紧一点——它直接决定要钩多大的东西，
// 而一条编出来的轮廓和一条真实的轮廓在数据里看起来一模一样。
//
// 所以这里有三条不能松：
//
// 1. 模型给的每一条轮廓都要过 PartShape 契约，和人手填的走同一道校验；
// 2. **来源由适配器盖章，不采信模型自报的**——模型自报 `user-confirmed`
//    就绕过了确认门，而它没有资格陈述「这份数据怎么来的」这个事实；
// 3. 给不出来时说不知道，不默认塞一个球。

import assert from "node:assert/strict";
import test from "node:test";

import {
  createFakeShapeProvider,
  requestShapeSuggestion,
  validateShapeProviderRequest,
  validateShapeProviderResult,
  ShapeProviderError
} from "../src/shape-provider.mjs";

const PROJECT_ID = "3f6b1a2c-8d4e-4f1a-9b2c-5e7d8a9f0c11";

const REQUEST = {
  project: { id: PROJECT_ID },
  design: { name: "坐姿小狐狸", promptSummary: "大头短肢的小狐狸" },
  parts: [
    { partId: "head", name: "头部", mainAxis: "z", targetDimensionsMm: { x: 92, y: 86, z: 92 } },
    { partId: "body", name: "身体", mainAxis: "z", targetDimensionsMm: { x: 80, y: 70, z: 110 } }
  ],
  locale: "zh-CN",
  requestId: "req-1"
};

const headShape = (overrides = {}) => ({
  partId: "head",
  mainAxis: "z",
  lengthMm: 92,
  crossSection: { x: 1, y: 0.9348 },
  profile: [
    { t: 0, radiusMm: 0 },
    { t: 0.25, radiusMm: 32.527 },
    { t: 0.5, radiusMm: 46 },
    { t: 0.75, radiusMm: 32.527 },
    { t: 1, radiusMm: 0 }
  ],
  caps: { start: "closed", end: "closed" },
  ...overrides
});

const result = (overrides = {}) => ({
  provider: "deepseek",
  model: "deepseek-chat",
  promptVersion: "shape-v1",
  promptSha256: "b".repeat(64),
  shapes: [headShape()],
  missingInformation: [],
  usage: null,
  ...overrides
});

const expectResultError = (value, path, code) => {
  const validation = validateShapeProviderResult(value);
  assert.equal(validation.ok, false, "本该判为不合法");
  const matched = validation.errors.find((error) => error.path === path && error.code === code);
  assert.ok(matched, `期望 ${path} 上的 ${code}，实际：${JSON.stringify(validation.errors)}`);
  return matched;
};

// ---- 请求 ----

test("请求必须带项目、部件清单与请求 ID", () => {
  assert.equal(validateShapeProviderRequest(REQUEST).ok, true);
  for (const [field, broken] of [
    ["project.id", { ...REQUEST, project: { id: "not-a-uuid" } }],
    ["parts", { ...REQUEST, parts: "head" }],
    ["requestId", { ...REQUEST, requestId: "" }],
    ["locale", { ...REQUEST, locale: "x" }]
  ]) {
    const validation = validateShapeProviderRequest(broken);
    assert.equal(validation.ok, false, field);
    assert.ok(validation.errors.some((error) => error.path === field), `${field}：${JSON.stringify(validation.errors)}`);
  }
});

test("一个部件都没有的请求不成立——没有东西可以描述轮廓", () => {
  const validation = validateShapeProviderRequest({ ...REQUEST, parts: [] });
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.some((error) => error.code === "EMPTY_SHAPE_REQUEST_PARTS"));
});

// ---- 返回值 ----

test("一份合法的返回值通过校验", () => {
  assert.equal(validateShapeProviderResult(result()).ok, true);
});

test("模型返回的轮廓要过 PartShape 契约，和人手填的走同一道校验", () => {
  // 封口端半径不为 0：会漏出一圈开放边。契约里已经挡了，这里确认它真的被调用了。
  expectResultError(
    result({ shapes: [headShape({ profile: [{ t: 0, radiusMm: 12 }, { t: 1, radiusMm: 0 }] })] }),
    "shapes[0].profile[0].radiusMm",
    "CAP_RADIUS_MISMATCH"
  );
  // t 不单调：环与环之间的三角形会翻面。
  expectResultError(
    result({
      shapes: [headShape({
        profile: [{ t: 0, radiusMm: 0 }, { t: 0.5, radiusMm: 46 }, { t: 0.3, radiusMm: 20 }, { t: 1, radiusMm: 0 }]
      })]
    }),
    "shapes[0].profile[2].t",
    "PROFILE_NOT_MONOTONIC"
  );
});

test("模型不能自报来源——那是一个能绕过确认门的口子", () => {
  expectResultError(
    result({ shapes: [headShape({ source: "user-confirmed" })] }),
    "shapes[0].source",
    "SERVER_OWNED_FIELD"
  );
});

test("一条轮廓都给不出来是合法的返回值——那正是「不知道」该有的样子", () => {
  const validation = validateShapeProviderResult(result({
    shapes: [],
    missingInformation: ["head：拿不到主轴"]
  }));
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});

test("未知字段一律拒绝，不静默丢弃", () => {
  expectResultError(result({ temperature: 0.7 }), "temperature", "UNKNOWN_PROVIDER_RESULT_FIELD");
});

test("提示词指纹允许为空——假 provider 没有提示词，但不许是别的东西", () => {
  assert.equal(validateShapeProviderResult(result({ promptSha256: null })).ok, true);
  expectResultError(result({ promptSha256: "不是十六进制" }), "promptSha256", "INVALID_PROMPT_SHA256");
});

test("缺失信息必须是文本列表", () => {
  expectResultError(result({ missingInformation: "缺尺寸" }), "missingInformation", "INVALID_MISSING_INFORMATION");
});

// ---- 假 provider ----

test("假 provider 自报「我是假的」，状态页才分得清三种情况", () => {
  assert.deepEqual(createFakeShapeProvider().describe(), {
    vendor: "fake",
    model: "fixture-v1",
    promptVersion: "shape-v1",
    promptSha256: null
  });
});

test("假 provider 给出的轮廓与目标尺寸对得上，且按 sin(πt) 采样九个点", async () => {
  const suggestion = await requestShapeSuggestion({ provider: createFakeShapeProvider(), input: REQUEST });
  assert.equal(suggestion.shapes.length, 2);
  for (const shape of suggestion.shapes) {
    const part = REQUEST.parts.find((entry) => entry.partId === shape.partId);
    const maxRadius = Math.max(...shape.profile.map((point) => point.radiusMm));
    // 折线收敛太快的球门禁过得了、引擎却钩不出来（ADR-007 已知边界）。
    assert.equal(shape.profile.length, 9);
    assert.equal(shape.lengthMm, part.targetDimensionsMm[shape.mainAxis]);
    for (const axis of ["x", "y", "z"].filter((entry) => entry !== shape.mainAxis)) {
      const derived = 2 * maxRadius * shape.crossSection[axis];
      assert.ok(
        Math.abs(derived - part.targetDimensionsMm[axis]) <= 0.5,
        `${shape.partId} 的 ${axis} 轴：轮廓算出 ${derived}，设计写的是 ${part.targetDimensionsMm[axis]}`
      );
    }
  }
});

test("拿不到主轴或尺寸的部件不塞一个球，如实写进 missingInformation", async () => {
  const suggestion = await requestShapeSuggestion({
    provider: createFakeShapeProvider(),
    input: {
      ...REQUEST,
      parts: [
        { partId: "head", name: "头部", mainAxis: "z", targetDimensionsMm: { x: 92, y: 86, z: 92 } },
        { partId: "tail", name: "尾巴", mainAxis: null, targetDimensionsMm: null }
      ]
    }
  });
  assert.deepEqual(suggestion.shapes.map((shape) => shape.partId), ["head"]);
  assert.ok(suggestion.missingInformation.some((item) => item.includes("tail")), suggestion.missingInformation);
});

// ---- 请求包装：超时、取消、不可信的返回值 ----

test("超时时报 504，且说得出是超时", async () => {
  const provider = { suggestDesignShapes: () => new Promise(() => {}) };
  const error = await requestShapeSuggestion({ provider, input: REQUEST, timeoutMs: 10 })
    .then(() => null, (caught) => caught);
  assert.ok(error instanceof ShapeProviderError);
  assert.equal(error.code, "SHAPE_PROVIDER_TIMEOUT");
  assert.equal(error.statusCode, 504);
});

test("返回值不合契约时拒绝，不把半份轮廓放下去", async () => {
  const provider = {
    suggestDesignShapes: async () => result({ shapes: [headShape({ profile: [{ t: 0, radiusMm: 5 }] })] })
  };
  const error = await requestShapeSuggestion({ provider, input: REQUEST })
    .then(() => null, (caught) => caught);
  assert.equal(error.code, "SHAPE_PROVIDER_INVALID_OUTPUT");
  assert.ok(error.fieldErrors.length > 0);
});

test("请求本身不合法时是 400，不是把它当成厂商故障", async () => {
  const error = await requestShapeSuggestion({
    provider: createFakeShapeProvider(),
    input: { ...REQUEST, parts: [] }
  }).then(() => null, (caught) => caught);
  assert.equal(error.code, "SHAPE_PROVIDER_INVALID_REQUEST");
  assert.equal(error.statusCode, 400);
});

test("来源由包装层盖章，模型说什么都不算数", async () => {
  const suggestion = await requestShapeSuggestion({ provider: createFakeShapeProvider(), input: REQUEST });
  for (const shape of suggestion.shapes) {
    assert.equal(shape.source, undefined, "provider 这一层不带 source，盖章在服务层落盘时做");
  }
});
