import assert from "node:assert/strict";
import test from "node:test";

import {
  MESSAGE_MAX_LENGTH,
  WORKSPACES,
  buildMessageView,
  buildProjectListView,
  describeProjectStatus,
  describeProviderLabel,
  describeRecovery,
  formatRevisionSummary,
  normalizeWorkspace,
  pickRestorableProjectId,
  recommendNextStep,
  validateMessageDraft
} from "../web/creative-workspace.js";

function project(overrides = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "小狐狸",
    status: "draft",
    activeWorkspace: "creative",
    activeDesignRevision: null,
    confirmedDesignRevision: null,
    updatedAt: "2026-08-23T10:00:00.000Z",
    ...overrides
  };
}

test("workspace navigation exposes exactly the creative, design and parts entries", () => {
  assert.deepEqual(WORKSPACES, ["creative", "design", "parts"]);
});

test("an unknown or missing workspace falls back to the creative workspace", () => {
  assert.equal(normalizeWorkspace("design"), "design");
  assert.equal(normalizeWorkspace("parts"), "parts");
  assert.equal(normalizeWorkspace("bom"), "creative");
  assert.equal(normalizeWorkspace(undefined), "creative");
  assert.equal(normalizeWorkspace(null), "creative");
});

test("every project status has a distinct Chinese label so the status bar is never blank", () => {
  const statuses = ["draft", "designing", "design_ready", "design_confirmed", "archived"];
  const labels = statuses.map((status) => describeProjectStatus(status).label);
  assert.equal(new Set(labels).size, statuses.length);
  assert.ok(labels.every((label) => label.length > 0));
  assert.equal(describeProjectStatus("something-new").label, "未知状态");
});

test("the revision summary distinguishes no revision, draft, confirmed and needs-reconfirm", () => {
  assert.equal(formatRevisionSummary(project()), "尚无设计修订");
  assert.equal(
    formatRevisionSummary(project({ activeDesignRevision: 2, confirmedDesignRevision: null })),
    "修订 2 · 草稿"
  );
  assert.equal(
    formatRevisionSummary(project({ activeDesignRevision: 3, confirmedDesignRevision: 3 })),
    "修订 3 · 已确认"
  );
  assert.equal(
    formatRevisionSummary(project({ activeDesignRevision: 4, confirmedDesignRevision: 3 })),
    "修订 4 · 草稿 · 需要重新确认（已确认修订 3）"
  );
});

test("the recommended next step points at the workspace that can actually unblock the project", () => {
  assert.deepEqual(recommendNextStep(project()), {
    workspace: "creative",
    label: "在创意工作区描述你想钩的玩偶。"
  });
  assert.equal(recommendNextStep(project({ status: "designing", activeDesignRevision: 1 })).workspace, "design");
  assert.equal(recommendNextStep(project({ status: "design_ready", activeDesignRevision: 2 })).workspace, "design");
  assert.equal(
    recommendNextStep(project({ status: "design_confirmed", activeDesignRevision: 2, confirmedDesignRevision: 2 })).workspace,
    "parts"
  );
  assert.equal(recommendNextStep(project({ status: "archived" })).workspace, "creative");
  assert.equal(recommendNextStep(null).label, "先创建一个创意项目。");
});

test("the project list view separates loading, failure, empty and ready states", () => {
  assert.equal(buildProjectListView({ status: "loading" }).kind, "loading");

  const failed = buildProjectListView({ status: "failed", error: "HTTP 500" });
  assert.equal(failed.kind, "failed");
  assert.equal(failed.retryable, true);
  assert.match(failed.message, /HTTP 500/);

  assert.equal(buildProjectListView({ status: "ready", items: [] }).kind, "empty");

  const ready = buildProjectListView({
    status: "ready",
    items: [project(), project({ id: "22222222-2222-4222-8222-222222222222", status: "archived" })]
  });
  assert.equal(ready.kind, "ready");
  assert.equal(ready.active.length, 1);
  assert.equal(ready.archived.length, 1);
});

test("an archived-only list still renders as ready so archived history stays reachable", () => {
  const view = buildProjectListView({ status: "ready", items: [project({ status: "archived" })] });
  assert.equal(view.kind, "ready");
  assert.equal(view.active.length, 0);
  assert.equal(view.archived.length, 1);
});

test("restoring prefers the stored project but never restores an archived or missing one", () => {
  const recent = project({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", updatedAt: "2026-08-23T12:00:00.000Z" });
  const older = project({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", updatedAt: "2026-08-23T09:00:00.000Z" });
  const archived = project({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", status: "archived" });
  const items = [recent, older, archived];

  assert.equal(pickRestorableProjectId({ items, storedId: older.id }), older.id);
  assert.equal(pickRestorableProjectId({ items, storedId: archived.id }), recent.id);
  assert.equal(pickRestorableProjectId({ items, storedId: "missing" }), recent.id);
  assert.equal(pickRestorableProjectId({ items, storedId: null }), recent.id);
  assert.equal(pickRestorableProjectId({ items: [archived], storedId: null }), null);
  assert.equal(pickRestorableProjectId({ items: [], storedId: null }), null);
});

test("the provider is always named as a local simulator so it is not mistaken for a real AI", () => {
  assert.equal(describeProviderLabel({ name: "fake", model: "fixture-v1" }), "本地研究模拟器");
  assert.equal(describeProviderLabel({ name: "fake" }), "本地研究模拟器");
  assert.equal(describeProviderLabel(null), "本地研究模拟器");
  assert.equal(describeProviderLabel({ name: "anthropic" }), "anthropic");
});

test("the client rejects empty and over-long messages before any request is sent", () => {
  assert.deepEqual(validateMessageDraft("做一只坐姿小狐狸"), { ok: true, content: "做一只坐姿小狐狸" });
  assert.deepEqual(validateMessageDraft("  做一只小兔子  "), { ok: true, content: "做一只小兔子" });

  const empty = validateMessageDraft("   ");
  assert.equal(empty.ok, false);
  assert.match(empty.message, /不能为空/);

  assert.equal(MESSAGE_MAX_LENGTH, 5000);
  const tooLong = validateMessageDraft("狐".repeat(MESSAGE_MAX_LENGTH + 1));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.message, /5,000/);

  assert.equal(validateMessageDraft("狐".repeat(MESSAGE_MAX_LENGTH)).ok, true);
});

test("a user message renders as plain text with no markup interpretation", () => {
  const view = buildMessageView({
    id: "m1",
    role: "user",
    status: "completed",
    content: "<img src=x onerror=alert(1)>做一只小狐狸",
    createdAt: "2026-08-23T10:00:00.000Z"
  });
  assert.equal(view.kind, "user");
  assert.equal(view.roleLabel, "你");
  assert.equal(view.text, "<img src=x onerror=alert(1)>做一只小狐狸");
  assert.deepEqual(view.missingInformation, []);
  assert.equal(view.providerLabel, null);
});

test("a completed assistant message exposes its revision, provider label and at most 3 questions", () => {
  const view = buildMessageView({
    id: "m2",
    role: "assistant",
    status: "completed",
    content: "已生成“坐姿小狐狸”的结构化设计建议。",
    designRevision: 1,
    missingInformation: ["目标尺寸", "造型主题", "主要颜色", "部件结构"],
    provider: { name: "fake", model: "fixture-v1", promptVersion: "creative-v1" },
    createdAt: "2026-08-23T10:00:01.000Z"
  });
  assert.equal(view.kind, "assistant");
  assert.equal(view.roleLabel, "本地研究模拟器");
  assert.equal(view.providerLabel, "本地研究模拟器");
  assert.equal(view.revisionLabel, "修订 1");
  assert.equal(view.missingInformation.length, 3);
  assert.deepEqual(view.missingInformation, ["目标尺寸", "造型主题", "主要颜色"]);
});

test("a failed assistant message keeps its error and offers no revision", () => {
  const view = buildMessageView({
    id: "m3",
    role: "assistant",
    status: "failed",
    content: "生成设计建议失败。",
    designRevision: null,
    missingInformation: [],
    error: { code: "CREATIVE_PROVIDER_TIMEOUT", message: "生成设计建议超时。", statusCode: 504 },
    createdAt: "2026-08-23T10:00:02.000Z"
  });
  assert.equal(view.kind, "failed");
  assert.equal(view.revisionLabel, null);
  assert.match(view.text, /超时/);
  assert.equal(view.recovery.retryMode, "new-request");
});

test("each failure class gets its own recovery advice and retry mode", () => {
  const network = describeRecovery({ code: "CREATIVE_NETWORK_FAILED", message: "Failed to fetch" });
  assert.equal(network.retryMode, "same-request");
  assert.match(network.advice, /网络/);

  const timeout = describeRecovery({ code: "CREATIVE_PROVIDER_TIMEOUT", statusCode: 504 });
  assert.equal(timeout.retryMode, "new-request");

  const providerFailed = describeRecovery({ code: "CREATIVE_PROVIDER_FAILED", statusCode: 502 });
  assert.equal(providerFailed.retryMode, "new-request");

  const conflict = describeRecovery({ code: "DESIGN_REVISION_CONFLICT", statusCode: 409, currentRevision: 4 });
  assert.equal(conflict.retryMode, "refresh");
  assert.match(conflict.advice, /修订 4/);

  const invalidInput = describeRecovery({ code: "INVALID_PROJECT_INPUT", statusCode: 422 });
  assert.equal(invalidInput.retryMode, "edit");

  const archived = describeRecovery({ code: "INVALID_STATE_TRANSITION", statusCode: 409 });
  assert.equal(archived.retryMode, "none");

  const advices = [network, timeout, providerFailed, conflict, invalidInput, archived].map((item) => item.advice);
  assert.equal(new Set(advices).size, advices.length);
});

test("a transport failure retries with the same requestId but a recorded failure needs a fresh one", () => {
  assert.equal(describeRecovery({ code: "CREATIVE_NETWORK_FAILED" }).reusesRequestId, true);
  assert.equal(describeRecovery({ code: "CREATIVE_PROVIDER_TIMEOUT" }).reusesRequestId, false);
  assert.equal(describeRecovery({ code: "CREATIVE_PROVIDER_FAILED" }).reusesRequestId, false);
});
