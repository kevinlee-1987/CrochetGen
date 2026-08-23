const ACTIVE_CREATIVE_PROJECT_KEY = "crochetgen.activeCreativeProjectId";

export const WORKSPACES = ["creative", "design", "parts"];

const PROJECT_STATUS_LABELS = {
  draft: { label: "草稿", tone: "neutral" },
  designing: { label: "设计中", tone: "running" },
  design_ready: { label: "待确认设计", tone: "attention" },
  design_confirmed: { label: "设计已确认", tone: "ready" },
  archived: { label: "已归档", tone: "archived" }
};

export function normalizeWorkspace(value) {
  return WORKSPACES.includes(value) ? value : "creative";
}

export function describeProjectStatus(status) {
  return PROJECT_STATUS_LABELS[status] ?? { label: "未知状态", tone: "neutral" };
}

export function formatRevisionSummary(project) {
  const active = project?.activeDesignRevision ?? null;
  if (active === null) return "尚无设计修订";
  const confirmed = project?.confirmedDesignRevision ?? null;
  if (confirmed === active) return `修订 ${active} · 已确认`;
  if (confirmed === null) return `修订 ${active} · 草稿`;
  return `修订 ${active} · 草稿 · 需要重新确认（已确认修订 ${confirmed}）`;
}

export function recommendNextStep(project) {
  if (!project) return { workspace: "creative", label: "先创建一个创意项目。" };
  if (project.status === "archived") {
    return { workspace: "creative", label: "项目已归档，仅供查阅；新建项目可继续设计。" };
  }
  if (project.activeDesignRevision === null) {
    return { workspace: "creative", label: "在创意工作区描述你想钩的玩偶。" };
  }
  if (project.status === "design_confirmed") {
    return { workspace: "parts", label: "设计已确认，去部件工作区规划部件与生成顺序。" };
  }
  if (project.status === "design_ready") {
    return { workspace: "design", label: "设计规格已完整，去设计工作区确认这一版修订。" };
  }
  return { workspace: "design", label: "去设计工作区补全缺失的尺寸、颜色和部件。" };
}

export function buildProjectListView({ status, items = [], error = null } = {}) {
  if (status === "loading") {
    return { kind: "loading", message: "正在读取创意项目…" };
  }
  if (status === "failed") {
    return {
      kind: "failed",
      message: `无法读取创意项目：${error instanceof Error ? error.message : String(error)}`,
      retryable: true
    };
  }
  if (!items.length) {
    return { kind: "empty", message: "还没有创意项目。用下面的表单描述一个想法，就能开始。" };
  }
  return {
    kind: "ready",
    active: items.filter((item) => item.status !== "archived"),
    archived: items.filter((item) => item.status === "archived")
  };
}

export const MESSAGE_MAX_LENGTH = 5000;

const LOCAL_PROVIDER_LABEL = "本地研究模拟器";

export function describeProviderLabel(provider) {
  const name = provider?.name ?? "fake";
  return name === "fake" ? LOCAL_PROVIDER_LABEL : name;
}

export function validateMessageDraft(rawContent) {
  const content = String(rawContent ?? "").trim();
  if (!content) return { ok: false, message: "创意消息不能为空，请描述你想钩的玩偶。" };
  if (content.length > MESSAGE_MAX_LENGTH) {
    return { ok: false, message: `创意消息最多 5,000 个字符，当前 ${content.length} 个。` };
  }
  return { ok: true, content };
}

const RECOVERY_BY_CODE = {
  CREATIVE_NETWORK_FAILED: {
    advice: "网络请求没有送达，服务端可能还未收到。重试会复用同一请求 ID，不会重复生成修订。",
    retryMode: "same-request"
  },
  CREATIVE_PROVIDER_TIMEOUT: {
    advice: "本地研究模拟器超时，没有创建新修订。重试会用新的请求 ID 再跑一次。",
    retryMode: "new-request"
  },
  CREATIVE_PROVIDER_FAILED: {
    advice: "本地研究模拟器返回了无法使用的建议，活动修订未改变。重试会用新的请求 ID 再跑一次。",
    retryMode: "new-request"
  },
  DESIGN_REVISION_CONFLICT: {
    advice: "设计已在其他页面更新，先刷新比较两个版本，再决定是否重新提交。",
    retryMode: "refresh"
  },
  INVALID_PROJECT_INPUT: {
    advice: "消息内容不符合要求，请修改后重新发送。",
    retryMode: "edit"
  },
  INVALID_STATE_TRANSITION: {
    advice: "项目已归档，不能继续生成设计建议；可新建项目继续。",
    retryMode: "none"
  }
};

export function describeRecovery(error) {
  const code = error?.code ?? "CREATIVE_REQUEST_FAILED";
  const known = RECOVERY_BY_CODE[code];
  const advice = code === "DESIGN_REVISION_CONFLICT" && Number.isInteger(error?.currentRevision)
    ? `设计已在其他页面更新到修订 ${error.currentRevision}，先刷新比较两个版本，再决定是否重新提交。`
    : known?.advice ?? "请求失败，请稍后重试；重试会使用新的请求 ID。";
  const retryMode = known?.retryMode ?? "new-request";
  return { code, advice, retryMode, reusesRequestId: retryMode === "same-request" };
}

export function buildMessageView(message) {
  const base = {
    id: message?.id ?? null,
    createdAt: message?.createdAt ?? null,
    missingInformation: [],
    providerLabel: null,
    revisionLabel: null,
    recovery: null
  };
  if (message?.role === "user") {
    return { ...base, kind: "user", roleLabel: "你", text: message.content ?? "" };
  }
  if (message?.status === "failed") {
    return {
      ...base,
      kind: "failed",
      roleLabel: LOCAL_PROVIDER_LABEL,
      text: message.error?.message ?? message.content ?? "生成设计建议失败。",
      recovery: describeRecovery(message.error ?? {})
    };
  }
  return {
    ...base,
    kind: "assistant",
    roleLabel: describeProviderLabel(message?.provider),
    text: message?.content ?? "",
    missingInformation: (message?.missingInformation ?? []).slice(0, 3),
    providerLabel: describeProviderLabel(message?.provider),
    revisionLabel: Number.isInteger(message?.designRevision) ? `修订 ${message.designRevision}` : null
  };
}

export function pickRestorableProjectId({ items = [], storedId = null } = {}) {
  const restorable = [...items]
    .filter((item) => item && item.status !== "archived")
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  if (storedId && restorable.some((item) => item.id === storedId)) return storedId;
  return restorable[0]?.id ?? null;
}

async function creativeJson(response) {
  const body = await response.json().catch(() => ({ message: `HTTP ${response.status}` }));
  if (!response.ok) {
    const error = new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
    error.code = body.code ?? "CREATIVE_REQUEST_FAILED";
    error.fieldErrors = Array.isArray(body.fieldErrors) ? body.fieldErrors : [];
    error.currentRevision = body.currentRevision ?? null;
    throw error;
  }
  return body;
}

export const DESIGN_FIELD_SOURCES = [
  "name",
  "promptSummary",
  "targetDimensionsMm",
  "style",
  "pose",
  "difficulty",
  "palette",
  "parts",
  "accessories"
];

const FIELD_SOURCE_LABELS = {
  "user-entered": "用户输入",
  "ai-suggested": "AI 建议",
  "user-confirmed": "用户确认"
};

const DIMENSION_KEYS = ["height", "width", "depth"];
const DIMENSION_LABELS = { height: "高度", width: "宽度", depth: "深度" };
const STYLE_SEPARATOR = /[、,，\n]+/;

export function describeFieldSource(source) {
  return FIELD_SOURCE_LABELS[source] ?? "未标注";
}

export function buildDesignFormState(designSpec) {
  const dimensions = designSpec?.targetDimensionsMm ?? {};
  return {
    name: designSpec?.name ?? "",
    promptSummary: designSpec?.promptSummary ?? "",
    height: dimensions.height === null || dimensions.height === undefined ? "" : String(dimensions.height),
    width: dimensions.width === null || dimensions.width === undefined ? "" : String(dimensions.width),
    depth: dimensions.depth === null || dimensions.depth === undefined ? "" : String(dimensions.depth),
    style: (designSpec?.style ?? []).join("、"),
    pose: designSpec?.pose ?? "",
    difficulty: designSpec?.difficulty ?? "unspecified"
  };
}

function parseStyle(value) {
  return String(value ?? "").split(STYLE_SEPARATOR).map((entry) => entry.trim()).filter(Boolean);
}

function parseDimension(value) {
  const text = String(value ?? "").trim();
  if (!text) return { ok: true, value: null };
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return { ok: false, value: null };
  return { ok: true, value: parsed };
}

export function validateDesignDraft(values) {
  const fieldErrors = [];
  const name = String(values?.name ?? "").trim();
  if (name.length > 100) fieldErrors.push({ path: "name", message: "项目名称最多 100 个字符。" });
  if (String(values?.promptSummary ?? "").trim().length > 2000) {
    fieldErrors.push({ path: "promptSummary", message: "创意摘要最多 2,000 个字符。" });
  }
  for (const key of DIMENSION_KEYS) {
    const parsed = parseDimension(values?.[key]);
    if (!parsed.ok) {
      fieldErrors.push({ path: `targetDimensionsMm.${key}`, message: `${DIMENSION_LABELS[key]}必须是数字。` });
      continue;
    }
    if (parsed.value !== null && (parsed.value < 10 || parsed.value > 2000)) {
      fieldErrors.push({
        path: `targetDimensionsMm.${key}`,
        message: `${DIMENSION_LABELS[key]}必须在 10 至 2,000 毫米之间。`
      });
    }
  }
  const style = parseStyle(values?.style);
  if (style.length > 12) fieldErrors.push({ path: "style", message: "风格标签最多 12 个。" });
  if (style.some((entry) => entry.length > 40)) {
    fieldErrors.push({ path: "style", message: "每个风格标签最多 40 个字符。" });
  }
  if (String(values?.pose ?? "").trim().length > 80) {
    fieldErrors.push({ path: "pose", message: "姿态最多 80 个字符。" });
  }
  return { ok: fieldErrors.length === 0, fieldErrors, firstErrorPath: fieldErrors[0]?.path ?? null };
}

export function validateDesignConfirmation(values, baseSpec) {
  const draft = validateDesignDraft(values);
  const fieldErrors = [...draft.fieldErrors];
  const has = (path) => fieldErrors.some((error) => error.path === path);
  const push = (path, message) => {
    if (!has(path)) fieldErrors.push({ path, message });
  };

  if (!String(values?.name ?? "").trim()) push("name", "确认设计前必须填写项目名称。");
  if (!String(values?.promptSummary ?? "").trim()) push("promptSummary", "确认设计前必须填写创意摘要。");
  for (const key of DIMENSION_KEYS) {
    const parsed = parseDimension(values?.[key]);
    if (parsed.ok && parsed.value === null) {
      push(`targetDimensionsMm.${key}`, `确认设计前必须填写${DIMENSION_LABELS[key]}。`);
    }
  }
  if (!parseStyle(values?.style).length) push("style", "确认设计前至少需要 1 个风格标签。");
  if (!String(values?.pose ?? "").trim()) push("pose", "确认设计前必须填写姿态。");
  if (!(baseSpec?.palette ?? []).length) push("palette", "确认设计前至少需要 1 种颜色。");
  if (!(baseSpec?.parts ?? []).length) push("parts", "确认设计前至少需要 1 个部件。");

  const order = [
    "name",
    "promptSummary",
    ...DIMENSION_KEYS.map((key) => `targetDimensionsMm.${key}`),
    "style",
    "pose",
    "difficulty",
    "palette",
    "parts"
  ];
  fieldErrors.sort((left, right) => order.indexOf(left.path) - order.indexOf(right.path));
  return { ok: fieldErrors.length === 0, fieldErrors, firstErrorPath: fieldErrors[0]?.path ?? null };
}

export function buildDesignSpecPayload(values, baseSpec) {
  const previous = buildDesignFormState(baseSpec);
  const style = parseStyle(values?.style);
  const payload = {
    name: String(values?.name ?? "").trim(),
    promptSummary: String(values?.promptSummary ?? "").trim(),
    targetDimensionsMm: Object.fromEntries(
      DIMENSION_KEYS.map((key) => [key, parseDimension(values?.[key]).value])
    ),
    style,
    pose: String(values?.pose ?? "").trim(),
    difficulty: values?.difficulty ?? "unspecified",
    palette: structuredClone(baseSpec?.palette ?? []),
    parts: structuredClone(baseSpec?.parts ?? []),
    accessories: structuredClone(baseSpec?.accessories ?? []),
    fieldSources: {}
  };

  const editedFields = {
    name: values?.name !== previous.name,
    promptSummary: values?.promptSummary !== previous.promptSummary,
    targetDimensionsMm: DIMENSION_KEYS.some((key) => values?.[key] !== previous[key]),
    style: values?.style !== previous.style,
    pose: values?.pose !== previous.pose,
    difficulty: values?.difficulty !== previous.difficulty,
    palette: false,
    parts: false,
    accessories: false
  };
  for (const field of DESIGN_FIELD_SOURCES) {
    payload.fieldSources[field] = editedFields[field]
      ? "user-entered"
      : baseSpec?.fieldSources?.[field] ?? "user-entered";
  }
  return payload;
}

export function describeConfirmState(designSpec) {
  if (!designSpec) {
    return { confirmed: false, label: "尚无设计修订", mark: "—", detail: "先在创意工作区生成或手工保存一版设计。" };
  }
  if (designSpec.status === "confirmed") {
    return {
      confirmed: true,
      label: "已确认",
      mark: "✓",
      detail: `修订 ${designSpec.revision} 已于 ${designSpec.confirmedAt} 锁定。`
    };
  }
  return {
    confirmed: false,
    label: "草稿（未确认）",
    mark: "○",
    detail: `修订 ${designSpec.revision} 仍是草稿，确认后才会锁定。`
  };
}

export function formatSavedAt(designSpec) {
  return `已保存为修订 ${designSpec.revision} · ${designSpec.createdAt}`;
}

async function creativeFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (cause) {
    const error = new Error("网络请求没有送达服务端。");
    error.code = "CREATIVE_NETWORK_FAILED";
    error.cause = cause;
    throw error;
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function readStoredProjectId() {
  try {
    return localStorage.getItem(ACTIVE_CREATIVE_PROJECT_KEY);
  } catch {
    return null;
  }
}

function writeStoredProjectId(projectId) {
  try {
    if (projectId) localStorage.setItem(ACTIVE_CREATIVE_PROJECT_KEY, projectId);
    else localStorage.removeItem(ACTIVE_CREATIVE_PROJECT_KEY);
  } catch {
    // 隐私模式下无法写入时忽略，仅失去刷新恢复能力。
  }
}

export function mountCreativeWorkspace(root = document) {
  const section = root.querySelector("#creative-workspace");
  if (!section) return null;

  const workspaceControls = [...root.querySelectorAll("[data-creative-workspace]")];
  const tabs = workspaceControls.filter((control) => control.classList.contains("creative-tab"));
  const panels = new Map(WORKSPACES.map((workspace) => [
    workspace,
    root.querySelector(`#creative-panel-${workspace}`)
  ]));
  const statusBar = root.querySelector("#creative-status-bar");
  const statusName = root.querySelector("#creative-status-name");
  const statusSave = root.querySelector("#creative-status-save");
  const statusRevision = root.querySelector("#creative-status-revision");
  const statusNext = root.querySelector("#creative-status-next");
  const projectList = root.querySelector("#creative-project-list");
  const projectForm = root.querySelector("#creative-project-form");
  const projectNameInput = root.querySelector("#creative-project-name");
  const projectIdeaInput = root.querySelector("#creative-project-idea");
  const projectSubmit = root.querySelector("#creative-project-submit");
  const projectStatus = root.querySelector("#creative-project-status");
  const refreshButton = root.querySelector("#refresh-creative-projects");
  const conversation = root.querySelector("#creative-conversation");
  const messageList = root.querySelector("#creative-message-list");
  const messageForm = root.querySelector("#creative-message-form");
  const messageInput = root.querySelector("#creative-message-input");
  const messageCount = root.querySelector("#creative-message-count");
  const messageSubmit = root.querySelector("#creative-message-submit");
  const messageStatus = root.querySelector("#creative-message-status");

  const designEmpty = root.querySelector("#design-empty");
  const designEditor = root.querySelector("#design-editor");
  const designForm = root.querySelector("#design-form");
  const designStatus = root.querySelector("#design-status");
  const designSave = root.querySelector("#design-save");
  const designConfirm = root.querySelector("#design-confirm");
  const designConfirmPreview = root.querySelector("#design-confirm-preview");
  const designConfirmSummary = root.querySelector("#design-confirm-summary");
  const designConfirmLock = root.querySelector("#design-confirm-lock");
  const designConfirmApply = root.querySelector("#design-confirm-apply");
  const designConfirmCancel = root.querySelector("#design-confirm-cancel");
  const designConfirmStateBox = root.querySelector("#design-confirm-state");
  const designConfirmMark = root.querySelector("#design-confirm-mark");
  const designConfirmLabel = root.querySelector("#design-confirm-label");
  const designConfirmDetail = root.querySelector("#design-confirm-detail");
  const designInputs = {
    name: root.querySelector("#design-name"),
    promptSummary: root.querySelector("#design-prompt-summary"),
    height: root.querySelector("#design-height"),
    width: root.querySelector("#design-width"),
    depth: root.querySelector("#design-depth"),
    style: root.querySelector("#design-style"),
    pose: root.querySelector("#design-pose"),
    difficulty: root.querySelector("#design-difficulty")
  };

  let listState = { status: "loading", items: [], error: null };
  let activeProject = null;
  let activeWorkspace = "creative";
  let messages = [];
  let sending = false;
  let pendingAttempt = null;
  let designBaseSpec = null;
  let designSaving = false;

  function setProjectStatus(message, isError = false) {
    if (!projectStatus) return;
    projectStatus.textContent = message;
    projectStatus.classList.toggle("error", isError);
  }

  function setSaveState(message, isError = false) {
    if (!statusSave) return;
    statusSave.textContent = message;
    statusSave.classList.toggle("error", isError);
  }

  function renderStatusBar() {
    const next = recommendNextStep(activeProject);
    if (statusName) statusName.textContent = activeProject ? activeProject.name : "未选择项目";
    if (statusRevision) {
      statusRevision.textContent = activeProject ? formatRevisionSummary(activeProject) : "尚无设计修订";
    }
    if (statusNext) statusNext.textContent = next.label;
    if (statusBar) {
      statusBar.dataset.state = activeProject ? describeProjectStatus(activeProject.status).tone : "idle";
    }
  }

  function setWorkspace(workspace, { persist = true } = {}) {
    activeWorkspace = normalizeWorkspace(workspace);
    for (const tab of tabs) {
      const isActive = tab.dataset.creativeWorkspace === activeWorkspace;
      tab.setAttribute("aria-selected", isActive ? "true" : "false");
      tab.tabIndex = isActive ? 0 : -1;
    }
    for (const [name, panel] of panels) {
      if (panel) panel.hidden = name !== activeWorkspace;
    }
    section.dataset.workspace = activeWorkspace;
    const shouldPersist = persist
      && activeProject
      && activeProject.status !== "archived"
      && activeProject.activeWorkspace !== activeWorkspace;
    if (shouldPersist) void patchProject({ activeWorkspace });
  }

  async function patchProject(patch) {
    if (!activeProject) return;
    const projectId = activeProject.id;
    setSaveState("保存中…");
    try {
      const updated = await creativeJson(await fetch(`/api/creative-projects/${projectId}`, {
        method: "PATCH",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch)
      }));
      activeProject = { ...activeProject, ...updated };
      setSaveState("已保存");
      renderStatusBar();
    } catch (error) {
      setSaveState(`保存失败：${messageOf(error)}`, true);
    }
  }

  function buildProjectCard(item) {
    const card = document.createElement("article");
    card.className = "creative-project-card";
    card.dataset.creativeProjectId = item.id;
    if (activeProject?.id === item.id) card.dataset.selected = "true";

    const name = document.createElement("strong");
    name.className = "creative-project-name";
    name.textContent = item.name;

    const status = describeProjectStatus(item.status);
    const badge = document.createElement("span");
    badge.className = "creative-project-state";
    badge.dataset.state = status.tone;
    badge.textContent = status.label;

    const revision = document.createElement("p");
    revision.className = "creative-project-revision";
    revision.textContent = formatRevisionSummary(item);

    const updated = document.createElement("p");
    updated.className = "creative-project-updated";
    updated.textContent = `更新于 ${item.updatedAt}`;

    const actions = document.createElement("div");
    actions.className = "creative-project-actions";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "creative-project-open";
    open.textContent = item.status === "archived" ? "查看归档" : "打开项目";
    open.setAttribute("aria-label", `${open.textContent}：${item.name}`);
    open.addEventListener("click", () => void selectProject(item.id));
    actions.append(open);
    if (item.status !== "archived") {
      const archive = document.createElement("button");
      archive.type = "button";
      archive.className = "creative-project-archive";
      archive.textContent = "归档";
      archive.setAttribute("aria-label", `归档项目：${item.name}`);
      archive.addEventListener("click", () => void archiveProject(item.id));
      actions.append(archive);
    }

    card.append(name, badge, revision, updated, actions);
    return card;
  }

  function buildGroup(title, items) {
    const group = document.createElement("div");
    group.className = "creative-project-group";
    const heading = document.createElement("h3");
    heading.className = "creative-project-group-title";
    heading.textContent = `${title}（${items.length}）`;
    group.append(heading);
    for (const item of items) group.append(buildProjectCard(item));
    return group;
  }

  function renderProjectList() {
    if (!projectList) return;
    const view = buildProjectListView(listState);
    projectList.dataset.state = view.kind;
    if (view.kind !== "ready") {
      const paragraph = document.createElement("p");
      paragraph.className = "history-empty";
      paragraph.textContent = view.message;
      const nodes = [paragraph];
      if (view.retryable) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "creative-retry";
        retry.textContent = "重试读取";
        retry.addEventListener("click", () => void refreshProjects());
        nodes.push(retry);
      }
      projectList.replaceChildren(...nodes);
      return;
    }
    const nodes = [];
    if (view.active.length) nodes.push(buildGroup("进行中", view.active));
    if (view.archived.length) nodes.push(buildGroup("已归档", view.archived));
    projectList.replaceChildren(...nodes);
  }

  function setMessageStatus(message, isError = false) {
    if (!messageStatus) return;
    messageStatus.textContent = message;
    messageStatus.classList.toggle("error", isError);
  }

  function updateMessageCount() {
    if (!messageCount || !messageInput) return;
    messageCount.textContent = `${messageInput.value.trim().length} / 5,000`;
  }

  function newRequestId() {
    return crypto.randomUUID();
  }

  function renderMessageList() {
    if (!messageList) return;
    if (!activeProject) {
      if (conversation) conversation.hidden = true;
      return;
    }
    if (conversation) conversation.hidden = false;
    const isArchived = activeProject.status === "archived";
    if (messageInput) messageInput.disabled = isArchived;
    if (messageSubmit) messageSubmit.disabled = isArchived || sending;

    if (!messages.length) {
      messageList.dataset.state = "empty";
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = isArchived
        ? "归档项目没有可继续的对话，历史消息仍可查阅。"
        : "还没有消息。描述你想钩的玩偶，本地研究模拟器会给出结构化设计建议。";
      messageList.replaceChildren(empty);
      return;
    }
    messageList.dataset.state = "ready";
    messageList.replaceChildren(...messages.map((message) => buildMessageElement(buildMessageView(message))));
    messageList.scrollTop = messageList.scrollHeight;
  }

  function buildMessageElement(view) {
    const item = document.createElement("article");
    item.className = "creative-message";
    item.dataset.kind = view.kind;

    const heading = document.createElement("div");
    heading.className = "creative-message-heading";
    const role = document.createElement("strong");
    role.className = "creative-message-role";
    role.textContent = view.roleLabel;
    heading.append(role);
    if (view.revisionLabel) {
      const revision = document.createElement("span");
      revision.className = "creative-message-revision";
      revision.textContent = view.revisionLabel;
      heading.append(revision);
    }
    if (view.createdAt) {
      const time = document.createElement("time");
      time.className = "creative-message-time";
      time.dateTime = view.createdAt;
      time.textContent = view.createdAt;
      heading.append(time);
    }

    const body = document.createElement("p");
    body.className = "creative-message-text";
    body.textContent = view.text;

    item.append(heading, body);

    if (view.missingInformation.length) {
      const questions = document.createElement("div");
      questions.className = "creative-message-questions";
      const label = document.createElement("span");
      label.className = "creative-message-questions-label";
      label.textContent = "还需要补充：";
      questions.append(label);
      for (const question of view.missingInformation) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "creative-message-question";
        button.textContent = question;
        button.setAttribute("aria-label", `把“${question}”带入创意消息输入框`);
        button.addEventListener("click", () => appendQuestionToDraft(question));
        questions.append(button);
      }
      item.append(questions);
    }

    if (view.recovery) {
      const advice = document.createElement("p");
      advice.className = "creative-message-advice";
      advice.textContent = view.recovery.advice;
      item.append(advice);
    }

    return item;
  }

  function appendQuestionToDraft(question) {
    if (!messageInput || messageInput.disabled) return;
    const current = messageInput.value.trim();
    messageInput.value = current ? `${current}\n${question}：` : `${question}：`;
    updateMessageCount();
    messageInput.focus();
    messageInput.setSelectionRange(messageInput.value.length, messageInput.value.length);
  }

  async function loadMessages() {
    if (!activeProject) {
      messages = [];
      renderMessageList();
      return;
    }
    try {
      const body = await creativeJson(
        await fetch(`/api/creative-projects/${activeProject.id}/messages`, { cache: "no-store" })
      );
      messages = body.messages ?? [];
    } catch (error) {
      messages = [];
      setMessageStatus(`无法读取对话：${messageOf(error)}`, true);
    }
    renderMessageList();
    offerPendingSuggestion();
  }

  // 最后一条是用户消息时说明这次创意还没有建议。复用它自己的 requestId 重新提交，
  // 服务端会认出同一条用户消息并只补跑 Provider，不会追加重复消息。
  function offerPendingSuggestion() {
    if (!activeProject || activeProject.status === "archived" || !messageStatus) return;
    const last = messages[messages.length - 1];
    if (last?.role !== "user" || !last.requestId) return;
    setMessageStatus("这条创意还没有设计建议。");
    const generate = document.createElement("button");
    generate.type = "button";
    generate.className = "creative-retry";
    generate.textContent = "生成设计建议";
    generate.addEventListener("click", () => void sendMessage(last.content, last.requestId));
    messageStatus.append(" ", generate);
  }

  async function sendMessage(content, requestId) {
    if (!activeProject || sending) return;
    sending = true;
    pendingAttempt = { content, requestId };
    if (messageSubmit) messageSubmit.disabled = true;
    setMessageStatus("正在生成设计建议…");
    try {
      await creativeJson(await creativeFetch(`/api/creative-projects/${activeProject.id}/messages`, {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content,
          requestId,
          baseDesignRevision: activeProject.activeDesignRevision ?? null
        })
      }));
      pendingAttempt = null;
      if (messageInput) messageInput.value = "";
      updateMessageCount();
      setMessageStatus("已生成新的设计建议。");
      await selectProject(activeProject.id);
    } catch (error) {
      const recovery = describeRecovery(error);
      setMessageStatus(`${messageOf(error)} ${recovery.advice}`, true);
      pendingAttempt = recovery.retryMode === "none" ? null : { content, requestId, recovery };
      await loadMessages();
      renderRetryAction(recovery);
    } finally {
      sending = false;
      if (messageSubmit) messageSubmit.disabled = activeProject?.status === "archived";
    }
  }

  function renderRetryAction(recovery) {
    if (!messageStatus || recovery.retryMode === "none" || recovery.retryMode === "edit") return;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "creative-retry";
    retry.textContent = recovery.retryMode === "refresh" ? "刷新后重新提交" : "重试";
    retry.addEventListener("click", async () => {
      if (!pendingAttempt) return;
      const { content } = pendingAttempt;
      if (recovery.retryMode === "refresh") await selectProject(activeProject.id);
      const requestId = recovery.reusesRequestId ? pendingAttempt.requestId : newRequestId();
      await sendMessage(content, requestId);
    });
    messageStatus.append(" ", retry);
  }

  function setDesignStatus(message, isError = false) {
    if (!designStatus) return;
    designStatus.textContent = message;
    designStatus.classList.toggle("error", isError);
  }

  function readDesignForm() {
    return Object.fromEntries(
      Object.entries(designInputs).map(([key, input]) => [key, input?.value ?? ""])
    );
  }

  function errorElementFor(path) {
    return root.querySelector(`#design-error-${path.replace(/\./g, "-")}`);
  }

  function inputForPath(path) {
    const key = path.startsWith("targetDimensionsMm.") ? path.slice("targetDimensionsMm.".length) : path;
    return designInputs[key] ?? null;
  }

  function clearDesignErrors() {
    for (const element of root.querySelectorAll(".design-field-error")) {
      element.textContent = "";
    }
    for (const input of Object.values(designInputs)) {
      input?.removeAttribute("aria-invalid");
    }
  }

  function renderDesignErrors(fieldErrors) {
    clearDesignErrors();
    for (const error of fieldErrors) {
      const element = errorElementFor(error.path);
      if (element) element.textContent = error.message;
      inputForPath(error.path)?.setAttribute("aria-invalid", "true");
    }
    const first = fieldErrors[0];
    if (!first) return;
    const target = inputForPath(first.path) ?? errorElementFor(first.path);
    target?.focus?.();
  }

  function renderDesignEditor() {
    if (!designEditor) return;
    const spec = activeProject?.activeDesign ?? null;
    designBaseSpec = spec;
    const hasProject = Boolean(activeProject);
    const isArchived = activeProject?.status === "archived";
    if (designEmpty) {
      designEmpty.hidden = hasProject && Boolean(spec);
      designEmpty.textContent = hasProject
        ? "还没有设计修订。先在创意工作区生成一版建议，或直接在这里填写并保存草稿。"
        : "请先选择或创建一个创意项目。";
    }
    designEditor.hidden = !hasProject;
    if (!hasProject) return;

    const values = buildDesignFormState(spec);
    for (const [key, input] of Object.entries(designInputs)) {
      if (input) {
        input.value = values[key];
        input.disabled = isArchived;
      }
    }
    for (const badge of root.querySelectorAll("[data-field-source]")) {
      badge.textContent = describeFieldSource(spec?.fieldSources?.[badge.dataset.fieldSource]);
    }

    const state = describeConfirmState(spec);
    if (designConfirmStateBox) designConfirmStateBox.dataset.confirmed = String(state.confirmed);
    if (designConfirmMark) designConfirmMark.textContent = state.mark;
    if (designConfirmLabel) designConfirmLabel.textContent = state.label;
    if (designConfirmDetail) {
      designConfirmDetail.textContent = state.confirmed
        ? `${state.detail} 继续编辑会创建新的草稿修订，修订 ${spec.revision} 仍会保留。`
        : state.detail;
    }
    syncDesignActionState();
    hideConfirmPreview();
    clearDesignErrors();
  }

  function syncDesignActionState() {
    const isArchived = activeProject?.status === "archived";
    if (designSave) designSave.disabled = !activeProject || isArchived || designSaving;
    if (designConfirm) designConfirm.disabled = !designBaseSpec || isArchived || designSaving;
  }

  function hideConfirmPreview() {
    if (designConfirmPreview) designConfirmPreview.hidden = true;
  }

  function showConfirmPreview(values) {
    if (!designConfirmPreview || !designConfirmSummary || !designBaseSpec) return;
    const rows = [
      ["项目名称", values.name],
      ["创意摘要", values.promptSummary],
      ["总尺寸", `${values.height} × ${values.width} × ${values.depth} 毫米`],
      ["风格", values.style],
      ["姿态", values.pose],
      ["难度", designInputs.difficulty?.selectedOptions?.[0]?.textContent ?? values.difficulty],
      ["颜色", `${designBaseSpec.palette.length} 种`],
      ["部件", `${designBaseSpec.parts.length} 个`]
    ];
    const nodes = [];
    for (const [term, detail] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.textContent = detail;
      nodes.push(dt, dd);
    }
    designConfirmSummary.replaceChildren(...nodes);
    if (designConfirmLock) {
      designConfirmLock.textContent =
        `确认会先把当前编辑保存为修订 ${designBaseSpec.revision + 1}，再锁定为修订 ${designBaseSpec.revision + 2}；此前的修订仍会保留。`;
    }
    designConfirmPreview.hidden = false;
    designConfirmApply?.focus();
  }

  async function saveDesignDraft(values) {
    const saved = await creativeJson(await creativeFetch(`/api/creative-projects/${activeProject.id}/design-spec`, {
      method: "PUT",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: activeProject.activeDesignRevision ?? null,
        designSpec: buildDesignSpecPayload(values, designBaseSpec)
      })
    }));
    return saved;
  }

  // 保存和确认失败时保留表单内容：只刷新项目元数据，不重绘输入框。
  async function reloadProjectKeepingEdits() {
    try {
      activeProject = await creativeJson(
        await fetch(`/api/creative-projects/${activeProject.id}`, { cache: "no-store" })
      );
      designBaseSpec = activeProject.activeDesign ?? designBaseSpec;
      renderStatusBar();
      renderProjectList();
    } catch {
      // 保留当前视图，错误信息已经由调用方显示。
    }
  }

  function renderConflictAction() {
    if (!designStatus) return;
    const compare = document.createElement("button");
    compare.type = "button";
    compare.className = "creative-retry";
    compare.textContent = "刷新比较最新修订";
    compare.addEventListener("click", () => void reloadProjectKeepingEdits());
    designStatus.append(" ", compare);
  }

  async function handleDesignSave(event) {
    event.preventDefault();
    if (!activeProject || designSaving) return;
    const values = readDesignForm();
    const validation = validateDesignDraft(values);
    if (!validation.ok) {
      renderDesignErrors(validation.fieldErrors);
      setDesignStatus("请先修正标出的字段。", true);
      return;
    }
    clearDesignErrors();
    designSaving = true;
    if (designSave) designSave.disabled = true;
    setDesignStatus("正在保存草稿…");
    try {
      const saved = await saveDesignDraft(values);
      setDesignStatus(formatSavedAt(saved));
      await selectProject(activeProject.id);
      setWorkspace("design", { persist: false });
    } catch (error) {
      const recovery = describeRecovery(error);
      setDesignStatus(`${messageOf(error)} ${recovery.advice}`, true);
      renderDesignErrors(error.fieldErrors ?? []);
      if (recovery.retryMode === "refresh") {
        await reloadProjectKeepingEdits();
        renderConflictAction();
      }
    } finally {
      designSaving = false;
      syncDesignActionState();
    }
  }

  async function handleDesignConfirm() {
    if (!activeProject || !designBaseSpec || designSaving) return;
    const values = readDesignForm();
    const validation = validateDesignConfirmation(values, designBaseSpec);
    if (!validation.ok) {
      renderDesignErrors(validation.fieldErrors);
      setDesignStatus("确认设计需要先补全标出的字段。", true);
      return;
    }
    clearDesignErrors();
    setDesignStatus("请核对下方摘要后确认。");
    showConfirmPreview(values);
  }

  async function applyDesignConfirmation() {
    if (!activeProject || designSaving) return;
    designSaving = true;
    if (designConfirmApply) designConfirmApply.disabled = true;
    setDesignStatus("正在保存并确认设计…");
    try {
      const saved = await saveDesignDraft(readDesignForm());
      const confirmed = await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/design-revisions/${saved.revision}/confirm`,
        { method: "POST", cache: "no-store" }
      ));
      hideConfirmPreview();
      setDesignStatus(`设计已确认并锁定为修订 ${confirmed.revision}。此前的修订仍会保留。`);
      await selectProject(activeProject.id);
      setWorkspace("design", { persist: false });
    } catch (error) {
      const recovery = describeRecovery(error);
      setDesignStatus(`${messageOf(error)} ${recovery.advice}`, true);
      renderDesignErrors(error.fieldErrors ?? []);
      if (recovery.retryMode === "refresh") {
        await reloadProjectKeepingEdits();
        renderConflictAction();
      }
    } finally {
      designSaving = false;
      if (designConfirmApply) designConfirmApply.disabled = false;
      syncDesignActionState();
    }
  }

  async function refreshProjects() {
    listState = { status: "loading", items: [], error: null };
    renderProjectList();
    try {
      const body = await creativeJson(await fetch("/api/creative-projects", { cache: "no-store" }));
      listState = { status: "ready", items: body.items ?? [], error: null };
    } catch (error) {
      listState = { status: "failed", items: [], error };
    }
    renderProjectList();
    return listState;
  }

  async function selectProject(projectId, { persistWorkspace = false } = {}) {
    if (!projectId) return null;
    setSaveState("读取中…");
    try {
      const project = await creativeJson(
        await fetch(`/api/creative-projects/${projectId}`, { cache: "no-store" })
      );
      activeProject = project;
      writeStoredProjectId(project.id);
      setWorkspace(project.activeWorkspace, { persist: persistWorkspace });
      setSaveState(project.status === "archived" ? "已归档（只读）" : "已保存");
      renderStatusBar();
      renderProjectList();
      renderDesignEditor();
      await loadMessages();
      return project;
    } catch (error) {
      activeProject = null;
      messages = [];
      renderMessageList();
      renderDesignEditor();
      writeStoredProjectId(null);
      renderStatusBar();
      setSaveState(`项目不可用：${messageOf(error)}`, true);
      return null;
    }
  }

  async function archiveProject(projectId) {
    setProjectStatus("正在归档项目…");
    try {
      await creativeJson(await fetch(`/api/creative-projects/${projectId}/archive`, {
        method: "POST",
        cache: "no-store"
      }));
      setProjectStatus("项目已归档，历史仍可查阅。");
      if (activeProject?.id === projectId) {
        activeProject = null;
        messages = [];
        renderMessageList();
        renderDesignEditor();
        writeStoredProjectId(null);
        renderStatusBar();
        setSaveState("—");
      }
      await refreshProjects();
    } catch (error) {
      setProjectStatus(`归档失败：${messageOf(error)}`, true);
    }
  }

  async function restoreProjects() {
    const state = await refreshProjects();
    if (state.status !== "ready") return;
    const projectId = pickRestorableProjectId({ items: state.items, storedId: readStoredProjectId() });
    if (!projectId) {
      writeStoredProjectId(null);
      renderStatusBar();
      setSaveState("—");
      return;
    }
    await selectProject(projectId);
  }

  projectForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = projectNameInput?.value.trim() ?? "";
    const initialIdea = projectIdeaInput?.value.trim() ?? "";
    if (!name && !initialIdea) {
      setProjectStatus("请输入项目名称或初始创意。", true);
      (projectNameInput ?? projectIdeaInput)?.focus();
      return;
    }
    if (projectSubmit) projectSubmit.disabled = true;
    setProjectStatus("正在创建项目…");
    try {
      const payload = {};
      if (name) payload.name = name;
      if (initialIdea) payload.initialIdea = initialIdea;
      const project = await creativeJson(await fetch("/api/creative-projects", {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      }));
      projectForm.reset();
      setProjectStatus(`已创建“${project.name}”。`);
      await refreshProjects();
      await selectProject(project.id);
    } catch (error) {
      setProjectStatus(`创建失败：${messageOf(error)}`, true);
    } finally {
      if (projectSubmit) projectSubmit.disabled = false;
    }
  });

  messageForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!activeProject) {
      setMessageStatus("请先选择或创建一个创意项目。", true);
      return;
    }
    const draft = validateMessageDraft(messageInput?.value ?? "");
    if (!draft.ok) {
      setMessageStatus(draft.message, true);
      messageInput?.focus();
      return;
    }
    await sendMessage(draft.content, newRequestId());
  });

  messageInput?.addEventListener("input", updateMessageCount);

  designForm?.addEventListener("submit", handleDesignSave);
  designConfirm?.addEventListener("click", () => void handleDesignConfirm());
  designConfirmApply?.addEventListener("click", () => void applyDesignConfirmation());
  designConfirmCancel?.addEventListener("click", () => {
    hideConfirmPreview();
    setDesignStatus("已取消确认，编辑内容仍在表单里。");
    designConfirm?.focus();
  });

  messageInput?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    messageForm?.requestSubmit();
  });

  for (const control of workspaceControls) {
    control.addEventListener("click", () => setWorkspace(control.dataset.creativeWorkspace));
  }

  refreshButton?.addEventListener("click", () => void refreshProjects());

  setWorkspace("creative", { persist: false });
  renderStatusBar();
  renderDesignEditor();
  void restoreProjects();

  return { refreshProjects, selectProject, setWorkspace };
}

if (typeof document !== "undefined") {
  mountCreativeWorkspace(document);
}
