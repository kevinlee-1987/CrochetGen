import assert from "node:assert/strict";
import test from "node:test";

import {
  WORKSPACES,
  buildProjectListView,
  describeProjectStatus,
  formatRevisionSummary,
  normalizeWorkspace,
  pickRestorableProjectId,
  recommendNextStep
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
