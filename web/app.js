const form = document.querySelector("#generation-form");
const modelInput = document.querySelector("#model-input");
const fileLabel = document.querySelector("#file-label");
const submitButton = document.querySelector("#submit-button");
const statusCard = document.querySelector("#job-status");
const emptyResult = document.querySelector("#empty-result");
const patternResult = document.querySelector("#pattern-result");
const resultBadge = document.querySelector("#result-badge");
const summary = document.querySelector("#pattern-summary");
const normalizationNote = document.querySelector("#normalization-note");
const roundList = document.querySelector("#round-list");
const downloads = document.querySelector("#downloads");
const ACTIVE_JOB_KEY = "crochetgen.activeJobId";

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

modelInput.addEventListener("change", () => {
  const file = modelInput.files[0];
  fileLabel.textContent = file
    ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB`
    : "点击选择一个封闭、单主体模型";
});

function showStatus(message, isError = false) {
  statusCard.hidden = false;
  statusCard.classList.toggle("error", isError);
  statusCard.textContent = message;
}

async function responseJson(response) {
  const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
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

function renderPattern(job, pattern) {
  emptyResult.hidden = true;
  patternResult.hidden = false;
  resultBadge.textContent = "可开始试钩";
  const maximum = Math.max(...pattern.rounds.map((round) => round.endCount));
  summary.replaceChildren(
    summaryItem("总圈数", `${pattern.rounds.length} 圈`),
    summaryItem("最大针数", `${maximum} 针`),
    summaryItem("收口针数", `${pattern.finish.remainingStitches} 针`)
  );
  normalizationNote.textContent = pattern.warnings.length > 0
    ? `系统执行了 ${pattern.warnings.length} 项有记录的规范化处理。请先完成单件试钩，再确认尺寸与形状。`
    : "图纸没有触发自动规范化警告；仍需通过实物试钩确认尺寸与形状。";
  roundList.replaceChildren(...pattern.rounds.map((round) => {
    const row = document.createElement("tr");
    for (const value of [`R${round.round}`, round.instructionZh, round.endCount]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }));
  const labels = {
    "pattern-zh.md": "中文图纸",
    "crochetgen-pattern.json": "Pattern JSON",
    "pattern-validation.json": "验证报告",
    "manifest.json": "生成清单"
  };
  downloads.replaceChildren(...job.files.map((file) => {
    const link = document.createElement("a");
    link.href = file.url;
    link.textContent = `${labels[file.name] ?? file.name} ↓`;
    link.download = file.name;
    return link;
  }));
}

async function renderCompletedJob(job) {
  if (job.status === "failed") throw new Error(job.error || "生成失败，请检查模型和参数。");
  const patternFile = job.files.find((fileItem) => fileItem.name === "crochetgen-pattern.json");
  if (!patternFile) throw new Error("任务缺少 Pattern JSON，请重新生成。");
  const pattern = await responseJson(await fetch(patternFile.url, { cache: "no-store" }));
  renderPattern(job, pattern);
  showStatus("图纸已通过结构与针数校验，可以开始实物试钩。");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  submitButton.disabled = true;
  resultBadge.textContent = "生成中";
  patternResult.hidden = true;
  emptyResult.hidden = false;
  try {
    const file = modelInput.files[0];
    if (!file) throw new Error("请先选择 STL 文件。");
    if (file.size > 25 * 1024 * 1024) throw new Error("STL 文件不能超过 25 MB。");
    showStatus("正在上传模型…");
    let job = await responseJson(await fetch("/api/jobs", {
      method: "POST",
      body: new FormData(form)
    }));
    localStorage.setItem(ACTIVE_JOB_KEY, job.id);
    job = await waitForJob(job);
    await renderCompletedJob(job);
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
  submitButton.disabled = true;
  resultBadge.textContent = "恢复任务";
  try {
    let job = await responseJson(await fetch(`/api/jobs/${id}`, { cache: "no-store" }));
    job = await waitForJob(job);
    if (job.status === "failed") {
      resultBadge.textContent = "生成失败";
      showStatus(job.error || "生成失败，请检查模型和参数。", true);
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

void restoreLastJob();
