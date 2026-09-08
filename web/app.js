import { mountInputPreview, mountPreview } from "/preview.js";
import { downloadMultiPartProjectPdf, downloadPatternPdf } from "/pdf-export.js";
import { estimateRegeneratedPattern, formatDirection } from "/parameters.js";
import { mountSessionPanel, reportOwnershipDiagnostics } from "/session-panel.js";
import { mountModelStatus } from "/model-status.js";
import "/proportion-preview.js";
import "/feedback.js";

const form = document.querySelector("#generation-form");
const modelInput = document.querySelector("#model-input");
const fileLabel = document.querySelector("#file-label");
const modelSummary = document.querySelector("#model-summary");
const modelSummaryGrid = document.querySelector("#model-summary-grid");
const orientationConfirmation = document.querySelector("#orientation-confirmation");
const inputPreviewCanvas = document.querySelector("#input-preview-canvas");
const inputPreviewFallback = document.querySelector("#input-preview-fallback");
const inputAxisLabel = document.querySelector("#input-axis-label");
const gaugeConfirmed = document.querySelector("#gauge-confirmed");
const materialDetails = document.querySelector("#material-details");
const submitButton = document.querySelector("#submit-button");
const statusCard = document.querySelector("#job-status");
const emptyResult = document.querySelector("#empty-result");
const failureResult = document.querySelector("#failure-result");
const failureMessage = document.querySelector("#failure-message");
const diagnosticDownload = document.querySelector("#diagnostic-download");
const patternResult = document.querySelector("#pattern-result");
const resultBadge = document.querySelector("#result-badge");
const resultPanel = document.querySelector("#result-panel");
const resultRecommendation = document.querySelector("#result-recommendation");
const structureVerdict = document.querySelector("#structure-verdict");
const shapeVerdict = document.querySelector("#shape-verdict");
const physicalVerdict = document.querySelector("#physical-verdict");
const summary = document.querySelector("#pattern-summary");
const normalizationNote = document.querySelector("#normalization-note");
const validationCounts = document.querySelector("#validation-counts");
const validationStatus = document.querySelector("#validation-status");
const validationSectionList = document.querySelector("#validation-section-list");
const validationMessageList = document.querySelector("#validation-message-list");
const roundList = document.querySelector("#round-list");
const downloads = document.querySelector("#downloads");
const pdfExportButton = document.querySelector("#pdf-export");
const pdfExportStatus = document.querySelector("#pdf-export-status");
const feedbackForm = document.querySelector("#physical-feedback-form");
const feedbackSubmit = document.querySelector("#feedback-submit");
const feedbackSummary = document.querySelector("#feedback-summary");
const feedbackMessage = document.querySelector("#physical-feedback-message");
const historyList = document.querySelector("#history-list");
const refreshHistoryButton = document.querySelector("#refresh-history");
const multiPartProjectForm = document.querySelector("#multi-part-project-form");
const multiPartProjectName = document.querySelector("#multi-part-project-name");
const projectPartPicker = document.querySelector("#project-part-picker");
const createMultiPartProjectButton = document.querySelector("#create-multi-part-project");
const multiPartProjectStatus = document.querySelector("#multi-part-project-status");
const multiPartProjectList = document.querySelector("#multi-part-project-list");
const previewCanvas = document.querySelector("#preview-canvas");
const previewFallback = document.querySelector("#preview-fallback");
const previewStatus = document.querySelector("#preview-status");
const geometrySummary = document.querySelector("#geometry-summary");
const axisErrorChart = document.querySelector("#axis-error-chart");
const roundMarkerTrack = document.querySelector("#round-marker-track");
const symbolChart = document.querySelector("#symbol-chart");
const selectedRoundStatus = document.querySelector("#selected-round-status");
const parameterChangeStatus = document.querySelector("#parameter-change-status");
const axisDirection = document.querySelector("#axis-direction");
const trialProfileSelect = document.querySelector("#trial-profile-select");
const saveTrialProfileButton = document.querySelector("#save-trial-profile");
const trialProfileStatus = document.querySelector("#trial-profile-status");
const modificationFields = document.querySelector("#modification-fields");
const previewModeButtons = [...document.querySelectorAll("[data-preview-mode]")];
const ACTIVE_JOB_KEY = "crochetgen.activeJobId";
let renderedJob = null;
let renderedRoundCount = 0;
let selectedJobId = null;
let previewController = null;
let inputPreviewController = null;
let inputPreviewToken = 0;
let previewLoadToken = 0;
let selectedPreviewMode = "overlay";
let renderedPattern = null;
let renderedPreviewDescriptor = null;
let selectedRoundIndex = 0;
let trialProfiles = [];
let selectedProfileDirty = false;
let renderedValidationReport = null;
const partThumbnailPools = new Map();

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function selectedInputAxisVector() {
  const axisIndex = { x: 0, y: 1, z: 2 }[form.elements.mainAxis.value] ?? 2;
  const vector = [0, 0, 0];
  vector[axisIndex] = form.elements.startSide.value === "negative" ? -1 : 1;
  return vector;
}

function updateInputAxis() {
  const label = formatDirection(form.elements.mainAxis.value, form.elements.startSide.value);
  inputAxisLabel.textContent = label;
  inputPreviewController?.setAxis(selectedInputAxisVector());
}

function clearInputPreview() {
  inputPreviewToken += 1;
  inputPreviewController?.destroy();
  inputPreviewController = null;
  inputPreviewCanvas.hidden = false;
  inputPreviewFallback.hidden = true;
}

async function renderInputPreview(file) {
  clearInputPreview();
  const token = inputPreviewToken;
  orientationConfirmation.hidden = false;
  updateInputAxis();
  try {
    inputPreviewController = await mountInputPreview({
      file,
      canvas: inputPreviewCanvas,
      axisVector: selectedInputAxisVector(),
      onContextLost: () => {
        inputPreviewCanvas.hidden = true;
        inputPreviewFallback.hidden = false;
        inputPreviewFallback.textContent = "方向预览已中断，请使用轴和起针端选项确认。";
      }
    });
    if (token !== inputPreviewToken) {
      inputPreviewController.destroy();
      inputPreviewController = null;
    }
  } catch (error) {
    if (token !== inputPreviewToken) return;
    inputPreviewCanvas.hidden = true;
    inputPreviewFallback.hidden = false;
    inputPreviewFallback.textContent = `无法显示方向预览：${error instanceof Error ? error.message : String(error)}。仍可使用右侧选项确认。`;
  }
}

function scrollResultIntoView() {
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  resultPanel.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  resultPanel.focus({ preventScroll: true });
}

function currentFormParameters() {
  const data = new FormData(form);
  return {
    targetLongestMm: Number(data.get("targetLongestMm")),
    stitchesPer10cm: Number(data.get("stitchesPer10cm")),
    roundsPer10cm: Number(data.get("roundsPer10cm")),
    mainAxis: String(data.get("mainAxis")),
    startSide: String(data.get("startSide")),
    sourceUnit: String(data.get("sourceUnit")),
    yarnName: String(data.get("yarnName") ?? ""),
    yarnWeight: String(data.get("yarnWeight") ?? ""),
    fiber: String(data.get("fiber") ?? ""),
    hookSizeMm: data.get("hookSizeMm") === "" ? null : Number(data.get("hookSizeMm"))
  };
}

function syncFormParameters(parameters) {
  for (const name of [
    "targetLongestMm",
    "stitchesPer10cm",
    "roundsPer10cm",
    "mainAxis",
    "startSide",
    "sourceUnit",
    "yarnName",
    "yarnWeight",
    "fiber",
    "hookSizeMm"
  ]) {
    if (form.elements[name] && parameters[name] !== undefined) {
      form.elements[name].value = parameters[name] ?? "";
    }
  }
  gaugeConfirmed.checked = Number(parameters.stitchesPer10cm) > 0 && Number(parameters.roundsPer10cm) > 0;
  updateInputAxis();
}

function setTrialProfileStatus(message, isError = false) {
  trialProfileStatus.textContent = message;
  trialProfileStatus.classList.toggle("error", isError);
}

function trialProfilePayload() {
  const data = new FormData(form);
  const numeric = (name) => data.get(name) === "" ? null : Number(data.get(name));
  return {
    name: String(data.get("profileName") ?? "").trim(),
    testerName: String(data.get("testerName") ?? "").trim(),
    yarnBrand: String(data.get("yarnBrand") ?? "").trim(),
    yarnName: String(data.get("yarnName") ?? "").trim(),
    yarnWeight: String(data.get("yarnWeight") ?? ""),
    fiber: String(data.get("fiber") ?? "").trim(),
    yarnSpecification: String(data.get("yarnSpecification") ?? "").trim(),
    yarnLot: String(data.get("yarnLot") ?? "").trim(),
    hookBrand: String(data.get("hookBrand") ?? "").trim(),
    hookSizeMm: numeric("hookSizeMm"),
    stitchesPer10cm: numeric("stitchesPer10cm"),
    roundsPer10cm: numeric("roundsPer10cm"),
    stuffingLevel: String(data.get("stuffingLevel") ?? "standard")
  };
}

function applyTrialProfile(profile) {
  const mapping = {
    profileName: profile.name,
    testerName: profile.testerName,
    yarnBrand: profile.yarnBrand,
    yarnName: profile.yarnName,
    yarnWeight: profile.yarnWeight,
    fiber: profile.fiber,
    yarnSpecification: profile.yarnSpecification,
    yarnLot: profile.yarnLot,
    hookBrand: profile.hookBrand,
    hookSizeMm: profile.hookSizeMm,
    stitchesPer10cm: profile.stitchesPer10cm,
    roundsPer10cm: profile.roundsPer10cm,
    stuffingLevel: profile.stuffingLevel
  };
  for (const [name, value] of Object.entries(mapping)) {
    if (form.elements[name]) form.elements[name].value = value ?? "";
  }
  gaugeConfirmed.checked = Number(profile.stitchesPer10cm) > 0 && Number(profile.roundsPer10cm) > 0;
}

async function loadTrialProfiles(selectedId = "") {
  const response = await responseJson(await fetch("/api/trial-profiles", { cache: "no-store" }));
  // 哪几条老档案没被列出来——不说的话，这份列表看起来就是完整的。
  reportOwnershipDiagnostics("trial-profiles", response.diagnostics);
  trialProfiles = response.items;
  trialProfileSelect.replaceChildren(new Option("不使用预设", ""), ...trialProfiles.map((profile) => (
    new Option(`${profile.name} · v${profile.revision}`, profile.id)
  )));
  trialProfileSelect.value = selectedId;
  saveTrialProfileButton.textContent = selectedId ? "更新当前预设" : "保存为新预设";
}

trialProfileSelect.addEventListener("change", () => {
  const profile = trialProfiles.find(({ id }) => id === trialProfileSelect.value);
  selectedProfileDirty = false;
  saveTrialProfileButton.textContent = profile ? "更新当前预设" : "保存为新预设";
  if (!profile) {
    setTrialProfileStatus("当前未绑定预设；仍可直接使用页面中的实测参数生成。");
    return;
  }
  applyTrialProfile(profile);
  setTrialProfileStatus(`已载入 ${profile.name} · v${profile.revision}；生成任务会保存此版本的完整快照。`);
  markParametersDirty();
});

saveTrialProfileButton.addEventListener("click", async () => {
  saveTrialProfileButton.disabled = true;
  const selectedId = trialProfileSelect.value;
  try {
    if (!selectedId && !form.elements.profileName.value.trim()) {
      materialDetails.open = true;
      form.elements.profileName.focus();
      setTrialProfileStatus("请先填写预设名称和需要保存的材料信息。", true);
      return;
    }
    const profile = await responseJson(await fetch(selectedId
      ? `/api/trial-profiles/${selectedId}`
      : "/api/trial-profiles", {
      method: selectedId ? "PUT" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(trialProfilePayload())
    }));
    await loadTrialProfiles(profile.id);
    selectedProfileDirty = false;
    setTrialProfileStatus(`${profile.name} 已保存为 v${profile.revision}，并将用于下一次生成。`);
  } catch (error) {
    setTrialProfileStatus(error instanceof Error ? error.message : String(error), true);
  } finally {
    saveTrialProfileButton.disabled = false;
  }
});

function markParametersDirty() {
  if (!renderedJob || !renderedPattern) return;
  const next = currentFormParameters();
  const numericValues = [next.targetLongestMm, next.stitchesPer10cm, next.roundsPer10cm];
  parameterChangeStatus.classList.add("dirty");
  resultBadge.textContent = "需要重新生成";
  showStatus("参数已修改；当前页面和下载仍对应旧结果。点击“开始生成”创建新版本。");
  if (numericValues.every((value) => Number.isFinite(value) && value > 0)) {
    const estimate = estimateRegeneratedPattern({
      baselineParameters: renderedJob.parameters,
      baselineRoundCount: renderedPattern.rounds.length,
      baselineMaximumStitches: Math.max(...renderedPattern.rounds.map((round) => round.endCount)),
      nextParameters: next
    });
    parameterChangeStatus.textContent = `参数已修改，需要重新生成 · 预计约 ${estimate.roundCount} 圈 / 最大 ${estimate.maximumStitches} 针 · ${formatDirection(next.mainAxis, next.startSide)}`;
  } else {
    parameterChangeStatus.textContent = "参数已修改，需要重新生成；请先修正无效的尺寸或 gauge。";
  }
}

modelInput.addEventListener("change", () => {
  const file = modelInput.files[0];
  fileLabel.textContent = file
    ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB`
    : "点击选择一个封闭、单主体模型";
  if (!file) {
    clearInputPreview();
    orientationConfirmation.hidden = true;
    return;
  }
  void renderInputPreview(file);
});

form.elements.mainAxis.addEventListener("change", updateInputAxis);
form.elements.startSide.addEventListener("change", updateInputAxis);

function showStatus(message, isError = false) {
  statusCard.hidden = false;
  statusCard.classList.toggle("error", isError);
  statusCard.textContent = message;
}

/**
 * 服务端有两种错误形状，这里两种都得认。
 *
 * Phase 0 那批老接口回 `{ error }`；成本上限、认证与创意侧回
 * `{ code, message, ... }`。只认 `body.error` 的后果是：一次「今天的配额用完了，
 * 将在 xx:xx 恢复」到了界面上变成一句「HTTP 429」——服务端明明算好了具体恢复时刻，
 * 却在唯一的消费方这里被丢掉。
 *
 * `resetsAt` 是上限那条独有的：拿得到就把它一并说出来，说不出「稍后再试」——
 * 那等于让人去轮询一个我们其实算得出来的时刻。
 */
async function responseJson(response) {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const described = body?.message ?? body?.error ?? `HTTP ${response.status}`;
    const resetsAt = typeof body?.resetsAt === "string" ? body.resetsAt : null;
    throw new Error(resetsAt ? `${described}（恢复时间：${resetsAt}）` : described);
  }
  // 状态码说成功、响应体却不是 JSON：这时候我们**不知道**服务端到底做没做成，
  // 返回一个 null 让调用方去解引用，只会在别处炸出一个跟原因无关的报错。
  if (body === null) throw new Error(`服务器返回了无法解析的内容（HTTP ${response.status}）。`);
  return body;
}

async function waitForJob(job) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (job.status === "succeeded" || job.status === "failed") return job;
    showStatus(job.status === "queued" ? "任务已排队，准备生成…" : "正在分析模型并生成逐圈图纸…");
    await wait(1000);
    job = await responseJson(await fetch(`/api/jobs/${job.id}`, { cache: "no-store" }));
  }
  throw new Error("生成超过 2 分钟。任务编号已保存在当前浏览器中，刷新页面后可继续查询。");
}

function summaryItem(label, value) {
  const item = document.createElement("div");
  item.className = "summary-item";
  const caption = document.createElement("span");
  caption.textContent = label;
  const strong = document.createElement("strong");
  strong.textContent = value;
  item.append(caption, strong);
  return item;
}

function renderModelSummary(job) {
  if (!job.modelSummary) {
    modelSummary.hidden = true;
    return;
  }
  const model = job.modelSummary;
  const formatLabel = {
    obj: "OBJ",
    "binary-stl": "二进制 STL",
    "ascii-stl": "ASCII STL"
  }[model.format] ?? model.format;
  const labels = [
    ["文件", job.fileName],
    ["格式与面数", `${formatLabel} · ${model.triangleCount.toLocaleString("zh-CN")} 面`],
    ["文件大小", `${(model.fileSizeBytes / 1024).toFixed(1)} KB`],
    ["原始包围盒", `${model.boundingBoxModelUnits.map((value) => Number(value.toFixed(3))).join(" × ")} ${model.sourceUnit}`]
  ];
  modelSummaryGrid.replaceChildren(...labels.map(([label, value]) => {
    const item = document.createElement("div");
    item.className = "model-summary-item";
    const caption = document.createElement("span");
    caption.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    item.append(caption, strong);
    return item;
  }));
  modelSummary.hidden = false;
}

function renderValidationReport(report) {
  if (!report) {
    validationCounts.textContent = "此历史结果没有可读取的完整校验报告";
    validationStatus.textContent = "不可用";
    validationStatus.dataset.state = "fail";
    validationSectionList.replaceChildren();
    validationMessageList.replaceChildren();
    return;
  }
  const statusLabels = { pass: "通过", warning: "有警告", fail: "未通过" };
  const sectionLabels = {
    model: "模型预检",
    "crochet-structure": "钩织结构",
    "human-pattern": "图纸可执行性",
    geometry: "几何近似"
  };
  validationCounts.textContent = `${report.counts.errors} 项错误 · ${report.counts.warnings} 项警告 · ${report.counts.infos} 项说明`;
  validationStatus.textContent = statusLabels[report.status] ?? report.status;
  validationStatus.dataset.state = report.status;
  validationSectionList.replaceChildren(...report.sections.map((section) => {
    const item = document.createElement("div");
    item.className = "validation-section-item";
    item.dataset.state = section.status;
    const label = document.createElement("strong");
    label.textContent = sectionLabels[section.id] ?? section.label ?? section.id;
    const state = document.createElement("span");
    state.textContent = statusLabels[section.status] ?? section.status;
    item.append(label, state);
    return item;
  }));
  const messages = [...report.errors, ...report.warnings, ...report.infos];
  validationMessageList.replaceChildren(...messages.map((message) => {
    const item = document.createElement("div");
    item.className = "validation-message";
    item.dataset.severity = message.severity;
    const code = document.createElement("b");
    code.textContent = message.severity === "error"
      ? `错误 · ${message.code}`
      : message.severity === "warning"
        ? `警告 · ${message.code}`
        : `说明 · ${message.code}`;
    const description = document.createElement("span");
    description.textContent = message.message;
    item.append(code, description);
    return item;
  }));
}

function setVerdict(element, state, label, detail) {
  element.dataset.state = state;
  element.querySelector("strong").textContent = label;
  element.querySelector("small").textContent = detail;
}

function renderResultVerdict({
  job = renderedJob,
  validation = renderedValidationReport,
  preview = renderedPreviewDescriptor
} = {}) {
  const structureFailed = validation?.sections?.some(
    (section) => section.id !== "geometry" && section.status === "fail"
  );
  const structureWarning = validation?.sections?.some(
    (section) => section.id !== "geometry" && section.status === "warning"
  );
  setVerdict(
    structureVerdict,
    structureFailed ? "fail" : structureWarning ? "warning" : validation ? "pass" : "pending",
    structureFailed ? "未通过" : structureWarning ? "有警告" : validation ? "已通过" : "待确认",
    structureFailed ? "存在阻断性针数或指令错误" : "针数守恒与指令完整性"
  );

  const warningBins = preview?.geometry?.axis?.warningBins?.length;
  const geometrySection = validation?.sections?.find((section) => section.id === "geometry");
  const shapeState = warningBins > 0 || geometrySection?.status === "warning"
    ? "warning"
    : preview || geometrySection?.status === "pass" ? "pass" : "pending";
  const p95 = preview?.geometry?.symmetric?.p95Percent;
  setVerdict(
    shapeVerdict,
    shapeState,
    shapeState === "warning" ? "风险偏高" : shapeState === "pass" ? "当前门槛内" : "待确认",
    Number.isFinite(p95) ? `整体 P95 误差 ${p95}%` : "查看 3D 对比与误差"
  );

  const physical = job?.physicalStatus ?? "awaiting-trial";
  const physicalCopy = {
    "physically-verified": ["pass", "实物已验证", "老师已提交可完成记录"],
    "trial-failed": ["fail", "试钩失败", "请查看问题圈和修改记录"],
    "awaiting-trial": ["pending", "尚未试钩", "机器校验不能代替实物结果"]
  }[physical] ?? ["pending", "尚未试钩", "机器校验不能代替实物结果"];
  setVerdict(physicalVerdict, ...physicalCopy);

  if (structureFailed) {
    resultBadge.textContent = "结构未通过";
    resultRecommendation.textContent = "图纸存在阻断错误，不能开始试钩。请先根据校验详情修复。";
  } else if (physical === "trial-failed") {
    resultBadge.textContent = "试钩失败";
    resultRecommendation.textContent = "这份图纸已记录试钩失败。请根据问题圈和修改记录创建新版本。";
  } else if (physical === "physically-verified") {
    resultBadge.textContent = "实物已验证";
    resultRecommendation.textContent = "这份图纸已完成实物验证，可继续用于当前材料与手法的研究。";
  } else if (shapeState === "warning") {
    resultBadge.textContent = "结构通过 · 外形警告";
    resultRecommendation.textContent = "图纸结构已通过，但外形误差偏高。可以研究试钩，暂不建议作为正式图纸。";
  } else {
    resultBadge.textContent = "可开始试钩";
    resultRecommendation.textContent = "图纸结构和外形近似均通过当前研究门槛，可以开始实物试钩。";
  }
}

function renderFailedJob(job) {
  renderedJob = null;
  renderedPattern = null;
  selectedJobId = job.id;
  renderModelSummary(job);
  patternResult.hidden = true;
  emptyResult.hidden = true;
  failureResult.hidden = false;
  resultBadge.textContent = "生成失败";
  failureMessage.textContent = job.error || "模型没有通过当前生成流程，请根据诊断建议修复后重试。";
  const diagnostic = job.diagnostics?.json;
  diagnosticDownload.hidden = !diagnostic;
  if (diagnostic) {
    diagnosticDownload.href = diagnostic.url;
    diagnosticDownload.download = diagnostic.name;
  } else {
    diagnosticDownload.removeAttribute("href");
  }
  showStatus(failureMessage.textContent, true);
}

function geometryMetric(label, value) {
  const item = document.createElement("div");
  item.className = "geometry-metric";
  const caption = document.createElement("span");
  caption.textContent = label;
  const strong = document.createElement("strong");
  strong.textContent = value;
  item.append(caption, strong);
  return item;
}

function setPreviewMode(mode) {
  selectedPreviewMode = mode;
  for (const button of previewModeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.previewMode === mode));
  }
  previewController?.setMode(mode);
}

function clearPreview() {
  previewLoadToken += 1;
  previewController?.destroy();
  previewController = null;
  renderedPreviewDescriptor = null;
  previewCanvas.hidden = false;
  previewFallback.hidden = true;
  geometrySummary.replaceChildren();
  axisErrorChart.replaceChildren();
  roundMarkerTrack.replaceChildren();
}

function setSelectedRound(index, { focusSymbol = false, revealSymbol = false, revealText = false } = {}) {
  if (!renderedPattern || !Number.isInteger(index) || index < 0 || index >= renderedPattern.rounds.length) return;
  selectedRoundIndex = index;
  const round = renderedPattern.rounds[index];
  selectedRoundStatus.textContent = `R${round.round} · ${round.instructionZh} · 圈末 ${round.endCount} 针`;

  for (const option of symbolChart.querySelectorAll("[data-round-index]")) {
    const selected = Number(option.dataset.roundIndex) === index;
    option.setAttribute("aria-selected", String(selected));
    option.tabIndex = selected ? 0 : -1;
    if (selected && revealSymbol) option.scrollIntoView({ block: "nearest" });
    if (selected && focusSymbol) option.focus({ preventScroll: true });
  }
  for (const row of roundList.querySelectorAll("[data-round-index]")) {
    const selected = Number(row.dataset.roundIndex) === index;
    row.dataset.selected = String(selected);
    if (selected && revealText) row.scrollIntoView({ block: "nearest" });
  }
  for (const marker of roundMarkerTrack.querySelectorAll("[data-round-index]")) {
    const selected = Number(marker.dataset.roundIndex) === index;
    marker.dataset.selected = String(selected);
  }
  symbolChart.setAttribute("aria-activedescendant", `symbol-round-${round.round}`);
  previewController?.setSelectedRound(index);
}

const SYMBOLS = new Map([
  ["mr", { glyph: "○", label: "MR 魔术环" }],
  ["sc", { glyph: "×", label: "sc 短针" }],
  ["inc", { glyph: "∨", label: "inc 加针" }],
  ["dec", { glyph: "∧", label: "dec 减针" }]
]);

function symbolToken(token) {
  const definition = SYMBOLS.get(token.type) ?? { glyph: "?", label: `非标准 ${token.type}` };
  const item = document.createElement("span");
  item.className = `stitch-token ${token.type}`;
  item.title = `${definition.label}${token.count > 1 ? ` × ${token.count}` : ""}`;
  const glyph = document.createElement("b");
  glyph.textContent = definition.glyph;
  glyph.setAttribute("aria-hidden", "true");
  const count = document.createElement("small");
  count.textContent = token.type === "mr" ? `${token.count} sc` : token.count > 1 ? `×${token.count}` : "";
  item.append(glyph, count);
  return item;
}

function renderSymbolChart(pattern) {
  symbolChart.replaceChildren(...pattern.rounds.map((round, index) => {
    const option = document.createElement("button");
    option.id = `symbol-round-${round.round}`;
    option.type = "button";
    option.className = "symbol-round";
    option.dataset.roundIndex = String(index);
    option.setAttribute("role", "option");
    const visibleTokens = round.tokens.map((token) => {
      const definition = SYMBOLS.get(token.type) ?? { glyph: "?" };
      const count = token.type === "mr" ? `${token.count} sc` : token.count > 1 ? `×${token.count}` : "";
      return `${definition.glyph}${count ? ` ${count}` : ""}`;
    }).join(" ");
    option.setAttribute(
      "aria-label",
      `R${round.round} ${visibleTokens} ${round.startCount} → ${round.endCount} 针；${round.instructionZh}`
    );
    const number = document.createElement("span");
    number.className = "symbol-round-number";
    number.textContent = `R${round.round}`;
    const sequence = document.createElement("span");
    sequence.className = "symbol-sequence";
    sequence.append(...round.tokens.map(symbolToken));
    const stitchCount = document.createElement("span");
    stitchCount.className = "symbol-round-count";
    stitchCount.textContent = `${round.startCount} → ${round.endCount} 针`;
    option.append(number, sequence, stitchCount);
    option.addEventListener("click", () => setSelectedRound(index, { revealText: true }));
    option.addEventListener("keydown", (event) => {
      const destinations = {
        ArrowDown: Math.min(pattern.rounds.length - 1, index + 1),
        ArrowRight: Math.min(pattern.rounds.length - 1, index + 1),
        ArrowUp: Math.max(0, index - 1),
        ArrowLeft: Math.max(0, index - 1),
        Home: 0,
        End: pattern.rounds.length - 1
      };
      if (!(event.key in destinations)) return;
      event.preventDefault();
      setSelectedRound(destinations[event.key], { focusSymbol: true, revealText: true });
    });
    return option;
  }));
}

function renderGeometrySummary(descriptor, pattern) {
  const { symmetric, axis } = descriptor.geometry;
  geometrySummary.replaceChildren(
    geometryMetric("整体 P95 误差", `${symmetric.p95Percent}%`),
    geometryMetric("最大误差", `${symmetric.maxPercent}%`),
    geometryMetric("研究警戒线", `${axis.warningThresholdPercent}%`)
  );

  const chartScale = Math.max(
    axis.warningThresholdPercent,
    ...axis.bins.map((bin) => bin.p95Percent),
    0.01
  );
  axisErrorChart.replaceChildren(...axis.bins.map((bin) => {
    const bar = document.createElement("span");
    bar.className = `axis-bin${bin.warning ? " warning" : ""}`;
    bar.style.setProperty("--bar-height", `${Math.min(100, Math.max(4, bin.p95Percent / chartScale * 100))}%`);
    const range = `${bin.startPercent}% 至 ${bin.endPercent}%`;
    bar.title = `主轴 ${range}：P95 误差 ${bin.p95Percent}%${bin.warning ? "，超过研究警戒线" : ""}`;
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", bar.title);
    return bar;
  }));

  roundMarkerTrack.replaceChildren(...pattern.rounds.map((round, index) => {
    const marker = document.createElement("span");
    marker.dataset.roundIndex = String(index);
    const hasIncrease = /\binc\b|加针/i.test(round.instructionZh);
    const hasDecrease = /\bdec\b|减针/i.test(round.instructionZh);
    const kind = hasIncrease && hasDecrease ? "both" : hasIncrease ? "inc" : hasDecrease ? "dec" : "neutral";
    marker.className = `round-marker ${kind}`;
    marker.title = `R${round.round}：${round.instructionZh}`;
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", marker.title);
    return marker;
  }));
  setSelectedRound(selectedRoundIndex);
}

function showPreviewFallback(message) {
  previewController?.destroy();
  previewController = null;
  previewCanvas.hidden = true;
  previewFallback.hidden = false;
  previewFallback.textContent = message;
  previewStatus.textContent = "交互预览已降级，误差摘要仍可查看";
}

async function renderPreview(job, pattern) {
  clearPreview();
  const token = previewLoadToken;
  setPreviewMode("overlay");
  previewStatus.textContent = "正在读取预览数据…";
  if (!job.preview?.url) {
    showPreviewFallback("这个结果版本没有可用的预览资源，请重新生成图纸。");
    return;
  }

  try {
    const descriptor = await responseJson(await fetch(job.preview.url, { cache: "no-store" }));
    if (token !== previewLoadToken || selectedJobId !== job.id) return;
    renderedPreviewDescriptor = descriptor;
    renderGeometrySummary(descriptor, pattern);
    renderResultVerdict({ job, preview: descriptor });
    previewController = await mountPreview({
      descriptor,
      canvas: previewCanvas,
      rounds: pattern.rounds,
      onContextLost: () => showPreviewFallback("三维渲染上下文已中断。可继续查看误差摘要，刷新页面可重试交互预览。")
    });
    if (token !== previewLoadToken || selectedJobId !== job.id) {
      previewController.destroy();
      previewController = null;
      return;
    }
    setPreviewMode(selectedPreviewMode);
    previewController.setSelectedRound(selectedRoundIndex);
    const warningCount = descriptor.geometry.axis.warningBins.length;
    previewStatus.textContent = warningCount > 0
      ? `${warningCount} 个主轴区间超过研究警戒线；拖动旋转、滚轮缩放`
      : "全部主轴区间低于研究警戒线；拖动旋转、滚轮缩放";
  } catch (error) {
    if (token !== previewLoadToken) return;
    showPreviewFallback(`当前设备无法显示交互三维视图：${error instanceof Error ? error.message : String(error)}。误差摘要和图纸下载不受影响。`);
  }
}

function setFeedbackMessage(message, isError = false) {
  feedbackMessage.textContent = message;
  feedbackMessage.classList.toggle("error", isError);
}

function syncMeasurementRequirements() {
  const completed = feedbackForm.elements.outcome.value === "completed";
  const patternModified = feedbackForm.elements.patternModified.checked;
  feedbackForm.elements.actualWidthMm.required = completed;
  feedbackForm.elements.actualHeightMm.required = completed;
  modificationFields.hidden = !patternModified;
  feedbackForm.elements.modificationRound.required = patternModified;
  feedbackForm.elements.modificationNote.required = patternModified;
}

function parseProblematicRounds(value) {
  const normalized = value.trim();
  if (!normalized) return [];
  const rounds = normalized.split(/[,，\s]+/).filter(Boolean).map(Number);
  if (
    rounds.some((round) => !Number.isInteger(round) || round < 1 || round > renderedRoundCount)
    || new Set(rounds).size !== rounds.length
  ) {
    throw new Error(`问题圈数必须是不重复的 1 至 ${renderedRoundCount} 圈整数。`);
  }
  return rounds;
}

function formatError(value, signed = true) {
  if (value === null) return "未测量";
  return `${signed && value > 0 ? "+" : ""}${value}%`;
}

function renderFeedback(feedback) {
  feedbackForm.elements.outcome.value = feedback.outcome;
  feedbackForm.elements.testerName.value = feedback.testerName ?? feedback.trialProfile?.testerName ?? renderedJob?.trialProfile?.testerName ?? "";
  feedbackForm.elements.stuffingLevel.value = feedback.stuffingLevel ?? feedback.trialProfile?.stuffingLevel ?? renderedJob?.trialProfile?.stuffingLevel ?? "standard";
  feedbackForm.elements.durationMinutes.value = feedback.durationMinutes ?? "";
  feedbackForm.elements.actualWidthMm.value = feedback.actual.widthMm ?? "";
  feedbackForm.elements.actualHeightMm.value = feedback.actual.heightMm ?? "";
  feedbackForm.elements.patternModified.checked = feedback.patternModified ?? false;
  feedbackForm.elements.modificationRound.value = feedback.modifications?.[0]?.round ?? "";
  feedbackForm.elements.modificationNote.value = feedback.modifications?.[0]?.note ?? "";
  feedbackForm.elements.problematicRounds.value = feedback.problematicRounds.join(", ");
  feedbackForm.elements.notes.value = feedback.notes;
  syncMeasurementRequirements();
  const outcomeText = feedback.outcome === "completed" ? "实物已验证" : "试钩失败";
  resultBadge.textContent = outcomeText;
  feedbackSummary.hidden = false;
  feedbackSummary.textContent = feedback.outcome === "completed"
    ? `第 ${feedback.revision} 版反馈 · 宽度误差 ${formatError(feedback.errorPercent.width)} · 高度误差 ${formatError(feedback.errorPercent.height)} · 平均绝对误差 ${formatError(feedback.errorPercent.meanAbsolute, false)}`
    : `第 ${feedback.revision} 版反馈 · 已记录无法完成${feedback.problematicRounds.length > 0 ? `，问题圈：R${feedback.problematicRounds.join("、R")}` : ""}`;
  if (renderedJob) renderedJob.physicalStatus = feedback.physicalStatus;
  renderResultVerdict();
}

async function restoreFeedback(job) {
  const response = await fetch(`/api/jobs/${job.id}/feedback`, { cache: "no-store" });
  if (response.status === 204) {
    feedbackForm.reset();
    feedbackForm.elements.testerName.value = job.trialProfile?.testerName ?? "";
    feedbackForm.elements.stuffingLevel.value = job.trialProfile?.stuffingLevel ?? "standard";
    syncMeasurementRequirements();
    feedbackSummary.hidden = true;
    setFeedbackMessage("完成实物后再填写；暂不填写不会影响图纸下载。");
    renderResultVerdict({ job });
    return;
  }
  renderFeedback(await responseJson(response));
  setFeedbackMessage("已恢复这份图纸最近一次保存的试钩记录。");
}

function historyStatus(job) {
  if (job.status === "failed") return { label: "生成失败", state: "failed" };
  if (job.status === "queued" || job.status === "running") return { label: "生成中", state: "running" };
  const physical = {
    "awaiting-trial": "待试钩",
    "physically-verified": "实物已验证",
    "trial-failed": "试钩失败"
  };
  return { label: physical[job.physicalStatus] ?? "已生成", state: job.physicalStatus };
}

function renderHistory(history) {
  if (history.items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "history-empty";
    empty.textContent = "还没有生成记录。完成第一次生成后，结果版本会保存在这里。";
    historyList.replaceChildren(empty);
    return;
  }
  const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
  historyList.replaceChildren(...history.items.map((job) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "history-item";
    button.setAttribute("aria-current", String(selectedJobId === job.id));
    const top = document.createElement("span");
    top.className = "history-item-top";
    const name = document.createElement("strong");
    name.textContent = job.fileName;
    const status = historyStatus(job);
    const badge = document.createElement("span");
    badge.className = "history-state";
    badge.dataset.state = status.state;
    badge.textContent = status.label;
    top.append(name, badge);
    const meta = document.createElement("span");
    meta.className = "history-item-meta";
    for (const value of [
      `${job.parameters.targetLongestMm} mm`,
      `${job.parameters.stitchesPer10cm} 针 / ${job.parameters.roundsPer10cm} 圈`,
      dateFormatter.format(new Date(job.createdAt))
    ]) {
      const item = document.createElement("span");
      item.textContent = value;
      meta.append(item);
    }
    const provenance = document.createElement("code");
    const inputHash = job.provenance?.inputSha256?.slice(0, 10) ?? "unknown";
    provenance.textContent = `结果 ${job.id.slice(0, 8)} · 输入 ${inputHash} · Schema ${job.provenance?.patternSchemaVersion ?? "未记录"}`;
    button.append(top, meta, provenance);
    button.addEventListener("click", () => void openHistoryJob(job.id));
    return button;
  }));
}

function defaultPartName(fileName) {
  return fileName.replace(/\.(?:obj|stl)$/i, "");
}

function clearPartThumbnails(container) {
  const pool = partThumbnailPools.get(container);
  if (!pool) return;
  pool.observer?.disconnect();
  for (const controller of pool.controllers) controller.destroy();
  partThumbnailPools.delete(container);
}

async function mountPartThumbnail({ canvas, fallback, previewUrl, patternUrl, pool }) {
  try {
    const [descriptor, pattern] = await Promise.all([
      responseJson(await fetch(previewUrl, { cache: "no-store" })),
      responseJson(await fetch(patternUrl, { cache: "no-store" }))
    ]);
    if (!canvas.isConnected || !pool.active) return;
    const controller = await mountPreview({
      descriptor,
      canvas,
      rounds: pattern.rounds,
      onContextLost: () => {
        canvas.hidden = true;
        fallback.hidden = false;
        fallback.textContent = "预览不可用";
      }
    });
    if (!canvas.isConnected || !pool.active) {
      controller.destroy();
      return;
    }
    controller.setMode("generated");
    pool.controllers.add(controller);
    canvas.removeAttribute("aria-busy");
    fallback.hidden = true;
  } catch {
    if (!canvas.isConnected || !pool.active) return;
    canvas.hidden = true;
    fallback.hidden = false;
    fallback.textContent = "预览不可用";
  }
}

function queuePartThumbnail(container, request) {
  let pool = partThumbnailPools.get(container);
  if (!pool) {
    pool = { active: true, controllers: new Set(), requests: new WeakMap(), observer: null };
    if ("IntersectionObserver" in window) {
      pool.observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const pending = pool.requests.get(entry.target);
          pool.observer.unobserve(entry.target);
          if (pending) void mountPartThumbnail({ ...pending, pool });
        }
      }, { rootMargin: "160px" });
    }
    partThumbnailPools.set(container, pool);
  }
  pool.requests.set(request.canvas, request);
  if (pool.observer) pool.observer.observe(request.canvas);
  else void mountPartThumbnail({ ...request, pool });
}

function buildPartThumbnail(container, { previewUrl, patternUrl, label }) {
  const frame = document.createElement("div");
  frame.className = "part-thumbnail";
  const canvas = document.createElement("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", label);
  canvas.setAttribute("aria-busy", "true");
  const fallback = document.createElement("span");
  fallback.textContent = "载入预览";
  frame.append(canvas, fallback);
  queuePartThumbnail(container, { canvas, fallback, previewUrl, patternUrl });
  return frame;
}

function partMaterialLabel(part) {
  const profile = part.trialProfile?.name;
  const yarn = part.parameters?.yarnName;
  const hook = part.parameters?.hookSizeMm;
  const material = profile || yarn || "未命名材料";
  return hook ? `${material} · ${hook} mm 钩针` : material;
}

function currentPartPickerState() {
  return new Map([...projectPartPicker.querySelectorAll("[data-project-job-id]")].map((checkbox) => {
    const option = checkbox.closest(".project-part-option");
    return [checkbox.dataset.projectJobId, {
      checked: checkbox.checked,
      name: option.querySelector("[data-project-part-name]").value,
      quantity: option.querySelector("[data-project-part-quantity]").value
    }];
  }));
}

function renderProjectPartPicker(history) {
  const previous = currentPartPickerState();
  clearPartThumbnails(projectPartPicker);
  const candidates = history.items.filter((job) => job.status === "succeeded");
  if (candidates.length === 0) {
    const empty = document.createElement("p");
    empty.className = "history-empty";
    empty.textContent = "还没有可组合的成功结果。请先生成至少两个简单部件。";
    projectPartPicker.replaceChildren(empty);
    return;
  }

  projectPartPicker.replaceChildren(...candidates.map((job) => {
    const saved = previous.get(job.id);
    const option = document.createElement("div");
    option.className = "project-part-option";

    const patternUrl = job.files.find((file) => file.name === "crochetgen-pattern.json")?.url;
    const thumbnail = buildPartThumbnail(projectPartPicker, {
      previewUrl: job.preview.url,
      patternUrl,
      label: `${job.fileName} 生成结果预览`
    });

    const choose = document.createElement("label");
    choose.className = "project-part-choice";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = `project-part-${job.id}`;
    checkbox.name = `selectedPart-${job.id}`;
    checkbox.dataset.projectJobId = job.id;
    checkbox.checked = saved?.checked ?? false;
    const identity = document.createElement("span");
    const file = document.createElement("strong");
    file.textContent = job.fileName;
    const meta = document.createElement("small");
    meta.textContent = `${job.parameters.targetLongestMm} mm · ${job.parameters.stitchesPer10cm} 针 / ${job.parameters.roundsPer10cm} 圈`;
    const version = document.createElement("small");
    version.textContent = `版本 ${job.id.slice(0, 8)} · ${historyStatus(job).label}`;
    const material = document.createElement("small");
    material.textContent = partMaterialLabel(job);
    identity.append(file, meta, version, material);
    choose.append(checkbox, identity);

    const fields = document.createElement("div");
    fields.className = "project-part-fields";
    const nameLabel = document.createElement("label");
    nameLabel.textContent = "部件名称";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.id = `project-part-name-${job.id}`;
    nameInput.name = `partName-${job.id}`;
    nameInput.autocomplete = "off";
    nameInput.maxLength = 80;
    nameInput.dataset.projectPartName = "";
    nameInput.value = saved?.name ?? defaultPartName(job.fileName);
    nameLabel.append(nameInput);
    const quantityLabel = document.createElement("label");
    quantityLabel.textContent = "数量";
    const quantityInput = document.createElement("input");
    quantityInput.type = "number";
    quantityInput.id = `project-part-quantity-${job.id}`;
    quantityInput.name = `partQuantity-${job.id}`;
    quantityInput.min = "1";
    quantityInput.max = "20";
    quantityInput.step = "1";
    quantityInput.inputMode = "numeric";
    quantityInput.dataset.projectPartQuantity = "";
    quantityInput.value = saved?.quantity ?? "1";
    quantityLabel.append(quantityInput);
    fields.append(nameLabel, quantityLabel);
    option.append(thumbnail, choose, fields);
    return option;
  }));
}

function setMultiPartProjectStatus(message, isError = false) {
  multiPartProjectStatus.textContent = message;
  multiPartProjectStatus.classList.toggle("error", isError);
}

const assemblyOrientationLabels = new Map([
  ["forward", "朝前"],
  ["backward", "朝后"],
  ["upward", "朝上"],
  ["downward", "朝下"],
  ["outward", "向外"],
  ["custom", "自定义（见说明）"]
]);
const assemblyMethodLabels = new Map([
  ["sew", "缝合"],
  ["crochet-together", "边钩边连接"],
  ["other", "其他（见说明）"]
]);

function assemblyLabel(text, control) {
  const label = document.createElement("label");
  const caption = document.createElement("span");
  caption.textContent = text;
  label.append(caption, control);
  return label;
}

function assemblySelect(name, options, selectedValue) {
  const select = document.createElement("select");
  select.name = name;
  select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  select.value = selectedValue;
  return select;
}

function assemblyBasePart(project) {
  const attached = new Set((project.assemblyPlan?.steps ?? []).map((step) => step.partId));
  return project.parts.find((part) => !attached.has(part.id)) ?? project.parts[0];
}

function renderAssemblyStepFields(form, project, basePartId) {
  const container = form.querySelector("[data-assembly-steps]");
  const savedBasePartId = assemblyBasePart(project).id;
  const savedSteps = basePartId === savedBasePartId
    ? new Map((project.assemblyPlan?.steps ?? []).map((step) => [step.partId, step]))
    : new Map();
  const parts = project.parts.filter((part) => part.id !== basePartId);
  container.replaceChildren(...parts.map((part, index) => {
    const saved = savedSteps.get(part.id);
    const row = document.createElement("fieldset");
    row.className = "assembly-step-editor";
    row.dataset.assemblyPartId = part.id;
    const legend = document.createElement("legend");
    legend.textContent = `${part.name} ×${part.quantity}`;

    const grid = document.createElement("div");
    grid.className = "assembly-step-grid";
    const order = document.createElement("input");
    order.type = "number";
    order.name = `assemblyOrder-${part.id}`;
    order.min = "1";
    order.max = String(parts.length);
    order.step = "1";
    order.required = true;
    order.value = String(saved?.order ?? index + 1);

    const targetOptions = project.parts
      .filter((candidate) => candidate.id !== part.id)
      .map((candidate) => [candidate.id, `${candidate.name} ×${candidate.quantity}`]);
    const target = assemblySelect(
      `assemblyTarget-${part.id}`,
      targetOptions,
      saved?.targetPartId ?? basePartId
    );
    target.dataset.assemblyTarget = "";

    const targetRound = document.createElement("input");
    targetRound.type = "number";
    targetRound.name = `assemblyRound-${part.id}`;
    targetRound.min = "1";
    targetRound.step = "1";
    targetRound.required = true;
    targetRound.placeholder = "例如 8";
    targetRound.value = saved?.targetRound ?? "";
    targetRound.dataset.assemblyTargetRound = "";
    const syncTargetRoundLimit = () => {
      const targetPart = project.parts.find((candidate) => candidate.id === target.value);
      targetRound.max = String(targetPart?.roundCount ?? 10000);
      targetRound.placeholder = targetPart?.roundCount
        ? `1 至 ${targetPart.roundCount}`
        : "例如 8";
    };
    target.addEventListener("change", syncTargetRoundLimit);
    syncTargetRoundLimit();

    const position = document.createElement("input");
    position.type = "text";
    position.name = `assemblyPosition-${part.id}`;
    position.maxLength = 120;
    position.required = true;
    position.autocomplete = "off";
    position.placeholder = "例如：左右两侧 3 点与 9 点钟方向";
    position.value = saved?.position ?? "";
    position.dataset.assemblyPosition = "";

    grid.append(
      assemblyLabel("顺序", order),
      assemblyLabel("连接到", target),
      assemblyLabel("目标圈数", targetRound),
      assemblyLabel("连接位置", position)
    );

    const detailGrid = document.createElement("div");
    detailGrid.className = "assembly-step-grid assembly-detail-grid";
    const orientation = assemblySelect(
      `assemblyOrientation-${part.id}`,
      [...assemblyOrientationLabels],
      saved?.orientation ?? "outward"
    );
    orientation.dataset.assemblyOrientation = "";
    const method = assemblySelect(
      `assemblyMethod-${part.id}`,
      [...assemblyMethodLabels],
      saved?.method ?? "sew"
    );
    method.dataset.assemblyMethod = "";
    const instructions = document.createElement("textarea");
    instructions.name = `assemblyInstructions-${part.id}`;
    instructions.rows = 2;
    instructions.maxLength = 500;
    instructions.required = true;
    instructions.placeholder = "例如：先用定位针固定两侧，再用同色线逐针缝合并均匀收紧。";
    instructions.value = saved?.instructions ?? "";
    instructions.dataset.assemblyInstructions = "";
    detailGrid.append(
      assemblyLabel("朝向", orientation),
      assemblyLabel("连接方式", method),
      assemblyLabel("装配说明", instructions)
    );
    row.append(legend, grid, detailGrid);
    return row;
  }));
}

async function saveAssemblyPlan(project, form, status, button) {
  const rows = [...form.querySelectorAll("[data-assembly-part-id]")];
  const ordered = rows.map((row) => ({
    order: Number(row.querySelector('[name^="assemblyOrder-"]').value),
    partId: row.dataset.assemblyPartId,
    targetPartId: row.querySelector("[data-assembly-target]").value,
    targetRound: Number(row.querySelector("[data-assembly-target-round]").value),
    position: row.querySelector("[data-assembly-position]").value.trim(),
    orientation: row.querySelector("[data-assembly-orientation]").value,
    method: row.querySelector("[data-assembly-method]").value,
    instructions: row.querySelector("[data-assembly-instructions]").value.trim()
  })).sort((left, right) => left.order - right.order);
  if (new Set(ordered.map(({ order }) => order)).size !== ordered.length) {
    status.textContent = "每个装配步骤必须使用不同的顺序编号。";
    status.classList.add("error");
    return;
  }
  button.disabled = true;
  status.classList.remove("error");
  status.textContent = "正在校验连接关系并保存…";
  try {
    const updated = await responseJson(await fetch(`/api/projects/${project.id}/assembly`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        finishingNotes: form.elements.finishingNotes.value.trim(),
        steps: ordered.map(({ order: _order, ...step }) => step)
      })
    }));
    status.textContent = `装配方案 v${updated.assemblyPlan.revision} 已保存。`;
    await refreshMultiPartProjects();
  } catch (error) {
    status.classList.add("error");
    status.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    button.disabled = false;
  }
}

function buildAssemblyEditor(project) {
  const details = document.createElement("details");
  details.className = "assembly-editor";
  const summary = document.createElement("summary");
  summary.textContent = project.assemblyStatus === "planned"
    ? `查看或修改装配方案 · v${project.assemblyPlan.revision}`
    : "设置连接点与装配说明";
  const form = document.createElement("form");
  form.className = "assembly-form";
  const intro = document.createElement("p");
  intro.textContent = "选择一个主体作为装配根节点；其余每种部件各保存一条连接步骤，重复件的位置写在同一条说明中。";
  const basePart = assemblyBasePart(project);
  const baseSelect = assemblySelect(
    `assemblyBase-${project.id}`,
    project.parts.map((part) => [part.id, `${part.name} ×${part.quantity}`]),
    basePart.id
  );
  baseSelect.dataset.assemblyBase = "";
  const baseField = assemblyLabel("主体部件", baseSelect);
  baseField.className = "assembly-base-field";
  const steps = document.createElement("div");
  steps.className = "assembly-steps";
  steps.dataset.assemblySteps = "";

  const finishingNotes = document.createElement("textarea");
  finishingNotes.name = "finishingNotes";
  finishingNotes.rows = 3;
  finishingNotes.maxLength = 1000;
  finishingNotes.placeholder = "例如：全部缝合后统一藏线，最后补充填充并调整左右对称。";
  finishingNotes.value = project.assemblyPlan?.finishingNotes ?? "";
  const notesField = assemblyLabel("整体收尾说明（可选）", finishingNotes);
  notesField.className = "assembly-notes-field";
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "assembly-save-action";
  save.textContent = project.assemblyStatus === "planned" ? "更新装配方案" : "保存装配方案";
  const status = document.createElement("p");
  status.className = "assembly-save-status";
  status.setAttribute("aria-live", "polite");
  form.append(intro, baseField, steps, notesField, save, status);
  baseSelect.addEventListener("change", () => renderAssemblyStepFields(form, project, baseSelect.value));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveAssemblyPlan(project, form, status, save);
  });
  details.append(summary, form);
  renderAssemblyStepFields(form, project, basePart.id);
  return details;
}

function buildMultiPartPdfAction(project) {
  const bar = document.createElement("div");
  bar.className = "project-pdf-bar";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "导出整套 PDF ↓";
  const status = document.createElement("span");
  status.setAttribute("aria-live", "polite");
  status.textContent = "汇总部件图纸、材料与装配步骤";
  button.addEventListener("click", async () => {
    button.disabled = true;
    status.classList.remove("error");
    status.textContent = "正在读取全部部件并排版 A4 PDF…";
    try {
      const patternEntries = await Promise.all(project.parts.map(async (part) => [
        part.id,
        await responseJson(await fetch(part.artifacts.patternJson, { cache: "no-store" }))
      ]));
      const result = await downloadMultiPartProjectPdf({
        project,
        patterns: Object.fromEntries(patternEntries)
      });
      status.textContent = `整套 PDF 已生成 · ${result.pageCount} 页 · ${(result.blob.size / 1024 / 1024).toFixed(2)} MB`;
    } catch (error) {
      status.classList.add("error");
      status.textContent = `整套 PDF 生成失败：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      button.disabled = false;
    }
  });
  bar.append(button, status);
  return bar;
}

function renderMultiPartProjects(projects) {
  clearPartThumbnails(multiPartProjectList);
  if (projects.items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "history-empty";
    empty.textContent = "还没有多部件项目。选择至少两个成功结果后即可创建。";
    multiPartProjectList.replaceChildren(empty);
    return;
  }
  const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
  multiPartProjectList.replaceChildren(...projects.items.map((project) => {
    const card = document.createElement("article");
    card.className = "multi-part-project-card";
    const heading = document.createElement("div");
    heading.className = "project-card-heading";
    const title = document.createElement("div");
    const name = document.createElement("h3");
    name.textContent = project.name;
    const meta = document.createElement("p");
    meta.textContent = `${project.parts.length} 种部件 · 共 ${project.totalPieces} 件 · ${dateFormatter.format(new Date(project.createdAt))}`;
    title.append(name, meta);
    const badge = document.createElement("span");
    badge.textContent = project.assemblyStatus === "planned" ? "装配方案已就绪" : "待规划装配";
    heading.append(title, badge);

    const partList = document.createElement("div");
    partList.className = "project-parts";
    for (const part of project.parts) {
      const row = document.createElement("div");
      row.className = "project-part-row";
      const thumbnail = buildPartThumbnail(multiPartProjectList, {
        previewUrl: part.artifacts.preview,
        patternUrl: part.artifacts.patternJson,
        label: `${part.name} 生成结果预览`
      });
      const description = document.createElement("div");
      const partName = document.createElement("strong");
      partName.textContent = `${part.name} ×${part.quantity}`;
      const partMeta = document.createElement("span");
      partMeta.textContent = `${part.fileName} · ${part.parameters.targetLongestMm} mm · 版本 ${part.resultVersion.slice(0, 8)}`;
      const material = document.createElement("span");
      material.textContent = partMaterialLabel(part);
      const physical = document.createElement("span");
      physical.className = "project-part-status";
      physical.dataset.state = part.physicalStatus;
      physical.textContent = historyStatus({ status: "succeeded", physicalStatus: part.physicalStatus }).label;
      description.append(partName, partMeta, material, physical);
      const open = document.createElement("button");
      open.type = "button";
      open.textContent = "打开图纸";
      open.addEventListener("click", () => void openHistoryJob(part.jobId));
      row.append(thumbnail, description, open);
      partList.append(row);
    }
    card.append(heading, partList, buildAssemblyEditor(project));
    if (project.assemblyStatus === "planned") card.append(buildMultiPartPdfAction(project));
    return card;
  }));
}

async function refreshMultiPartProjects() {
  try {
    const projects = await responseJson(await fetch("/api/projects", { cache: "no-store" }));
    reportOwnershipDiagnostics("projects", projects.diagnostics);
    renderMultiPartProjects(projects);
  } catch (error) {
    const failure = document.createElement("p");
    failure.className = "history-empty";
    failure.textContent = `无法读取多部件项目：${error instanceof Error ? error.message : String(error)}`;
    multiPartProjectList.replaceChildren(failure);
  }
}

async function refreshHistory() {
  refreshHistoryButton.disabled = true;
  try {
    const history = await responseJson(await fetch("/api/jobs", { cache: "no-store" }));
    reportOwnershipDiagnostics("jobs", history.diagnostics);
    renderHistory(history);
    renderProjectPartPicker(history);
  } catch (error) {
    const failure = document.createElement("p");
    failure.className = "history-empty";
    failure.textContent = `无法读取历史：${error instanceof Error ? error.message : String(error)}`;
    historyList.replaceChildren(failure);
  } finally {
    refreshHistoryButton.disabled = false;
  }
}

async function openHistoryJob(id) {
  submitButton.disabled = true;
  clearPreview();
  patternResult.hidden = true;
  failureResult.hidden = true;
  emptyResult.hidden = false;
  resultBadge.textContent = "打开版本";
  selectedJobId = id;
  renderedJob = null;
  try {
    localStorage.setItem(ACTIVE_JOB_KEY, id);
    let job = await responseJson(await fetch(`/api/jobs/${id}`, { cache: "no-store" }));
    job = await waitForJob(job);
    if (job.status === "failed") {
      renderFailedJob(job);
      scrollResultIntoView();
      return;
    }
    await renderCompletedJob(job);
    scrollResultIntoView();
  } catch (error) {
    showStatus(error instanceof Error ? error.message : String(error), true);
  } finally {
    submitButton.disabled = false;
    await refreshHistory();
  }
}

function renderPattern(job, pattern) {
  renderedJob = job;
  renderedPattern = pattern;
  selectedRoundIndex = 0;
  selectedJobId = job.id;
  renderedRoundCount = pattern.rounds.length;
  selectedProfileDirty = false;
  feedbackForm.elements.modificationRound.max = String(renderedRoundCount);
  const sourceFormat = job.modelSummary?.format === "obj" ? "OBJ" : "STL";
  renderModelSummary(job);
  syncFormParameters(job.parameters);
  if (job.trialProfile) {
    applyTrialProfile(job.trialProfile);
    trialProfileSelect.value = "";
    saveTrialProfileButton.textContent = "保存为新预设";
    setTrialProfileStatus(`当前结果使用 ${job.trialProfile.name} · v${job.trialProfile.profileRevision} 的锁定快照。`);
  }
  parameterChangeStatus.classList.remove("dirty");
  parameterChangeStatus.textContent = `当前图纸参数已同步 · ${formatDirection(job.parameters.mainAxis, job.parameters.startSide)} · ${sourceFormat} 原始单位 ${job.parameters.sourceUnit ?? "未记录"}`;
  axisDirection.lastChild.textContent = ` ${formatDirection(job.parameters.mainAxis, job.parameters.startSide)}`;
  emptyResult.hidden = true;
  failureResult.hidden = true;
  patternResult.hidden = false;
  resultBadge.textContent = "可开始试钩";
  const maximum = Math.max(...pattern.rounds.map((round) => round.endCount));
  const material = [job.parameters.yarnName, job.parameters.yarnWeight, job.parameters.fiber]
    .filter(Boolean)
    .join(" · ") || "未填写";
  summary.replaceChildren(
    summaryItem("总圈数", `${pattern.rounds.length} 圈`),
    summaryItem("最大针数", `${maximum} 针`),
    summaryItem("收口针数", `${pattern.finish.remainingStitches} 针`),
    summaryItem("生成方向", `${formatDirection(job.parameters.mainAxis, job.parameters.startSide)} · ${sourceFormat} ${job.parameters.sourceUnit ?? "未记录"}`),
    summaryItem("材料", material),
    summaryItem("钩针", job.parameters.hookSizeMm ? `${job.parameters.hookSizeMm} mm` : "未填写")
  );
  normalizationNote.textContent = pattern.warnings.length > 0
    ? `系统执行了 ${pattern.warnings.length} 项有记录的规范化处理。请先完成单件试钩，再确认尺寸与形状。`
    : "图纸没有触发自动规范化警告；仍需通过实物试钩确认尺寸与形状。";
  renderSymbolChart(pattern);
  roundList.replaceChildren(...pattern.rounds.map((round, index) => {
    const row = document.createElement("tr");
    row.dataset.roundIndex = String(index);
    row.tabIndex = 0;
    row.addEventListener("click", () => setSelectedRound(index, { revealSymbol: true }));
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      setSelectedRound(index, { revealSymbol: true });
    });
    for (const value of [`R${round.round}`, round.instructionZh, round.endCount]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }));
  setSelectedRound(0);
  const labels = {
    "pattern-zh.md": "中文图纸",
    "crochetgen-pattern.json": "Pattern JSON",
    "pattern-validation.json": "验证报告",
    "manifest.json": "生成清单",
    "crochetgen-project.json": "项目 JSON"
  };
  const exportFiles = [...job.files];
  if (job.exports?.projectJson) exportFiles.push(job.exports.projectJson);
  downloads.replaceChildren(...exportFiles.map((file) => {
    const link = document.createElement("a");
    link.href = file.url;
    link.textContent = `${labels[file.name] ?? file.name} ↓`;
    link.download = file.name;
    return link;
  }));
  pdfExportButton.disabled = false;
  pdfExportStatus.classList.remove("error");
  pdfExportStatus.textContent = "PDF 将在当前浏览器本地生成，不上传模型或图纸。";
}

async function renderCompletedJob(job) {
  if (job.status === "failed") throw new Error(job.error || "生成失败，请检查模型和参数。");
  const patternFile = job.files.find((fileItem) => fileItem.name === "crochetgen-pattern.json");
  if (!patternFile) throw new Error("任务缺少 Pattern JSON，请重新生成。");
  const [pattern, validation] = await Promise.all([
    responseJson(await fetch(patternFile.url, { cache: "no-store" })),
    job.validation?.url
      ? responseJson(await fetch(job.validation.url, { cache: "no-store" })).catch(() => null)
      : null
  ]);
  renderPattern(job, pattern);
  renderedValidationReport = validation;
  renderValidationReport(validation);
  renderResultVerdict({ job, validation });
  await Promise.all([restoreFeedback(job), renderPreview(job, pattern)]);
  void refreshHistory();
  showStatus(resultRecommendation.textContent);
}

feedbackForm.addEventListener("change", (event) => {
  if (["outcome", "patternModified"].includes(event.target.name)) syncMeasurementRequirements();
});

form.addEventListener("input", (event) => {
  if (trialProfileSelect.value && event.target !== trialProfileSelect) {
    selectedProfileDirty = true;
    setTrialProfileStatus("当前值已偏离所选预设；请先更新预设，或选择“不使用预设”后再生成。", true);
  }
  markParametersDirty();
});

pdfExportButton.addEventListener("click", async () => {
  if (!renderedJob || !renderedPattern) return;
  pdfExportButton.disabled = true;
  pdfExportStatus.classList.remove("error");
  pdfExportStatus.textContent = "正在排版并生成 A4 PDF…";
  try {
    if (!renderedPreviewDescriptor && renderedJob.preview?.url) {
      renderedPreviewDescriptor = await responseJson(await fetch(renderedJob.preview.url, { cache: "no-store" }));
    }
    const result = await downloadPatternPdf({
      job: renderedJob,
      pattern: renderedPattern,
      preview: renderedPreviewDescriptor
    });
    pdfExportStatus.textContent = `PDF 已生成 · ${result.pageCount} 页 · ${(result.blob.size / 1024 / 1024).toFixed(2)} MB`;
  } catch (error) {
    pdfExportStatus.classList.add("error");
    pdfExportStatus.textContent = `PDF 生成失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    pdfExportButton.disabled = false;
  }
});

feedbackForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!renderedJob) return;
  feedbackSubmit.disabled = true;
  setFeedbackMessage("正在保存试钩记录…");
  try {
    const data = new FormData(feedbackForm);
    const width = data.get("actualWidthMm");
    const height = data.get("actualHeightMm");
    const patternModified = data.get("patternModified") === "on";
    const modificationRound = data.get("modificationRound");
    const modificationNote = String(data.get("modificationNote") ?? "").trim();
    const payload = {
      outcome: data.get("outcome"),
      actualWidthMm: width === "" ? undefined : Number(width),
      actualHeightMm: height === "" ? undefined : Number(height),
      testerName: String(data.get("testerName") ?? ""),
      stuffingLevel: String(data.get("stuffingLevel") ?? "standard"),
      durationMinutes: Number(data.get("durationMinutes")),
      patternModified,
      modifications: patternModified
        ? [{ round: Number(modificationRound), note: modificationNote }]
        : [],
      problematicRounds: parseProblematicRounds(String(data.get("problematicRounds") ?? "")),
      notes: String(data.get("notes") ?? "")
    };
    const feedback = await responseJson(await fetch(`/api/jobs/${renderedJob.id}/feedback`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }));
    renderFeedback(feedback);
    void refreshHistory();
    setFeedbackMessage("试钩记录已保存在本机，并绑定到当前图纸版本。");
  } catch (error) {
    setFeedbackMessage(error instanceof Error ? error.message : String(error), true);
  } finally {
    feedbackSubmit.disabled = false;
  }
});

multiPartProjectForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const parts = [...projectPartPicker.querySelectorAll("[data-project-job-id]:checked")].map((checkbox) => {
    const option = checkbox.closest(".project-part-option");
    return {
      jobId: checkbox.dataset.projectJobId,
      name: option.querySelector("[data-project-part-name]").value.trim(),
      quantity: Number(option.querySelector("[data-project-part-quantity]").value)
    };
  });
  if (parts.length < 2) {
    setMultiPartProjectStatus("请至少选择两个不同的成功结果。重复部件请使用数量。", true);
    return;
  }

  createMultiPartProjectButton.disabled = true;
  setMultiPartProjectStatus("正在锁定部件结果并创建项目…");
  try {
    const project = await responseJson(await fetch("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: multiPartProjectName.value.trim(), parts })
    }));
    multiPartProjectName.value = "";
    for (const checkbox of projectPartPicker.querySelectorAll("[data-project-job-id]:checked")) {
      checkbox.checked = false;
    }
    setMultiPartProjectStatus(`项目“${project.name}”已创建，共 ${project.totalPieces} 件。`);
    await Promise.all([refreshHistory(), refreshMultiPartProjects()]);
  } catch (error) {
    setMultiPartProjectStatus(error instanceof Error ? error.message : String(error), true);
  } finally {
    createMultiPartProjectButton.disabled = false;
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  submitButton.disabled = true;
  clearPreview();
  resultBadge.textContent = "生成中";
  patternResult.hidden = true;
  failureResult.hidden = true;
  emptyResult.hidden = false;
  try {
    if (selectedProfileDirty) throw new Error("所选预设已被页面改动，请先更新预设或改为不使用预设。");
    const file = modelInput.files[0];
    if (!file) throw new Error("请先选择 OBJ 或 STL 文件。");
    if (file.size > 25 * 1024 * 1024) throw new Error("模型文件不能超过 25 MB。");
    showStatus("正在上传模型…");
    let job = await responseJson(await fetch("/api/jobs", {
      method: "POST",
      body: new FormData(form)
    }));
    renderModelSummary(job);
    localStorage.setItem(ACTIVE_JOB_KEY, job.id);
    job = await waitForJob(job);
    if (job.status === "failed") {
      renderFailedJob(job);
      scrollResultIntoView();
      return;
    }
    await renderCompletedJob(job);
    scrollResultIntoView();
  } catch (error) {
    resultBadge.textContent = "生成失败";
    showStatus(error instanceof Error ? error.message : String(error), true);
  } finally {
    submitButton.disabled = false;
  }
});

async function restoreLastJob() {
  const id = localStorage.getItem(ACTIVE_JOB_KEY);
  if (!id) return;
  selectedJobId = id;
  submitButton.disabled = true;
  resultBadge.textContent = "恢复任务";
  try {
    let job = await responseJson(await fetch(`/api/jobs/${id}`, { cache: "no-store" }));
    job = await waitForJob(job);
    if (job.status === "failed") {
      renderFailedJob(job);
      return;
    }
    await renderCompletedJob(job);
  } catch (error) {
    resultBadge.textContent = "任务不可用";
    showStatus(error instanceof Error ? error.message : String(error), true);
  } finally {
    submitButton.disabled = false;
  }
}

void mountSessionPanel();
void mountModelStatus();
refreshHistoryButton.addEventListener("click", () => void refreshHistory());
for (const button of previewModeButtons) {
  button.addEventListener("click", () => setPreviewMode(button.dataset.previewMode));
}
void refreshHistory();
void refreshMultiPartProjects();
void loadTrialProfiles().catch((error) => setTrialProfileStatus(
  `无法读取预设：${error instanceof Error ? error.message : String(error)}`,
  true
));
void restoreLastJob();
