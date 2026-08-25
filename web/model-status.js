// 「现在到底接没接通模型」这件事，要在界面上说出口。
//
// 存在的理由是一个具体的洞：原本它只写在启动日志那一行，而远程访问的人看不到 stdout。
// **「以为接通了其实没有」是这一层最贵的错误**——内置假数据的产出看起来完全正常，
// 人会照着它一路把设计规格、部件计划、图解全做下去，等发现时那些东西都白做了。
//
// 所以这块界面在**没接通的时候更显眼**，接通了反而安静：要防的是前一种。

const notice = document.querySelector("#model-status");
const form = document.querySelector("#model-config");
const vendorSelect = document.querySelector("#model-config-vendor");
const modelInput = document.querySelector("#model-config-model");
const configHint = document.querySelector("#model-config-hint");
const configError = document.querySelector("#model-config-error");
const resetButton = document.querySelector("#model-config-reset");

/** 缺凭证时人要去设的那两个环境变量。写一处，别在文案里散着抄。 */
const SETUP_HINT = "设置 CROCHETGEN_LLM_VENDOR 与 CROCHETGEN_LLM_MODEL"
  + "（以及对应厂商的 API Key 环境变量）后重启即可接入。";

/** 今天用了多少。没配上限时**不显示**——那是不适用，不是「用了 0 次」。 */
function describeQuota(quota) {
  if (!quota?.configured || !quota.today) return "";
  const { calls, tokens } = quota.today;
  const parts = [];
  if (calls?.limit !== null && calls?.limit !== undefined) {
    parts.push(`今天已用 ${calls.used}/${calls.limit} 次`);
  }
  // token 那一维只在真的设了上限时才说：没设的话说出来只会让人以为它在管着。
  if (tokens?.limit !== null && tokens?.limit !== undefined) {
    parts.push(`${tokens.used ?? 0}/${tokens.limit} token`);
  }
  return parts.length > 0 ? `${parts.join("，")}。` : "";
}

function render(status) {
  if (!notice) return;

  notice.classList.remove("is-live", "is-fake", "is-unknown");

  if (status.connected === true) {
    // 普通用户拿不到 provider 细节（那是部署的成本结构）。
    // 这时**不要印出「已接入 undefined / undefined」**——
    // 他要知道的只有「接通了」，那句话本身就够。
    const provider = status.provider;
    const who = provider
      ? `${provider.vendor} / ${provider.model}${provider.promptVersion ? `，提示词 ${provider.promptVersion}` : ""}`
      : "已配置的模型";
    notice.textContent = `创意对话已接入 ${who}。${describeQuota(status.quota) ? ` ${describeQuota(status.quota)}` : ""}`.trimEnd();
    notice.classList.add("is-live");
  } else if (status.connected === false) {
    notice.textContent = `${status.message} ${SETUP_HINT}`;
    notice.classList.add("is-fake");
  } else {
    // **不知道**不是「没接」。把它说成没接，会让一个真在花钱的部署
    // 看起来像在用假数据，人就不会去查账单。
    notice.textContent = status.message;
    notice.classList.add("is-unknown");
  }
  // 概念图单独一句：它的假实现产出的是一张真的图片文件，
  // 看起来像功能在跑、只是画得不好——不说清楚，用户会以为这个功能就这水平。
  if (status.concept && status.concept.connected !== true && status.concept.message) {
    notice.textContent = `${notice.textContent} ${status.concept.message}`;
  }
  notice.hidden = false;
}

/**
 * 编辑表单只在**是管理员**时出现。
 *
 * 不是管理员就整块不渲染，而不是渲染一个点了会被 403 的表单——
 * 让人先填一遍再被告知没权限，是最没必要的一种挫败。
 */
function renderConfigForm(status) {
  if (!form) return;
  if (status.canEdit !== true) {
    form.hidden = true;
    return;
  }

  if (vendorSelect && vendorSelect.options.length === 0) {
    for (const vendor of status.config?.vendors ?? []) {
      const option = document.createElement("option");
      option.value = vendor.id;
      option.textContent = `${vendor.label}（${vendor.id}）`;
      vendorSelect.append(option);
    }
  }
  if (status.provider?.vendor && vendorSelect) vendorSelect.value = status.provider.vendor;
  if (status.provider?.model && modelInput) modelInput.value = status.provider.model;

  if (configHint) {
    // `updatedBy` 为空时**不说「谁改的没记下来」**：单用户模式下这台机器只有一个人，
    // 「是谁」这个问题在那里根本不适用，说成「没记下来」是把不适用讲成了信息缺失。
    const by = status.config?.updatedBy ? `，由 ${status.config.updatedBy} 保存` : "";
    const source = status.config?.source === "stored"
      ? `当前用的是保存下来的这份配置（${status.config.updatedAt ?? "时间未知"}${by}）。`
      : "当前用的是环境变量里的那份配置。";
    // 凭证那句话每次都说：这块界面最容易被误会成「在这里填 key」。
    configHint.textContent = `${source} ${status.config?.credentialHint ?? ""}`;
  }
  form.hidden = false;
}

async function submitConfig(body, method) {
  if (configError) configError.textContent = "";
  let response;
  try {
    response = await fetch("/api/model-config", {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch {
    // 网络断了和「服务端拒绝了」是两件事，别混成一句「保存失败」。
    if (configError) configError.textContent = "没能把请求发出去，检查一下网络或服务是不是还在。";
    return;
  }
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    // 服务端已经把话说全了（缺哪个环境变量、哪个字段不对），原样转述，别另编一句。
    const detail = (parsed?.fieldErrors ?? []).map((entry) => entry.message).join(" ");
    if (configError) {
      configError.textContent = [parsed?.message, detail].filter(Boolean).join(" ")
        || `保存没有成功（HTTP ${response.status}）。`;
    }
    return;
  }
  // 保存的响应就是新状态：不用再问一次，也就不会出现一个中间态。
  render(parsed);
  renderConfigForm(parsed);
}

if (form) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitConfig({
      vendor: vendorSelect?.value ?? "",
      model: (modelInput?.value ?? "").trim()
    }, "PUT");
  });
}
if (resetButton) {
  resetButton.addEventListener("click", () => void submitConfig(undefined, "DELETE"));
}

export async function mountModelStatus() {
  if (!notice) return null;
  let response;
  try {
    response = await fetch("/api/model-status", { cache: "no-store" });
  } catch {
    // 问不到就**什么都不说**，而不是渲染一句「未接入」。
    // 网络断了和没接模型是两件事，混起来就是在猜。
    return null;
  }
  // 未登录（多租户下还没登录就打开了首页）也一样：这不是「没接模型」。
  if (!response.ok) return null;

  let status;
  try {
    status = await response.json();
  } catch {
    return null;
  }
  render(status);
  renderConfigForm(status);
  return status;
}
