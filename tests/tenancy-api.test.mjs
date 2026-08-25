// 租户隔离在 HTTP 层的验收测试。
//
// 这里守的是八条门槛里能用代码守住的那几条：结构上不可能忘记过滤、
// 跨 owner 一律 404（不是 403）、老数据两种模式行为不同、未登录 401、
// 成本上限、凭证不外泄、以及最要紧的「不设租户环境变量时行为完全一致」。
//
// 体例照仓库既有的 *-api.test.mjs：每个文件自带 listen/close，不抽公共模块。

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { createAuth } from "../src/auth.mjs";
import { loadQuotaConfig } from "../src/usage-quota.mjs";
import { createFakeCreativeProvider } from "../src/creative-provider.mjs";
import { createCreativeProjectStore } from "../src/creative-project-store.mjs";

const MULTI_ENV = { CROCHETGEN_TENANCY: "multi" };
// 最小的合法 PNG：确认部件计划要求先选定一张概念图，这里只需要它是张图。
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);
const PASSWORD = "correct-horse-battery-staple";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** 不强制 JSON 的取回：401 与登录页都要能测，call() 那种断言会先炸在 content-type 上。 */
async function raw(url, options = {}) {
  const response = await fetch(url, { ...options, cache: "no-store", redirect: "manual" });
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    setCookie: response.headers.get("set-cookie"),
    location: response.headers.get("location"),
    retryAfter: response.headers.get("retry-after"),
    text: await response.text()
  };
}

async function json(url, options = {}) {
  const result = await raw(url, options);
  return { ...result, body: result.text ? JSON.parse(result.text) : null };
}

/** 够用的 cookie jar：只取第一段 name=value，不引三方库（零依赖）。 */
const jar = (setCookie) => ({ cookie: String(setCookie).split(";")[0] });

async function seedUser(dataDir, username) {
  return createAuth({ dataDir }).createUser({ username, password: PASSWORD });
}

async function login(baseUrl, username) {
  const result = await raw(`${baseUrl}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD })
  });
  assert.equal(result.status, 200, result.text);
  return { headers: jar(result.setCookie), setCookie: result.setCookie };
}

async function createProject(baseUrl, headers, name) {
  const created = await json(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ name, initialIdea: "一只坐着的小熊。" })
  });
  assert.equal(created.status, 201, created.text);
  return created.body;
}

/** 候选线材只在设计确认之后才算得出来，所以这一段必须先把设计走到确认态。 */
const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  parts: [{
    id: "body",
    name: "身体",
    quantity: 1,
    targetDimensionsMm: { x: 50, y: 50, z: 50 },
    mainAxis: "z",
    startSide: "positive",
    paletteId: "orange",
    construction: "crochet"
  }],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

async function confirmDesign(baseUrl, headers, projectId) {
  const base = `${baseUrl}/api/creative-projects/${projectId}`;
  const draft = await json(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  });
  assert.equal(draft.status, 201, draft.text);
  const confirmed = await json(`${base}/design-revisions/${draft.body.revision}/confirm`, {
    method: "POST",
    headers
  });
  assert.equal(confirmed.status, 200, confirmed.text);
}

const PROFILE_INPUT = {
  name: "白棉线 3.0",
  testerName: "Kevin",
  yarnBrand: "Example",
  yarnName: "milk cotton",
  yarnWeight: "fine",
  fiber: "100% 棉",
  yarnSpecification: "50 g / 170 m",
  yarnLot: null,
  hookBrand: "Tulip",
  hookSizeMm: 3,
  stitchesPer10cm: 24,
  roundsPer10cm: 28,
  stuffingLevel: "standard"
};

/** 直接往盘上放一份失败态的生成任务：不用真跑生成器，也不会触发补齐 provenance 的读盘。 */
async function seedJob(dataDir, id, ownerId, { status = "failed", provenance } = {}) {
  await mkdir(path.join(dataDir, "jobs", id), { recursive: true });
  await writeFile(
    path.join(dataDir, "jobs", id, "job.json"),
    `${JSON.stringify({
      id,
      status,
      fileName: "secret-model.stl",
      parameters: { targetLongestMm: 50 },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      error: "x",
      modelSummary: null,
      trialProfile: null,
      provenance: provenance === undefined
        ? { inputSha256: "a".repeat(64), generatorVersion: "0.1.0", patternSchemaVersion: null }
        : provenance,
      physicalStatus: "not-ready",
      ...(ownerId === null ? {} : { ownerId })
    }, null, 2)}\n`,
    "utf8"
  );
}

async function multiTenantServer(options = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-tenancy-"));
  const server = createCrochetGenServer({ dataDir, generationEnv: MULTI_ENV, ...options });
  return { dataDir, server, baseUrl: await listen(server) };
}

test("门槛 4：未登录访问任何 /api/* 都得 401，而且必须是 JSON 不是登录页", async () => {
  const { server, baseUrl } = await multiTenantServer();
  try {
    const paths = [
      "/api/jobs",
      "/api/trial-profiles",
      "/api/projects",
      "/api/creative-projects",
      "/api/trial-report",
      "/api/creative-projects/11111111-1111-4111-8111-111111111111/package.zip",
      "/api/creative-projects/11111111-1111-4111-8111-111111111111/part-tasks"
    ];
    for (const pathname of paths) {
      const result = await raw(`${baseUrl}${pathname}`);
      assert.equal(result.status, 401, `${pathname} → ${result.status}`);
      // 回 HTML 登录页会让所有按 JSON 解析的调用方报一个跟认证毫无关系的错。
      assert.match(result.contentType, /^application\/json/, pathname);
      assert.equal(JSON.parse(result.text).code, "UNAUTHENTICATED");
    }
    // 401 不区分「没带会话」和「会话不认识」：那点差别只对攻击者有用。
    const unknownSession = await raw(`${baseUrl}/api/jobs`, {
      headers: { cookie: "crochetgen_session=deadbeef" }
    });
    assert.equal(unknownSession.status, 401);
    assert.equal(JSON.parse(unknownSession.text).message, JSON.parse((await raw(`${baseUrl}/api/jobs`)).text).message);

    // 页面请求跳登录页，不是 401——浏览器地址栏里看到一段 JSON 帮不了任何人。
    const page = await raw(`${baseUrl}/`);
    assert.equal(page.status, 302);
    assert.equal(page.location, "/login");
  } finally {
    await close(server);
  }
});

test("门槛 4：会话 cookie 是 HttpOnly + SameSite + Path，会话 id 不可预测且不重复", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    const { setCookie } = await login(baseUrl, "alice");
    assert.match(setCookie, /^crochetgen_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
    // 明文 http 的 127.0.0.1 上不能带 Secure，否则 cookie 会被浏览器静默丢掉。
    assert.doesNotMatch(setCookie, /Secure/);

    const seen = new Set();
    for (let index = 0; index < 12; index += 1) {
      const value = (await login(baseUrl, "alice")).setCookie.split(";")[0].split("=")[1];
      // 32 字节 base64url = 43 字符；短于这个就谈不上不可预测。
      assert.ok(value.length >= 43, `会话 id 太短：${value.length}`);
      assert.match(value, /^[A-Za-z0-9_-]+$/);
      seen.add(value);
    }
    assert.equal(seen.size, 12, "会话 id 不能重复");
  } finally {
    await close(server);
  }
});

test("门槛 4/6：口令不落明文，登录失败不区分「用户不存在」和「口令错」", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    await login(baseUrl, "alice");

    const files = [];
    const walk = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(full);
        else files.push(full);
      }
    };
    await walk(path.join(dataDir, "auth"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const text = await readFile(file, "utf8");
      assert.doesNotMatch(text, /correct-horse/, `${file} 里出现了明文口令`);
    }
    const user = JSON.parse(await readFile(
      files.find((file) => file.includes(`auth${path.sep}users`)),
      "utf8"
    ));
    assert.match(user.passwordHash, /^scrypt\$N=\d+,r=\d+,p=\d+\$/);

    const wrongPassword = await raw(`${baseUrl}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "not-the-password" })
    });
    const noSuchUser = await raw(`${baseUrl}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "mallory", password: "not-the-password" })
    });
    assert.equal(wrongPassword.status, 401);
    assert.equal(noSuchUser.status, 401);
    // 两条响应必须完全一样，否则登录页就是一个「这个人在不在」的查询接口。
    assert.equal(
      wrongPassword.text.replace(/"requestId":"[^"]+"/, ""),
      noSuchUser.text.replace(/"requestId":"[^"]+"/, "")
    );
  } finally {
    await close(server);
  }
});

test("门槛 4：登出之后原来的会话立刻作废（服务端真的删了，不只是发一个过期 cookie）", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    const alice = await login(baseUrl, "alice");
    assert.equal((await raw(`${baseUrl}/api/jobs`, { headers: alice.headers })).status, 200);

    const loggedOut = await raw(`${baseUrl}/api/session`, { method: "DELETE", headers: alice.headers });
    assert.equal(loggedOut.status, 204);
    assert.match(String(loggedOut.setCookie), /Max-Age=0/);
    // 手里还捏着那串 cookie，但它已经不作数了。
    assert.equal((await raw(`${baseUrl}/api/jobs`, { headers: alice.headers })).status, 401);
  } finally {
    await close(server);
  }
});

test("门槛 2：**跨 owner 一律 404 而不是 403**，且响应体与「这个 id 根本不存在」逐字一致", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    await seedUser(dataDir, "bob");
    const alice = await login(baseUrl, "alice");
    const bob = await login(baseUrl, "bob");

    const project = await createProject(baseUrl, alice.headers, "爱丽丝的小熊");
    const missingId = "99999999-9999-4999-8999-999999999999";

    const strip = (text) => text.replace(/"requestId":"[^"]+"/, '"requestId":"-"');
    for (const suffix of ["/design-revisions", "/part-tasks", "/overview", "/package.json", "/package.zip"]) {
      const crossOwner = await raw(`${baseUrl}/api/creative-projects/${project.id}${suffix}`, { headers: bob.headers });
      const notExist = await raw(`${baseUrl}/api/creative-projects/${missingId}${suffix}`, { headers: bob.headers });
      assert.equal(crossOwner.status, 404, `${suffix} 应当是 404，403 会泄漏「这个 id 存在」`);
      assert.equal(notExist.status, 404, suffix);
      assert.equal(strip(crossOwner.text), strip(notExist.text), `${suffix} 的两种 404 必须无法区分`);
    }

    // 试钩档案：读、改都要 404，而且改也不能改动。
    const profile = await json(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json", ...alice.headers },
      body: JSON.stringify(PROFILE_INPUT)
    });
    assert.equal(profile.status, 201, profile.text);
    const hijack = await raw(`${baseUrl}/api/trial-profiles/${profile.body.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...bob.headers },
      body: JSON.stringify({ ...PROFILE_INPUT, name: "被改掉了" })
    });
    assert.equal(hijack.status, 404);
    const stillAlices = await json(`${baseUrl}/api/trial-profiles`, { headers: alice.headers });
    assert.equal(stillAlices.body.items[0].name, "白棉线 3.0");

    // 生成任务：八个任务路由共用一个 resolveJob，抽查其中最值钱的几条。
    const jobId = "11111111-1111-4111-8111-111111111111";
    await seedJob(dataDir, jobId, (await json(`${baseUrl}/api/creative-projects`, { headers: alice.headers })).body.items[0].ownerId);
    for (const suffix of ["", "/diagnostic.json", "/preview/input.stl", "/files/crochetgen-pattern.json", "/feedback"]) {
      const crossOwner = await raw(`${baseUrl}/api/jobs/${jobId}${suffix}`, { headers: bob.headers });
      const notExist = await raw(`${baseUrl}/api/jobs/${missingId}${suffix}`, { headers: bob.headers });
      assert.equal(crossOwner.status, 404, `/api/jobs/:id${suffix}`);
      assert.equal(crossOwner.text, notExist.text, `/api/jobs/:id${suffix} 的两种 404 必须无法区分`);
    }
  } finally {
    await close(server);
  }
});

test("门槛 1：四处「列全部」都只回自己的东西，别人的连 id 都看不到", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    await seedUser(dataDir, "bob");
    const alice = await login(baseUrl, "alice");
    const bob = await login(baseUrl, "bob");

    const project = await createProject(baseUrl, alice.headers, "爱丽丝的小熊");
    const aliceOwnerId = project.ownerId;
    assert.ok(aliceOwnerId, "多租户模式下项目必须真的写上归属，否则新记录一落盘就是「老数据」");
    await json(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json", ...alice.headers },
      // 名字**故意**取成下面设计稿里的色名：泄漏一旦发生，它一定会被推成候选。
      body: JSON.stringify({ ...PROFILE_INPUT, name: "主体橙" })
    });
    await seedJob(dataDir, "11111111-1111-4111-8111-111111111111", aliceOwnerId);

    const bobProjects = await json(`${baseUrl}/api/creative-projects`, { headers: bob.headers });
    assert.deepEqual(bobProjects.body.items, []);
    // 别人的项目连 diagnostics 都不该出现——那同样是在说「这个 id 存在」。
    assert.equal(Object.hasOwn(bobProjects.body, "diagnostics"), false);
    // 多租户下四处列表**一个字都不多说**：连「全站还有几条归属未知」这个数也不发，
    // 那个数会随别的租户的数据变化，是一条谁都能读的跨租户信道。
    const empty = { items: [], total: 0 };
    assert.deepEqual((await json(`${baseUrl}/api/trial-profiles`, { headers: bob.headers })).body, empty);
    assert.deepEqual((await json(`${baseUrl}/api/jobs`, { headers: bob.headers })).body, empty);
    assert.deepEqual((await json(`${baseUrl}/api/projects`, { headers: bob.headers })).body, empty);

    assert.equal((await json(`${baseUrl}/api/creative-projects`, { headers: alice.headers })).body.total, 1);
    assert.equal((await json(`${baseUrl}/api/jobs`, { headers: alice.headers })).body.total, 1);
    assert.equal((await json(`${baseUrl}/api/trial-profiles`, { headers: alice.headers })).body.total, 1);

    // /api/trial-report 不需要任何资源 id，是泄漏面最大的一条，单独盯一次。
    const bobReport = await json(`${baseUrl}/api/trial-report`, { headers: bob.headers });
    assert.equal(bobReport.status, 200, bobReport.text);
    assert.equal(JSON.stringify(bobReport.body).includes(project.id), false, "跨项目汇总泄漏了别人的 projectId");

    // 候选线材是第二条「列全部」：有自己的项目 id 就能从这里拿到全站档案。
    const bobProject = await createProject(baseUrl, bob.headers, "鲍勃的兔子");
    // 鲍勃自己也有一份同名档案：泄漏会让候选变成两条，这条断言才真的能失败。
    const bobProfile = await json(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bob.headers },
      body: JSON.stringify({ ...PROFILE_INPUT, name: "主体橙" })
    });
    assert.equal(bobProfile.status, 201, bobProfile.text);
    await confirmDesign(baseUrl, bob.headers, bobProject.id);
    const derived = await json(`${baseUrl}/api/creative-projects/${bobProject.id}/palette`, {
      method: "POST",
      headers: bob.headers
    });
    assert.equal(derived.status, 201, derived.text);
    const candidates = await json(
      `${baseUrl}/api/creative-projects/${bobProject.id}/palette/candidates`,
      { headers: bob.headers }
    );
    assert.equal(candidates.status, 200, candidates.text);
    const suggested = candidates.body.items.flatMap((item) => item.candidates);
    assert.deepEqual(suggested.map(({ id }) => id), [bobProfile.body.id], "候选线材泄漏了别人的档案");
  } finally {
    await close(server);
  }
});

test("门槛 3：老数据（没有 ownerId）在多租户模式下一律拒绝，且指名报出来等人工指派", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    const alice = await login(baseUrl, "alice");

    const legacyProjectId = "22222222-2222-4222-8222-222222222222";
    const projectDirectory = path.join(dataDir, "creative-projects", legacyProjectId);
    await mkdir(path.join(projectDirectory, "conversations"), { recursive: true });
    await mkdir(path.join(projectDirectory, "design-revisions"), { recursive: true });
    await writeFile(path.join(projectDirectory, "project.json"), `${JSON.stringify({
      schemaVersion: "2.0.0",
      id: legacyProjectId,
      name: "多租户之前的老项目",
      status: "draft",
      activeWorkspace: "creative",
      activeConversationId: null,
      activeDesignRevision: null,
      confirmedDesignRevision: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    }, null, 2)}\n`, "utf8");
    await seedJob(dataDir, "33333333-3333-4333-8333-333333333333", null);

    // 不默认归给当前登录的人。
    assert.equal(
      (await raw(`${baseUrl}/api/creative-projects/${legacyProjectId}/design-revisions`, { headers: alice.headers })).status,
      404
    );
    const listed = await json(`${baseUrl}/api/creative-projects`, { headers: alice.headers });
    assert.deepEqual(listed.body.items, []);
    // 但也不静默消失：告诉使用者「还有 1 条早于多租户的记录等人工指派」。
    // 只报数不报 id——按 id 报出来，任何新登录的陌生人都能拿这条列表
    // 把全站既有项目的 id 成批枚举走，而门槛 1/2 判 404 不判 403 挡的正是这个。
    // 指名的那份在 store.listUnattributedProjects()，只给管理入口，不挂普通会话路由。
    assert.equal(Object.hasOwn(listed.body, "diagnostics"), false);
    assert.equal(Object.hasOwn(listed.body, "unattributed"), false, "计数也是一条跨租户信道");
    assert.equal(JSON.stringify(listed.body).includes(legacyProjectId), false, "列表里不能出现老数据的 id");
    // 老任务同样不静默消失——但「还有几条等人工指派」这句话说给运维听（服务端日志），
    // 不说给每一个登录者听。指名的清单在 node scripts/assign-owner.mjs list 里。
    assert.deepEqual((await json(`${baseUrl}/api/jobs`, { headers: alice.headers })).body, {
      items: [],
      total: 0
    });
  } finally {
    await close(server);
  }
});

test("门槛 3/7：同一份老数据在单用户模式下照常可用，且响应里不会多出 ownerId", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-single-"));
  const server = createCrochetGenServer({ dataDir, generationEnv: {} });
  const baseUrl = await listen(server);
  try {
    await seedJob(dataDir, "33333333-3333-4333-8333-333333333333", null);
    // 不设租户环境变量：不要求登录。
    const jobs = await json(`${baseUrl}/api/jobs`);
    assert.equal(jobs.status, 200, jobs.text);
    assert.equal(jobs.body.total, 1, "单用户模式下老数据照常可见");
    // 单用户模式下多一份 diagnostics（明说的门槛 7 偏离，理由见 withOwnershipDiagnostics）：
    // 坏记录必须被指名，其余一个字段都不多。归属计数在这一侧仍然不该存在。
    assert.deepEqual(Object.keys(jobs.body).sort(), ["diagnostics", "items", "total"], "列表形状");
    assert.deepEqual(jobs.body.diagnostics, [], "一切正常时它是空的");

    const project = await createProject(baseUrl, {}, "本机项目");
    assert.equal(Object.hasOwn(project, "ownerId"), false, "单用户模式下不该凭空多出一个归属字段");
    const onDisk = JSON.parse(await readFile(
      path.join(dataDir, "creative-projects", project.id, "project.json"),
      "utf8"
    ));
    assert.equal(Object.hasOwn(onDisk, "ownerId"), false, "单用户模式落盘也不写归属");

    // 登录页在单用户模式下压根不存在。
    assert.equal((await raw(`${baseUrl}/login`)).status, 404);
    // 用量目录也不该凭空出现。
    await assert.rejects(() => stat(path.join(dataDir, "usage")), (error) => error.code === "ENOENT");
  } finally {
    await close(server);
  }
});

test("单用户模式跑一次首页，多租户写下的任务 ownerId 一字未动——落盘必须经 legacyStore", async () => {
  // 这条守的是一次**不可逆的数据破坏**：persistJob 曾经是一句 writeFile，绕开了
  // legacy-store 的 ownerStampFor（「单用户模式绝不抹掉盘上已有的归属」）。
  // 于是多租户环境里的任务，只要有人用单用户模式起一次服务并打开首页，
  // 归属就被静默抹掉，原主人再也拿不回来。
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-single-owner-"));
  const restartId = "44444444-4444-4444-8444-444444444444";
  const provenanceId = "55555555-5555-4555-8555-555555555555";
  const ownerId = "11111111-2222-4333-8444-555555555555";
  // 第一条走「重启修复 queued/running」那条 persistJob 路径。
  await seedJob(dataDir, restartId, ownerId, { status: "queued" });
  // 第二条走「补 provenance」那条：provenance 缺 inputSha256，读时会算出来并回写。
  await seedJob(dataDir, provenanceId, ownerId, {
    provenance: { inputSha256: null, generatorVersion: "0.1.0", patternSchemaVersion: null }
  });
  // 内容不重要：ensureJobProvenance 只是把这份字节哈希一遍当作 inputSha256。
  await writeFile(path.join(dataDir, "jobs", provenanceId, "input.stl"), "solid x endsolid x", "utf8");

  // 不设租户环境变量＝单用户模式。首页那一串列表请求会把每条任务都 resolve 一遍。
  const server = createCrochetGenServer({ dataDir, generationEnv: {} });
  const baseUrl = await listen(server);
  try {
    const jobs = await json(`${baseUrl}/api/jobs`);
    assert.equal(jobs.status, 200, jobs.text);
    assert.equal(jobs.body.total, 2, jobs.text);

    const readRecord = async (id) => JSON.parse(
      await readFile(path.join(dataDir, "jobs", id, "job.json"), "utf8")
    );
    const restart = await readRecord(restartId);
    // 先确认这一遍**真的回写过**，否则这条测试会因为「压根没写」而假绿。
    assert.equal(restart.status, "failed", "重启修复应当把 queued 判成 failed 并回写");
    assert.equal(restart.ownerId, ownerId, "归属一字未动");

    const provenance = await readRecord(provenanceId);
    assert.equal(typeof provenance.provenance.inputSha256, "string", "provenance 应当被补齐并回写");
    assert.equal(provenance.ownerId, ownerId, "补 provenance 这条路径同样不许抹掉归属");
  } finally {
    await close(server);
  }
});

test("**结算自己失败时绝不退回占位**——钱花了就必须留在账上", async () => {
  // 踩过的洞：settleQuota 写在路由的 try 里，它一抛就落到失败收尾那一支，
  // 而那个错误身上没有 providerCall，于是被判成「没打到厂商」→ release。
  // 结果是厂商真调用了、用户拿到 500，账上却是 reserve + release、折算 0 笔。
  //
  // 触发它的是仓库自己两层契约不一致：provider 结果契约允许 usage 是任意 JSON 对象，
  // 而账本只认 promptTokens/completionTokens/totalTokens 三个字段，多一个就抛。
  // 钱这一侧只能 fail-closed：判不出来就按占位数记账。漏掉的那几笔在账上永远看不见，
  // 多记的至少还看得见、还能对。
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "5" } });
  const creativeProvider = {
    async suggestDesign() {
      const fake = createFakeCreativeProvider();
      const result = await fake.suggestDesign({ messages: [{ role: "user", content: "再胖一点。" }] });
      // 多一个厂商自有字段——契约允许，账本不认。
      return { ...result, usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7, cachedTokens: 9 } };
    }
  };
  const { dataDir, server, baseUrl } = await multiTenantServer({ quotaConfig, creativeProvider });
  try {
    await seedUser(dataDir, "alice");
    const alice = await login(baseUrl, "alice");
    const project = await createProject(baseUrl, alice.headers, "爱丽丝的小熊");

    const said = await json(`${baseUrl}/api/creative-projects/${project.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...alice.headers },
      body: JSON.stringify({ content: "再胖一点。", requestId: "req-1", baseDesignRevision: null })
    });
    // 结算失败会让这次请求失败——那是对的，用户该知道出了事。
    assert.ok(said.status >= 500, `结算失败应当让请求失败，实际 ${said.status}：${said.text}`);

    // 但账上必须留着这一笔：厂商已经被调用过了。
    const usageDir = path.join(dataDir, "usage");
    const owners = await readdir(usageDir);
    const days = await readdir(path.join(usageDir, owners[0]));
    const ledger = await readFile(path.join(usageDir, owners[0], days[0]), "utf8");
    const lines = ledger.split(String.fromCharCode(10)).filter((line) => line.trim());
    assert.ok(lines.length >= 1, `账本里必须留下这一笔，实际内容：${ledger}`);
    assert.doesNotMatch(ledger, /"release"/, "结算失败绝不能退回占位——那等于把已经花掉的钱抹掉");
  } finally {
    await close(server);
  }
});

test("门槛 5：按 owner 按天的上限，超了就拒并说清何时恢复；上限来自配置不是代码常量", async () => {
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "1" } });
  assert.equal(quotaConfig.maxCallsPerDay, 1);
  const { dataDir, server, baseUrl } = await multiTenantServer({ quotaConfig });
  try {
    await seedUser(dataDir, "alice");
    await seedUser(dataDir, "bob");
    const alice = await login(baseUrl, "alice");
    const bob = await login(baseUrl, "bob");
    const aliceProject = await createProject(baseUrl, alice.headers, "爱丽丝的小熊");
    const bobProject = await createProject(baseUrl, bob.headers, "鲍勃的兔子");

    const say = (project, headers, requestId) => json(
      `${baseUrl}/api/creative-projects/${project.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ content: "再胖一点。", requestId, baseDesignRevision: null })
      }
    );

    const first = await say(aliceProject, alice.headers, "req-1");
    assert.equal(first.status, 201, first.text);

    const blocked = await say(aliceProject, alice.headers, "req-2");
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(blocked.body.code, "USAGE_CALL_LIMIT_REACHED");
    // 「稍后再试」等于让人去轮询一个我们算得出来的时刻。
    assert.match(blocked.body.message, /恢复/);
    assert.match(blocked.body.resetsAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(Number(blocked.retryAfter) > 0);

    // 上限是**按 owner** 的：爱丽丝用光了不该连累鲍勃。
    const bobFirst = await say(bobProject, bob.headers, "req-3");
    assert.equal(bobFirst.status, 201, bobFirst.text);

    // 逐次落盘，且 owner 不进路径。
    const owners = await readdir(path.join(dataDir, "usage"));
    assert.equal(owners.length, 2);
    for (const owner of owners) assert.match(owner, /^[0-9a-f]{64}$/);
  } finally {
    await close(server);
  }
});

test("门槛 6：凭证与会话不进项目包、不进错误响应", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    const alice = await login(baseUrl, "alice");
    const project = await createProject(baseUrl, alice.headers, "爱丽丝的小熊");

    const packaged = await raw(`${baseUrl}/api/creative-projects/${project.id}/package.json`, {
      headers: alice.headers
    });
    for (const forbidden of [/passwordHash/, /crochetgen_session/, /scrypt\$/, /correct-horse/]) {
      assert.doesNotMatch(packaged.text, forbidden);
    }

    // 未预期的错误不许把原始 message 回给客户端：它会带绝对路径和别人的 id。
    const samples = [
      (await raw(`${baseUrl}/api/creative-projects/not-a-uuid/part-tasks`, { headers: alice.headers })).text,
      (await raw(`${baseUrl}/api/creative-projects`, {
        method: "POST",
        headers: { "content-type": "application/json", ...alice.headers },
        body: "{ not json"
      })).text,
      (await raw(`${baseUrl}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "wrong-one" })
      })).text
    ];
    for (const sample of samples) {
      assert.doesNotMatch(sample, /passwordHash|scrypt\$|crochetgen_session/);
      assert.doesNotMatch(sample, /CROCHETGEN_[A-Z_]+/);
      assert.doesNotMatch(sample, /node_modules|[A-Za-z]:\\\\|\/tmp\//);
    }
  } finally {
    await close(server);
  }
});

test("门槛 8：登录页的每个输入都有关联标签、错误区可播报、口令框告诉密码管理器它是什么", async () => {
  const { server, baseUrl } = await multiTenantServer();
  try {
    const page = await raw(`${baseUrl}/login`);
    assert.equal(page.status, 200);
    assert.match(page.contentType, /^text\/html/);
    assert.match(page.text, /<html lang="zh-CN">/);
    assert.match(page.text, /<title>[^<]+<\/title>/);
    for (const id of ["login-username", "login-password"]) {
      assert.match(page.text, new RegExp(`<label for="${id}">`), `${id} 缺少关联标签`);
      assert.match(page.text, new RegExp(`id="${id}"[\\s\\S]{0,400}?aria-describedby="login-error"`), `${id} 没有指向错误区`);
    }
    assert.match(page.text, /autocomplete="username"/);
    assert.match(page.text, /autocomplete="current-password"/);
    assert.match(page.text, /id="login-error"[^>]*aria-live="polite"/);
    // 邀请制：页面上不能有自助开户入口。
    assert.doesNotMatch(page.text, /注册|sign\s*up/i);

    const styles = await raw(`${baseUrl}/app.css`);
    assert.equal(styles.status, 200, "登录页必须能在未登录时取到样式，否则表单没法用");
    assert.match(styles.text, /\.login-field input:focus-visible/, "键盘焦点必须看得见");
  } finally {
    await close(server);
  }
});

test("门槛 1：store 层没有「不过滤」这个调用方式——缺 ownerId 直接抛", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-list-"));
  const store = createCreativeProjectStore({ dataDir });
  await assert.rejects(() => store.listProjects(), (error) => error.code === "OWNER_ID_REQUIRED");
  await assert.rejects(() => store.listProjects({ ownerId: "  " }), (error) => error.code === "OWNER_ID_REQUIRED");
});

test("并发的两个人各写各的：请求上下文不会串台（写锁是排队的，最容易在这里串）", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    await seedUser(dataDir, "bob");
    const alice = await login(baseUrl, "alice");
    const bob = await login(baseUrl, "bob");

    // 创建项目要连着写三次盘（project.json → conversation → project.json），
    // 中间经过一条按文件排队的写锁链——归属如果是「谁最后进来算谁的」，这里就会露馅。
    const created = await Promise.all([
      ...Array.from({ length: 6 }, (unused, index) => createProject(baseUrl, alice.headers, `A${index}`)),
      ...Array.from({ length: 6 }, (unused, index) => createProject(baseUrl, bob.headers, `B${index}`))
    ]);
    assert.equal(new Set(created.map(({ ownerId }) => ownerId)).size, 2);

    const [aliceListed, bobListed] = await Promise.all([
      json(`${baseUrl}/api/creative-projects`, { headers: alice.headers }),
      json(`${baseUrl}/api/creative-projects`, { headers: bob.headers })
    ]);
    assert.deepEqual(aliceListed.body.items.map(({ name }) => name).sort(), ["A0", "A1", "A2", "A3", "A4", "A5"]);
    assert.deepEqual(bobListed.body.items.map(({ name }) => name).sort(), ["B0", "B1", "B2", "B3", "B4", "B5"]);
  } finally {
    await close(server);
  }
});

test("门槛 2：状态路由透传的 modelJobId 是绑定模型的第二个入口，跨 owner 同样 404", async () => {
  const { dataDir, server, baseUrl } = await multiTenantServer();
  try {
    await seedUser(dataDir, "alice");
    await seedUser(dataDir, "bob");
    const alice = await login(baseUrl, "alice");
    const bob = await login(baseUrl, "bob");

    const aliceProject = await createProject(baseUrl, alice.headers, "爱丽丝的小熊");
    await seedJob(dataDir, "11111111-1111-4111-8111-111111111111", aliceProject.ownerId);

    const bobProject = await createProject(baseUrl, bob.headers, "鲍勃的兔子");
    await confirmDesign(baseUrl, bob.headers, bobProject.id);
    const plan = await json(`${baseUrl}/api/creative-projects/${bobProject.id}/part-plan`, {
      method: "POST",
      headers: bob.headers
    });
    assert.equal(plan.status, 201, plan.text);
    // 确认部件计划要求先选定一张概念图——这条前置条件与租户无关，照现有流程走。
    const conceptForm = new FormData();
    conceptForm.append("image", new Blob([PNG]), "concept.png");
    conceptForm.append("role", "primary");
    const asset = await json(`${baseUrl}/api/creative-projects/${bobProject.id}/concept-assets`, {
      method: "POST",
      headers: bob.headers,
      body: conceptForm
    });
    assert.equal(asset.status, 201, asset.text);
    await json(`${baseUrl}/api/creative-projects/${bobProject.id}/concept-assets/${asset.body.id}/selection`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bob.headers },
      body: JSON.stringify({ status: "selected" })
    });
    const replan = await json(`${baseUrl}/api/creative-projects/${bobProject.id}/part-plan`, {
      method: "POST",
      headers: bob.headers
    });
    assert.equal(replan.status, 201, replan.text);
    plan.body = replan.body;
    const confirmedPlan = await json(
      `${baseUrl}/api/creative-projects/${bobProject.id}/part-plan/revisions/${plan.body.revision}/confirm`,
      { method: "POST", headers: bob.headers }
    );
    assert.equal(confirmedPlan.status, 200, confirmedPlan.text);
    const tasks = await json(`${baseUrl}/api/creative-projects/${bobProject.id}/part-tasks`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bob.headers },
      body: JSON.stringify({})
    });
    assert.equal(tasks.status, 201, tasks.text);
    const taskId = tasks.body.items[0].id;
    // 先把任务推到 queued：绑定模型的状态检查排在归属检查之前，
    // 草稿态会先撞上状态错误，测不到我们要测的那一条。
    for (const status of ["awaiting-confirmation", "queued"]) {
      const moved = await json(
        `${baseUrl}/api/creative-projects/${bobProject.id}/part-tasks/${taskId}/status`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bob.headers },
          body: JSON.stringify({ status })
        }
      );
      assert.equal(moved.status, 200, moved.text);
    }

    for (const [route, body] of [
      ["model", { modelJobId: "11111111-1111-4111-8111-111111111111" }],
      ["status", { status: "succeeded", modelJobId: "11111111-1111-4111-8111-111111111111" }]
    ]) {
      const response = await json(
        `${baseUrl}/api/creative-projects/${bobProject.id}/part-tasks/${taskId}/${route}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bob.headers },
          body: JSON.stringify(body)
        }
      );
      assert.equal(response.status, 404, `${route}: ${response.text}`);
      assert.equal(response.body.code, "MODEL_JOB_NOT_FOUND", route);
    }
  } finally {
    await close(server);
  }
});
