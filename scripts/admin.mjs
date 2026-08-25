#!/usr/bin/env node

// 管理员的授予与撤销。
//
// **刻意做成命令行，不是路由。** 界面上开一个「把自己变成管理员」的按钮，
// 等于没有管理员这回事；而挂在任何按会话过滤的路由上，第一件要回答的事就是
// 「谁能调它」——那是个循环。能登服务器的人才能做特权变更，这条线画在这里最干净。
//
// 用法：
//   node scripts/admin.mjs list                 看有哪些人、谁是管理员
//   node scripts/admin.mjs grant <用户名>        授予管理员（要 --yes 才落盘）
//   node scripts/admin.mjs revoke <用户名>       撤销管理员（要 --yes 才落盘）
//
// 默认 dry-run：不加 --yes 只打印会发生什么。特权变更手滑的代价比多敲四个字符大。

import path from "node:path";

import { createAuth } from "../src/auth.mjs";

const [, , action, ...rest] = process.argv;
const args = rest.filter((entry) => !entry.startsWith("--"));
const confirmed = rest.includes("--yes");

const dataDir = path.resolve(process.env.CROCHETGEN_DATA_DIR ?? ".tmp/web-data");
const auth = createAuth({ dataDir });

const say = (line) => process.stdout.write(`${line}\n`);

function usage(code) {
  say("用法：");
  say("  node scripts/admin.mjs list");
  say("  node scripts/admin.mjs grant <用户名> [--yes]");
  say("  node scripts/admin.mjs revoke <用户名> [--yes]");
  say("");
  say(`数据目录：${dataDir}（改 CROCHETGEN_DATA_DIR 可换）`);
  process.exitCode = code;
}

async function list() {
  const { items: users, diagnostics } = await auth.listUsers();
  if (users.length === 0 && diagnostics.length === 0) {
    // 「一个用户都没有」和「读不出来」是两件事，这里明说是前者。
    say("这个数据目录里还没有任何用户。");
    say("第一个用户由启动时的 CROCHETGEN_SEED_USER / CROCHETGEN_SEED_PASSWORD 播种。");
    return;
  }
  const admins = users.filter((user) => user.isAdmin);
  for (const user of users) {
    say(`${user.isAdmin ? "[管理员]" : "[  用户]"} ${user.username}`);
  }
  for (const entry of diagnostics) {
    // 读不出来的账号**要指名说出来**：它从名单里消失，不代表它登不进来。
    say(`[读不出] ${entry.id}（${entry.code}）——去看看这份记录本身`);
  }
  say("");
  say(`共 ${users.length} 人，其中 ${admins.length} 位管理员。`);
  if (admins.length === 0) {
    // 说出后果，而不是只报一个数：没有管理员时那块界面谁都改不了，
    // 而它看起来只是「没有那个表单」，不像是缺了什么。
    say("**一个管理员都没有**：界面上的模型配置谁都改不了，只能改环境变量。");
  }
}

async function setRole(username, role) {
  if (!username) return usage(2);
  const { items: users } = await auth.listUsers();
  const existing = users.find((user) => user.username === username);
  if (!existing) {
    say(`没有叫「${username}」的用户。先用 list 看看有哪些人。`);
    process.exitCode = 1;
    return;
  }
  const wanted = role === "admin";
  if (existing.isAdmin === wanted) {
    say(`${username} 已经${wanted ? "是" : "不是"}管理员了，什么都不用做。`);
    return;
  }
  // 撤销最后一个管理员是合法的，但要说出后果——它不该是个静悄悄的操作。
  if (!wanted) {
    const remaining = users.filter((user) => user.isAdmin && user.username !== username);
    if (remaining.length === 0) {
      say("注意：撤销之后**一个管理员都没有了**，界面上的模型配置谁都改不了。");
    }
  }
  if (!confirmed) {
    say(`将要${wanted ? "授予" : "撤销"} ${username} 的管理员权限。`);
    say("这是一次预演，什么都没写。确认无误后加 --yes 再跑一次。");
    return;
  }
  await auth.setUserRole(username, role);
  say(`已${wanted ? "授予" : "撤销"} ${username} 的管理员权限。`);
}

try {
  if (action === "list") await list();
  else if (action === "grant") await setRole(args[0], "admin");
  else if (action === "revoke") await setRole(args[0], null);
  else usage(action === undefined ? 0 : 2);
} catch (error) {
  // 不打整个栈：那里面带着 dataDir 绝对路径。
  say(`失败：${error?.message ?? String(error)}`);
  process.exitCode = 1;
}
