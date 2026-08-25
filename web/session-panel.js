// 多租户模式下的两件事：现在登录的是谁（能不能退出），以及哪些老记录没有出现在列表里。
//
// 第一件在单用户模式下**不存在**——不是「值为空」，是这台机器上压根没有这个维度。
// 所以登出那块界面默认 hidden：问过服务端、确认现在真的是多租户，才亮出来。
// 判断依据是 GET /api/session 的 `tenancy` 字段。**不拿状态码当判据**：
// 单用户模式下用 404 探测会让首页控制台恒挂一条红色报错（改造前是零条），
// 也让任何把 4xx 计数当健康指标的监控多一条噪声。

const sessionBar = document.querySelector("#session-bar");
const sessionUsername = document.querySelector("#session-username");
const logoutButton = document.querySelector("#logout-button");
const ownershipNotice = document.querySelector("#ownership-notice");

/** 四处「列全部」各报各的一份，界面上合成一段话。 */
const SCOPE_LABELS = new Map([
  ["trial-profiles", "线材档案"],
  ["projects", "玩偶项目"],
  ["jobs", "生成任务"],
  ["creative-projects", "创意项目"]
]);

// scope → 这一处列表报回来的**指名清单**（每条 { id 或 projectId, code, message? }）。
// **没有这一项**表示这处列表还没报过，或者这台部署根本不在响应里说这件事
// （多租户就是这样：那份清单不按登录者过滤，说出来就是一条跨租户信道）；
// 空数组表示「报过了，没有一条记录被挡在外面」。两者不能合并成同一个空。
const diagnosticsByScope = new Map();

// 这台部署是单用户还是多租户。null＝**还没问到**（页面刚打开、请求还没回来），
// 不是「不是多租户」：用一个 null 兼表两者，通知就会在问到之前先按错的那种模式渲染一遍。
let tenancy = null;

// 「去哪儿指派」只写一处，和服务端日志里那句指的是同一个命令。
const ASSIGN_HINT = "在服务器上运行 node scripts/assign-owner.mjs list 看待指派清单，"
  + "再用 node scripts/assign-owner.mjs assign 指派（加 --yes 才真的落盘）。";

const describeRecord = (scope, entry) => {
  const id = entry?.id ?? entry?.projectId ?? "（没有 id）";
  const label = SCOPE_LABELS.get(scope) ?? scope;
  return entry?.code ? `${label} ${id}（${entry.code}）` : `${label} ${id}`;
};

function renderOwnershipNotice() {
  if (!ownershipNotice) return;

  // 多租户：这里**说不出**有几条卡住。那份清单不按登录者过滤，把数字发出来，
  // 别人那边多卡一条、你的页面就跟着变——一条谁都能读的跨租户信道。
  // 所以这段话是**恒定**的：它只说明「列表可能不全」这件事存在，不含任何数据。
  if (tenancy === "multi") {
    ownershipNotice.textContent = "多租户模式下，早于多租户、归属未知的老记录不会出现在任何人的列表里。"
      + "它们没有被删除，只是还没有主人。"
      + `具体是哪几条不放在页面上（那份清单不按登录者过滤）：${ASSIGN_HINT}`;
    ownershipNotice.hidden = false;
    return;
  }

  // 单用户：这台机器只有一个使用者，指名说出来他才修得了。
  const ownerMissing = [];
  const unreadable = [];
  for (const [scope, entries] of diagnosticsByScope) {
    for (const entry of entries) {
      (entry?.code === "OWNER_MISSING" ? ownerMissing : unreadable).push([scope, entry]);
    }
  }
  if (ownerMissing.length === 0 && unreadable.length === 0) {
    ownershipNotice.textContent = "";
    ownershipNotice.hidden = true;
    return;
  }
  const sentences = [];
  if (ownerMissing.length > 0) {
    // 说清楚这些记录**还在**、只是不知道归谁——空列表和「被删掉了」必须分得开，
    // 而且要说得出下一步：只通知「需要指派」等于一句无法行动的话。
    sentences.push(
      `有 ${ownerMissing.length} 条记录归属未知，它们没有丢失，但在指派归属之前不会出现在列表里：`
      + `${ownerMissing.map(([scope, entry]) => describeRecord(scope, entry)).join("、")}。`
      + ASSIGN_HINT
    );
  }
  if (unreadable.length > 0) {
    // 「读不出来」和「等指派」是两种待办：前者指派一下就能救，后者得先修数据。
    sentences.push(
      `另有 ${unreadable.length} 条记录读不出来，需要先修数据（指派归属救不了坏掉的文件）：`
      + `${unreadable.map(([scope, entry]) => describeRecord(scope, entry)).join("、")}。`
    );
  }
  ownershipNotice.textContent = sentences.join("");
  ownershipNotice.hidden = false;
}

/**
 * 某一处列表刚回来了，把它这次报的指名清单收下。
 *
 * `diagnostics` 不是数组（多租户：这台部署不在响应里说这件事）时把这一项**移除**
 * 而不是记成空清单：「这里不说」和「说了、没有坏记录」是两件事。
 */
export function reportOwnershipDiagnostics(scope, diagnostics) {
  if (!Array.isArray(diagnostics)) diagnosticsByScope.delete(scope);
  else diagnosticsByScope.set(scope, diagnostics);
  renderOwnershipNotice();
}

// 创意工作台是另一个模块，它不 import 这里（它的纯函数要能在 Node 里被直接载入）。
// 清单因此走一条 DOM 事件：谁报的、报的哪一处，都写在 detail 里。
document.addEventListener("crochetgen:ownership-diagnostics", (event) => {
  const detail = event?.detail;
  if (!detail?.scope) return;
  reportOwnershipDiagnostics(detail.scope, detail.diagnostics);
});

async function logout() {
  logoutButton.disabled = true;
  try {
    const response = await fetch("/api/session", { method: "DELETE", cache: "no-store" });
    if (!response.ok && response.status !== 204) throw new Error(String(response.status));
    // 服务端那份会话已经删了，本地留着的活动任务 id 再指过去也没有意义。
    window.location.assign("/login");
  } catch {
    logoutButton.disabled = false;
    // 退不出去要说出来，不能让按钮看起来点了没反应。
    sessionUsername.textContent = "退出登录失败，请重试";
  }
}

/**
 * 问一句「这台部署是哪种模式，现在登录的又是谁」。
 *
 * 单用户模式答 200 + `tenancy: "single"`，不带 username——那件事在这台机器上
 * **不适用**，给一个 null 会被读成「有这么个人、只是还不知道是谁」。
 * 多租户但没登录仍然是 401（页面本来就会被跳转到 /login），那时两块界面都不亮。
 */
export async function mountSessionPanel() {
  let session = null;
  try {
    const response = await fetch("/api/session", { cache: "no-store" });
    if (!response.ok) return null;
    session = await response.json();
  } catch {
    return null;
  }
  tenancy = session.tenancy ?? null;
  // 模式一旦问到，归属通知就得重画：多租户那段恒定的话只有这时候才说得出口。
  renderOwnershipNotice();
  if (tenancy !== "multi") return session;
  if (!sessionBar || !logoutButton) return session;
  sessionUsername.textContent = session.username;
  sessionBar.hidden = false;
  logoutButton.addEventListener("click", () => void logout());
  return session;
}
