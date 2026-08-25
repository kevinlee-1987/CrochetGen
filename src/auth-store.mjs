// 认证记录的落盘层：用户与会话。
//
// 写法刻意照抄 creative-project-store：原子覆盖写、不可变创建、写锁、
// symlink 与越界防护。不另起一套，是因为这些坑（半截文件、并发覆盖、
// 用软链接把写入引到 store 外面）在那边已经踩过一遍了。
//
// 这一层只管字节与结构：读出来的记录必须长成约定的样子，不然就抛；
// 而且必须是「按什么找到它，它自己就得写着什么」——id 与用户名都要跟
// 查询用的键对上，否则一条写错 id 的记录会让调用方静默换一个身份。
// 但它不认识口令，也不判会话有没有过期——「过期没有」是策略，属于 auth.mjs。

import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class AuthStoreError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "AuthStoreError";
    this.code = code;
  }
}

async function atomicWriteJson(targetPath, value) {
  const temporaryPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, targetPath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

// 用户名与会话 id 都不进路径：前者会带出人名与大小写差异，后者是凭证本身。
// 一律先过 sha256 再当文件名，路径就只剩固定字符集，也就不存在路径穿越。
function digest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// 读时结构校验。
//
// 写的时候记了 schemaVersion，只有读的时候真的检查它，这个字段才有意义；
// 否则将来一次「把 expiresAt 改个名」的 schema 变更，会把盘上每条存量会话
// 变成一条读不出过期时刻的记录，而读不出过期时刻的会话曾经是**永久有效**的。
//
// 校验放在这一层，是因为「盘上的字节合不合这个结构」本来就归这一层；
// 「合了结构之后算不算过期」仍然是 auth.mjs 的策略，这里一个字都不判。
const SUPPORTED_SESSION_SCHEMAS = new Set(["1.0.0"]);
const SUPPORTED_USER_SCHEMAS = new Set(["1.0.0"]);

// 字段坏了要分清坏法：字段不在是**不知道**，写着 null 是声称**不适用**，
// 两者最后都会被拒，但报出去的原因不能是同一个——日志里得看得出是哪一种。
function fieldProblem(record, field, { uuid = false } = {}) {
  if (!Object.hasOwn(record, field) || record[field] === undefined) return "MISSING";
  const value = record[field];
  if (value === null) return "NULL";
  if (typeof value !== "string") return "WRONG_TYPE";
  if (value.length === 0) return "EMPTY";
  if (uuid && !UUID_PATTERN.test(value)) return "NOT_A_UUID";
  return null;
}

function recordError(code, message, field, problem) {
  const error = new AuthStoreError(code, message);
  // 具体是哪个字段、哪种坏法，交给调用方去翻成它那一层的原因。
  error.field = field;
  error.problem = problem;
  return error;
}

function assertRecordShape(record, { label, invalidCode, schemaCode, schemas, fields }) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw recordError(invalidCode, `${label} record is not an object`, null, "NOT_AN_OBJECT");
  }
  for (const [field, options] of Object.entries(fields)) {
    const problem = fieldProblem(record, field, options);
    if (problem !== null) {
      throw recordError(invalidCode, `${label} record field ${field} is ${problem}`, field, problem);
    }
  }
  if (!schemas.has(record.schemaVersion)) {
    // 不认识的版本一律拒认，绝不按旧结构猜着读：猜错的方向永远是放行。
    throw recordError(schemaCode, `${label} record schema version is not supported`, "schemaVersion", "UNSUPPORTED");
  }
  return record;
}

const assertSessionShape = (record) => assertRecordShape(record, {
  label: "session",
  invalidCode: "SESSION_RECORD_INVALID",
  schemaCode: "SESSION_SCHEMA_UNSUPPORTED",
  schemas: SUPPORTED_SESSION_SCHEMAS,
  fields: { schemaVersion: {}, userId: { uuid: true }, issuedAt: {}, expiresAt: {} }
});

const assertUserShape = (record) => assertRecordShape(record, {
  label: "user",
  invalidCode: "USER_RECORD_INVALID",
  schemaCode: "USER_SCHEMA_UNSUPPORTED",
  schemas: SUPPORTED_USER_SCHEMAS,
  fields: { schemaVersion: {}, id: { uuid: true }, username: {}, passwordHash: {}, createdAt: {} }
});

// 一条记录的 id 必须就是我们按它找过来的那个 id。只校验「是不是 UUID」
// 是不够的：users/<A>.json 里写着 id: B（迁移写错、还原备份串了行、文件被换）
// 照样合法，而调用方拿记录里的 id 当 ownerId——A 的会话在数据面上就成了 B，
// 而且完全静默。这一行等值比较就是那道绑定校验。
//
// 比较按小写：Windows 的文件名大小写不敏感，同一份记录可能由大小写不同的
// id 找过来，而 UUID 的语义本来就与大小写无关。
function assertIdBinding(record, expectedId) {
  if (record.id.toLowerCase() !== expectedId.toLowerCase()) {
    throw recordError("USER_ID_MISMATCH", "user record id does not match the id it was looked up by", "id", "MISMATCH");
  }
}

// 记录里的用户名同样要跟「按什么找到它」对上。按名字读那一半早就有这道校验；
// 按 id 读这一半原来没有，差别不在数据隔离——ownerId 仍然取记录里的 id——
// 而在**展示层的身份**：一条被改坏的记录会让已有会话在界面上顶着别人的名字，
// 而且一行日志都没有。
//
// 按 id 读时手上没有「期望的用户名」，所以反着走一遍名字索引：记录自称叫什么，
// 那个名字的索引就必须指回这条记录的 id。索引是 createUser 跟记录一起写的，
// 这个来回本来就该闭合。
function assertUsernameBinding(record, indexedUserId) {
  if (indexedUserId === null) {
    // 索引里查不到这个名字：这不是「名字是别人的」，是**不知道**这个名字归谁。
    // 两种坏法都拒，但报出去的原因不能是同一个。
    throw recordError(
      "USER_INDEX_MISSING",
      "user record username is not present in the username index",
      "username",
      "MISSING"
    );
  }
  if (indexedUserId.toLowerCase() !== record.id.toLowerCase()) {
    throw recordError(
      "USER_USERNAME_MISMATCH",
      "user record username is indexed under a different user id",
      "username",
      "MISMATCH"
    );
  }
}

export function normalizeUsername(username) {
  if (typeof username !== "string") {
    throw new AuthStoreError("INVALID_USERNAME", "username must be a string");
  }
  const trimmed = username.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw new AuthStoreError("INVALID_USERNAME", "username must not be empty");
  }
  return trimmed;
}

export function createAuthStore({ dataDir }) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new TypeError("dataDir is required");
  }
  const authRoot = path.join(path.resolve(dataDir), "auth");
  const usersRoot = path.join(authRoot, "users");
  const nameIndexRoot = path.join(authRoot, "user-index");
  const sessionsRoot = path.join(authRoot, "sessions");

  const writeTails = new Map();
  const withWriteLock = async (key, operation) => {
    const previous = writeTails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    writeTails.set(key, current);
    try {
      return await current;
    } finally {
      if (writeTails.get(key) === current) writeTails.delete(key);
    }
  };

  const assertSafeDirectory = async (directory) => {
    const stats = await lstat(directory);
    if (stats.isSymbolicLink()) {
      throw new AuthStoreError("SYMLINK_NOT_ALLOWED", "linked directories are not allowed in the auth store");
    }
    if (!stats.isDirectory()) {
      throw new AuthStoreError("INVALID_STORE_DIRECTORY", "auth store path is not a directory");
    }
    const [resolvedRoot, resolvedDirectory] = await Promise.all([realpath(authRoot), realpath(directory)]);
    const relative = path.relative(resolvedRoot, resolvedDirectory);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new AuthStoreError("PATH_OUTSIDE_STORE", "auth store path resolves outside the store root");
    }
  };

  const ensureDirectory = async (directory) => {
    await mkdir(directory, { recursive: true });
    await assertSafeDirectory(directory);
    return directory;
  };

  const readJson = async (filePath) => {
    let raw = null;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      // 文件在，但读不动：目录顶了文件名（EISDIR/ENOTDIR）、权限被改（EACCES）、
      // 备份工具占着（EBUSY）、句柄用尽（EMFILE）。这些都是现场事故，
      // 不是「这个人是谁」的答案——但也不该原样上抛：调用方只认 AuthStoreError，
      // 别的异常会一路冒成 500，于是一次权限事故把每个请求都打成服务器错误，
      // 还顺手把带 dataDir 绝对路径的完整栈打进日志。
      // 消息里只带 errno 码，不带路径：读不出来这件事不需要把 dataDir 说出去，
      // 原始错误留在 cause 上，排查时照样看得到。
      const errno = typeof error?.code === "string" ? error.code : "no errno";
      throw new AuthStoreError("AUTH_RECORD_UNREADABLE", `auth record could not be read (${errno})`, { cause: error });
    }
    try {
      return JSON.parse(raw);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new AuthStoreError("AUTH_RECORD_CORRUPT", "auth record is not valid JSON", { cause: error });
      }
      throw error;
    }
  };

  const userPath = (userId) => {
    if (typeof userId !== "string" || !UUID_PATTERN.test(userId)) {
      throw new AuthStoreError("INVALID_USER_ID", "user id must be a valid UUID");
    }
    return path.join(usersRoot, `${userId}.json`);
  };
  const nameIndexPath = (username) => path.join(nameIndexRoot, `${digest(normalizeUsername(username))}.json`);
  // 索引里查不到这个名字时返回 null，查到但内容不成形要抛：两件事分开，
  // 混成一个 null 会让调用方把「索引坏了」当成「本来就没这个人」。
  const readUserIndex = async (username) => {
    const index = await readJson(nameIndexPath(username));
    if (index === null) return null;
    if (typeof index !== "object" || typeof index.userId !== "string" || !UUID_PATTERN.test(index.userId)) {
      throw recordError("USER_INDEX_INVALID", "user index entry does not point at a valid user id", "userId", "NOT_A_UUID");
    }
    return index.userId;
  };
  const sessionPath = (sessionId) => {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new AuthStoreError("INVALID_SESSION_ID", "session id must be a non-empty string");
    }
    return path.join(sessionsRoot, `${digest(sessionId)}.json`);
  };

  return {
    // 用户名索引用 wx 独占创建：并发下两个同名注册只可能有一个赢，
    // 抢输的那个拿到 USER_EXISTS，而不是两份记录互相覆盖。
    async createUser(record) {
      const indexPath = nameIndexPath(record.username);
      await Promise.all([ensureDirectory(usersRoot), ensureDirectory(nameIndexRoot)]);
      return withWriteLock(indexPath, async () => {
        try {
          await writeFile(indexPath, `${JSON.stringify({ userId: record.id }, null, 2)}\n`, {
            encoding: "utf8",
            flag: "wx"
          });
        } catch (error) {
          if (error?.code === "EEXIST") {
            throw new AuthStoreError("USER_EXISTS", "user already exists", { cause: error });
          }
          throw error;
        }
        try {
          await atomicWriteJson(userPath(record.id), record);
        } catch (error) {
          // 用户记录没写成，索引就不能留着——否则这个名字从此占着一个读不出来的用户。
          await unlink(indexPath).catch(() => {});
          throw error;
        }
        return structuredClone(record);
      });
    },

    /**
     * 覆盖一条**已经存在**的用户记录（改角色用）。
     *
     * 刻意不建索引、也不允许改名：这一条只该被用来改那些不影响身份的字段。
     * 让它顺手支持改名，就等于让一次角色变更能悄悄把索引和记录改成不一致，
     * 而那正是 assertUsernameBinding 在防的东西。
     */
    async writeUser(record) {
      assertUserShape(record);
      const indexed = await readUserIndex(record.username);
      if (indexed === null) {
        throw new AuthStoreError("USER_NOT_FOUND", "user does not exist");
      }
      assertIdBinding(record, indexed);
      await atomicWriteJson(userPath(record.id), record);
      return structuredClone(record);
    },

    /**
     * 列出全部用户。管理 CLI 用——「有哪些人、谁是管理员」得答得出来。
     *
     * 返回 `{ items, diagnostics }` 而不是一个裸数组：坏掉的记录**不能静默跳过**。
     * 这是管理视图，说不出「有一条读不出来」就等于让一个坏账号从名单里消失，
     * 而它照样可能能登进来。形状也和仓库里其它「列全部」保持一致。
     */
    async listUsers() {
      let entries;
      try {
        entries = await readdir(usersRoot);
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], diagnostics: [] };
        throw error;
      }
      const items = [];
      const diagnostics = [];
      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        const id = entry.slice(0, -".json".length);
        let record;
        try {
          record = await readJson(path.join(usersRoot, entry));
        } catch (error) {
          diagnostics.push({ id, code: error?.code ?? "USER_RECORD_UNREADABLE" });
          continue;
        }
        // readdir 与读取之间被删了，那确实是「没有」。
        if (record === null) continue;
        try {
          assertUserShape(record);
        } catch (error) {
          diagnostics.push({ id, code: error?.code ?? "USER_RECORD_INVALID" });
          continue;
        }
        items.push(record);
      }
      items.sort((left, right) => left.username.localeCompare(right.username));
      return { items, diagnostics };
    },

    async readUserById(userId) {
      const record = await readJson(userPath(userId));
      // 没这条记录返回 null；有但结构不对要抛——两件事分开，
      // 混成一个 null 会让调用方把「记录坏了」当成「本来就没这个人」。
      if (record === null) return null;
      assertUserShape(record);
      assertIdBinding(record, userId);
      // id 对上了还不够：调用方拿走的不止 ownerId，还有这条记录里的用户名。
      assertUsernameBinding(record, await readUserIndex(record.username));
      return record;
    },

    async readUserByUsername(username) {
      const indexedUserId = await readUserIndex(username);
      if (indexedUserId === null) return null;
      const record = await readJson(userPath(indexedUserId));
      if (record === null) return null;
      assertUserShape(record);
      assertIdBinding(record, indexedUserId);
      // 索引是按名字建的，记录里的名字必须还是那个名字。少了这一行，
      // 一次改名写错、或者还原备份时串了行，就会出现「拿 alice 这个名字
      // 读出一条写着 bob 的记录」，两边都不报错。
      if (normalizeUsername(record.username) !== normalizeUsername(username)) {
        throw recordError(
          "USER_USERNAME_MISMATCH",
          "user record username does not match the username it was looked up by",
          "username",
          "MISMATCH"
        );
      }
      return record;
    },

    // 写会话这条路上的文件系统事故也不许原样上抛，理由跟 readJson 那条读路径一样，
    // 而且后果更难看：调用方只认 AuthStoreError，一个裸的 EEXIST（sessions 这个
    // 目录被同名文件顶了）会一路冒到登录的兜底分支，而登录的兜底分支是
    // 「用户名或口令不正确」——于是口令明明对的人被告知口令错，
    // 消息里还带着 dataDir 绝对路径。消息只留 errno，原始错误挂在 cause 上。
    async writeSession(sessionId, record) {
      const target = sessionPath(sessionId);
      return withWriteLock(target, async () => {
        try {
          await ensureDirectory(sessionsRoot);
          await atomicWriteJson(target, record);
        } catch (error) {
          if (error instanceof AuthStoreError) throw error;
          const errno = typeof error?.code === "string" ? error.code : "no errno";
          throw new AuthStoreError("AUTH_RECORD_UNWRITABLE", `auth record could not be written (${errno})`, {
            cause: error
          });
        }
        return structuredClone(record);
      });
    },

    async readSession(sessionId) {
      const record = await readJson(sessionPath(sessionId));
      // 坏记录抛，不返回 null：认证层要能分清「没有这条会话」和
      // 「有这条会话但它坏了」，这两种情况该记的日志不一样。
      return record === null ? null : assertSessionShape(record);
    },

    // 返回「确实删掉了一份」还是「本来就没有」——调用方要能分清这两件事。
    async deleteSession(sessionId) {
      const target = sessionPath(sessionId);
      return withWriteLock(target, async () => {
        try {
          await rm(target);
          return true;
        } catch (error) {
          if (error?.code === "ENOENT") return false;
          throw error;
        }
      });
    }
  };
}
