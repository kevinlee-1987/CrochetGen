import assert from "node:assert/strict";
import test from "node:test";

import {
  buildWeighingComparisonView,
  buildWeighingListView,
  buildCalibrationSuggestionView,
  buildWeighingFormState,
  buildWeighingPayload,
  buildProjectPackageView,
  buildPartTaskView,
  describePlanInvalidation,
  buildTaskSubmissionSummary,
  describePartTaskStatus,
  nextTaskActions,
  buildConceptGalleryView,
  describeConceptRole,
  describeConceptSource,
  describeConceptStatus,
  diffDesignRevisions,
  DOWNSTREAM_STAGES,
  buildProjectOverview,
  buildRevisionHistoryView,
  describeDownstreamStage,
  describeTrustState,
  DESIGN_FIELD_SOURCES,
  MAX_PALETTE_ENTRIES,
  MAX_PARTS,
  PART_TEMPLATES,
  buildPartFromTemplate,
  makeUniqueSlug,
  normalizeHex,
  planPartDuplication,
  planPaletteRemoval,
  validatePartsAndPalette,
  MESSAGE_MAX_LENGTH,
  WORKSPACES,
  buildDesignFormState,
  buildDesignSpecPayload,
  buildMessageView,
  describeConfirmState,
  describeFieldSource,
  formatSavedAt,
  validateDesignConfirmation,
  validateDesignDraft,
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

// ---- 「下一步」要一直给到最后一环 ----
//
// 这一段补的是一个真实的洞：`recommendNextStep` 原来只有 5 条分支，全部围绕设计规格，
// **部件计划确认之后就不再给任何指引**——而那恰好是流程里最长的后半程
// （模型 → 门禁 → 图解 → 装配 → BOM → 导出）。
//
// 另一半是 `downstreamState` 有两套真相：项目记录里持久化的那份只推导 concept，
// 别的五项永远停在 not-started；真正的六阶段状态由总览端点读时推导。
// 界面读的是前一份，于是**部件计划早就确认了，进度列表还写着「未开始」**。

const confirmedProject = (overrides = {}) => project({
  status: "design_confirmed",
  activeDesignRevision: 2,
  confirmedDesignRevision: 2,
  ...overrides
});

const stages = (overrides = {}) => ({
  concept: "ready",
  partPlan: "not-started",
  models: "not-started",
  patterns: "not-started",
  assembly: "not-started",
  bom: "not-started",
  ...overrides
});

test("**拿不到六阶段状态时只说到部件工作区**——不编一句下游的话", () => {
  // 说「去生成图解」而实际上模型还没传，比不说更糟：用户会去找一个不存在的按钮。
  const next = recommendNextStep(confirmedProject());
  assert.equal(next.workspace, "parts");
  assert.match(next.label, /规划部件/);
});

test("部件计划三种状态各说各的", () => {
  const at = (partPlan) => recommendNextStep(confirmedProject(), stages({ partPlan })).label;
  assert.match(at("not-started"), /生成并确认部件计划/);
  assert.match(at("in-progress"), /还是草稿/);
  assert.match(at("stale"), /重新确认/);
});

test("模型这一环：没传、没齐、过期，说的是三件不同的事", () => {
  const at = (models) => recommendNextStep(confirmedProject(), stages({ partPlan: "ready", models })).label;
  // 「填轮廓在本机生成」必须写出来——不写的话没有建模软件的人会卡死在这一步。
  assert.match(at("not-started"), /半径轮廓|上传 GLB/);
  assert.match(at("in-progress"), /还有部件/);
  assert.match(at("stale"), /重新生成|重传/);
});

test("图解这一环同理，且失败不说成「要从头再来」", () => {
  const at = (patterns) => recommendNextStep(
    confirmedProject(),
    stages({ partPlan: "ready", models: "ready", patterns })
  ).label;
  assert.match(at("not-started"), /批量生成图解/);
  assert.match(at("in-progress"), /没有生成成功/);
  assert.match(at("stale"), /重新生成/);
});

test("装配与 BOM 互不依赖：谁没做说谁，都没做时一起说", () => {
  const ready = { partPlan: "ready", models: "ready", patterns: "ready" };
  const at = (overrides) => recommendNextStep(confirmedProject(), stages({ ...ready, ...overrides })).label;
  assert.match(at({}), /线材 BOM 和装配说明/);
  assert.match(at({ assembly: "ready" }), /线材 BOM/);
  assert.match(at({ bom: "ready" }), /装配说明/);
});

test("六个阶段都齐了，就该说导出与试钩——而不是继续催下一步", () => {
  const next = recommendNextStep(confirmedProject(), stages({
    partPlan: "ready", models: "ready", patterns: "ready", assembly: "ready", bom: "ready"
  }));
  assert.match(next.label, /导出项目包|实物试钩/);
});

test("**上游没完成就不说下游**——阶梯只往前走一格", () => {
  // 模型还一个都没有的时候，即使图解也是 not-started，也不能说「去生成图解」。
  const next = recommendNextStep(confirmedProject(), stages({ partPlan: "ready" }));
  assert.doesNotMatch(next.label, /图解/);
});

test("设计被改过时，先说回去重新确认设计——它压着后面每一环", () => {
  const next = recommendNextStep(confirmedProject(), stages({
    concept: "stale", partPlan: "ready", models: "ready", patterns: "ready"
  }));
  assert.equal(next.workspace, "design");
  assert.match(next.label, /重新确认/);
});

test("归档与没有设计草稿这两条不受六阶段状态影响", () => {
  assert.equal(recommendNextStep(project({ status: "archived" }), stages()).workspace, "creative");
  assert.equal(recommendNextStep(project(), stages()).workspace, "creative");
});

// ---- 进度列表读的必须是推导出来的那一份 ----

test("**项目总览优先用总览端点的六阶段状态**，而不是项目记录里那份", () => {
  // 项目记录里持久化的 downstreamState 只推导 concept，别的五项永远是 not-started。
  // 实测过：部件计划已确认时，持久化的是 not-started，读时推导出来的是 ready。
  const stored = stages({ concept: "ready" });
  const derived = stages({ concept: "ready", partPlan: "ready", models: "in-progress" });
  const overview = buildProjectOverview(confirmedProject({ downstreamState: stored }), {
    downstreamState: derived
  });
  const byKey = Object.fromEntries(overview.downstream.map((stage) => [stage.key, stage.state]));
  assert.equal(byKey.partPlan, "ready", "部件计划已确认，不能还写着未开始");
  assert.equal(byKey.models, "in-progress");
  // 「下一步」也要跟着走到模型那一环。
  assert.match(overview.nextStep.label, /还有部件/);
});

test("拿不到总览时退回项目记录里那份，不留空", () => {
  const overview = buildProjectOverview(confirmedProject({ downstreamState: stages({ concept: "ready" }) }));
  const byKey = Object.fromEntries(overview.downstream.map((stage) => [stage.key, stage.state]));
  assert.equal(byKey.concept, "ready");
  assert.equal(byKey.partPlan, "not-started");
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

function designSpec(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    projectId: "11111111-1111-4111-8111-111111111111",
    revision: 2,
    name: "坐姿小狐狸",
    promptSummary: "橙色坐姿小狐狸，大头短肢。",
    targetDimensionsMm: { height: 220, width: 150, depth: 135 },
    style: ["大头", "短肢"],
    pose: "坐姿",
    difficulty: "beginner",
    palette: [{ id: "orange", label: "主体橙", hex: "#C96832" }],
    parts: [{
      id: "head",
      name: "头部",
      quantity: 1,
      targetDimensionsMm: { x: 92, y: 86, z: 88 },
      mainAxis: "y",
      startSide: "negative",
      paletteId: "orange",
      construction: "crochet"
    }],
    accessories: [],
    fieldSources: Object.fromEntries(DESIGN_FIELD_SOURCES.map((field) => [field, "ai-suggested"])),
    status: "draft",
    createdAt: "2026-08-23T10:00:00.000Z",
    confirmedAt: null,
    ...overrides
  };
}

test("the design form covers exactly the Phase A top-level fields it owns", () => {
  assert.deepEqual(DESIGN_FIELD_SOURCES, [
    "name",
    "promptSummary",
    "targetDimensionsMm",
    "style",
    "pose",
    "difficulty",
    "palette",
    "parts",
    "accessories"
  ]);
});

test("the form state round-trips a design spec and stays editable when the spec is missing", () => {
  const state = buildDesignFormState(designSpec());
  assert.equal(state.name, "坐姿小狐狸");
  assert.equal(state.promptSummary, "橙色坐姿小狐狸，大头短肢。");
  assert.equal(state.height, "220");
  assert.equal(state.width, "150");
  assert.equal(state.depth, "135");
  assert.equal(state.style, "大头、短肢");
  assert.equal(state.pose, "坐姿");
  assert.equal(state.difficulty, "beginner");

  const empty = buildDesignFormState(null);
  assert.deepEqual(empty, {
    name: "",
    promptSummary: "",
    height: "",
    width: "",
    depth: "",
    style: "",
    pose: "",
    difficulty: "unspecified"
  });
});

test("a draft may leave dimensions and style empty but still rejects malformed values", () => {
  assert.deepEqual(validateDesignDraft(buildDesignFormState(null)).fieldErrors, []);

  const bad = validateDesignDraft({ ...buildDesignFormState(null), name: "", height: "5", width: "abc" });
  const paths = bad.fieldErrors.map((error) => error.path);
  assert.ok(paths.includes("targetDimensionsMm.height"));
  assert.ok(paths.includes("targetDimensionsMm.width"));
  assert.equal(bad.ok, false);

  const tooLongPose = validateDesignDraft({ ...buildDesignFormState(null), pose: "坐".repeat(81) });
  assert.ok(tooLongPose.fieldErrors.some((error) => error.path === "pose"));

  const tooManyStyles = validateDesignDraft({
    ...buildDesignFormState(null),
    style: Array.from({ length: 13 }, (_, index) => `风格${index}`).join("、")
  });
  assert.ok(tooManyStyles.fieldErrors.some((error) => error.path === "style"));
});

test("confirmation requires every field the server would demand, and reports them in form order", () => {
  const complete = validateDesignConfirmation(buildDesignFormState(designSpec()), designSpec());
  assert.equal(complete.ok, true);
  assert.deepEqual(complete.fieldErrors, []);

  const blank = validateDesignConfirmation(buildDesignFormState(null), designSpec({ palette: [], parts: [] }));
  assert.equal(blank.ok, false);
  assert.deepEqual(blank.fieldErrors.map((error) => error.path), [
    "name",
    "promptSummary",
    "targetDimensionsMm.height",
    "targetDimensionsMm.width",
    "targetDimensionsMm.depth",
    "style",
    "pose",
    "palette",
    "parts"
  ]);
  assert.equal(blank.firstErrorPath, "name");
});

test("saving preserves palette, parts and accessories that this editor does not own", () => {
  const base = designSpec();
  const payload = buildDesignSpecPayload(
    { ...buildDesignFormState(base), name: "改名后的狐狸", height: "260", style: "大头、短肢、长尾" },
    base
  );
  assert.equal(payload.name, "改名后的狐狸");
  assert.equal(payload.targetDimensionsMm.height, 260);
  assert.deepEqual(payload.style, ["大头", "短肢", "长尾"]);
  assert.deepEqual(payload.palette, base.palette);
  assert.deepEqual(payload.parts, base.parts);
  assert.deepEqual(payload.accessories, base.accessories);

  for (const field of ["schemaVersion", "projectId", "revision", "status", "createdAt", "confirmedAt"]) {
    assert.equal(Object.hasOwn(payload, field), false, `${field} 属于服务端，不应由客户端提交`);
  }
});

test("edited fields are marked as user-entered while untouched fields keep their origin", () => {
  const base = designSpec();
  const payload = buildDesignSpecPayload({ ...buildDesignFormState(base), pose: "站姿" }, base);
  assert.equal(payload.fieldSources.pose, "user-entered");
  assert.equal(payload.fieldSources.name, "ai-suggested");
  assert.equal(payload.fieldSources.parts, "ai-suggested");
});

test("an empty dimension is submitted as null rather than zero", () => {
  const payload = buildDesignSpecPayload({ ...buildDesignFormState(null), name: "半成品" }, null);
  assert.deepEqual(payload.targetDimensionsMm, { height: null, width: null, depth: null });
  assert.deepEqual(payload.style, []);
  assert.deepEqual(payload.palette, []);
  assert.deepEqual(payload.parts, []);
});

test("field sources are labelled in Chinese so provenance is visible per field", () => {
  assert.equal(describeFieldSource("user-entered"), "用户输入");
  assert.equal(describeFieldSource("ai-suggested"), "AI 建议");
  assert.equal(describeFieldSource("user-confirmed"), "用户确认");
  assert.equal(describeFieldSource(undefined), "未标注");
});

test("confirmed and unconfirmed states differ by text, not only by colour", () => {
  const draft = describeConfirmState(designSpec());
  const confirmed = describeConfirmState(designSpec({ status: "confirmed", confirmedAt: "2026-08-23T11:00:00.000Z" }));
  const none = describeConfirmState(null);

  assert.notEqual(draft.label, confirmed.label);
  assert.ok(draft.label.length > 0 && confirmed.label.length > 0 && none.label.length > 0);
  assert.notEqual(draft.mark, confirmed.mark);
  assert.equal(confirmed.confirmed, true);
  assert.equal(draft.confirmed, false);
  assert.match(confirmed.detail, /2026-08-23T11:00:00\.000Z/);
});

test("a successful save reports the exact revision and timestamp", () => {
  assert.equal(
    formatSavedAt(designSpec({ revision: 3, createdAt: "2026-08-23T12:34:56.000Z" })),
    "已保存为修订 3 · 2026-08-23T12:34:56.000Z"
  );
});

function part(overrides = {}) {
  return {
    id: "head",
    name: "头部",
    quantity: 1,
    targetDimensionsMm: { x: 92, y: 86, z: 88 },
    mainAxis: "y",
    startSide: "negative",
    paletteId: "orange",
    construction: "crochet",
    ...overrides
  };
}

const PALETTE = [
  { id: "orange", label: "主体橙", hex: "#C96832" },
  { id: "cream", label: "腹部米", hex: "#F2E4CE" }
];

test("part templates cover the six common doll parts and produce valid parts", () => {
  assert.deepEqual(PART_TEMPLATES.map((template) => template.key), [
    "head",
    "body",
    "arm",
    "leg",
    "ear",
    "tail"
  ]);
  assert.equal(MAX_PARTS, 24);
  assert.equal(MAX_PALETTE_ENTRIES, 24);

  const arm = buildPartFromTemplate(PART_TEMPLATES.find((t) => t.key === "arm"), [], PALETTE);
  assert.equal(arm.id, "arm");
  assert.equal(arm.name, "手臂");
  assert.equal(arm.quantity, 2, "成对部件用数量表达，不复制成两个部件");
  assert.equal(arm.construction, "crochet");
  assert.equal(arm.paletteId, "orange", "默认引用调色板第一种颜色");

  const head = buildPartFromTemplate(PART_TEMPLATES.find((t) => t.key === "head"), [], []);
  assert.equal(head.quantity, 1);
  assert.equal(head.paletteId, null, "调色板为空时不能悬空引用");
});

test("adding a template twice produces unique ids and names instead of duplicates", () => {
  const template = PART_TEMPLATES.find((t) => t.key === "ear");
  const first = buildPartFromTemplate(template, [], PALETTE);
  const second = buildPartFromTemplate(template, [first], PALETTE);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.name, second.name);
  assert.match(second.id, /^[a-z][a-z0-9-]{0,39}$/);
});

test("slugs stay within the schema pattern even for Chinese or symbol-only names", () => {
  assert.equal(makeUniqueSlug("Left Arm", []), "left-arm");
  assert.equal(makeUniqueSlug("头部", []), "part");
  assert.equal(makeUniqueSlug("头部", ["part"]), "part-2");
  assert.equal(makeUniqueSlug("!!!", ["part", "part-2"]), "part-3");
  assert.match(makeUniqueSlug("A".repeat(80), []), /^[a-z][a-z0-9-]{0,39}$/);
  // 数字开头的名称去掉前导数字后仍然有意义，只要结果合法即可。
  assert.equal(makeUniqueSlug("9lives", []), "lives");
});

test("duplicating a paired part raises its quantity rather than creating a second model part", () => {
  const arm = part({ id: "arm", name: "手臂", quantity: 1, paletteId: "orange" });
  const plan = planPartDuplication(arm, [arm]);
  assert.equal(plan.mode, "increase-quantity");
  assert.equal(plan.quantity, 2);
  assert.match(plan.reason, /数量/);

  const alreadyPaired = planPartDuplication(part({ id: "arm", name: "手臂", quantity: 2 }), []);
  assert.equal(alreadyPaired.mode, "increase-quantity");
  assert.equal(alreadyPaired.quantity, 3);

  const head = part();
  const headPlan = planPartDuplication(head, [head]);
  assert.equal(headPlan.mode, "new-part");
  assert.notEqual(headPlan.part.id, head.id);
  assert.notEqual(headPlan.part.name, head.name);
  assert.equal(headPlan.part.quantity, 1);
});

test("a colour still referenced by a part cannot be deleted until the mapping changes", () => {
  const parts = [part({ paletteId: "orange" }), part({ id: "belly", name: "腹部", paletteId: "cream" })];

  const blocked = planPaletteRemoval("orange", parts);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.referencedBy, ["头部"]);
  assert.match(blocked.message, /头部/);

  const free = planPaletteRemoval("unused", parts);
  assert.equal(free.ok, true);
  assert.deepEqual(free.referencedBy, []);
});

test("parts and palette validation catches duplicates, dangling colours and limits", () => {
  assert.deepEqual(validatePartsAndPalette({ parts: [part()], palette: PALETTE }).fieldErrors, []);

  const duplicateId = validatePartsAndPalette({
    parts: [part(), part({ name: "另一个头" })],
    palette: PALETTE
  });
  assert.ok(duplicateId.fieldErrors.some((error) => error.path === "parts[1].id"));

  const duplicateName = validatePartsAndPalette({
    parts: [part(), part({ id: "head-2" })],
    palette: PALETTE
  });
  assert.ok(duplicateName.fieldErrors.some((error) => error.path === "parts[1].name"));

  const dangling = validatePartsAndPalette({ parts: [part({ paletteId: "ghost" })], palette: PALETTE });
  assert.ok(dangling.fieldErrors.some((error) => error.path === "parts[0].paletteId"));

  const badQuantity = validatePartsAndPalette({ parts: [part({ quantity: 21 })], palette: PALETTE });
  assert.ok(badQuantity.fieldErrors.some((error) => error.path === "parts[0].quantity"));

  const badDimension = validatePartsAndPalette({
    parts: [part({ targetDimensionsMm: { x: 5, y: 86, z: 88 } })],
    palette: PALETTE
  });
  assert.ok(badDimension.fieldErrors.some((error) => error.path === "parts[0].targetDimensionsMm.x"));

  const tooMany = validatePartsAndPalette({
    parts: Array.from({ length: MAX_PARTS + 1 }, (_, index) => part({ id: `p${index}`, name: `部件${index}` })),
    palette: PALETTE
  });
  assert.ok(tooMany.fieldErrors.some((error) => error.path === "parts"));

  const tooManyColors = validatePartsAndPalette({
    parts: [],
    palette: Array.from({ length: MAX_PALETTE_ENTRIES + 1 }, (_, index) => ({
      id: `c${index}`,
      label: `颜色${index}`,
      hex: "#C96832"
    }))
  });
  assert.ok(tooManyColors.fieldErrors.some((error) => error.path === "palette"));

  const badHex = validatePartsAndPalette({ parts: [], palette: [{ id: "x", label: "错", hex: "红色" }] });
  assert.ok(badHex.fieldErrors.some((error) => error.path === "palette[0].hex"));
});

test("hex colours are normalised to lower-case #RRGGBB and shorthand is expanded", () => {
  assert.equal(normalizeHex("#C96832"), "#c96832");
  assert.equal(normalizeHex("c96832"), "#c96832");
  assert.equal(normalizeHex("#ABC"), "#aabbcc");
  assert.equal(normalizeHex("  #C96832  "), "#c96832");
  assert.equal(normalizeHex("红色"), null);
  assert.equal(normalizeHex(""), null);
});

test("downstream stages are labelled honestly and never claim work that has not happened", () => {
  assert.deepEqual(DOWNSTREAM_STAGES.map((stage) => stage.key), [
    "concept",
    "partPlan",
    "models",
    "patterns",
    "assembly",
    "bom"
  ]);

  const labels = ["not-started", "in-progress", "ready", "stale"]
    .map((state) => describeDownstreamStage("models", state).statusLabel);
  assert.equal(new Set(labels).size, 4);

  // Phase A 还没有生成任何模型或图纸，措辞不能暗示已经通过或已验证。
  const forbidden = /已通过|已验证|已完成|已生成/;
  for (const stage of DOWNSTREAM_STAGES) {
    for (const state of ["not-started", "in-progress", "ready", "stale"]) {
      const described = describeDownstreamStage(stage.key, state);
      assert.ok(described.stageLabel.length > 0);
      assert.doesNotMatch(described.statusLabel, forbidden, `${stage.key}/${state} 措辞越界`);
    }
  }

  assert.equal(describeDownstreamStage("models", "not-started").statusLabel, "未开始");
  assert.equal(describeDownstreamStage("models", "stale").statusLabel, "已过期");
  assert.equal(describeDownstreamStage("models", "unknown-state").statusLabel, "未知");
});

test("trust state distinguishes draft, confirmed and needs-reconfirmation", () => {
  const draft = describeTrustState(project({ activeDesignRevision: 2, confirmedDesignRevision: null }));
  const confirmed = describeTrustState(project({ activeDesignRevision: 3, confirmedDesignRevision: 3 }));
  const stale = describeTrustState(project({ activeDesignRevision: 4, confirmedDesignRevision: 3 }));
  const none = describeTrustState(project());

  assert.equal(draft.key, "draft");
  assert.equal(confirmed.key, "confirmed");
  assert.equal(stale.key, "needs-reconfirmation");
  assert.equal(none.key, "none");
  assert.equal(new Set([draft.label, confirmed.label, stale.label, none.label]).size, 4);
  assert.match(stale.detail, /修订 3/, "需要重新确认时应指出旧确认版本仍可查看");
});

test("the project overview reports status, next step, confirmed and draft versions", () => {
  const overview = buildProjectOverview(project({
    status: "designing",
    activeDesignRevision: 4,
    confirmedDesignRevision: 3
  }));
  assert.equal(overview.statusLabel, "设计中");
  assert.equal(overview.draftLabel, "修订 4");
  assert.equal(overview.confirmedLabel, "修订 3");
  assert.equal(overview.trust.key, "needs-reconfirmation");
  assert.ok(overview.nextStep.label.length > 0);

  const fresh = buildProjectOverview(project());
  assert.equal(fresh.draftLabel, "尚无草稿");
  assert.equal(fresh.confirmedLabel, "尚未确认");

  assert.equal(buildProjectOverview(null).statusLabel, "未选择项目");
});

test("revision history marks which revision is active, confirmed and being viewed", () => {
  const items = [
    { revision: 1, status: "draft", name: "小狐狸", createdAt: "2026-08-23T10:00:00.000Z", confirmedAt: null },
    { revision: 2, status: "confirmed", name: "小狐狸", createdAt: "2026-08-23T11:00:00.000Z", confirmedAt: "2026-08-23T11:00:00.000Z" },
    { revision: 3, status: "draft", name: "小狐狸", createdAt: "2026-08-23T12:00:00.000Z", confirmedAt: null }
  ];
  const view = buildRevisionHistoryView(items, { activeRevision: 3, confirmedRevision: 2, viewingRevision: 1 });

  assert.equal(view.rows.length, 3);
  assert.deepEqual(view.rows.map((row) => row.revision), [3, 2, 1], "最新修订排在最前");

  const [latest, confirmed, oldest] = view.rows;
  assert.equal(latest.isActive, true);
  assert.equal(latest.isConfirmed, false);
  assert.equal(confirmed.isConfirmed, true);
  assert.equal(oldest.isViewing, true);
  assert.equal(oldest.isActive, false);

  assert.ok(latest.badges.includes("活动修订"));
  assert.ok(confirmed.badges.includes("已确认"));
  assert.ok(oldest.badges.includes("正在查看"));

  assert.equal(view.viewingHistory, true);
  assert.match(view.viewingNotice, /只读/);

  const onActive = buildRevisionHistoryView(items, { activeRevision: 3, confirmedRevision: 2, viewingRevision: 3 });
  assert.equal(onActive.viewingHistory, false);
  assert.equal(onActive.viewingNotice, null);

  assert.deepEqual(buildRevisionHistoryView([], {}).rows, []);
});

function entriesOf(diff, groupKey) {
  return diff.groups.find((group) => group.key === groupKey)?.entries ?? [];
}

test("comparing a revision with itself reports no changes", () => {
  const diff = diffDesignRevisions(designSpec(), designSpec());
  assert.equal(diff.hasChanges, false);
  assert.deepEqual(diff.groups.flatMap((group) => group.entries), []);
});

test("every change carries a Chinese label so it is not distinguished by colour alone", () => {
  const diff = diffDesignRevisions(
    designSpec(),
    designSpec({ pose: "站姿", style: ["大头"], parts: [] })
  );
  const all = diff.groups.flatMap((group) => group.entries);
  assert.ok(all.length > 0);
  for (const entry of all) {
    assert.ok(["added", "removed", "changed"].includes(entry.kind));
    assert.ok(["新增", "删除", "修改"].includes(entry.kindLabel));
    assert.ok(entry.label.length > 0);
  }
});

test("dimension and scalar changes report both the old and the new value", () => {
  const diff = diffDesignRevisions(
    designSpec(),
    designSpec({ targetDimensionsMm: { height: 260, width: 150, depth: null }, pose: "站姿", difficulty: "advanced" })
  );

  const dimensions = entriesOf(diff, "dimensions");
  assert.deepEqual(dimensions.map((entry) => entry.path), [
    "targetDimensionsMm.height",
    "targetDimensionsMm.depth"
  ]);
  assert.equal(dimensions[0].before, "220");
  assert.equal(dimensions[0].after, "260");
  assert.equal(dimensions[1].kindLabel, "删除");
  assert.equal(dimensions[1].after, "未填写");

  const basics = entriesOf(diff, "basics");
  assert.ok(basics.some((entry) => entry.path === "pose" && entry.before === "坐姿" && entry.after === "站姿"));
  assert.ok(basics.some((entry) => entry.path === "difficulty" && entry.after === "高阶"));
});

test("free text is reported as changed without a character-level diff", () => {
  const diff = diffDesignRevisions(designSpec(), designSpec({ promptSummary: "改成灰色的站姿小狐狸。" }));
  const entry = entriesOf(diff, "basics").find((item) => item.path === "promptSummary");
  assert.equal(entry.kind, "changed");
  assert.equal(entry.before, "橙色坐姿小狐狸，大头短肢。");
  assert.equal(entry.after, "改成灰色的站姿小狐狸。");
  assert.equal(entry.wordLevel, undefined, "自由文本不做逐字 diff");
});

test("style tags are compared as a set of added and removed labels", () => {
  const diff = diffDesignRevisions(designSpec(), designSpec({ style: ["大头", "长尾"] }));
  const style = entriesOf(diff, "style");
  assert.deepEqual(
    style.map((entry) => `${entry.kindLabel}:${entry.label}`).sort(),
    ["删除:短肢", "新增:长尾"]
  );
});

test("palette entries are matched by id so a renamed colour is a modification", () => {
  const diff = diffDesignRevisions(
    designSpec(),
    designSpec({ palette: [{ id: "orange", label: "深橙", hex: "#b85a28" }] })
  );
  const palette = entriesOf(diff, "palette");
  assert.deepEqual(palette.map((entry) => entry.path), ["palette.orange.label", "palette.orange.hex"]);
  assert.ok(palette.every((entry) => entry.kind === "changed"));
  assert.equal(palette[0].before, "主体橙");
  assert.equal(palette[0].after, "深橙");
});

test("renaming a part is a name change, not a different part and not a quantity change", () => {
  const renamed = designSpec({
    parts: [{ ...designSpec().parts[0], name: "大头" }]
  });
  const diff = diffDesignRevisions(designSpec(), renamed);
  const parts = entriesOf(diff, "parts");

  assert.deepEqual(parts.map((entry) => entry.path), ["parts.head.name"]);
  assert.equal(parts[0].kind, "changed");
  assert.equal(parts[0].before, "头部");
  assert.equal(parts[0].after, "大头");
  assert.equal(parts.filter((entry) => entry.kind === "added").length, 0);
  assert.equal(parts.filter((entry) => entry.kind === "removed").length, 0);
  assert.equal(parts.filter((entry) => entry.path.endsWith(".quantity")).length, 0);
});

test("added and removed parts are reported once each with their own name", () => {
  const base = designSpec();
  const withArm = designSpec({
    parts: [
      base.parts[0],
      {
        id: "arm",
        name: "手臂",
        quantity: 2,
        targetDimensionsMm: { x: 30, y: 70, z: 30 },
        mainAxis: "y",
        startSide: "negative",
        paletteId: "orange",
        construction: "crochet"
      }
    ]
  });

  const added = entriesOf(diffDesignRevisions(base, withArm), "parts");
  assert.deepEqual(added.map((entry) => [entry.kindLabel, entry.label, entry.after]), [["新增", "手臂", "×2"]]);

  const removed = entriesOf(diffDesignRevisions(withArm, base), "parts");
  assert.deepEqual(removed.map((entry) => [entry.kindLabel, entry.label]), [["删除", "手臂"]]);
});

test("part field changes are labelled with the part name and the field name", () => {
  const changed = designSpec({
    parts: [{
      ...designSpec().parts[0],
      quantity: 2,
      targetDimensionsMm: { x: 100, y: 86, z: 88 },
      mainAxis: "z",
      paletteId: null
    }]
  });
  const parts = entriesOf(diffDesignRevisions(designSpec(), changed), "parts");
  const paths = parts.map((entry) => entry.path);

  assert.ok(paths.includes("parts.head.quantity"));
  assert.ok(paths.includes("parts.head.targetDimensionsMm.x"));
  assert.ok(paths.includes("parts.head.mainAxis"));
  assert.ok(paths.includes("parts.head.paletteId"));
  assert.ok(parts.every((entry) => entry.label.startsWith("头部 · ")));

  const quantity = parts.find((entry) => entry.path === "parts.head.quantity");
  assert.equal(quantity.before, "×1");
  assert.equal(quantity.after, "×2");

  const color = parts.find((entry) => entry.path === "parts.head.paletteId");
  assert.equal(color.after, "未指定");
});

test("comparing works in both directions and never mutates its inputs", () => {
  const left = designSpec();
  const right = designSpec({ pose: "站姿" });
  const leftCopy = structuredClone(left);
  const rightCopy = structuredClone(right);

  const forward = diffDesignRevisions(left, right);
  const backward = diffDesignRevisions(right, left);

  assert.equal(forward.hasChanges, true);
  assert.equal(backward.hasChanges, true);
  assert.equal(entriesOf(forward, "basics")[0].after, "站姿");
  assert.equal(entriesOf(backward, "basics")[0].after, "坐姿");
  assert.deepEqual(left, leftCopy);
  assert.deepEqual(right, rightCopy);
});

test("a colour that only differs in letter case is not reported as a change", () => {
  const upper = designSpec({ palette: [{ id: "orange", label: "主体橙", hex: "#C96832" }] });
  const lower = designSpec({ palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }] });
  assert.equal(diffDesignRevisions(upper, lower).hasChanges, false);

  const real = designSpec({ palette: [{ id: "orange", label: "主体橙", hex: "#b85a28" }] });
  const changed = entriesOf(diffDesignRevisions(upper, real), "palette");
  assert.deepEqual(changed.map((entry) => entry.path), ["palette.orange.hex"]);
});

function conceptAsset(overrides = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    projectId: "11111111-1111-4111-8111-111111111111",
    revision: 1,
    designRevision: 3,
    role: "primary",
    source: "user-upload",
    status: "candidate",
    mediaType: "image/png",
    byteLength: 1024,
    sha256: "a".repeat(64),
    unclearRegions: [],
    provider: null,
    referenceHashes: [],
    createdAt: "2026-08-23T10:00:00.000Z",
    selectedAt: null,
    ...overrides
  };
}

test("concept roles and statuses are labelled in Chinese and never rely on colour alone", () => {
  for (const role of ["primary", "front", "side", "back", "other"]) {
    assert.ok(describeConceptRole(role).length > 0, role);
  }
  assert.equal(describeConceptRole("primary"), "主参考图");
  assert.equal(describeConceptRole("unknown-role"), "其他视图");

  const labels = ["candidate", "selected", "rejected"].map((status) => describeConceptStatus(status));
  assert.equal(new Set(labels.map((item) => item.label)).size, 3);
  assert.equal(new Set(labels.map((item) => item.mark)).size, 3);
  assert.equal(describeConceptStatus("whatever").label, "未知状态");
});

test("the source line names the uploader or the simulator and exposes the seed", () => {
  assert.equal(describeConceptSource(conceptAsset()), "你上传的");
  assert.equal(
    describeConceptSource(conceptAsset({
      source: "provider",
      provider: { name: "fake", model: "fixture-v1", promptVersion: "concept-v1", seed: 12345 }
    })),
    "本地研究模拟器 · seed 12345"
  );
  assert.equal(
    describeConceptSource(conceptAsset({
      source: "provider",
      provider: { name: "acme", model: "m", promptVersion: "v", seed: 7 }
    })),
    "acme · seed 7"
  );
});

test("the gallery tells the user to confirm a design before anything else", () => {
  const view = buildConceptGalleryView({ status: "ready", items: [], confirmedRevision: null });
  assert.equal(view.kind, "needs-design");
  assert.match(view.message, /确认/);
});

test("the gallery separates loading, failure, empty and ready states", () => {
  assert.equal(buildConceptGalleryView({ status: "loading", confirmedRevision: 3 }).kind, "loading");

  const failed = buildConceptGalleryView({ status: "failed", error: "HTTP 500", confirmedRevision: 3 });
  assert.equal(failed.kind, "failed");
  assert.equal(failed.retryable, true);
  assert.match(failed.message, /HTTP 500/);

  const empty = buildConceptGalleryView({ status: "ready", items: [], confirmedRevision: 3 });
  assert.equal(empty.kind, "empty");
  assert.match(empty.message, /上传|生成/);
});

test("the gallery groups selected, candidate and rejected assets separately", () => {
  const selected = conceptAsset({ id: "s", status: "selected", selectedAt: "2026-08-23T11:00:00.000Z" });
  const candidate = conceptAsset({ id: "c" });
  const rejected = conceptAsset({ id: "r", status: "rejected" });
  const view = buildConceptGalleryView({
    status: "ready",
    items: [candidate, rejected, selected],
    confirmedRevision: 3
  });

  assert.equal(view.kind, "ready");
  assert.deepEqual(view.selected.map((item) => item.id), ["s"]);
  assert.deepEqual(view.candidates.map((item) => item.id), ["c"]);
  assert.deepEqual(view.rejected.map((item) => item.id), ["r"]);
  assert.equal(view.hasSelection, true);
});

test("a gallery with no selection says so, because part planning depends on it", () => {
  const view = buildConceptGalleryView({
    status: "ready",
    items: [conceptAsset()],
    confirmedRevision: 3
  });
  assert.equal(view.hasSelection, false);
  assert.match(view.selectionNotice, /选择/);
});

test("assets belonging to an older design revision are treated as stale, not shown as current", () => {
  const view = buildConceptGalleryView({
    status: "ready",
    items: [conceptAsset({ id: "old", designRevision: 2 }), conceptAsset({ id: "new", designRevision: 3 })],
    confirmedRevision: 3
  });
  assert.deepEqual(view.candidates.map((item) => item.id), ["new"]);
  assert.deepEqual(view.stale.map((item) => item.id), ["old"]);
  assert.match(view.staleNotice, /设计/);
});

function partTask(overrides = {}) {
  return {
    id: "tttttttt-tttt-4ttt-8ttt-tttttttttttt",
    projectId: "11111111-1111-4111-8111-111111111111",
    partPlanRevision: 2,
    partId: "body",
    idempotencyKey: "a".repeat(64),
    status: "draft",
    provider: "manual-upload",
    modelJobId: null,
    cost: { currency: null, amount: 0, estimated: false },
    error: null,
    createdAt: "2026-08-23T10:00:00.000Z",
    updatedAt: "2026-08-23T10:00:00.000Z",
    ...overrides
  };
}

const TASK_PLAN = {
  revision: 2,
  status: "confirmed",
  parts: [
    { id: "body", name: "身体", quantity: 1, construction: "crochet", gaugeWarning: null },
    { id: "arm", name: "手臂", quantity: 2, construction: "crochet", gaugeWarning: null },
    { id: "eyes", name: "安全眼", quantity: 2, construction: "accessory", gaugeWarning: null }
  ]
};

test("every part task status has a distinct label and mark, not colour alone", () => {
  const statuses = ["draft", "awaiting-confirmation", "queued", "running", "succeeded", "failed", "cancelled"];
  const described = statuses.map((status) => describePartTaskStatus(status));
  assert.equal(new Set(described.map((item) => item.label)).size, statuses.length);
  assert.equal(new Set(described.map((item) => item.mark)).size >= 5, true);
  assert.ok(described.every((item) => item.label.length > 0 && item.mark.length > 0));
  assert.equal(describePartTaskStatus("nonsense").label, "未知状态");
});

test("the task view needs a confirmed plan before anything else", () => {
  const view = buildPartTaskView({ status: "ready", items: [], plan: null });
  assert.equal(view.kind, "needs-plan");
  assert.match(view.message, /确认/);

  const draftPlan = buildPartTaskView({ status: "ready", items: [], plan: { ...TASK_PLAN, status: "draft" } });
  assert.equal(draftPlan.kind, "needs-plan");
});

test("the task view separates loading, failure and empty states", () => {
  assert.equal(buildPartTaskView({ status: "loading", plan: TASK_PLAN }).kind, "loading");

  const failed = buildPartTaskView({ status: "failed", error: "HTTP 500", plan: TASK_PLAN });
  assert.equal(failed.kind, "failed");
  assert.equal(failed.retryable, true);

  const empty = buildPartTaskView({ status: "ready", items: [], plan: TASK_PLAN });
  assert.equal(empty.kind, "empty");
  assert.match(empty.message, /创建/);
});

test("tasks are shown with their part name and grouped progress, ignoring older plan revisions", () => {
  const view = buildPartTaskView({
    status: "ready",
    plan: TASK_PLAN,
    items: [
      partTask({ id: "a", partId: "body", status: "succeeded", modelJobId: "job-1" }),
      partTask({ id: "b", partId: "arm", status: "failed", error: { code: "X", message: "拓扑不通过。" } }),
      partTask({ id: "old", partId: "body", partPlanRevision: 1, status: "succeeded", modelJobId: "job-0" })
    ]
  });

  assert.equal(view.kind, "ready");
  assert.deepEqual(view.current.map((item) => item.task.id), ["a", "b"]);
  assert.deepEqual(view.current.map((item) => item.partName), ["身体", "手臂"]);
  assert.deepEqual(view.superseded.map((item) => item.task.id), ["old"]);
  assert.deepEqual(view.progress, { total: 2, succeeded: 1, failed: 1, pending: 0 });
  assert.match(view.supersededNotice, /更早/);
});

test("a task whose part no longer exists still shows something usable", () => {
  const view = buildPartTaskView({
    status: "ready",
    plan: TASK_PLAN,
    items: [partTask({ id: "ghost", partId: "tail" })]
  });
  assert.equal(view.current[0].partName, "tail", "认不出的部件回退到 id，而不是显示空白");
});

test("one failing part does not mark the whole batch as failed", () => {
  const view = buildPartTaskView({
    status: "ready",
    plan: TASK_PLAN,
    items: [
      partTask({ id: "a", partId: "body", status: "succeeded", modelJobId: "job-1" }),
      partTask({ id: "b", partId: "arm", status: "failed", error: { code: "X", message: "拓扑不通过。" } })
    ]
  });
  assert.equal(view.progress.succeeded, 1);
  assert.equal(view.progress.failed, 1);
  assert.equal(view.allSucceeded, false);
  assert.match(view.progressLabel, /1/);
});

test("the pre-submit summary states inputs, parts, provider and cost before anything is created", () => {
  const summary = buildTaskSubmissionSummary({ plan: TASK_PLAN, provider: "manual-upload" });

  assert.equal(summary.provider, "手工上传本机模型");
  assert.equal(summary.costLabel, "本阶段不产生费用");
  assert.equal(summary.planLabel, "部件计划修订 2");
  assert.deepEqual(summary.parts.map((part) => part.name), ["身体", "手臂"]);
  assert.equal(summary.skipped.length, 1, "非钩织辅料不创建任务");
  assert.equal(summary.skipped[0].name, "安全眼");
  assert.match(summary.skippedNotice, /辅料/);
});

test("the available actions follow the state machine, never offering an illegal move", () => {
  assert.deepEqual(nextTaskActions(partTask({ status: "draft" })).map((action) => action.status),
    ["awaiting-confirmation", "cancelled"]);
  assert.deepEqual(nextTaskActions(partTask({ status: "awaiting-confirmation" })).map((action) => action.status),
    ["queued", "draft", "cancelled"]);
  assert.deepEqual(nextTaskActions(partTask({ status: "succeeded", modelJobId: "job-1" })), [],
    "已成功的任务不提供任何改状态的动作");
  assert.ok(nextTaskActions(partTask({ status: "failed", error: { code: "X", message: "y" } }))
    .some((action) => action.status === "draft"));
  assert.ok(nextTaskActions(partTask({ status: "queued" })).every((action) => action.label.length > 0));
});

test("only a queued or running task offers model binding", () => {
  assert.equal(buildPartTaskView({
    status: "ready",
    plan: TASK_PLAN,
    items: [partTask({ status: "queued" })]
  }).current[0].canBindModel, true);

  for (const status of ["draft", "awaiting-confirmation", "succeeded", "failed", "cancelled"]) {
    const task = status === "succeeded"
      ? partTask({ status, modelJobId: "job-1" })
      : status === "failed"
        ? partTask({ status, error: { code: "X", message: "y" } })
        : partTask({ status });
    assert.equal(
      buildPartTaskView({ status: "ready", plan: TASK_PLAN, items: [task] }).current[0].canBindModel,
      false,
      status
    );
  }
});

test("过期判断优先采用服务端推导出来的 invalidation", () => {
  const view = buildConceptGalleryView({
    status: "ready",
    confirmedRevision: 3,
    items: [
      conceptAsset({
        id: "same-revision-but-stale",
        designRevision: 3,
        invalidation: { stale: true, reasons: ["DESIGN_CHANGED"], messages: ["设计规格已经改动。"], requiresReselection: false }
      }),
      conceptAsset({
        id: "fresh",
        designRevision: 3,
        invalidation: { stale: false, reasons: [], messages: [], requiresReselection: false }
      })
    ]
  });
  assert.deepEqual(view.stale.map((item) => item.id), ["same-revision-but-stale"]);
  assert.deepEqual(view.candidates.map((item) => item.id), ["fresh"]);
});

test("已选概念图过期时明确要求重新确认，而不是只说没选图", () => {
  const view = buildConceptGalleryView({
    status: "ready",
    confirmedRevision: 3,
    items: [
      conceptAsset({
        id: "was-selected",
        status: "selected",
        selectedAt: "2026-08-23T11:00:00.000Z",
        invalidation: {
          stale: true,
          reasons: ["DESIGN_CHANGED"],
          messages: ["设计规格已经改动。"],
          requiresReselection: true
        }
      })
    ]
  });
  assert.equal(view.hasSelection, false, "过期的选择不再算作有效选择");
  assert.match(view.reselectionNotice, /重新/);
  assert.deepEqual(view.stale.map((item) => item.id), ["was-selected"]);
});

test("没有过期的选择时不显示重新确认提示", () => {
  const view = buildConceptGalleryView({
    status: "ready",
    confirmedRevision: 3,
    items: [conceptAsset({ id: "s", status: "selected", selectedAt: "2026-08-23T11:00:00.000Z" })]
  });
  assert.equal(view.reselectionNotice, null);
  assert.equal(view.hasSelection, true);
});

test("部件任务带上过期原因，模型过期也如实说明", () => {
  const view = buildPartTaskView({
    status: "ready",
    plan: TASK_PLAN,
    items: [
      partTask({
        id: "a",
        partId: "body",
        status: "succeeded",
        modelJobId: "job-1",
        invalidation: {
          stale: true,
          reasons: ["PART_PLAN_CHANGED"],
          messages: ["该部件在最新确认的部件计划里已经改动，模型需要重新生成。"],
          modelStale: true
        }
      }),
      partTask({ id: "b", partId: "arm" })
    ]
  });

  const stale = view.current.find((item) => item.task.id === "a");
  assert.equal(stale.stale, true);
  assert.equal(stale.modelStale, true);
  assert.match(stale.staleMessage, /重新生成/);

  const fresh = view.current.find((item) => item.task.id === "b");
  assert.equal(fresh.stale, false);
  assert.equal(fresh.staleMessage, null);

  assert.match(view.staleNotice, /过期/);
  assert.equal(view.staleCount, 1);
});

test("已过期的成功任务不再算进「全部完成」", () => {
  const view = buildPartTaskView({
    status: "ready",
    plan: TASK_PLAN,
    items: [
      partTask({
        id: "a",
        partId: "body",
        status: "succeeded",
        modelJobId: "job-1",
        invalidation: { stale: true, reasons: ["PART_PLAN_STALE"], messages: ["上游部件计划已过期。"], modelStale: true }
      })
    ]
  });
  assert.equal(view.allSucceeded, false, "过期的成功结果不能让界面宣称全部完成");
});

test("没有任何过期时不显示过期提示", () => {
  const view = buildPartTaskView({
    status: "ready",
    plan: TASK_PLAN,
    items: [partTask({ id: "a", partId: "body" })]
  });
  assert.equal(view.staleNotice, null);
  assert.equal(view.staleCount, 0);
});

test("部件计划过期时给出可直接展示的横幅，未过期时没有横幅", () => {
  assert.equal(describePlanInvalidation(null), null);
  assert.equal(describePlanInvalidation({ invalidation: { stale: false, reasons: [], messages: [] } }), null);

  const banner = describePlanInvalidation({
    invalidation: {
      stale: true,
      reasons: ["CONCEPT_RESELECTED"],
      messages: ["已选概念图已经更换，部件计划需要照新图重新确认。"]
    }
  });
  assert.match(banner, /概念图/);
});

test("项目包视图只摆不算——完整与否直接照包里的结论", () => {
  const complete = buildProjectPackageView({
    status: "ready",
    package: {
      patterns: [{ partId: "body" }, { partId: "head" }],
      assembly: { revision: 1 },
      bom: { revision: 2, confidence: "C" },
      completeness: { complete: true, missing: [] }
    }
  });
  assert.equal(complete.state, "内容完整");
  assert.deepEqual(complete.rows, []);
  assert.match(complete.summary, /图解 2 份/);
  assert.match(complete.summary, /BOM 第 2 版/);
  assert.equal(complete.canExport, true);
});

test("缺口在页面上按严重程度分开显示", () => {
  const view = buildProjectPackageView({
    status: "ready",
    package: {
      patterns: [{ partId: "body" }],
      assembly: null,
      bom: null,
      completeness: {
        complete: false,
        missing: [
          { area: "assembly", level: "blocking", reason: "还没有装配说明。" },
          { area: "bom", level: "advisory", reason: "设计规格只记录数量。" }
        ]
      }
    }
  });
  assert.equal(view.state, "缺 1 项");
  assert.equal(view.rows[0].mark, "×");
  assert.equal(view.rows[0].tone, "blocked");
  assert.equal(view.rows[0].area, "装配说明");
  assert.equal(view.rows[1].mark, "!");
  assert.equal(view.rows[1].tone, "neutral");
  // 不完整照样能导草稿——这是计划退出门槛第 14 条。
  assert.equal(view.canExport, true);
});

test("一份图解都没有时不给导出", () => {
  const view = buildProjectPackageView({
    status: "ready",
    package: { patterns: [], assembly: null, bom: null, completeness: { complete: false, missing: [] } }
  });
  assert.equal(view.canExport, false);
});

test("加载中与出错各有各的说法，不混成一句「暂无数据」", () => {
  assert.equal(buildProjectPackageView({ status: "loading" }).state, "加载中");
  const failed = buildProjectPackageView({ status: "error", error: new Error("读不到项目。") });
  assert.equal(failed.state, "读不到");
  assert.equal(failed.summary, "读不到项目。");
  assert.equal(failed.canExport, false);
});

// ---- E-09：称重与校准的页面视图 ----

const comparisonReport = (overrides = {}) => ({
  comparison: {
    comparable: true,
    reason: null,
    colors: [{
      paletteId: "orange",
      materialProfileId: "33333333-3333-4333-8333-333333333333",
      colorCode: "橙 402",
      estimatedGrams: 50,
      actualGrams: 57.4,
      reworkGrams: 0,
      includesSeaming: true,
      errorPercent: 14.8,
      notes: []
    }],
    stuffing: {
      estimatedGrams: 27,
      actualGrams: 31.2,
      stuffingLevel: "standard",
      errorPercent: 15.56,
      notes: []
    },
    total: { estimatedGrams: 50, actualGrams: 57.4, errorPercent: 14.8, partial: false },
    ...overrides
  }
});

test("三列的每个数都直接来自服务端的 comparison，页面不自己算", () => {
  const view = buildWeighingComparisonView(comparisonReport());
  const row = view.rows[0];
  assert.equal(row.estimated, "50 g");
  assert.equal(row.actual, "57.4 g");
  assert.equal(row.error, "+14.80%");
  assert.equal(view.total.error, "+14.80%");
});

test("误差有**文字**表达，不只靠颜色——符号和方向都在文本里", () => {
  const over = buildWeighingComparisonView(comparisonReport()).rows[0];
  assert.match(over.error, /^\+/, "正负号必须在文本里");
  assert.equal(over.errorLabel, "实际偏高");

  const under = buildWeighingComparisonView(comparisonReport({
    colors: [{ ...comparisonReport().comparison.colors[0], errorPercent: -20 }],
    total: { estimatedGrams: 50, actualGrams: 40, errorPercent: -20, partial: false }
  })).rows[0];
  assert.match(under.error, /^−/);
  assert.equal(under.errorLabel, "实际偏低");
  // 颜色是冗余的第二条线索，不是唯一线索。
  assert.equal(under.errorTone, "under");
});

test("估算为空时用文字说清楚，不和「口径对不上」混成同一个「—」", () => {
  const view = buildWeighingComparisonView(comparisonReport({
    colors: [{
      ...comparisonReport().comparison.colors[0],
      estimatedGrams: null,
      errorPercent: null,
      notes: ["估算尚无依据（BOM 这一项是 D 级，没有给出克数）。"]
    }],
    total: { estimatedGrams: null, actualGrams: 57.4, errorPercent: null, partial: true }
  }));
  const row = view.rows[0];
  assert.equal(row.estimated, "尚无估算");
  assert.equal(row.actual, "57.4 g", "实际值是量出来的，照给");
  assert.equal(row.error, "无法比较");
  // 两种「空」对用户意味着不同的下一步，所以原因要摆出来。
  assert.match(row.notes[0], /尚无依据/);
  assert.match(view.notice, /合计只给出实际值/);
});

test("口径与返工在行里各占一格，不混进实际值", () => {
  const view = buildWeighingComparisonView(comparisonReport({
    colors: [{ ...comparisonReport().comparison.colors[0], includesSeaming: false, reworkGrams: 6.3 }]
  }));
  assert.equal(view.rows[0].scope, "不含缝合用线");
  assert.equal(view.rows[0].rework, "返工另计 6.3 g");
  assert.equal(view.rows[0].actual, "57.4 g", "返工不并进实际值");
});

test("整份无法比较时只说原因，不摆一张空表", () => {
  const view = buildWeighingComparisonView({
    comparison: { comparable: false, reason: "找不到第 3 版 BOM。", colors: [], stuffing: null, total: {} }
  });
  assert.equal(view.comparable, false);
  assert.deepEqual(view.rows, []);
  assert.equal(view.notice, "找不到第 3 版 BOM。");
});

test("填充棉单独一行，没称时那一节就是空的", () => {
  assert.equal(buildWeighingComparisonView(comparisonReport()).stuffing.error, "+15.56%");
  assert.equal(
    buildWeighingComparisonView(comparisonReport({ stuffing: null })).stuffing,
    null
  );
});

test("清单里的样本数只数已采信的", () => {
  const view = buildWeighingListView({
    status: "ready",
    listing: {
      items: [
        { revision: 1, status: "pending-review", outcome: "completed", testerName: "王老师", weighedAt: "x", bomRevision: 3 },
        { revision: 2, status: "accepted", outcome: "completed", testerName: "王老师", weighedAt: "x", bomRevision: 3 }
      ],
      acceptedCount: 1,
      errors: { sampleCount: 0, meanAbsoluteErrorPercent: null }
    }
  });
  assert.match(view.state, /已采信 1/);
  assert.equal(view.rows[0].statusLabel, "待复核");
  assert.equal(view.rows[1].statusLabel, "已采信");
  // 采信了但没有可比样本时如实说，不给一个 0%。
  assert.match(view.summary, /还没有可比的样本/);
});

test("有可比样本时清单给出平均绝对误差", () => {
  const view = buildWeighingListView({
    status: "ready",
    listing: {
      items: [{ revision: 1, status: "accepted", outcome: "completed", testerName: "王", weighedAt: "x", bomRevision: 3 }],
      acceptedCount: 1,
      errors: { sampleCount: 1, meanAbsoluteErrorPercent: 14.8 }
    }
  });
  assert.match(view.summary, /14\.8%/);
});

test("中途停下的记录在清单里说得出来", () => {
  const view = buildWeighingListView({
    status: "ready",
    listing: {
      items: [{ revision: 1, status: "rejected", outcome: "blocked", testerName: "王", weighedAt: "x", bomRevision: 3 }],
      acceptedCount: 0
    }
  });
  assert.equal(view.rows[0].outcomeLabel, "中途停下");
  assert.equal(view.rows[0].statusLabel, "已否决");
});

test("建议页把「推不出四个针法系数」摆在同样显眼的位置", () => {
  const view = buildCalibrationSuggestionView({
    basedOn: { weighings: [], sampleCount: 2 },
    groups: [{
      materialProfileId: "33333333-3333-4333-8333-333333333333",
      includesSeaming: true,
      sampleCount: 2,
      blendedGramsPerStitch: { value: 0.0478, unit: "gram-per-stitch", sampleCount: 2 },
      correctionFactor: null,
      missing: ["这一组没有一个样本有估算值（BOM 是 D 级），算不出修正系数。"]
    }],
    cannotSeparate: { keys: ["mr", "sc", "inc", "dec"], reason: "一个方程解不出四个未知数。" }
  });
  assert.equal(view.cannotSeparate.keys, "mr、sc、inc、dec");
  assert.match(view.cannotSeparate.reason, /解不出/);
  assert.match(view.groups[0].blended, /0\.0478 克\/针/);
  assert.match(view.groups[0].correction, /算不出/);
  // 页面只呈现，不提供「一键采纳」——采纳是人工把它填进系数表。
  assert.match(view.summary, /人工/);
});

test("样本不足时建议页明说暂不给出", () => {
  const view = buildCalibrationSuggestionView({
    basedOn: { weighings: [], sampleCount: 1 },
    groups: [{
      materialProfileId: "x",
      includesSeaming: true,
      sampleCount: 1,
      blendedGramsPerStitch: null,
      correctionFactor: null,
      missing: ["样本不足：这一组有 1 个可用样本，还差 1 个。"]
    }],
    cannotSeparate: { keys: ["mr"], reason: "…" }
  });
  assert.equal(view.state, "样本不足");
  assert.equal(view.groups[0].blended, "样本不足，暂不给出");
  assert.match(view.groups[0].missing[0], /还差 1 个/);
});

test("表单初始状态一律留空——重量与口径只有拿着秤的人知道", () => {
  const form = buildWeighingFormState({
    lockedInputs: { bomRevision: 3 },
    colors: [{ paletteId: "orange", materialProfileId: "x", colorCode: "橙 402" }],
    unmappedColors: ["cream"]
  });
  const row = form.colors[0];
  assert.equal(row.label, "橙 402");
  assert.equal(row.startGrams, "");
  assert.equal(row.consumedGrams, "");
  assert.equal(row.includesSeaming, null, "口径没有默认值");
  assert.deepEqual(form.unmappedColors, ["cream"]);
});

test("**表单不替用户算消耗量**——那是这份记录里唯一能发现抄错的地方", () => {
  const form = buildWeighingFormState({
    colors: [{ paletteId: "orange", materialProfileId: "x", colorCode: "橙 402" }]
  });
  form.colors[0].startGrams = "100";
  form.colors[0].remainingGrams = "42.6";
  const payload = buildWeighingPayload(form, { testerName: "王老师", precisionGrams: "0.1" });
  // 自动相减会把一次抄错的剩余重量变成一个看起来完全正常的消耗量。
  assert.equal(payload.colors[0].consumedGrams, null);
  assert.equal(payload.colors[0].startGrams, 100);
  assert.equal(payload.colors[0].remainingGrams, 42.6);
});

test("请求体不补任何默认值——漏填就留空，让服务端说缺什么", () => {
  const form = buildWeighingFormState({
    colors: [{ paletteId: "orange", materialProfileId: "x", colorCode: "橙 402" }]
  });
  const payload = buildWeighingPayload(form, {});
  assert.equal(payload.colors[0].includesSeaming, null, "口径不能被补成 false");
  assert.equal(payload.colors[0].reworkGrams, null, "返工不能被补成 0");
  assert.equal(payload.scale.precisionGrams, null);
  assert.equal(payload.stuffing, null, "没填填充就是没填，不是 0 克");
});

test("填了的值原样带过去，包括口径与返工", () => {
  const form = buildWeighingFormState({
    colors: [{ paletteId: "orange", materialProfileId: "x", colorCode: "橙 402" }]
  });
  Object.assign(form.colors[0], {
    startGrams: "100",
    remainingGrams: "42.6",
    consumedGrams: "57.4",
    includesSeaming: false,
    reworkGrams: "6.3"
  });
  const payload = buildWeighingPayload(form, {
    testerName: "王老师",
    precisionGrams: "0.1",
    scaleModel: "某电子秤",
    stuffingGrams: "31.2",
    stuffingLevel: "firm",
    outcome: "blocked",
    notes: "停在第 12 圈。"
  });
  assert.equal(payload.colors[0].consumedGrams, 57.4);
  assert.equal(payload.colors[0].includesSeaming, false);
  assert.equal(payload.colors[0].reworkGrams, 6.3);
  assert.deepEqual(payload.stuffing, { consumedGrams: 31.2, stuffingLevel: "firm" });
  assert.equal(payload.outcome, "blocked");
  assert.equal(payload.notes, "停在第 12 圈。");
});
