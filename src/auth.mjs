// F：认证。邀请制的用户与服务端会话。
//
// 这个模块只回答一个问题：**这个请求是谁**。它不回答「这个人能看什么」——
// 那是归属（ownership）层的事。两件事分开，是为了让「谁」这个维度只有一个来源，
// 归属层拿到的 ownerId 永远来自这里，不会有第二条推断路径。
//
// 零依赖：口令用 node:crypto 的 scrypt（per-user 随机 salt）、比对用 timingSafeEqual、
// 会话 id 用 randomBytes。不引任何三方库。
//
// 邀请制：这里只有 createUser（给管理/播种用），没有也不会有公开注册入口。
//
// scrypt 的并发闸门放在这一层：它守的是「这个请求是谁」这个问题不能被拿来
// 把线程池占满，跟 HTTP 层怎么答复无关，所以不能散在路由里。
// 登录的节流**不在**这一层，也不在别的任何一层的应用代码里——
// 它是被明确移除的，理由见下面那段长注释。

import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";

import { createAuthStore, normalizeUsername } from "./auth-store.mjs";

export class AuthError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "AuthError";
    this.code = code;
  }
}

export const SESSION_COOKIE_NAME = "crochetgen_session";

// cookie 属性由接线阶段真正写进响应头，这里给出建议值并把它做成唯一出处，
// 免得两个地方各写一遍、其中一个漏掉 HttpOnly。
export const SESSION_COOKIE_DEFAULTS = Object.freeze({
  name: SESSION_COOKIE_NAME,
  httpOnly: true,
  sameSite: "Lax",
  path: "/"
});

// 线上参数：16MiB 内存开销（128 * N * r），一次校验约几十毫秒。
export const DEFAULT_SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
export const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

// scrypt 跑在 libuv 线程池里（默认只有 4 条线程）。不限并发的话，一把匿名登录
// 就能把线程池占满，已登录用户的一次普通读文件也得排在它们后面——
// 实测 200 个并发登录期间，已登录用户的普通读请求从 2ms 变成 1493ms。
// 所以同时进行的哈希有上限，排队也有上限。
export const DEFAULT_MAX_CONCURRENT_HASHES = 2;
export const DEFAULT_MAX_QUEUED_HASHES = 64;

// 登录限速的历史，留着是为了别再走一遍。
//
// 上一版是拒绝式的：按用户名与按来源各计一份失败，到阈值就把这个 key 整个封
// 一段时间，封禁期内连正确口令都进不来。那等于白送任何人一个账号锁定按钮：
// **应用层不做登录限速。** 这是一次明确的取舍，理由是两轮实测出来的：
//
// 第一版是拒绝式（超过阈值就把账号封一段时间）——16 个并发错误登录就能把任意账号
// 锁 15 分钟，反向代理后面还会塌成「一次爆发关掉全站登录」。
// 第二版换成拖慢式（只让失败的尝试排队等待）——又出两个洞：畸形请求能零成本占满
// 等待名额、把拖慢整体关掉；而任何持有合法账号的人登录一次就会清零按来源那份计数，
// 于是密码喷洒完全不受影响。
//
// 两版都不是实现没写好，是**这件事放在应用层就很难做对**：既要拖住攻击者，
// 又不能给任何人一个能挡住别人的按钮，中间的空间很窄。
//
// 所以现在的规矩是最笨也最容易验证的那条：**验口令，对就放行，错就 401**。
// 需要限速就在反向代理做（nginx 的 limit_req、Cloudflare 之类）——
// 那一层本来就是干这个的，而且它挡在连接建立处，不会把服务器的资源赔进去。
// 部署说明里明写了这一条，不假装应用层提供了它并不提供的保护。

const KEY_LENGTH = 64;
const SESSION_ID_BYTES = 32;
const MIN_PASSWORD_LENGTH = 8;

// 「用户名或口令不正确」只有这一句：不存在的用户和错口令必须给同一个答案，
// 否则登录页就成了一个「这个人在不在」的查询接口。
const INVALID_CREDENTIALS_MESSAGE = "用户名或口令不正确";

// 口令验过了、是对的，但会话存不下来。这不是「口令不正确」，说成那句就是撒谎；
// 也不许把 dataDir 说出去。文案只陈述发生了什么，不承诺「稍后就好」——
// 是目录被文件顶了（永远不会好）还是备份工具占着（一会儿就好），这里**不知道**。
const SESSION_NOT_PERSISTED_MESSAGE = "服务器无法保存登录状态，本次登录未完成";

function scryptAsync(password, salt, params) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, { ...params, maxmem: 256 * params.N * params.r }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function formatHash(params, salt, key) {
  return `scrypt$N=${params.N},r=${params.r},p=${params.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

// 哈希是自描述的：参数将来调大了，老记录照它自己写的参数照样能验，
// 不需要一次全量重算，也不需要在代码里记住「上一版参数是多少」。
function parseHash(encoded) {
  if (typeof encoded !== "string") return null;
  const parts = encoded.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return null;
  const matched = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(parts[1]);
  if (matched === null) return null;
  return {
    params: { N: Number(matched[1]), r: Number(matched[2]), p: Number(matched[3]) },
    salt: Buffer.from(parts[2], "base64url"),
    key: Buffer.from(parts[3], "base64url")
  };
}

export async function hashPassword(password, params = DEFAULT_SCRYPT_PARAMS) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, params);
  return formatHash(params, salt, key);
}

export async function verifyPassword(password, encoded) {
  const parsed = parseHash(encoded);
  if (parsed === null) return false;
  const key = await scryptAsync(password, parsed.salt, parsed.params);
  if (key.length !== parsed.key.length) return false;
  return timingSafeEqual(key, parsed.key);
}

export function parseCookies(header) {
  if (typeof header !== "string" || header.length === 0) return {};
  const jar = {};
  for (const piece of header.split(";")) {
    const separator = piece.indexOf("=");
    if (separator < 1) continue;
    const name = piece.slice(0, separator).trim();
    if (name.length === 0 || Object.hasOwn(jar, name)) continue;
    try {
      jar[name] = decodeURIComponent(piece.slice(separator + 1).trim());
    } catch {
      // 解不开的百分号编码（`x=%`）是客户端的毛病，不是服务器的错。
      // 这条 cookie 当作没带过来，而不是让 URIError 冒到最外层变成 500：
      // 否则任何匿名客户端一条请求就能把 401 变 500，连登出都做不到。
      // 整条跳过而不是留个空串——「带了一条解不开的」等于「没有会话」。
    }
  }
  return jar;
}

/**
 * 并发闸门：同时进行的任务不超过 limit，排队不超过 maxQueued。
 *
 * 给 scrypt 用。排不下时直说忙，不无限堆积——堆积等于把内存也交出去。
 */
export function createConcurrencyLimiter({ limit, maxQueued } = {}) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new AuthError("INVALID_CONCURRENCY_LIMIT", "concurrency limit must be a positive integer");
  }
  if (!Number.isInteger(maxQueued) || maxQueued < 0) {
    throw new AuthError("INVALID_QUEUE_LIMIT", "queue limit must be a non-negative integer");
  }
  const waiting = [];
  let active = 0;
  const admitNext = () => {
    if (active >= limit) return;
    const resume = waiting.shift();
    if (resume === undefined) return;
    active += 1;
    resume();
  };
  return async function run(task) {
    if (active >= limit) {
      if (waiting.length >= maxQueued) {
        // 不带 retryAfterMs：前面那些哈希什么时候跑完，这里是**不知道**。
        // 编一个「N 秒后再试」等于让调用方照着一个假数字排期。
        throw new AuthError("HASH_QUEUE_FULL", "登录服务繁忙，请稍后再试");
      }
      await new Promise((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await task();
    } finally {
      active -= 1;
      admitNext();
    }
  };
}

// 存储层报「这条记录不合结构」时，翻成认证层的拒绝原因。
// 全都是 401，但日志里必须看得出是哪一种坏法——尤其要分清
// 「字段缺失（不知道过期时刻）」和「显式 null（声称没有过期时刻）」。
const EXPIRES_AT_REASONS = Object.freeze({
  MISSING: "SESSION_EXPIRES_AT_MISSING",
  NULL: "SESSION_EXPIRES_AT_NULL",
  WRONG_TYPE: "SESSION_EXPIRES_AT_UNREADABLE",
  EMPTY: "SESSION_EXPIRES_AT_UNREADABLE"
});

// 存储层交上来的坏消息有两种：它自己抛的 AuthStoreError，
// 以及底层文件系统直接冒上来的 errno 错误（EISDIR / ENOTDIR / EACCES /
// EBUSY / EMFILE……）。后者同样是「这条记录读不出来」，不是「服务器算错了」：
// 让它冒成 500，等于一次现场事故（备份工具占着文件、权限被改）
// 把每个请求都打成服务器错误，还把带 dataDir 绝对路径的完整栈打到 stderr。
// 判据用 errno + syscall 两个字段一起看，普通的 TypeError 不会被误当成文件事故。
function isFileSystemFailure(error) {
  return typeof error?.errno === "number" && typeof error?.syscall === "string";
}

function isStoreFailure(error) {
  return error?.name === "AuthStoreError" || isFileSystemFailure(error);
}

function reasonForBrokenSession(error) {
  if (error.code === "AUTH_RECORD_UNREADABLE" || isFileSystemFailure(error)) return "SESSION_RECORD_UNREADABLE";
  if (error.code === "SESSION_SCHEMA_UNSUPPORTED") return "SESSION_SCHEMA_UNSUPPORTED";
  if (error.code === "AUTH_RECORD_CORRUPT") return "SESSION_RECORD_CORRUPT";
  if (error.field === "expiresAt") return EXPIRES_AT_REASONS[error.problem] ?? "SESSION_EXPIRES_AT_UNREADABLE";
  if (error.field === "userId") return "SESSION_USER_ID_INVALID";
  return "SESSION_RECORD_INVALID";
}

function reasonForBrokenUser(error) {
  if (error.code === "AUTH_RECORD_UNREADABLE" || isFileSystemFailure(error)) return "USER_RECORD_UNREADABLE";
  if (error.code === "AUTH_RECORD_CORRUPT") return "USER_RECORD_CORRUPT";
  if (error.code === "INVALID_USER_ID") return "SESSION_USER_ID_INVALID";
  if (error.code === "USER_SCHEMA_UNSUPPORTED") return "USER_SCHEMA_UNSUPPORTED";
  // 记录里的 id / 用户名与「按什么找到它」对不上：这是身份错位，
  // 跟「记录字段坏了」不是一回事，日志里必须分得开。
  if (error.code === "USER_ID_MISMATCH") return "USER_ID_MISMATCH";
  if (error.code === "USER_USERNAME_MISMATCH") return "USER_USERNAME_MISMATCH";
  // 记录自称的名字在索引里查不到：那是**不知道**这个名字归谁，
  // 跟「这个名字是别人的」不是同一件事，别并成一个原因。
  if (error.code === "USER_INDEX_MISSING") return "USER_INDEX_MISSING";
  if (error.code === "USER_INDEX_INVALID") return "USER_INDEX_INVALID";
  return "USER_RECORD_INVALID";
}

function cookieHeaderOf(request) {
  const headers = request?.headers;
  if (headers == null) return undefined;
  // node 的 IncomingMessage 是普通对象，fetch 的 Headers 是 Map 式的，两种都接。
  if (typeof headers.get === "function") return headers.get("cookie") ?? undefined;
  return headers.cookie;
}

// 没有会话时返回 null 而不是空串：「没带 cookie」和「带了一个空 cookie」
// 是两件事，前者是没登录，后者是客户端有毛病，别混成一个值。
export function sessionIdFromRequest(request) {
  const value = parseCookies(cookieHeaderOf(request))[SESSION_COOKIE_NAME];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function assertSecureDecided(secure) {
  if (typeof secure !== "boolean") {
    throw new AuthError(
      "COOKIE_SECURE_UNSPECIFIED",
      "cookie secure flag must be stated explicitly (true for https, false for plain http)"
    );
  }
}

function serializeCookie(value, { secure, maxAgeSeconds }) {
  assertSecureDecided(secure);
  const attributes = [
    `${SESSION_COOKIE_NAME}=${value}`,
    `Path=${SESSION_COOKIE_DEFAULTS.path}`,
    "HttpOnly",
    `SameSite=${SESSION_COOKIE_DEFAULTS.sameSite}`,
    `Max-Age=${maxAgeSeconds}`
  ];
  // Secure 不猜：http://127.0.0.1 上加 Secure 会让 cookie 静默失效，
  // https 上不加又等于把会话交给中间人。所以由调用方按实际协议说明。
  if (secure) attributes.push("Secure");
  return attributes.join("; ");
}

export function buildSessionCookie({ sessionId, maxAgeSeconds, secure } = {}) {
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new AuthError("INVALID_SESSION_ID", "session id is required to build a session cookie");
  }
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 0) {
    throw new AuthError("INVALID_COOKIE_MAX_AGE", "cookie max age must be a non-negative integer");
  }
  return serializeCookie(sessionId, { secure, maxAgeSeconds });
}

export function buildLogoutCookie({ secure } = {}) {
  return serializeCookie("", { secure, maxAgeSeconds: 0 });
}

export function createAuth({
  dataDir,
  store,
  scryptParams = DEFAULT_SCRYPT_PARAMS,
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  maxConcurrentHashes = DEFAULT_MAX_CONCURRENT_HASHES,
  maxQueuedHashes = DEFAULT_MAX_QUEUED_HASHES,
  now = () => new Date(),
  // 认证失败的原因（十来种坏法）不进响应体，但必须能进日志。
  // 日志出口在接线层，这里只负责把原因交出去；不传就是**没人要听**，
  // 不是「这些原因不存在」。
  onAuthFailure = null
} = {}) {
  const authStore = store ?? createAuthStore({ dataDir });
  if (!Number.isInteger(sessionTtlMs) || sessionTtlMs <= 0) {
    throw new AuthError("INVALID_SESSION_TTL", "session ttl must be a positive integer number of milliseconds");
  }
  if (onAuthFailure !== null && typeof onAuthFailure !== "function") {
    throw new AuthError("INVALID_AUTH_FAILURE_SINK", "onAuthFailure must be a function when provided");
  }

  // 只交出「哪一种失败」，不交会话 id、用户名与口令：会话 id 是凭证本身，
  // 写进日志等于把它复制到第二个地方。日志出口自己炸了不能连累认证——
  // 记不上日志是运维的事故，不该让这个请求变成 500。
  const notifyFailure = (stage, reason) => {
    if (onAuthFailure === null) return;
    try {
      onAuthFailure({ stage, reason, at: now().toISOString() });
    } catch {
      // 故意吞掉：见上。
    }
  };
  // 闸门只套在这个实例自己的哈希上：模块级的 hashPassword/verifyPassword
  // 仍然是裸的，别的调用方（比如离线脚本）不会被这个上限连累。
  const gate = createConcurrencyLimiter({ limit: maxConcurrentHashes, maxQueued: maxQueuedHashes });
  const hash = (password) => gate(() => hashPassword(password, scryptParams));
  const verify = (password, encoded) => gate(() => verifyPassword(password, encoded));

  // 用户不存在时也要走一次同样成本的 scrypt，否则「立刻失败」本身就是答案。
  // 这份诱饵哈希只活在内存里，不落盘。
  let decoyHash = null;
  const burnTime = async (password) => {
    decoyHash ??= await hash(randomBytes(24).toString("base64url"));
    await verify(typeof password === "string" ? password : "", decoyHash);
  };


  const publicUser = (record) => ({
    id: record.id,
    username: record.username,
    createdAt: record.createdAt,
    // **没有 role 字段＝不是管理员。**
    //
    // 老记录（管理员这个概念之前建的用户）没有这个字段，读出来就是 false。
    // 方向是刻意选的：缺失时判成管理员，等于一次升级把所有存量用户都变成管理员，
    // 而那件事没有任何人会收到通知。判成普通用户最多是「谁都改不了配置」——
    // 吵闹、看得见、跑一次 CLI 就能修。
    isAdmin: record.role === "admin"
  });

  // 对外永远是同一句话；reason 只挂在错误对象上给日志用，绝不进响应体——
  // 进了响应体，登录页立刻又变成一个「这个人在不在」的查询接口。
  const invalidCredentials = (reason) => {
    const error = new AuthError("INVALID_CREDENTIALS", INVALID_CREDENTIALS_MESSAGE);
    error.reason = reason;
    notifyFailure("login", reason);
    return error;
  };

  // 认证本身没出错，是服务端存不下会话。必须是另一个 code：接线层按 code 分支，
  // 混进 INVALID_CREDENTIALS 就等于让口令对的人看到「口令不正确」。
  // reason 同样只挂在错误上给日志，errno 留在 cause 链里，两者都不进响应体。
  const sessionNotPersisted = (cause) => {
    const error = new AuthError("SESSION_PERSIST_FAILED", SESSION_NOT_PERSISTED_MESSAGE, { cause });
    error.reason = "SESSION_RECORD_UNWRITABLE";
    notifyFailure("login", error.reason);
    return error;
  };

  const rejected = (reason) => {
    notifyFailure("session", reason);
    return { authenticated: false, reason };
  };

  const resolveSession = async (sessionId) => {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      return rejected("NO_SESSION");
    }
    let session = null;
    try {
      session = await authStore.readSession(sessionId);
    } catch (error) {
      if (!isStoreFailure(error)) throw error;
      // 记录坏了、读不动了，都不等于服务器坏了：这个请求只是「不是任何人」，
      // 该给 401 不是 500。也不顺手把坏记录删掉——拒认归拒认，
      // 事后还要查它当时长什么样。
      return rejected(reasonForBrokenSession(error));
    }
    if (session === null) return rejected("SESSION_UNKNOWN");

    // 过期时刻读不出来（Date.parse 给 NaN）就是无效会话。
    // 原来写的是 now >= Date.parse(...)：任何跟 NaN 的比较都是 false，
    // 于是「读不出过期时刻」反而被当成「还没到期」——**不知道**被当成了
    // **还没过期**，会话就此永久有效。方向反过来：读不出来一律不认。
    const expiresAtMillis = Date.parse(session.expiresAt);
    if (!Number.isFinite(expiresAtMillis)) {
      return rejected("SESSION_EXPIRES_AT_UNREADABLE");
    }
    if (now().getTime() >= expiresAtMillis) {
      // 过期会话顺手清掉，免得磁盘上永远堆着一批「谁都不该认」的记录。
      await authStore.deleteSession(sessionId).catch(() => {});
      return rejected("SESSION_EXPIRED");
    }
    let user = null;
    try {
      user = await authStore.readUserById(session.userId);
    } catch (error) {
      if (!isStoreFailure(error)) throw error;
      // 会话里记着一个非法 userId（比如 `../../../etc/passwd`）：
      // 路径穿越在存储层已经挡住了，这里要做的是别让那个异常冒成 500。
      // 记录里的 id 跟会话指的 id 对不上，也走这条路：那是身份错位，
      // 宁可谁都不认，也不能把 A 的会话当成 B 的。
      return rejected(reasonForBrokenUser(error));
    }
    // 会话指向一个已经不存在的用户——这不是「过期」，是数据不一致，得能分辨。
    if (user === null) return rejected("USER_MISSING");
    return {
      authenticated: true,
      ownerId: user.id,
      user: publicUser(user),
      session: { issuedAt: session.issuedAt, expiresAt: session.expiresAt }
    };
  };

  return {
    // 邀请制的唯一入口：给管理端（CLI 或播种脚本）用，不挂 HTTP 注册路由。
    async createUser({ username, password, role = null } = {}) {
      if (typeof username !== "string" || username.trim().length === 0) {
        throw new AuthError("INVALID_USERNAME", "username must be a non-empty string");
      }
      if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
        // 只说长度要求，不回显用户填了什么。
        throw new AuthError("WEAK_PASSWORD", `password must be at least ${MIN_PASSWORD_LENGTH} characters`);
      }
      if (role !== null && role !== "admin") {
        throw new AuthError("INVALID_ROLE", "role must be null or \"admin\"");
      }
      const record = {
        schemaVersion: "1.0.0",
        id: randomUUID(),
        username: username.trim(),
        passwordHash: await hash(password),
        createdAt: now().toISOString(),
        // 只在真的是管理员时写这个字段。普通用户**不写 role: null**——
        // 「没有这个字段」与「显式写着不适用」在这里是同一个意思，
        // 而多存一份等价信息只会让将来两处不一致时没人说得清该信哪个。
        ...(role === null ? {} : { role })
      };
      const stored = await authStore.createUser(record).catch((error) => {
        // 落盘层的错误不外泄：调用方只该看到 AuthError，看不到 store 的内部形态。
        if (error?.code === "USER_EXISTS") {
          throw new AuthError("USER_EXISTS", "user already exists");
        }
        throw error;
      });
      // 只把公开形态交出去：passwordHash 连一次都不该离开这个模块。
      return publicUser(stored);
    },

    /**
     * 登录只看用户名与口令，**没有请求来源这个参数**。
     * 应用层的登录限速被明确移除了（见文件头那段），已经没有任何按来源
     * 计数的东西；留一个没人用的 source 只会让下一个人以为这里还有一份按来源的账。
     * HTTP 层也不再传它。限速交给反向代理（docs/tenancy-deployment-v1.md 第 2 节）。
     */
    async login({ username, password } = {}) {
      if (typeof username !== "string" || typeof password !== "string") {
        throw invalidCredentials("LOGIN_INPUT_NOT_A_STRING");
      }
      let user = null;
      let storeReason = null;
      try {
        user = await authStore.readUserByUsername(username);
      } catch (error) {
        // 存储层说这条记录读不成（名字非法、索引坏了、记录结构不对、
        // 记录里的名字跟索引对不上、文件读不动）——那就是「登不进来」，
        // 不是服务器错误，照 401 那条路走完（含 burnTime）。
        if (!isStoreFailure(error)) throw error;
        storeReason = reasonForBrokenUser(error);
      }
      if (user === null) {
        await burnTime(password);
        throw invalidCredentials(storeReason ?? "LOGIN_USER_UNKNOWN");
      }
      if (!(await verify(password, user.passwordHash))) {
        throw invalidCredentials("LOGIN_PASSWORD_MISMATCH");
      }
      const sessionId = randomBytes(SESSION_ID_BYTES).toString("base64url");
      const issuedAt = now();
      const session = {
        schemaVersion: "1.0.0",
        userId: user.id,
        issuedAt: issuedAt.toISOString(),
        expiresAt: new Date(issuedAt.getTime() + sessionTtlMs).toISOString()
      };
      // 落盘的文件名是 sessionId 的 sha256，记录里不含 sessionId 本身：
      // 磁盘被读走也只能拿到一堆哈希，冒充不了任何人。
      try {
        await authStore.writeSession(sessionId, session);
      } catch (error) {
        if (!isStoreFailure(error)) throw error;
        throw sessionNotPersisted(error);
      }
      return {
        sessionId,
        expiresAt: session.expiresAt,
        maxAgeSeconds: Math.floor(sessionTtlMs / 1000),
        user: publicUser(user)
      };
    },

    // 登出删的是服务端那份记录，不是 cookie——cookie 只是副本，删了也拦不住重放。
    async logout(sessionId) {
      if (typeof sessionId !== "string" || sessionId.length === 0) return false;
      return authStore.deleteSession(sessionId);
    },

    // 接线阶段的一行判断：authenticate(request) 拿到的就是「这个请求是谁」。
    async authenticate(request) {
      return resolveSession(sessionIdFromRequest(request));
    },

    // 已经拿到 sessionId（比如从登录响应里）时用这个，省一次 cookie 解析。
    async identify(sessionId) {
      return resolveSession(sessionId);
    },

    /**
     * 授予或撤销管理员。**没有自助入口**——这是特权变更，
     * 只能由能登服务器的人跑 CLI（`node scripts/admin.mjs`）。
     * 界面上开一个「把自己变成管理员」的按钮，等于没有管理员这回事。
     */
    async setUserRole(username, role) {
      if (role !== null && role !== "admin") {
        throw new AuthError("INVALID_ROLE", "role must be null or \"admin\"");
      }
      const user = await authStore.readUserByUsername(username);
      if (user === null) throw new AuthError("USER_NOT_FOUND", "user does not exist");
      const { role: previous, ...rest } = user;
      const updated = await authStore.writeUser({ ...rest, ...(role === null ? {} : { role }) });
      return publicUser(updated);
    },

    async listUsers() {
      const { items, diagnostics } = await authStore.listUsers();
      return { items: items.map(publicUser), diagnostics };
    },

    sessionTtlMs,
    cookie: SESSION_COOKIE_DEFAULTS
  };
}
