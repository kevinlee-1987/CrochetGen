#!/usr/bin/env node
// 归属指派工具：把多租户之前写下的老记录指给某个用户。
//
// 为什么它必须存在：门槛 3 承诺「老数据不会丢，等人工指派」，界面上也照这句话写了。
// 但在这个文件之前，产品里**没有任何指派入口**——没有路由、没有子命令、没有 npm script。
// 于是那句「等人工指派」实际上是「永久不可达」。承诺一件做不到的事，比一开始就说做不到更糟。
//
// 为什么不做成 HTTP 路由：待指派清单回答的是「哪些记录卡住了要人处理」，
// 答案跟谁在问无关，所以它不收 ownerId；正因为不收，它挂到任何一条按会话过滤的路由上
// 都等于成批地绕过归属过滤。能做这件事的只有能登上这台服务器的人，那就只给命令行。
//
// 为什么默认试运行：这个工具唯一的写操作是「把一条无主记录判给某个人」，
// 手滑打错一个 id 就是把别人的东西送给第三个人，而且没有回滚。
// 默认只打印计划、加 --yes 才落盘，是把「打错字」的代价从数据损坏降到白跑一趟。
//
// 与 store 的分工：这里一个 writeFile 都不拼。归属怎么落盘（原子写、写锁、
// 单用户模式不抹已有归属）全在 store 里，复制一份出来迟早会有一份写得不一样。

import { readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { createAuthStore } from "../src/auth-store.mjs";
import { createCreativeProjectStore } from "../src/creative-project-store.mjs";
import { createLegacyStore } from "../src/legacy-store.mjs";

// 创意侧只有一类记录，它的类型名由本工具固定；老数据侧有三类，类型名一律由 store 说了算
// （见 normalizeListing 的注释）。两边的名字撞车要当成契约冲突抛出来，不能悄悄合并。
const CREATIVE_KIND = "creative-project";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// 已知类型的中文名，纯粹为了让清单能被人读懂。
// 认不出的类型不翻译也不丢弃：原样显示并注明「未知类型」，翻译表跟不上 store 是常态，
// 而把一条记录从清单里漏掉的代价比显示得不好看大得多。
const KIND_LABELS = new Map([
  [CREATIVE_KIND, "创意项目"],
  ["jobs", "生成任务"],
  ["job", "生成任务"],
  ["projects", "多部件项目"],
  ["multi-part-projects", "多部件项目"],
  ["trial-profiles", "试钩档案"],
  ["trial-profile", "试钩档案"]
]);

// 字段的两种缺失必须分得开：
//   UNKNOWN —— store 没给这个字段，我们**不知道**它是什么；
//   ABSENT  —— store 明确给了 null，记录里确实**没有**这一项。
// 合并成一个 null，操作的人就分不出「工具没问到」和「本来就没填」，
// 而这两种情况下他该做的事不一样。
const UNKNOWN = Symbol("字段未知：store 没有给出这一项");
const ABSENT = Symbol("记录里没有这一项");

export class AssignOwnerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AssignOwnerError";
    this.code = code;
  }
}

const USAGE = `归属指派工具（管理操作，只能在服务器上跑，不挂 HTTP 路由）

  node scripts/assign-owner.mjs <动作> [选项]

动作：
  list                    列出所有归属未知、等人工指派的记录（四类：创意项目、
                          生成任务、多部件项目、试钩档案）
  users                   列出可以指派给谁
  assign                  把记录指给某个用户；**默认只是试运行**，加 --yes 才真的写

选项：
  --owner <用户名|uuid>   指给谁。用户名不区分大小写；落盘的一律是用户 uuid
  --id <类型>:<id>        要指派的记录，可重复。类型和 id 直接从 list 的输出里抄
  --yes                   真的写。不加就只打印计划，一个字节都不写
  --data-dir <路径>       数据目录，默认取 CROCHETGEN_DATA_DIR，再默认 .tmp/web-data
  -h, --help              本说明

例：
  node scripts/assign-owner.mjs list
  node scripts/assign-owner.mjs assign --owner kevin --id creative-project:<id>
  node scripts/assign-owner.mjs assign --owner kevin --id creative-project:<id> --yes

npm 入口（要带参数时记得 --）：
  npm.cmd run owner:list
  npm.cmd run owner:users
  npm.cmd run owner -- assign --owner kevin --id jobs:<id> --yes
`;

const OPTIONS = {
  owner: { type: "string" },
  id: { type: "string", multiple: true },
  "data-dir": { type: "string" },
  yes: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false }
};

function describeField(value) {
  if (value === UNKNOWN) return "未知（store 未提供）";
  if (value === ABSENT) return "无（记录里没有）";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/**
 * 从一条 store 条目里取一个展示字段，并把两种缺失分开回答。
 * 键不在（或值是 undefined）＝不知道；值是 null＝记录里确实没有。
 */
function pickField(entry, keys) {
  for (const key of keys) {
    if (!Object.hasOwn(entry, key)) continue;
    const value = entry[key];
    if (value === undefined) return UNKNOWN;
    if (value === null) return ABSENT;
    return value;
  }
  return UNKNOWN;
}

/** 两处（条目本身、条目里挂的原始记录）都找不到才算不知道。 */
function pickNested(entry, nested, keys) {
  const direct = pickField(entry, keys);
  if (direct !== UNKNOWN) return direct;
  if (nested === null || typeof nested !== "object") return UNKNOWN;
  return pickField(nested, keys);
}

function describeShape(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `数组（长度 ${value.length}）`;
  return typeof value === "object" ? `对象（键：${Object.keys(value).join(", ") || "无"}）` : typeof value;
}

function describeError(error) {
  if (error instanceof Error) return error.code ? `${error.code} ${error.message}` : error.message;
  return String(error);
}

const tokenOf = (record) => `${record.kind}:${record.id}`;
const labelOfKind = (kind) => KIND_LABELS.get(kind) ?? `${kind}（未知类型，原样透传给 store）`;

/**
 * 把 store 的待指派清单归一成本工具用的形状。
 *
 * 这里刻意**不**把 store 给的类型名翻译成自己的一套：指派时要原样回传给
 * store.assignOwner(kind, ...)。中间加一张翻译表，就多一处会跟 store 漂移的地方，
 * 而漂移的后果是指派写进了错的那一类目录里。
 *
 * 认不出的形状一律抛。这个工具宁可跑不起来，也不能对着一份读错的清单去改归属。
 */
function normalizeListing(raw, { source, defaultKind, idKeys }) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AssignOwnerError(
      "STORE_CONTRACT_UNKNOWN",
      `${source} 返回的待指派清单形状认不出：期望 { ownerMissing: [...], unreadable: [...] }，实际是 ${describeShape(raw)}。`
    );
  }
  for (const key of ["ownerMissing", "unreadable"]) {
    if (!Array.isArray(raw[key])) {
      // 少一个字段不能当成「这一类是空的」：那是把「store 没答」说成了「没有」。
      throw new AssignOwnerError(
        "STORE_CONTRACT_UNKNOWN",
        `${source} 返回的清单里 ${key} 不是数组（实际是 ${describeShape(raw[key])}），无法判断它是「空的」还是「没答」。`
      );
    }
  }

  const readEntry = (entry, section) => {
    if (typeof entry === "string") {
      if (defaultKind === null) {
        throw new AssignOwnerError(
          "STORE_CONTRACT_UNKNOWN",
          `${source} 的 ${section} 里有一条只给了 id "${entry}" 却没说类型，无法判断该指派到哪一类。`
        );
      }
      return { kind: defaultKind, id: entry, entry: {}, nested: null };
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new AssignOwnerError(
        "STORE_CONTRACT_UNKNOWN",
        `${source} 的 ${section} 里有一条既不是 id 字符串也不是对象：${describeShape(entry)}。`
      );
    }
    const id = pickField(entry, idKeys);
    if (typeof id !== "string" || id.length === 0) {
      throw new AssignOwnerError(
        "STORE_CONTRACT_UNKNOWN",
        `${source} 的 ${section} 里有一条读不出 id（找过这些键：${idKeys.join(", ")}）：${JSON.stringify(entry)}`
      );
    }
    // scope 是 legacy-store 在 diagnostics 里已经用着的词，一并认。
    const rawKind = pickField(entry, ["kind", "scope"]);
    const kind = typeof rawKind === "string" && rawKind.length > 0 ? rawKind : defaultKind;
    if (typeof kind !== "string" || kind.length === 0) {
      throw new AssignOwnerError(
        "STORE_CONTRACT_UNKNOWN",
        `${source} 的 ${section} 里记录 ${id} 没说自己是哪一类（找过 kind / scope），无法判断该指派到哪一类。`
      );
    }
    if (defaultKind !== CREATIVE_KIND && kind === CREATIVE_KIND) {
      throw new AssignOwnerError(
        "STORE_CONTRACT_CLASH",
        `${source} 用了 "${CREATIVE_KIND}" 这个类型名，它已经被创意侧占用，两边会指派到不同的 store。`
      );
    }
    const nested = ["record", "project", "job", "profile"]
      .map((key) => entry[key])
      .find((value) => value !== null && typeof value === "object" && !Array.isArray(value)) ?? null;
    return { kind, id, entry, nested };
  };

  const pending = raw.ownerMissing.map((entry) => {
    const { kind, id, entry: fields, nested } = readEntry(entry, "ownerMissing");
    return {
      kind,
      id,
      source,
      label: pickNested(fields, nested, ["name", "title", "projectName"]),
      createdAt: pickNested(fields, nested, ["createdAt"])
    };
  });

  const unreadable = raw.unreadable.map((entry) => {
    const { kind, id, entry: fields } = readEntry(entry, "unreadable");
    return { kind, id, source, code: pickField(fields, ["code"]) };
  });

  return { pending, unreadable };
}

/**
 * 收齐四类记录的待指派清单。
 *
 * gaps 记的是「这一部分列不出来」，与「这一部分是空的」严格分开：
 * 一份少了三类记录的清单如果长得跟整份一样，看的人会以为没别的要处理了。
 */
async function collectPending({ creativeProjectStore, legacyStore }) {
  const pending = [];
  const unreadable = [];
  const gaps = [];

  if (typeof creativeProjectStore?.listUnattributedProjects !== "function") {
    gaps.push("creative-project-store 没有提供 listUnattributedProjects()：创意项目这一类没有列出。");
  } else {
    const listing = normalizeListing(await creativeProjectStore.listUnattributedProjects(), {
      source: "creative-project-store.listUnattributedProjects()",
      defaultKind: CREATIVE_KIND,
      idKeys: ["projectId", "id"]
    });
    pending.push(...listing.pending);
    unreadable.push(...listing.unreadable);
  }

  if (typeof legacyStore?.listUnattributed !== "function") {
    gaps.push("legacy-store 没有提供 listUnattributed()：生成任务、多部件项目、试钩档案这三类没有列出。");
  } else {
    const listing = normalizeListing(await legacyStore.listUnattributed(), {
      source: "legacy-store.listUnattributed()",
      defaultKind: null,
      idKeys: ["id", "jobId", "projectId", "profileId"]
    });
    pending.push(...listing.pending);
    unreadable.push(...listing.unreadable);
  }

  const order = (record) => `${record.kind} ${record.id}`;
  pending.sort((left, right) => order(left).localeCompare(order(right)));
  unreadable.sort((left, right) => order(left).localeCompare(order(right)));
  return { pending, unreadable, gaps };
}

/** 指派接口在不在，试运行阶段就要查：一份「将会成功」的计划如果是假的，比报错还糟。 */
function assertAssignCapability(record, { creativeProjectStore, legacyStore }) {
  if (record.kind === CREATIVE_KIND) {
    if (typeof creativeProjectStore?.assignProjectOwner !== "function") {
      throw new AssignOwnerError(
        "STORE_CANNOT_ASSIGN",
        `creative-project-store 还没有提供 assignProjectOwner(projectId, ownerId)，这一版指派不了创意项目 ${record.id}。`
      );
    }
    return;
  }
  if (typeof legacyStore?.assignOwner !== "function") {
    throw new AssignOwnerError(
      "STORE_CANNOT_ASSIGN",
      `legacy-store 还没有提供 assignOwner(kind, id, ownerId)，这一版指派不了 ${tokenOf(record)}。`
    );
  }
}

async function assignOne(record, ownerId, { creativeProjectStore, legacyStore }) {
  if (record.kind === CREATIVE_KIND) return creativeProjectStore.assignProjectOwner(record.id, ownerId);
  // kind 原样回传：类型名是 store 说了算的，这里不翻译（见 normalizeListing）。
  return legacyStore.assignOwner(record.kind, record.id, ownerId);
}

function parseToken(token) {
  const separator = token.indexOf(":");
  if (separator <= 0 || separator === token.length - 1) {
    throw new AssignOwnerError(
      "INVALID_RECORD_TOKEN",
      `--id 要写成 <类型>:<id>（例如 creative-project:xxxx），直接从 list 的输出里抄。当前是 ${JSON.stringify(token)}。`
    );
  }
  return { kind: token.slice(0, separator), id: token.slice(separator + 1) };
}

/**
 * 谁能被指派：用户名或 uuid 都行，但写进记录的一律是 uuid——
 * web 层的会话归属就是 user.id，写用户名进去等于造一条谁也读不到的记录。
 */
async function resolveOwner(owner, { authStore }) {
  if (typeof owner !== "string" || owner.trim() === "") {
    throw new AssignOwnerError("OWNER_REQUIRED", "assign 必须用 --owner 指明指给谁（用户名或 uuid）。");
  }
  const wanted = owner.trim();
  let user = null;
  if (UUID_PATTERN.test(wanted)) user = await authStore.readUserById(wanted);
  // uuid 查不到也再按用户名查一次：用户名理论上可以长得像 uuid，
  // 与其猜「他一定是想按 id 找」，不如两条路都走完再说找不到。
  if (user === null) user = await authStore.readUserByUsername(wanted);
  if (user === null) {
    throw new AssignOwnerError(
      "OWNER_NOT_FOUND",
      `用户 ${JSON.stringify(wanted)} 不存在。先跑 node scripts/assign-owner.mjs users 看看能指给谁。`
    );
  }
  return { id: user.id, username: user.username };
}

function writePendingSection(stdout, pending) {
  if (pending.length === 0) {
    stdout.write("待指派的记录：没有。\n");
    return;
  }
  stdout.write("待指派的记录（归属未知，多租户下任何会话都看不到它们）：\n");
  for (const record of pending) {
    stdout.write(`  ${labelOfKind(record.kind)}  ${tokenOf(record)}\n`);
    stdout.write(`      名称：${describeField(record.label)}    创建时间：${describeField(record.createdAt)}\n`);
  }
  stdout.write(`共 ${pending.length} 条。\n`);
}

function writeUnreadableSection(stdout, unreadable) {
  if (unreadable.length === 0) return;
  stdout.write("\n读不出来的记录（指派救不了它们，得先去修数据）：\n");
  for (const record of unreadable) {
    stdout.write(`  ${labelOfKind(record.kind)}  ${tokenOf(record)}    原因：${describeField(record.code)}\n`);
  }
  stdout.write(`共 ${unreadable.length} 条。\n`);
}

function writeGaps(stderr, gaps) {
  for (const gap of gaps) stderr.write(`[不完整] ${gap}\n`);
  stderr.write("这份清单不全，不要当成「已经没有别的要处理了」。\n");
}

async function commandList({ stdout, stderr, stores }) {
  const { pending, unreadable, gaps } = await collectPending(stores);
  writePendingSection(stdout, pending);
  writeUnreadableSection(stdout, unreadable);
  if (pending.length > 0) {
    stdout.write("\n指派：node scripts/assign-owner.mjs assign --owner <用户名> --id <类型>:<id> --yes\n");
  }
  if (gaps.length === 0) return 0;
  writeGaps(stderr, gaps);
  // 列不全就不能用退出码 0 说「都在这儿了」。
  return 1;
}

async function commandUsers({ stdout, stderr, stores }) {
  if (typeof stores.listUserRecords !== "function") {
    throw new AssignOwnerError("STORE_CANNOT_LIST_USERS", "没有可用的用户名单来源（listUserRecords）。");
  }
  const listed = await stores.listUserRecords();
  if (listed === null) {
    // 目录不存在与目录空着是两件事：前者往往是 --data-dir 指错了，后者是真的还没建用户。
    stdout.write("没有用户：auth 目录还不存在（这个数据目录里从没建过用户，或者 --data-dir 指错了）。\n");
    return 0;
  }
  const { items, diagnostics } = listed;
  if (items.length === 0) stdout.write("没有用户：auth 目录在，但里面一个用户都没有。\n");
  else {
    stdout.write("可以指给这些用户（--owner 填用户名或 uuid 都行）：\n");
    for (const user of items) stdout.write(`  ${user.username}    ${user.id}\n`);
    stdout.write(`共 ${items.length} 个。\n`);
  }
  if (diagnostics.length === 0) return 0;
  for (const problem of diagnostics) {
    stderr.write(`[读不出] 用户记录 ${problem.id}：${problem.code}\n`);
  }
  stderr.write("以上用户记录读不出来，这份名单不完整。\n");
  return 1;
}

async function commandAssign({ values, stdout, stderr, stores }) {
  const tokens = values.id ?? [];
  if (tokens.length === 0) {
    throw new AssignOwnerError("RECORD_REQUIRED", "assign 至少要用 --id <类型>:<id> 指明一条记录（可重复）。");
  }
  const owner = await resolveOwner(values.owner, stores);
  const { pending, unreadable, gaps } = await collectPending(stores);

  // 先把全部目标都校验完再动手：任何一条不合格，整次就都不写。
  // 边查边写的话，报错时盘上已经是一半新一半旧，而这一步没有回滚。
  const targets = [];
  const problems = [];
  const seen = new Set();
  for (const token of tokens) {
    const { kind, id } = parseToken(token);
    const canonical = `${kind}:${id}`;
    // 同一条写两遍不是错，但要真的只指派一次：重复调用 store 会多出一次无谓的写。
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const match = pending.find((record) => record.kind === kind && record.id === id);
    if (match) {
      targets.push(match);
      continue;
    }
    const broken = unreadable.find((record) => record.kind === kind && record.id === id);
    if (broken) {
      problems.push(`${canonical}：这条记录读不出来（${describeField(broken.code)}），指派救不了它，得先修数据。`);
      continue;
    }
    problems.push(
      `${canonical}：不在待指派清单里。它可能已经有主人了，也可能根本不存在——`
      + "本工具分不出这两者，但无论哪一种都不该被改。"
    );
  }
  for (const target of targets) {
    try {
      assertAssignCapability(target, stores);
    } catch (error) {
      problems.push(`${tokenOf(target)}：${error.message}`);
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) stderr.write(`[拒绝] ${problem}\n`);
    if (gaps.length > 0) writeGaps(stderr, gaps);
    stderr.write("一条都没有指派。\n");
    return 1;
  }

  if (!values.yes) {
    stdout.write(`将把以下 ${targets.length} 条记录指给用户 ${owner.username}（ownerId=${owner.id}）：\n`);
    for (const target of targets) {
      stdout.write(`  ${labelOfKind(target.kind)}  ${tokenOf(target)}    名称：${describeField(target.label)}\n`);
    }
    stdout.write("这是试运行，什么都没有写。确认无误后加 --yes 再跑一次。\n");
    if (gaps.length > 0) writeGaps(stderr, gaps);
    return 0;
  }

  const done = [];
  for (const target of targets) {
    try {
      await assignOne(target, owner.id, stores);
    } catch (error) {
      stderr.write(`指派 ${tokenOf(target)} 失败：${describeError(error)}\n`);
      // 已经写下去的不会回滚，那就必须逐条说清哪些动了、哪些没动。
      stderr.write(done.length > 0
        ? `已经写下去的 ${done.length} 条不会回滚：${done.join("、")}\n`
        : "还没有任何一条写下去。\n");
      const remaining = targets.length - done.length - 1;
      if (remaining > 0) stderr.write(`剩下 ${remaining} 条没有动。\n`);
      return 1;
    }
    done.push(tokenOf(target));
    stdout.write(`已指派 ${tokenOf(target)} → ${owner.username}（${owner.id}）\n`);
  }
  stdout.write(`共指派 ${done.length} 条。\n`);
  if (gaps.length > 0) writeGaps(stderr, gaps);
  return 0;
}

/**
 * 用户名单。
 *
 * auth-store 没有提供枚举接口，而「能指给谁」这个问题必须答得出来，
 * 所以这里自己枚举一次目录。**只**枚举文件名：记录本身仍然交给 authStore.readUserById
 * 去读和校验结构，结构校验绝不在这里复制第二份。
 * 将来 auth-store 真的加了 listUsers()，下面第一行就会改走它。
 *
 * 返回 null 表示 auth 目录根本不存在，和「目录在但没有用户」不是一回事。
 */
async function listUserRecordsFromDisk({ dataDir, authStore }) {
  if (typeof authStore.listUsers === "function") {
    // store 交出来的是**完整记录**（含 passwordHash）。这里只取两项：
    // 口令散列没有任何理由出现在一份给人看的名单里。
    const listed = await authStore.listUsers();
    return {
      items: listed.items.map((user) => ({ id: user.id, username: user.username })),
      diagnostics: listed.diagnostics
    };
  }
  const usersRoot = path.join(dataDir, "auth", "users");
  let entries;
  try {
    entries = await readdir(usersRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const items = [];
  const diagnostics = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -".json".length);
    if (!UUID_PATTERN.test(id)) continue;
    try {
      const user = await authStore.readUserById(id);
      // 文件在、读回来是 null，说明它在 readdir 与读取之间被删了，那确实是「没有」。
      if (user === null) continue;
      // 只取这两项：口令散列没有任何理由出现在一份给人看的名单里。
      items.push({ id: user.id, username: user.username });
    } catch (error) {
      diagnostics.push({ id, code: error?.code ?? "USER_READ_FAILED" });
    }
  }
  items.sort((left, right) => left.username.localeCompare(right.username) || left.id.localeCompare(right.id));
  diagnostics.sort((left, right) => left.id.localeCompare(right.id));
  return { items, diagnostics };
}

export function createDefaultStores({ dataDir }) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new AssignOwnerError("INVALID_DATA_DIR", "dataDir is required");
  }
  const root = path.resolve(dataDir);
  const creativeProjectStore = createCreativeProjectStore({
    dataDir: root,
    // 一律用多租户视角：「归属未知」这件事只在多租户下才存在，
    // 单用户视角下 store 会把每条老记录都当成本机使用者的，那就一条都列不出来。
    mode: "multi",
    // 这个工具不属于任何会话。真有代码在这条路径上问「当前是谁」，要当场炸掉，
    // 而不是替它猜一个 owner 出来。
    currentOwnerId: () => {
      throw new AssignOwnerError("NO_SESSION_OWNER", "管理工具不属于任何会话，这里没有「当前用户」这个答案。");
    }
  });
  const legacyStore = createLegacyStore({ dataDir: root, mode: "multi" });
  const authStore = createAuthStore({ dataDir: root });
  return {
    creativeProjectStore,
    legacyStore,
    authStore,
    listUserRecords: () => listUserRecordsFromDisk({ dataDir: root, authStore })
  };
}

function resolveDataDir(values, env) {
  // 默认值与 web-server 的启动默认保持一致，否则工具会对着一个空目录说「没有待指派记录」。
  return path.resolve(values["data-dir"] ?? env.CROCHETGEN_DATA_DIR ?? ".tmp/web-data");
}

export async function runAssignOwner({
  argv = [],
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  stores = null
} = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    stderr.write(`参数不对：${describeError(error)}\n`);
    stderr.write(USAGE);
    return 2;
  }
  if (parsed.values.help) {
    stdout.write(USAGE);
    return 0;
  }
  const [command, ...extra] = parsed.positionals;
  if (command === undefined) {
    stderr.write("没有指定动作。\n");
    stderr.write(USAGE);
    return 2;
  }
  if (extra.length > 0) {
    stderr.write(`一次只能跑一个动作，多出来的是：${extra.map((value) => JSON.stringify(value)).join("、")}\n`);
    stderr.write(USAGE);
    return 2;
  }
  if (!["list", "users", "assign"].includes(command)) {
    stderr.write(`认不出的动作 ${JSON.stringify(command)}。\n`);
    stderr.write(USAGE);
    return 2;
  }

  const resolved = stores ?? createDefaultStores({ dataDir: resolveDataDir(parsed.values, env) });
  try {
    if (command === "list") return await commandList({ stdout, stderr, stores: resolved });
    if (command === "users") return await commandUsers({ stdout, stderr, stores: resolved });
    return await commandAssign({ values: parsed.values, stdout, stderr, stores: resolved });
  } catch (error) {
    stderr.write(`执行失败：${describeError(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runAssignOwner({ argv: process.argv.slice(2), env: process.env });
}
