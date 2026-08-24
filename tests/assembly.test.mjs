// D-10：AssemblyVersion 数据契约。
//
// 装配说明和 BOM 一样是「用户会照着动手」的产物，但它坏掉的方式不同：
// BOM 错了是买错线，装配错了是把耳朵缝在肚子上。所以契约要守的是**结构完整**——
// 每个非底座部件恰好被装一次、装配关系不成环、缝合圈号落在目标部件真实存在的圈数内。
//
// 圈数上界能在契约层就查出来，是因为 lockedInputs 把每份图解的圈数一起锁了。
// 「第 18 圈」这种指令离开它所指的那一版图解就没有意义。

import assert from "node:assert/strict";
import test from "node:test";

import {
  ASSEMBLY_METHODS,
  ASSEMBLY_ORIENTATIONS,
  validateAssemblyVersion
} from "../src/assembly.mjs";

const LOCKED_INPUTS = {
  partPlanRevision: 6,
  patterns: [
    { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64), roundCount: 20 },
    { partId: "head", jobId: "55555555-5555-4555-8555-555555555555", patternSha256: "b".repeat(64), roundCount: 12 }
  ]
};

const step = (overrides = {}) => ({
  id: "66666666-6666-4666-8666-666666666666",
  order: 1,
  partId: "head",
  targetPartId: "body",
  targetRound: 18,
  position: "身体顶端居中",
  orientation: "upward",
  method: "sew",
  instructions: "把头对准身体顶端，用主体色线沿一圈藏针缝合。",
  ...overrides
});

const assembly = (overrides = {}) => ({
  schemaVersion: "2.0.0",
  id: "22222222-2222-4222-8222-222222222222",
  projectId: "33333333-3333-4333-8333-333333333333",
  revision: 1,
  lockedInputs: LOCKED_INPUTS,
  basePartId: "body",
  steps: [step()],
  finishingNotes: "缝合后整形，藏好所有线头。",
  createdAt: "2026-08-24T10:00:00.000Z",
  ...overrides
});

function expectError(value, path, code) {
  const result = validateAssemblyVersion(value);
  assert.equal(result.ok, false, "本该判为不合法");
  const matched = result.errors.find((error) => error.path === path && error.code === code);
  assert.ok(matched, `期望 ${path} 上的 ${code}，实际：${JSON.stringify(result.errors)}`);
  return matched;
}

test("完整的装配版本通过校验", () => {
  const result = validateAssemblyVersion(assembly());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.value, assembly());
});

test("未知字段一律拒绝，不静默丢弃", () => {
  expectError(assembly({ assemblyStatus: "planned" }), "assemblyStatus", "UNKNOWN_FIELD");
  expectError(
    assembly({ steps: [step({ tension: "紧" })] }),
    "steps[0].tension",
    "UNKNOWN_FIELD"
  );
});

test("每个非底座部件恰好被装一次——装两次和没装一样是错的", () => {
  expectError(
    assembly({ steps: [step(), step({ id: "77777777-7777-4777-8777-777777777777", order: 2 })] }),
    "steps",
    "DUPLICATE_ATTACHMENT"
  );
});

test("有部件没被装上时拒绝，并点名是哪个部件", () => {
  const error = expectError(
    assembly({
      lockedInputs: {
        ...LOCKED_INPUTS,
        patterns: [
          ...LOCKED_INPUTS.patterns,
          { partId: "arm", jobId: "88888888-8888-4888-8888-888888888888", patternSha256: "c".repeat(64), roundCount: 8 }
        ]
      }
    }),
    "steps",
    "UNATTACHED_PART"
  );
  assert.match(error.message, /arm/, "要说清楚是哪个部件没被装上");
});

test("底座部件必须正好是那个没有被装到别处的部件", () => {
  expectError(assembly({ basePartId: "head" }), "basePartId", "INVALID_BASE_PART");
  expectError(assembly({ basePartId: "arm" }), "basePartId", "UNKNOWN_PART");
});

test("装配关系不能成环——环意味着没有一个能先做出来的底座", () => {
  expectError(
    assembly({
      basePartId: "body",
      steps: [
        step({ partId: "head", targetPartId: "body" }),
        step({ id: "77777777-7777-4777-8777-777777777777", order: 2, partId: "body", targetPartId: "head" })
      ]
    }),
    "steps",
    "ATTACHMENT_CYCLE"
  );
});

test("部件不能装到自己身上", () => {
  expectError(
    assembly({ steps: [step({ targetPartId: "head" })] }),
    "steps[0].targetPartId",
    "SELF_ATTACHMENT"
  );
});

test("缝合圈号不能超出目标部件真实的圈数", () => {
  // body 锁的是 20 圈；第 21 圈在这一版图解里不存在，写上去用户翻遍图解也找不到。
  const error = expectError(
    assembly({ steps: [step({ targetRound: 21 })] }),
    "steps[0].targetRound",
    "TARGET_ROUND_OUT_OF_RANGE"
  );
  assert.match(error.message, /20/, "要告诉用户目标部件到底有几圈");
  assert.equal(validateAssemblyVersion(assembly({ steps: [step({ targetRound: 20 })] })).ok, true);
});

test("圈号必须是正整数", () => {
  expectError(assembly({ steps: [step({ targetRound: 0 })] }), "steps[0].targetRound", "INVALID_TARGET_ROUND");
  expectError(assembly({ steps: [step({ targetRound: 1.5 })] }), "steps[0].targetRound", "INVALID_TARGET_ROUND");
});

test("步骤引用的部件必须在锁定的图解里", () => {
  expectError(assembly({ steps: [step({ partId: "tail" })] }), "steps[0].partId", "UNKNOWN_PART");
  expectError(assembly({ steps: [step({ targetPartId: "tail" })] }), "steps[0].targetPartId", "UNKNOWN_PART");
});

test("步骤序号必须从 1 起连续——它就是照着做的顺序", () => {
  expectError(assembly({ steps: [step({ order: 2 })] }), "steps[0].order", "INVALID_STEP_ORDER");
});

test("步骤 id 不能重复", () => {
  expectError(
    assembly({
      lockedInputs: {
        ...LOCKED_INPUTS,
        patterns: [
          ...LOCKED_INPUTS.patterns,
          { partId: "arm", jobId: "88888888-8888-4888-8888-888888888888", patternSha256: "c".repeat(64), roundCount: 8 }
        ]
      },
      steps: [step(), step({ order: 2, partId: "arm" })]
    }),
    "steps[1].id",
    "DUPLICATE_STEP_ID"
  );
});

test("缝合方式与朝向只接受受支持的取值，不接受自由文本", () => {
  expectError(assembly({ steps: [step({ method: "胶水" })] }), "steps[0].method", "UNSUPPORTED_METHOD");
  expectError(assembly({ steps: [step({ orientation: "斜着" })] }), "steps[0].orientation", "UNSUPPORTED_ORIENTATION");
  assert.ok(ASSEMBLY_METHODS.includes("sew"));
  assert.ok(ASSEMBLY_ORIENTATIONS.includes("upward"));
});

test("位置与做法必须写清楚，不能留空", () => {
  expectError(assembly({ steps: [step({ position: "" })] }), "steps[0].position", "INVALID_POSITION");
  expectError(assembly({ steps: [step({ instructions: "" })] }), "steps[0].instructions", "INVALID_INSTRUCTIONS");
});

test("锁定输入必须带每份图解的圈数——没有它圈号就无从校验", () => {
  expectError(
    assembly({
      lockedInputs: {
        ...LOCKED_INPUTS,
        patterns: LOCKED_INPUTS.patterns.map(({ roundCount, ...rest }) => rest)
      }
    }),
    "lockedInputs.patterns[0].roundCount",
    "INVALID_ROUND_COUNT"
  );
});

test("锁定输入里的图解仍然要带内容哈希", () => {
  expectError(
    assembly({
      lockedInputs: {
        ...LOCKED_INPUTS,
        patterns: [{ ...LOCKED_INPUTS.patterns[0], patternSha256: "短" }, LOCKED_INPUTS.patterns[1]]
      }
    }),
    "lockedInputs.patterns[0].patternSha256",
    "INVALID_HASH"
  );
});

test("只有一个部件时不需要任何步骤，它自己就是底座", () => {
  const single = assembly({
    lockedInputs: { partPlanRevision: 6, patterns: [LOCKED_INPUTS.patterns[0]] },
    basePartId: "body",
    steps: []
  });
  assert.equal(validateAssemblyVersion(single).ok, true, JSON.stringify(validateAssemblyVersion(single).errors));
});

test("一个部件都没有时不是一份合法的装配说明", () => {
  expectError(
    assembly({ lockedInputs: { partPlanRevision: 6, patterns: [] }, basePartId: "body", steps: [] }),
    "lockedInputs.patterns",
    "MISSING_LOCKED_PATTERNS"
  );
});

test("修订号与时间戳按既有规矩校验", () => {
  expectError(assembly({ revision: 0 }), "revision", "INVALID_REVISION");
  expectError(assembly({ schemaVersion: "1.0.0" }), "schemaVersion", "INVALID_SCHEMA_VERSION");
  expectError(assembly({ createdAt: "2026-08-24" }), "createdAt", "INVALID_TIMESTAMP");
  expectError(assembly({ id: "not-a-uuid" }), "id", "INVALID_UUID");
});

test("收尾说明可以为空字符串，但不能是别的类型", () => {
  assert.equal(validateAssemblyVersion(assembly({ finishingNotes: "" })).ok, true);
  expectError(assembly({ finishingNotes: null }), "finishingNotes", "INVALID_FINISHING_NOTES");
});
