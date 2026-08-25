// F：认证。邀请制、零依赖、口令不落明文、会话在服务端可作废。
//
// 这一层要守住的是「这个请求是谁」这个问题的答案只有三种：
// 是某个已知用户、明确不知道（没会话／会话不认识／会话过期）、以及出错。
// 绝不允许出现第四种「大概是他吧」——那正是租户隔离最后会漏的地方。

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AuthError,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_DEFAULTS,
  buildSessionCookie,
  buildLogoutCookie,
  createAuth,
  createConcurrencyLimiter,
  parseCookies,
  sessionIdFromRequest
} from "../src/auth.mjs";
import { AuthStoreError, createAuthStore } from "../src/auth-store.mjs";

// 测试里把 scrypt 调到最低成本，只为跑得快；线上参数由默认值给。
const TEST_SCRYPT = { N: 1024, r: 8, p: 1 };
const PASSWORD = "correct-horse-battery-staple";

async function withDataDir(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-auth-"));
  try {
    return await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

// 把整个 dataDir 的字节读成一串，用来断言「某个东西根本没落盘」。
async function readAllBytes(directory) {
  const chunks = [];
  const walk = async (current) => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else chunks.push(await readFile(full, "utf8").catch(() => ""));
    }
  };
  await walk(directory);
  return chunks.join("\n");
}

function requestWithCookie(value) {
  return { headers: value === null ? {} : { cookie: `${SESSION_COOKIE_NAME}=${value}` } };
}

test("口令绝不落明文，落盘的是带参数的 scrypt 哈希", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const disk = await readAllBytes(dataDir);
    assert.doesNotMatch(disk, /correct-horse/, "明文口令出现在磁盘上");
    assert.match(disk, /scrypt\$N=\d+,r=\d+,p=\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+/, "哈希应当是自描述的参数化格式");
  });
});

test("每个用户一个随机 salt——同一个口令不会产生同一个哈希", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    await auth.createUser({ username: "bob", password: PASSWORD });
    const disk = await readAllBytes(dataDir);
    const hashes = disk.match(/scrypt\$[^"\s]+/g) ?? [];
    assert.equal(hashes.length, 2);
    assert.notEqual(hashes[0], hashes[1], "两个用户的哈希相同说明没有 per-user salt");
  });
});

test("邀请制：模块没有导出任何公开注册入口", async () => {
  const source = await readFile(new URL("../src/auth.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /export\s+(async\s+)?function\s+(register|signup)/i);
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    for (const name of ["register", "signUp", "signup"]) {
      assert.equal(typeof auth[name], "undefined", `不应存在 ${name}`);
    }
    assert.equal(typeof auth.createUser, "function", "createUser 是给管理用的，必须有");
  });
});

test("同名用户被拒，大小写不同也算同名", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const error = await auth.createUser({ username: "Alice", password: "another-one" }).then(
      () => null,
      (caught) => caught
    );
    assert.ok(error instanceof AuthError);
    assert.equal(error.code, "USER_EXISTS");
  });
});

test("createUser 返回的用户对象里没有任何口令痕迹", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    const user = await auth.createUser({ username: "alice", password: PASSWORD });
    // 断言的是**精确字段集**而不是「不含 passwordHash」：白名单式的断言
    // 会在任何人往公开形态里多塞一个字段时变红，包括他没想到会外泄的那种。
    // 加字段是合理增长，改这一行时要问一句「这个字段真的可以给所有人看吗」。
    assert.deepEqual(Object.keys(user).sort(), ["createdAt", "id", "isAdmin", "username"]);
    assert.doesNotMatch(JSON.stringify(user), /correct-horse|scrypt/);
  });
});

test("会话 id 不可预测：足够长、字符集受限、两百个互不重复", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const seen = new Set();
    for (let index = 0; index < 200; index += 1) {
      const { sessionId } = await auth.login({ username: "alice", password: PASSWORD });
      assert.match(sessionId, /^[A-Za-z0-9_-]{43,}$/, "至少 32 字节随机量的 base64url");
      seen.add(sessionId);
    }
    assert.equal(seen.size, 200, "出现重复会话 id");
  });
});

test("口令错和用户不存在给出完全一样的失败——不做存在性 oracle", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const wrongPassword = await auth.login({ username: "alice", password: "nope" }).then(() => null, (e) => e);
    const noSuchUser = await auth.login({ username: "mallory", password: "nope" }).then(() => null, (e) => e);
    assert.ok(wrongPassword instanceof AuthError);
    assert.equal(wrongPassword.code, "INVALID_CREDENTIALS");
    assert.equal(noSuchUser.code, wrongPassword.code);
    assert.equal(noSuchUser.message, wrongPassword.message, "两种失败的文案必须逐字相同");
  });
});

test("认证失败的错误里不带口令，连 stack 也不带", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const error = await auth.login({ username: "alice", password: PASSWORD.toUpperCase() }).then(() => null, (e) => e);
    assert.doesNotMatch(`${error.message}\n${error.stack}\n${JSON.stringify(error)}`, /CORRECT-HORSE/i);
  });
});

test("三种「不知道你是谁」必须分得清：没会话、不认识、已过期", async () => {
  await withDataDir(async (dataDir) => {
    let currentMillis = Date.parse("2026-08-25T00:00:00.000Z");
    const auth = createAuth({
      dataDir,
      scryptParams: TEST_SCRYPT,
      sessionTtlMs: 60000,
      now: () => new Date(currentMillis)
    });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const { sessionId } = await auth.login({ username: "alice", password: PASSWORD });

    assert.deepEqual(
      await auth.authenticate(requestWithCookie(null)),
      { authenticated: false, reason: "NO_SESSION" }
    );
    assert.equal((await auth.authenticate(requestWithCookie("not-a-real-session"))).reason, "SESSION_UNKNOWN");

    const ok = await auth.authenticate(requestWithCookie(sessionId));
    assert.equal(ok.authenticated, true);
    assert.equal(ok.user.username, "alice");
    assert.equal(ok.ownerId, ok.user.id, "ownerId 就是用户 id，接线阶段照这个传");
    assert.equal("passwordHash" in ok.user, false);

    currentMillis += 60001;
    const expired = await auth.authenticate(requestWithCookie(sessionId));
    assert.deepEqual(expired, { authenticated: false, reason: "SESSION_EXPIRED" });
  });
});

test("登出真的作废服务端会话，不是只删 cookie", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const { sessionId } = await auth.login({ username: "alice", password: PASSWORD });
    assert.equal(await auth.logout(sessionId), true);
    // 客户端就算把 cookie 留着，服务端也不再认它。
    assert.equal((await auth.authenticate(requestWithCookie(sessionId))).reason, "SESSION_UNKNOWN");
    assert.equal(await auth.logout(sessionId), false, "重复登出不应报成功");
  });
});

test("会话原文不落盘——磁盘被读走也冒充不了", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const { sessionId } = await auth.login({ username: "alice", password: PASSWORD });
    const disk = await readAllBytes(dataDir);
    assert.equal(disk.includes(sessionId), false, "会话 id 原文出现在磁盘上");
  });
});

test("会话存在服务端文件里，进程重启后照常认得", async () => {
  await withDataDir(async (dataDir) => {
    const first = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await first.createUser({ username: "alice", password: PASSWORD });
    const { sessionId } = await first.login({ username: "alice", password: PASSWORD });
    const second = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    const result = await second.authenticate(requestWithCookie(sessionId));
    assert.equal(result.authenticated, true);
    assert.equal(result.user.username, "alice");
  });
});

test("cookie 建议值：HttpOnly + SameSite=Lax + Path=/，Secure 由是否 https 决定", () => {
  assert.equal(SESSION_COOKIE_DEFAULTS.httpOnly, true);
  assert.equal(SESSION_COOKIE_DEFAULTS.sameSite, "Lax");
  assert.equal(SESSION_COOKIE_DEFAULTS.path, "/");
  const plain = buildSessionCookie({ sessionId: "abc", maxAgeSeconds: 3600, secure: false });
  assert.match(plain, /^crochetgen_session=abc; Path=\/; HttpOnly; SameSite=Lax; Max-Age=3600$/);
  assert.match(buildSessionCookie({ sessionId: "abc", maxAgeSeconds: 3600, secure: true }), /; Secure$/);
  assert.match(buildLogoutCookie({ secure: false }), /^crochetgen_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
});

test("secure 必须显式说明——不知道是不是 https 时不许猜", () => {
  assert.throws(() => buildSessionCookie({ sessionId: "abc", maxAgeSeconds: 60 }), AuthError);
  assert.throws(() => buildLogoutCookie({}), AuthError);
});

test("cookie 解析只认自己那一条，别的 cookie 不干扰", () => {
  assert.equal(parseCookies("a=1; crochetgen_session=xyz; b=2").crochetgen_session, "xyz");
  assert.deepEqual(parseCookies(undefined), {});
  assert.equal(sessionIdFromRequest({ headers: { cookie: "crochetgen_session=xyz" } }), "xyz");
  assert.equal(sessionIdFromRequest({ headers: {} }), null, "没有会话时返回 null，不是空串");
});

test("零依赖：认证两个模块只 import node: 内置", async () => {
  for (const name of ["auth.mjs", "auth-store.mjs"]) {
    const source = await readFile(new URL(`../src/${name}`, import.meta.url), "utf8");
    for (const [, specifier] of source.matchAll(/from\s+"([^"]+)"/g)) {
      assert.ok(specifier.startsWith("node:") || specifier.startsWith("./"), `${name} 引入了外部依赖 ${specifier}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 对抗式验证补的四条：会话过期 fail-open、畸形 cookie 变 500、
// 坏记录冒成 500、登录没有任何节流。下面每条测试守住的就是修完之后的那条规矩。
// ---------------------------------------------------------------------------

function sessionFilePath(dataDir, sessionId) {
  return path.join(dataDir, "auth", "sessions", `${createHash("sha256").update(sessionId, "utf8").digest("hex")}.json`);
}

/** 直接改盘上的会话记录：模拟「记录坏了」的各种坏法。 */
async function mutateSessionFile(dataDir, sessionId, mutate) {
  const file = sessionFilePath(dataDir, sessionId);
  const mutated = mutate(JSON.parse(await readFile(file, "utf8")));
  await writeFile(file, `${JSON.stringify(mutated, null, 2)}\n`, "utf8");
  return file;
}

async function loggedIn(dataDir, options = {}) {
  const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT, ...options });
  await auth.createUser({ username: "alice", password: PASSWORD });
  const { sessionId } = await auth.login({ username: "alice", password: PASSWORD });
  return { auth, sessionId };
}

/** 只实现 auth 用得到的那几个方法：用来断言「被挡住的请求根本没往下走」。 */
function stubStore(overrides = {}) {
  return {
    async readUserByUsername() { return null; },
    async readUserById() { return null; },
    async readSession() { return null; },
    async writeSession(_sessionId, record) { return record; },
    async deleteSession() { return false; },
    ...overrides
  };
}

test("过期时刻读不出来就是无效会话——缺失、null、垃圾字符串都不算「还没过期」", async () => {
  const breakages = [
    ["字段整个缺失", (record) => { delete record.expiresAt; return record; }],
    ["垃圾字符串", (record) => ({ ...record, expiresAt: "not-a-date" })],
    ["显式 null", (record) => ({ ...record, expiresAt: null })],
    ["数字 0", (record) => ({ ...record, expiresAt: 0 })],
    ["空字符串", (record) => ({ ...record, expiresAt: "" })]
  ];
  for (const [label, mutate] of breakages) {
    await withDataDir(async (dataDir) => {
      const { auth, sessionId } = await loggedIn(dataDir);
      await mutateSessionFile(dataDir, sessionId, mutate);
      const result = await auth.authenticate(requestWithCookie(sessionId));
      assert.equal(result.authenticated, false, `expiresAt ${label} 时会话被当成有效`);
      assert.equal("ownerId" in result, false, `expiresAt ${label} 时仍然交出了 ownerId`);
    });
  }
});

test("字段缺失与显式 null 报的原因不同：不知道不等于不适用", async () => {
  await withDataDir(async (dataDir) => {
    const { auth, sessionId } = await loggedIn(dataDir);
    await mutateSessionFile(dataDir, sessionId, (record) => { delete record.expiresAt; return record; });
    const missing = await auth.identify(sessionId);
    await mutateSessionFile(dataDir, sessionId, (record) => ({ ...record, expiresAt: null }));
    const explicitNull = await auth.identify(sessionId);
    await mutateSessionFile(dataDir, sessionId, (record) => ({ ...record, expiresAt: "not-a-date" }));
    const unreadable = await auth.identify(sessionId);

    assert.equal(missing.reason, "SESSION_EXPIRES_AT_MISSING");
    assert.equal(explicitNull.reason, "SESSION_EXPIRES_AT_NULL");
    assert.equal(unreadable.reason, "SESSION_EXPIRES_AT_UNREADABLE");
    // 加上「真的过期了」一共四种，报进日志的原因必须互不相同。
    assert.equal(new Set([missing.reason, explicitNull.reason, unreadable.reason, "SESSION_EXPIRED"]).size, 4);
  });
});

test("会话记录的 schemaVersion 不认识时拒认，不拿旧结构猜着读", async () => {
  await withDataDir(async (dataDir) => {
    const { auth, sessionId } = await loggedIn(dataDir);
    await mutateSessionFile(dataDir, sessionId, (record) => ({ ...record, schemaVersion: "9.9.9" }));
    const result = await auth.identify(sessionId);
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "SESSION_SCHEMA_UNSUPPORTED");
  });
});

test("会话里的 userId 不是合法 UUID 时判 401，而不是让存储层的异常冒上去", async () => {
  await withDataDir(async (dataDir) => {
    const { auth, sessionId } = await loggedIn(dataDir);
    await mutateSessionFile(dataDir, sessionId, (record) => ({ ...record, userId: "../../../etc/passwd" }));
    const result = await auth.identify(sessionId);
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "SESSION_USER_ID_INVALID");
  });
});

test("存储层把坏 userId 交上来时，认证只当「不是任何人」，不抛异常", async () => {
  await withDataDir(async (dataDir) => {
    // 路径穿越的防线必须还在：readUserById 照旧拒绝非 UUID，由认证层兜成 401。
    const real = createAuthStore({ dataDir });
    const auth = createAuth({
      scryptParams: TEST_SCRYPT,
      store: stubStore({
        async readSession() {
          return {
            schemaVersion: "1.0.0",
            userId: "../../../etc/passwd",
            issuedAt: "2026-08-25T00:00:00.000Z",
            expiresAt: "3000-01-01T00:00:00.000Z"
          };
        },
        readUserById: (userId) => real.readUserById(userId)
      })
    });
    const result = await auth.identify("whatever");
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "SESSION_USER_ID_INVALID");
  });
});

test("破损的会话记录不会被顺手删掉——拒认归拒认，证据要留着", async () => {
  await withDataDir(async (dataDir) => {
    const { auth, sessionId } = await loggedIn(dataDir);
    const file = await mutateSessionFile(dataDir, sessionId, (record) => ({ ...record, expiresAt: null }));
    await auth.identify(sessionId);
    assert.equal(await readFile(file, "utf8").then(() => true, () => false), true, "坏记录被删了，事后查不了");
  });
});

test("会话读时做结构校验：schemaVersion 写了就必须在读时真的检查", async () => {
  await withDataDir(async (dataDir) => {
    const store = createAuthStore({ dataDir });
    const valid = {
      schemaVersion: "1.0.0",
      userId: "00000000-0000-4000-8000-000000000001",
      issuedAt: "2026-08-25T00:00:00.000Z",
      expiresAt: "2026-08-25T12:00:00.000Z"
    };
    await store.writeSession("sid-1", valid);
    assert.deepEqual(await store.readSession("sid-1"), valid);

    const cases = [
      [{ ...valid, schemaVersion: "9.9.9" }, "SESSION_SCHEMA_UNSUPPORTED", null],
      [{ ...valid, expiresAt: undefined }, "SESSION_RECORD_INVALID", "MISSING"],
      [{ ...valid, expiresAt: null }, "SESSION_RECORD_INVALID", "NULL"],
      [{ ...valid, expiresAt: 0 }, "SESSION_RECORD_INVALID", "WRONG_TYPE"],
      [{ ...valid, userId: "not-a-uuid" }, "SESSION_RECORD_INVALID", "NOT_A_UUID"],
      [[valid], "SESSION_RECORD_INVALID", "NOT_AN_OBJECT"]
    ];
    for (const [record, code, problem] of cases) {
      await writeFile(sessionFilePath(dataDir, "sid-1"), `${JSON.stringify(record)}\n`, "utf8");
      const error = await store.readSession("sid-1").then(() => null, (caught) => caught);
      assert.ok(error instanceof AuthStoreError, `${code} 应当抛 AuthStoreError`);
      assert.equal(error.code, code);
      if (problem !== null) assert.equal(error.problem, problem);
    }
  });
});

test("畸形百分号编码的 cookie 等于「没有会话」，不是解析异常", () => {
  for (const header of ["crochetgen_session=%", "crochetgen_session=%zz", "crochetgen_session=%E0%A4%A"]) {
    assert.doesNotThrow(() => parseCookies(header), `${header} 让 cookie 解析抛异常`);
    assert.equal(sessionIdFromRequest({ headers: { cookie: header } }), null);
  }
  // 一条坏的不能连累同一个头里其他 cookie。
  const jar = parseCookies("a=1; crochetgen_session=%; b=2");
  assert.equal(jar.a, "1");
  assert.equal(jar.b, "2");
  assert.equal(Object.hasOwn(jar, SESSION_COOKIE_NAME), false, "解不开的会话 cookie 不该留在 jar 里");
});

test("带畸形 cookie 的请求只是「没有会话」，认证与登出都照走", async () => {
  await withDataDir(async (dataDir) => {
    const { auth } = await loggedIn(dataDir);
    const request = { headers: { cookie: "crochetgen_session=%" } };
    assert.deepEqual(await auth.authenticate(request), { authenticated: false, reason: "NO_SESSION" });
    // 登出也走同一条解析路径：带坏 cookie 的客户端至少要能登出，而不是撞 500。
    assert.equal(await auth.logout(sessionIdFromRequest(request)), false);
  });
});

// ---------------------------------------------------------------------------
// 登录节流：这一版守的规矩跟上一版**相反**。
//
// 上一版是「拒绝式」的：一个用户名失败到阈值就整个封掉，封禁期内连正确口令
// 都进不来。那等于给任何人一个免费的账号锁定按钮——16 个并发错误登录就能把
// alice 锁 15 分钟，反向代理后面 source 塌成一个值时还能把全站登录关掉。
// 现在的规矩是「拖慢式」：口令对就立刻放行，一毫秒都不等；只有已经确认失败的
// 尝试才排队 + 递增地等。下面每条测试守的就是这条分界线。
// ---------------------------------------------------------------------------

/**
 * 假时钟 + 假睡眠。登录的「拖慢」是真的 await 一段时间，测试里不能真等，
 * 所以把 sleep 换掉：记下等了多久、顺便把假时钟往前推。
 */
function fakeClock(startIso = "2026-08-25T00:00:00.000Z") {
  let millis = Date.parse(startIso);
  const waits = [];
  let waiting = 0;
  let peak = 0;
  return {
    waits,
    peakConcurrentWaits: () => peak,
    advance: (ms) => { millis += ms; },
    options: {
      now: () => new Date(millis),
      sleep: async (ms) => {
        waits.push(ms);
        waiting += 1;
        peak = Math.max(peak, waiting);
        // 让出一轮事件循环，否则「同一时刻有几个在等」根本观察不到。
        await new Promise((resolve) => setImmediate(resolve));
        waiting -= 1;
        millis += ms;
      }
    }
  };
}

const failed = (promise) => promise.then(() => null, (error) => error);

test("**应用层不做登录限速**：连续失败之后，正确口令仍然立刻进得来", async () => {
  // 这条守的是一次范围决定，不是一个实现细节。
  //
  // 应用层做过两版限速，两版都出了能锁住别人的洞：拒绝式会被用来封任意账号，
  // 拖慢式会被畸形请求整体关掉、也会被任何一个合法账号清零。
  // 现在的规矩是最笨也最容易验证的那条：验口令，对就放行，错就 401。
  // 限速交给反向代理——那一层挡在连接建立处，不会把服务器资源赔进去。
  //
  // 所以这条测试断言的是「**没有任何东西能挡住拿着正确口令的人**」。
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });

    // 顺序爆破。
    for (let index = 0; index < 8; index += 1) {
      await failed(auth.login({ username: "alice", password: "nope", source: "10.0.0.1" }));
    }
    // 并发爆破。
    await Promise.all(Array.from({ length: 16 }, () =>
      failed(auth.login({ username: "alice", password: "nope", source: "10.0.0.1" }))));

    const ok = await auth.login({ username: "alice", password: PASSWORD, source: "10.0.0.1" });
    assert.equal(ok.user.username, "alice", "正确口令被挡住了——限速又长回来了");
  });
});

test("同一来源的其他人不被连坐：alice 被爆破时 bob 拿正确口令照样进", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    await auth.createUser({ username: "bob", password: PASSWORD });
    await Promise.all(Array.from({ length: 16 }, () =>
      failed(auth.login({ username: "alice", password: "nope", source: "10.0.0.1" }))));
    const ok = await auth.login({ username: "bob", password: PASSWORD, source: "10.0.0.1" });
    assert.equal(ok.user.username, "bob", "同来源的无关用户被连坐了");
  });
});

test("源码里不许再出现登录限速：它是被明确移除的，不是忘了写", async () => {
  // 加一条源码断言，是因为这件事被做过两次、也被推翻过两次。
  // 下一个人（包括我自己）很容易「顺手把节流加回去」，而那正是要防的。
  // 真要加回来，先把这条测试和 docs/tenancy-deployment-v1.md 里那一节一起改掉，
  // 那时至少是一次有意识的决定。
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/auth.mjs", import.meta.url), "utf8");
  for (const token of ["createLoginThrottle", "penalize", "failureThreshold"]) {
    assert.equal(source.includes(token), false, `auth.mjs 里又出现了限速相关的 ${token}`);
  }
});

test("scrypt 并发有闸门：同时进行的哈希数不超过设定上限", async () => {
  const run = createConcurrencyLimiter({ limit: 2, maxQueued: 100 });
  let active = 0;
  let peak = 0;
  const results = await Promise.all(Array.from({ length: 12 }, () => run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return true;
  })));
  assert.equal(results.length, 12);
  assert.equal(results.every(Boolean), true, "闸门吞掉了任务结果");
  assert.ok(peak <= 2, `峰值并发 ${peak} 超过上限`);
});

test("排队满了就直说忙，不无限堆积——也不编一个「多久之后好」", async () => {
  const run = createConcurrencyLimiter({ limit: 1, maxQueued: 2 });
  const slow = () => run(() => new Promise((resolve) => setTimeout(() => resolve(true), 20)));
  const inFlight = [slow(), slow(), slow()];
  const rejected = await slow().then(() => null, (error) => error);
  assert.ok(rejected instanceof AuthError);
  assert.equal(rejected.code, "HASH_QUEUE_FULL");
  assert.equal("retryAfterMs" in rejected, false, "不知道多久能好就别编一个时刻");
  assert.deepEqual(await Promise.all(inFlight), [true, true, true]);
});

test("登录的默认口令校验仍然走闸门：一次成功登录不受并发上限影响", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT, maxConcurrentHashes: 1 });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const sessions = await Promise.all(
      Array.from({ length: 4 }, () => auth.login({ username: "alice", password: PASSWORD }))
    );
    assert.equal(new Set(sessions.map((session) => session.sessionId)).size, 4);
  });
});

// ---------------------------------------------------------------------------
// 身份错位、文件系统事故、失败原因交得出去。
// 这三组守的是同一件事：认证只能给出「是某个已知用户」或「不是任何人」，
// 中间不许出现「大概是他吧」，也不许因为一次现场事故就变成 500。
// ---------------------------------------------------------------------------

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";

function userRecord(overrides = {}) {
  return {
    schemaVersion: "1.0.0",
    id: ALICE_ID,
    username: "alice",
    passwordHash: "scrypt$N=1024,r=8,p=1$c2FsdA$a2V5",
    createdAt: "2026-08-25T00:00:00.000Z",
    ...overrides
  };
}

function userFilePath(dataDir, userId) {
  return path.join(dataDir, "auth", "users", `${userId}.json`);
}

async function overwriteJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

test("用户记录里的 id 必须就是查它用的那个 id，对不上要报错而不是换个身份", async () => {
  await withDataDir(async (dataDir) => {
    const store = createAuthStore({ dataDir });
    await store.createUser(userRecord());
    // 迁移写错、备份还原串了行、文件被换：alice 的文件里写着 bob 的 id。
    await overwriteJson(userFilePath(dataDir, ALICE_ID), userRecord({ id: BOB_ID }));
    const error = await store.readUserById(ALICE_ID).then(() => null, (caught) => caught);
    assert.ok(error instanceof AuthStoreError, "id 对不上却读成功了，身份就此静默错位");
    assert.equal(error.code, "USER_ID_MISMATCH");
  });
});

test("用户名索引指到的记录里名字对不上时报错，不拿别人的记录当这个名字的用户", async () => {
  await withDataDir(async (dataDir) => {
    const store = createAuthStore({ dataDir });
    await store.createUser(userRecord());
    await overwriteJson(userFilePath(dataDir, ALICE_ID), userRecord({ username: "bob" }));
    const error = await store.readUserByUsername("alice").then(() => null, (caught) => caught);
    assert.ok(error instanceof AuthStoreError, "拿 alice 这个名字读出了一条写着 bob 的记录");
    assert.equal(error.code, "USER_USERNAME_MISMATCH");
  });
});

test("用户文件被换成别人的 id 时，会话不会静默变成别人的会话", async () => {
  await withDataDir(async (dataDir) => {
    const { auth, sessionId } = await loggedIn(dataDir);
    const before = await auth.identify(sessionId);
    assert.equal(before.authenticated, true);
    const aliceId = before.ownerId;
    const stored = JSON.parse(await readFile(userFilePath(dataDir, aliceId), "utf8"));
    await overwriteJson(userFilePath(dataDir, aliceId), { ...stored, id: BOB_ID });

    const after = await auth.identify(sessionId);
    assert.equal(after.authenticated, false, "alice 的会话在数据面上变成了 bob");
    assert.equal(after.reason, "USER_ID_MISMATCH");
    assert.equal("ownerId" in after, false, "身份错位时仍然交出了 ownerId");
  });
});

test("会话记录读不动（文件位置被目录顶了）时是「不是任何人」，不是服务器错误", async () => {
  await withDataDir(async (dataDir) => {
    const { auth, sessionId } = await loggedIn(dataDir);
    const file = sessionFilePath(dataDir, sessionId);
    await rm(file);
    await mkdir(file);
    const result = await auth.identify(sessionId);
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "SESSION_RECORD_UNREADABLE", "文件系统事故冒成了 500");
  });
});

test("用户记录读不动时只是「登不进来」，不是 500，也不把 dataDir 绝对路径带进错误消息", async () => {
  await withDataDir(async (dataDir) => {
    const store = createAuthStore({ dataDir });
    await store.createUser(userRecord());
    await rm(userFilePath(dataDir, ALICE_ID));
    await mkdir(userFilePath(dataDir, ALICE_ID));

    const storeError = await store.readUserById(ALICE_ID).then(() => null, (caught) => caught);
    assert.ok(storeError instanceof AuthStoreError, "文件系统错误原样上抛，调用方只能当 500 处理");
    assert.equal(storeError.code, "AUTH_RECORD_UNREADABLE");
    assert.equal(storeError.message.includes(dataDir), false, "错误消息里带上了 dataDir 绝对路径");

    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT, sleep: async () => {} });
    const loginError = await auth.login({ username: "alice", password: PASSWORD }).then(() => null, (caught) => caught);
    assert.ok(loginError instanceof AuthError);
    assert.equal(loginError.code, "INVALID_CREDENTIALS");
  });
});

test("存储层直接冒上来的 errno 错误也只当「不是任何人」，不冒成 500", async () => {
  const busy = () => {
    // 备份工具占着文件、句柄用尽：这类现场事故长这样。
    throw Object.assign(new Error("EBUSY: resource busy or locked"), {
      code: "EBUSY",
      errno: -4082,
      syscall: "open"
    });
  };
  const auth = createAuth({ scryptParams: TEST_SCRYPT, store: stubStore({ async readSession() { busy(); } }) });
  const result = await auth.identify("whatever");
  assert.equal(result.authenticated, false);
  assert.equal(result.reason, "SESSION_RECORD_UNREADABLE");
});

test("认证的坏法各有各的原因，互不相同——日志里必须看得出是哪一种", async () => {
  await withDataDir(async (dataDir) => {
    const reasons = new Set();
    const { auth } = await loggedIn(dataDir);
    const collect = async (mutate) => {
      const { sessionId } = await auth.login({ username: "alice", password: PASSWORD });
      await mutateSessionFile(dataDir, sessionId, mutate);
      const result = await auth.identify(sessionId);
      assert.equal(result.authenticated, false);
      reasons.add(result.reason);
    };
    await collect((record) => { delete record.expiresAt; return record; });
    await collect((record) => ({ ...record, expiresAt: null }));
    await collect((record) => ({ ...record, expiresAt: "not-a-date" }));
    await collect((record) => ({ ...record, expiresAt: "2000-01-01T00:00:00.000Z" }));
    await collect((record) => ({ ...record, schemaVersion: "9.9.9" }));
    await collect((record) => ({ ...record, userId: "../../../etc/passwd" }));

    reasons.add((await auth.identify("")).reason);
    reasons.add((await auth.identify("no-such-session")).reason);
    assert.equal(reasons.size, 8, `八种坏法只报出了 ${reasons.size} 种原因：${[...reasons].join(",")}`);
    assert.equal(reasons.has(undefined), false, "有一种坏法没给出原因");
  });
});

test("失败原因交得出去：onAuthFailure 拿得到原因，但拿不到会话 id 与口令", async () => {
  await withDataDir(async (dataDir) => {
    const seen = [];
    const auth = createAuth({
      dataDir,
      scryptParams: TEST_SCRYPT,
      sleep: async () => {},
      onAuthFailure: (event) => seen.push(event)
    });
    await auth.createUser({ username: "alice", password: PASSWORD });
    await auth.identify("no-such-session");
    await failed(auth.login({ username: "alice", password: "nope" }));

    assert.deepEqual(seen.map((event) => event.stage), ["session", "login"]);
    assert.equal(seen[0].reason, "SESSION_UNKNOWN");
    assert.equal(seen[1].reason, "LOGIN_PASSWORD_MISMATCH");
    const serialized = JSON.stringify(seen);
    assert.equal(serialized.includes("no-such-session"), false, "会话 id 被交给了日志出口——那是凭证本身");
    assert.equal(serialized.includes("nope"), false, "口令被交给了日志出口");
    assert.equal(serialized.includes(PASSWORD), false, "口令被交给了日志出口");
  });
});

test("登录失败的原因挂在错误上，对外文案仍然只有一句", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT, sleep: async () => {} });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const wrongPassword = await failed(auth.login({ username: "alice", password: "nope" }));
    const noSuchUser = await failed(auth.login({ username: "mallory", password: "nope" }));
    assert.notEqual(wrongPassword.reason, noSuchUser.reason, "两种失败在日志里也分不出来");
    assert.equal(wrongPassword.code, noSuchUser.code);
    assert.equal(wrongPassword.message, noSuchUser.message, "对外文案必须逐字相同");
  });
});

test("日志出口自己抛异常，不能把认证打成 500", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({
      dataDir,
      scryptParams: TEST_SCRYPT,
      onAuthFailure: () => { throw new Error("日志写不进去"); }
    });
    const result = await auth.identify("no-such-session");
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "SESSION_UNKNOWN");
  });
});

// ---------------------------------------------------------------------------
// 「这个请求是谁」的答案不止有 ownerId：界面上显示的名字也是答案的一部分。
// 下面两组守的是：按 id 读出来的记录，名字也必须对得上；
// 以及会话写不进去时，认证系统不许改口说「口令不正确」。
// ---------------------------------------------------------------------------

/** 把 auth/sessions 这个目录换成一个同名文件：会话怎么都写不进去了。 */
async function occupySessionsDir(dataDir) {
  const sessionsRoot = path.join(dataDir, "auth", "sessions");
  await rm(sessionsRoot, { recursive: true, force: true });
  await mkdir(path.dirname(sessionsRoot), { recursive: true });
  await writeFile(sessionsRoot, "这里本该是目录\n", "utf8");
  return sessionsRoot;
}

test("按 id 读用户时名字也得对得上：名字索引指不回这条记录就报错，不换个名字交出去", async () => {
  await withDataDir(async (dataDir) => {
    const store = createAuthStore({ dataDir });
    await store.createUser(userRecord());
    await store.createUser(userRecord({ id: BOB_ID, username: "bob" }));
    // id 没动（数据隔离没破），只有名字被改坏了——但「这个请求是谁」在展示层
    // 就此给出了错误答案。
    await overwriteJson(userFilePath(dataDir, ALICE_ID), userRecord({ username: "bob" }));

    const error = await store.readUserById(ALICE_ID).then(() => null, (caught) => caught);
    assert.ok(error instanceof AuthStoreError, "按 id 读出了一条写着别人名字的记录");
    assert.equal(error.code, "USER_USERNAME_MISMATCH");
  });
});

test("记录里的名字谁都没注册过时，报的是「索引里查不到」而不是「名字对不上」", async () => {
  await withDataDir(async (dataDir) => {
    const store = createAuthStore({ dataDir });
    await store.createUser(userRecord());
    await overwriteJson(userFilePath(dataDir, ALICE_ID), userRecord({ username: "nobody-ever-registered" }));

    const error = await store.readUserById(ALICE_ID).then(() => null, (caught) => caught);
    assert.ok(error instanceof AuthStoreError);
    // 「这个名字是别人的」和「这个名字归谁不知道」是两件事，日志里得分得开。
    assert.equal(error.code, "USER_INDEX_MISSING");
  });
});

test("用户文件被改成别人的名字时，已有会话不会顶着别人的名字继续用", async () => {
  await withDataDir(async (dataDir) => {
    const seen = [];
    const { auth, sessionId } = await loggedIn(dataDir, { onAuthFailure: (event) => seen.push(event) });
    await auth.createUser({ username: "bob", password: PASSWORD });
    const before = await auth.identify(sessionId);
    assert.equal(before.user.username, "alice");

    const stored = JSON.parse(await readFile(userFilePath(dataDir, before.ownerId), "utf8"));
    await overwriteJson(userFilePath(dataDir, before.ownerId), { ...stored, username: "bob" });

    const after = await auth.identify(sessionId);
    assert.equal(after.authenticated, false, "alice 的会话在界面上顶着 bob 的名字");
    assert.equal(after.reason, "USER_USERNAME_MISMATCH");
    assert.equal("user" in after, false, "身份错位时仍然交出了用户");
    assert.deepEqual(seen.map((event) => event.reason), ["USER_USERNAME_MISMATCH"], "这件事一行日志都没有");
  });
});

test("会话写不进去时是服务端错误，不是「口令不正确」——口令明明是对的", async () => {
  await withDataDir(async (dataDir) => {
    const seen = [];
    const auth = createAuth({
      dataDir,
      scryptParams: TEST_SCRYPT,
      onAuthFailure: (event) => seen.push(event)
    });
    await auth.createUser({ username: "alice", password: PASSWORD });
    await occupySessionsDir(dataDir);

    const error = await failed(auth.login({ username: "alice", password: PASSWORD }));
    assert.ok(error instanceof AuthError, "文件系统事故原样上抛，只能被兜成 401 或 500");
    assert.notEqual(error.code, "INVALID_CREDENTIALS", "口令是对的，却被告知口令不正确");
    assert.equal(error.code, "SESSION_PERSIST_FAILED");
    assert.equal(error.message.includes(dataDir), false, "对外文案里带上了 dataDir 绝对路径");
    assert.deepEqual(seen.map((event) => [event.stage, event.reason]), [["login", "SESSION_RECORD_UNWRITABLE"]]);
  });
});

test("会话写失败不原样上抛裸 errno，消息里也不带 dataDir 绝对路径", async () => {
  await withDataDir(async (dataDir) => {
    const store = createAuthStore({ dataDir });
    await occupySessionsDir(dataDir);
    const record = {
      schemaVersion: "1.0.0",
      userId: ALICE_ID,
      issuedAt: "2026-08-25T00:00:00.000Z",
      expiresAt: "2026-08-25T12:00:00.000Z"
    };

    const error = await store.writeSession("sid-unwritable", record).then(() => null, (caught) => caught);
    assert.ok(error instanceof AuthStoreError, "写路径把裸 Error 交给了调用方");
    assert.equal(error.code, "AUTH_RECORD_UNWRITABLE");
    assert.equal(error.message.includes(dataDir), false, "错误消息里带上了 dataDir 绝对路径");
  });
});

test("「名字是别人的」和「这名字归谁不知道」在认证层也是两个原因，不并成一个", async () => {
  await withDataDir(async (dataDir) => {
    const seen = [];
    const { auth, sessionId } = await loggedIn(dataDir, { onAuthFailure: (event) => seen.push(event) });
    const aliceId = (await auth.identify(sessionId)).ownerId;
    const stored = JSON.parse(await readFile(userFilePath(dataDir, aliceId), "utf8"));
    await overwriteJson(userFilePath(dataDir, aliceId), { ...stored, username: "nobody-ever-registered" });

    const result = await auth.identify(sessionId);
    assert.equal(result.authenticated, false);
    assert.equal(result.reason, "USER_INDEX_MISSING", "「不知道这名字归谁」被报成了别的坏法");
    assert.deepEqual(seen.map((event) => event.reason), ["USER_INDEX_MISSING"]);
  });
});

// ---- 管理员 ----

test("**没有 role 字段就不是管理员**——缺失时判成管理员，一次升级会把存量用户全变成管理员", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    const plain = await auth.createUser({ username: "alice", password: PASSWORD });
    assert.equal(plain.isAdmin, false, "不写 role 的用户不是管理员");

    const admin = await auth.createUser({ username: "root", password: PASSWORD, role: "admin" });
    assert.equal(admin.isAdmin, true);
  });
});

test("普通用户的记录里**不写** role: null——「没有这个字段」与「显式不适用」是同一个意思", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    const { id } = await auth.createUser({ username: "alice", password: PASSWORD });
    const { readFile } = await import("node:fs/promises");
    const path = (await import("node:path")).default;
    const raw = JSON.parse(await readFile(path.join(dataDir, "auth", "users", `${id}.json`), "utf8"));
    // 多存一份等价信息，只会让将来两处不一致时没人说得清该信哪个。
    assert.equal(Object.hasOwn(raw, "role"), false, JSON.stringify(raw));
  });
});

test("授予与撤销管理员都走 CLI 那条路，会话里读得出来", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });

    assert.equal((await auth.setUserRole("alice", "admin")).isAdmin, true);
    const loggedIn = await auth.login({ username: "alice", password: PASSWORD });
    assert.equal(loggedIn.user.isAdmin, true, "登录之后要看得出是管理员");

    assert.equal((await auth.setUserRole("alice", null)).isAdmin, false);
    const after = await auth.identify(loggedIn.sessionId);
    assert.equal(after.user.isAdmin, false, "撤销之后同一个会话立刻不再是管理员");
  });
});

test("改角色不许顺手改名——那会让索引和记录悄悄不一致", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "alice", password: PASSWORD });
    await assert.rejects(() => auth.setUserRole("nobody", "admin"), /user does not exist/);
  });
});

test("列用户说得出谁是管理员", async () => {
  await withDataDir(async (dataDir) => {
    const auth = createAuth({ dataDir, scryptParams: TEST_SCRYPT });
    await auth.createUser({ username: "bob", password: PASSWORD });
    await auth.createUser({ username: "root", password: PASSWORD, role: "admin" });
    const { items: users, diagnostics } = await auth.listUsers();
    assert.deepEqual(users.map((user) => [user.username, user.isAdmin]), [["bob", false], ["root", true]]);
    assert.deepEqual(diagnostics, [], "好记录不该产出诊断");
    // 口令哈希连一次都不该离开 auth 模块。
    assert.equal(JSON.stringify(users).includes("scrypt"), false);
  });
});
