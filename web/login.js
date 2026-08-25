// 登录页的全部脚本。
//
// 走 fetch 而不是原生表单提交，是因为会话 cookie 由服务端下发、
// 成功之后要整页换到 /：原生提交会把 JSON 响应直接显示给用户看。

const form = document.getElementById("login-form");
const usernameInput = document.getElementById("login-username");
const passwordInput = document.getElementById("login-password");
const errorBox = document.getElementById("login-error");
const submitButton = document.getElementById("login-submit");

function showError(message) {
  errorBox.textContent = message;
  // 有错才标 aria-invalid：一进页面就说「输入有误」是骗人的。
  usernameInput.setAttribute("aria-invalid", "true");
  passwordInput.setAttribute("aria-invalid", "true");
  // 焦点回到第一个输入框，键盘用户不必再 Tab 一圈。
  usernameInput.focus();
}

function clearError() {
  errorBox.textContent = "";
  usernameInput.removeAttribute("aria-invalid");
  passwordInput.removeAttribute("aria-invalid");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearError();
  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  if (!username || !password) {
    showError("请填写用户名和口令。");
    return;
  }

  submitButton.disabled = true;
  submitButton.textContent = "正在登录…";
  try {
    const response = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
      cache: "no-store"
    });
    if (response.ok) {
      // 整页跳转而不是 history.pushState：登录后要重新拿到属于这个人的首页数据。
      window.location.replace("/");
      return;
    }
    let message = "用户名或口令不正确。";
    try {
      const body = await response.json();
      if (typeof body?.message === "string" && body.message.length > 0) message = body.message;
    } catch {
      // 服务端没给 JSON 时保留上面那句通用文案，不把 HTTP 状态码抛给用户看。
    }
    showError(message);
  } catch {
    // 网络本身失败和口令错是两件事，不能说成同一句。
    showError("无法连接到服务，请确认服务仍在运行后重试。");
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = "登录";
  }
});
