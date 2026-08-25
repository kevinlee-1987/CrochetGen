// 意见收集的前端。
//
// 常驻页脚、不做成弹窗：弹窗要挑时机弹，而挑不准的时机比不弹更烦人；
// 常驻的表单等人想说的时候自己找过来。
//
// **不自动附带项目内容。** 用户的创意与图片是他的东西——
// 顺手把当前项目一起发过去，是一种他没同意过的收集。
// 只带一个 context：他现在在哪个工作区，那是界面自己的状态，不是他的内容。

const form = document.querySelector("#feedback-form");
const messageField = document.querySelector("#feedback-message");
const contactField = document.querySelector("#feedback-contact");
const statusLine = document.querySelector("#feedback-status");

const setStatus = (text, isError = false) => {
  if (!statusLine) return;
  statusLine.textContent = text;
  statusLine.classList.toggle("is-error", isError);
};

if (form) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const message = (messageField?.value ?? "").trim();
    if (!message) {
      setStatus("说点什么吧，哪怕一句。", true);
      messageField?.focus();
      return;
    }
    setStatus("正在发送…");
    let response;
    try {
      response = await fetch("/api/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message,
          contact: (contactField?.value ?? "").trim() || undefined,
          // 只带工作区名字，不带任何项目内容。
          context: document.querySelector(".creative-tab[aria-selected='true']")?.textContent?.trim() || undefined
        })
      });
    } catch {
      // 网络断了和「服务端拒绝了」是两件事，别混成一句「发送失败」。
      setStatus("没能把请求发出去，检查一下网络或服务是不是还在。", true);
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
      // 服务端已经把话说全了，原样转述，别另编一句。
      const detail = (parsed?.fieldErrors ?? []).map((entry) => entry.message).join(" ");
      setStatus([parsed?.message, detail].filter(Boolean).join(" ") || `发送没有成功（HTTP ${response.status}）。`, true);
      return;
    }
    if (messageField) messageField.value = "";
    setStatus("收到了，谢谢——内测期间每一条我都会看。");
  });
}
