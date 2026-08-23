import assert from "node:assert/strict";
import test from "node:test";

import {
  PART_TASK_PROVIDERS,
  PART_TASK_STATUSES,
  allowedTransitions,
  buildPartTask,
  canTransition,
  deriveIdempotencyKey,
  isTerminalStatus,
  validatePartTask,
  zeroCost
} from "../src/part-task.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const JOB_ID = "33333333-3333-4333-8333-333333333333";

function task(overrides = {}) {
  return {
    ...buildPartTask({
      id: TASK_ID,
      projectId: PROJECT_ID,
      partPlanRevision: 2,
      partId: "head",
      provider: "manual-upload",
      createdAt: "2026-08-23T00:00:00.000Z"
    }),
    ...overrides
  };
}

test("the status set matches the PRD contract exactly", () => {
  assert.deepEqual(PART_TASK_STATUSES, [
    "draft",
    "awaiting-confirmation",
    "queued",
    "running",
    "succeeded",
    "failed",
    "cancelled"
  ]);
  assert.deepEqual(PART_TASK_PROVIDERS, ["manual-upload"]);
});

test("the idempotency key is derived from plan revision, part and provider", () => {
  const key = deriveIdempotencyKey({ partPlanRevision: 2, partId: "head", provider: "manual-upload" });
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, deriveIdempotencyKey({ partPlanRevision: 2, partId: "head", provider: "manual-upload" }));

  assert.notEqual(key, deriveIdempotencyKey({ partPlanRevision: 3, partId: "head", provider: "manual-upload" }));
  assert.notEqual(key, deriveIdempotencyKey({ partPlanRevision: 2, partId: "arm", provider: "manual-upload" }));
});

test("the idempotency key refuses inputs it cannot derive from", () => {
  assert.throws(() => deriveIdempotencyKey({ partPlanRevision: 0, partId: "head", provider: "manual-upload" }));
  assert.throws(() => deriveIdempotencyKey({ partPlanRevision: 1, partId: "Head", provider: "manual-upload" }));
  assert.throws(() => deriveIdempotencyKey({ partPlanRevision: 1, partId: "head", provider: "acme-3d" }));
});

test("a fresh task starts as a draft with a zero cost and no model bound", () => {
  const fresh = task();
  assert.equal(fresh.status, "draft");
  assert.equal(fresh.modelJobId, null);
  assert.equal(fresh.error, null);
  assert.deepEqual(fresh.cost, { currency: null, amount: 0, estimated: false });
  assert.deepEqual(zeroCost(), fresh.cost);
  assert.equal(fresh.createdAt, fresh.updatedAt);
  assert.equal(validatePartTask(fresh).ok, true);
});

test("the state machine allows exactly the transitions the workflow needs", () => {
  assert.deepEqual(allowedTransitions("draft"), ["awaiting-confirmation", "cancelled"]);
  assert.deepEqual(allowedTransitions("awaiting-confirmation"), ["queued", "draft", "cancelled"]);
  assert.deepEqual(allowedTransitions("queued"), ["running", "succeeded", "failed", "cancelled"]);
  assert.deepEqual(allowedTransitions("running"), ["succeeded", "failed", "cancelled"]);
  assert.deepEqual(allowedTransitions("failed"), ["draft", "cancelled"]);
  assert.deepEqual(allowedTransitions("cancelled"), ["draft"]);
  assert.deepEqual(allowedTransitions("unknown"), []);
});

test("succeeded is terminal so a bound result can never be silently invalidated", () => {
  assert.equal(isTerminalStatus("succeeded"), true);
  assert.deepEqual(allowedTransitions("succeeded"), []);
  for (const status of PART_TASK_STATUSES) {
    assert.equal(canTransition("succeeded", status), false, status);
  }
  assert.equal(isTerminalStatus("failed"), false, "失败可以重来");
  assert.equal(isTerminalStatus("cancelled"), false, "取消可以重开");
});

test("a task cannot skip user confirmation on its way to being queued", () => {
  assert.equal(canTransition("draft", "queued"), false, "必须先经过确认步骤");
  assert.equal(canTransition("draft", "awaiting-confirmation"), true);
  assert.equal(canTransition("awaiting-confirmation", "queued"), true);
  assert.equal(canTransition("draft", "succeeded"), false);
  assert.equal(canTransition("draft", "running"), false);
});

test("a succeeded task must name the model it produced", () => {
  const withoutJob = validatePartTask(task({ status: "succeeded" }));
  assert.equal(withoutJob.ok, false);
  assert.ok(withoutJob.errors.some((error) => error.path === "modelJobId"));

  assert.equal(validatePartTask(task({ status: "succeeded", modelJobId: JOB_ID })).ok, true);
});

test("a failed task must record why", () => {
  const withoutReason = validatePartTask(task({ status: "failed" }));
  assert.equal(withoutReason.ok, false);
  assert.ok(withoutReason.errors.some((error) => error.path === "error"));

  assert.equal(
    validatePartTask(task({ status: "failed", error: { code: "MANUAL_UPLOAD_REJECTED", message: "模型未通过拓扑校验。" } })).ok,
    true
  );
});

test("an idempotency key that does not match its inputs is rejected", () => {
  const forged = validatePartTask(task({ idempotencyKey: "f".repeat(64) }));
  assert.equal(forged.ok, false);
  assert.ok(forged.errors.some((error) => error.code === "IDEMPOTENCY_KEY_MISMATCH"));

  const malformed = validatePartTask(task({ idempotencyKey: "short" }));
  assert.equal(malformed.ok, false);
  assert.ok(malformed.errors.some((error) => error.code === "INVALID_IDEMPOTENCY_KEY"));
});

test("the cost structure is validated even though Phase B never charges anything", () => {
  assert.equal(validatePartTask(task({ cost: { currency: "CNY", amount: 12.5, estimated: true } })).ok, true);

  for (const cost of [
    { currency: "cny", amount: 0, estimated: false },
    { currency: null, amount: -1, estimated: false },
    { currency: null, amount: 0, estimated: "no" },
    { currency: null, amount: 0, estimated: false, discount: 1 }
  ]) {
    assert.equal(validatePartTask(task({ cost })).ok, false, JSON.stringify(cost));
  }
});

test("unknown fields and malformed identifiers are rejected", () => {
  assert.equal(validatePartTask(task({ extra: true })).ok, false);
  assert.equal(validatePartTask(task({ partId: "Head" })).ok, false);
  assert.equal(validatePartTask(task({ status: "pending" })).ok, false);
  assert.equal(validatePartTask(task({ provider: "acme-3d" })).ok, false);
  assert.equal(validatePartTask(task({ modelJobId: "not-a-job" })).ok, false);
  assert.equal(validatePartTask(task({ error: { code: "X", message: "y", stack: "..." } })).ok, false);
});
