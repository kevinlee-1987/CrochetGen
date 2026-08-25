// 「现在到底接没接通模型」这件事，要在界面上说出口。
//
// 存在的理由是一个具体的洞：原本它只写在启动日志那一行，而远程访问的人看不到 stdout。
// **「以为接通了其实没有」是这一层最贵的错误**——内置假数据的产出看起来完全正常，
// 人会照着它一路把设计规格、部件计划、图解全做下去，等发现时那些东西都白做了。
//
// 所以这块界面在**没接通的时候更显眼**，接通了反而安静：要防的是前一种。

const notice = document.querySelector("#model-status");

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
    const provider = status.provider ?? {};
    const version = provider.promptVersion ? `，提示词 ${provider.promptVersion}` : "";
    notice.textContent = `创意对话已接入 ${provider.vendor} / ${provider.model}${version}。`
      + ` ${describeQuota(status.quota)}`.trimEnd();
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
  notice.hidden = false;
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
  return status;
}
