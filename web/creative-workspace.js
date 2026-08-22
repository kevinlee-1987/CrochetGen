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

  let listState = { status: "loading", items: [], error: null };
  let activeProject = null;
  let activeWorkspace = "creative";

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
      return project;
    } catch (error) {
      activeProject = null;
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

  for (const control of workspaceControls) {
    control.addEventListener("click", () => setWorkspace(control.dataset.creativeWorkspace));
  }

  refreshButton?.addEventListener("click", () => void refreshProjects());

  setWorkspace("creative", { persist: false });
  renderStatusBar();
  void restoreProjects();

  return { refreshProjects, selectProject, setWorkspace };
}

if (typeof document !== "undefined") {
  mountCreativeWorkspace(document);
}
