// HTTP 边界上的接线：错误文案、老数据的出口、成本上限的计费点、
// 凭证的爆炸半径，以及界面能不能看见这些。
//
// 这些缺陷都只在 web-server.mjs 这一层：下面的服务与仓储各自都已经算对了，
// 但算出来的东西没有出口，或者在出口处被改写坏了。所以测试全部从真实 HTTP 打进去。

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  OWNERSHIP_ASSIGN_HINT,
  OWNERSHIP_REPAIR_HINT,
  createCrochetGenServer,
  describeErrorMessage,
  isSelfOwnedFailure,
  reportUnattributedAtStartup,
  selfOwnedMessage
} from "../src/web-server.mjs";
import { createAuth } from "../src/auth.mjs";
import { loadQuotaConfig } from "../src/usage-quota.mjs";
import { createFakeCreativeProvider } from "../src/creative-provider.mjs";
import { createFakeConceptProvider } from "../src/concept-provider.mjs";
import { buildGlb, sphereMesh } from "../scripts/glb-fixtures.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MULTI_ENV = { CROCHETGEN_TENANCY: "multi" };
const PASSWORD = "correct-horse-battery-staple";
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);
const STL = [
  "solid cube",
  "facet normal 0 0 1",
  "outer loop",
  "vertex 0 0 0",
  "vertex 1 0 0",
  "vertex 0 1 0",
  "endloop",
  "endfacet",
  "endsolid cube"
].join("\n");

const PROFILE_INPUT = {
  name: "白棉线 3.0",
  testerName: "Kevin",
  yarnName: "milk cotton",
  hookSizeMm: 3,
  stitchesPer10cm: 24,
  roundsPer10cm: 28,
  stuffingLevel: "standard"
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function raw(url, options = {}) {
  const response = await fetch(url, { ...options, cache: "no-store", redirect: "manual" });
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    setCookie: response.headers.get("set-cookie"),
    retryAfter: response.headers.get("retry-after"),
    text: await response.text()
  };
}

async function json(url, options = {}) {
  const result = await raw(url, options);
  return { ...result, body: result.text ? JSON.parse(result.text) : null };
}

const jar = (setCookie) => ({ cookie: String(setCookie).split(";")[0] });

async function login(baseUrl, username) {
  const result = await raw(`${baseUrl}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD })
  });
  assert.equal(result.status, 200, result.text);
  return { headers: jar(result.setCookie) };
}

/** 一个立刻失败的假子进程：这些测试只关心「提交时记了几笔账」，不关心生成结果。 */
function createInstantChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.resume = () => {};
  child.stderr = new EventEmitter();
  child.kill = () => true;
  setImmediate(() => child.emit("exit", 1));
  return child;
}

async function usageLines(dataDir) {
  const root = path.join(dataDir, "usage");
  let owners;
  try {
    owners = await readdir(root);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const lines = [];
  for (const owner of owners) {
    for (const file of await readdir(path.join(root, owner))) {
      const text = await readFile(path.join(root, owner, file), "utf8");
      for (const line of text.split("\n")) if (line.trim()) lines.push(JSON.parse(line));
    }
  }
  return lines;
}

/**
 * 把账本折成「实际发生的那几笔」，**一份产物一项**。
 *
 * 盘上是事件流（占位 / 结算 / 释放），不是一行一笔：直接按 kind 数行数，
 * 会把一条 count=N 的占位数成一笔，也会把已经还回去的占位算进账。
 *
 * 结算条目同样不是一条一笔：一条 count=N 的条目＝这 N 份产物共用 usage 这一份用量。
 * 数条目个数会把它数成一笔，而计次口径是**产物份数**（各条目 count 之和），
 * 所以这里按 count 展开。展开而不是只回一个总数，是为了让断言还能看每一笔的 usage。
 */
async function settledCalls(dataDir, kind) {
  const calls = [];
  for (const line of await usageLines(dataDir)) {
    if (line.type === "settle") {
      for (const call of line.calls ?? []) {
        if (call.kind !== kind) continue;
        // 盘上没有 count 的是 1.1.0 的老行，那个格式一条就是恰好一份产物。
        for (let index = 0; index < (call.count ?? 1); index += 1) calls.push(call);
      }
      continue;
    }
    // 没有 type 的是 1.0.0 时代写下的行，一律当作一次已经发生的调用。
    if ((line.type ?? "call") === "call" && line.kind === kind) calls.push(line);
  }
  return calls;
}

async function withServer(options, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-wiring-"));
  const server = createCrochetGenServer({ dataDir, ...options });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir, server });
  } finally {
    await close(server);
  }
}

async function seedLegacyJob(dataDir, id, ownerId, { status = "failed" } = {}) {
  await mkdir(path.join(dataDir, "jobs", id), { recursive: true });
  await writeFile(path.join(dataDir, "jobs", id, "job.json"), `${JSON.stringify({
    id,
    status,
    fileName: "old.stl",
    parameters: { targetLongestMm: 50 },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    error: "x",
    modelSummary: null,
    trialProfile: null,
    provenance: { inputSha256: "a".repeat(64), generatorVersion: "0.1.0", patternSchemaVersion: null },
    physicalStatus: "not-ready",
    ...(ownerId === null ? {} : { ownerId })
  }, null, 2)}\n`, "utf8");
}

async function seedLegacyCreativeProject(dataDir, id) {
  const directory = path.join(dataDir, "creative-projects", id);
  await mkdir(path.join(directory, "conversations"), { recursive: true });
  await mkdir(path.join(directory, "design-revisions"), { recursive: true });
  await writeFile(path.join(directory, "project.json"), `${JSON.stringify({
    schemaVersion: "2.0.0",
    id,
    name: "多租户之前的老项目",
    status: "draft",
    activeWorkspace: "creative",
    activeConversationId: null,
    activeDesignRevision: null,
    confirmedDesignRevision: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  }, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------- A1 错误文案

test("A1：普通对象和 Error 都要能取出它自己的文案，不能变成 [object Object]", () => {
  assert.equal(describeErrorMessage(new Error("这是 Error 里的话")), "这是 Error 里的话");
  assert.equal(describeErrorMessage({ code: "X", message: "这是普通对象里的话" }), "这是普通对象里的话");
  // 说不出文案时返回 null＝「不知道这条错误该怎么讲」，由调用方回落到固定文案，
  // 而不是把 "[object Object]"、"undefined" 这种字符串当成一句话交给用户。
  assert.equal(describeErrorMessage({ code: "X" }), null);
  assert.equal(describeErrorMessage(null), null);
  assert.equal(describeErrorMessage({ message: "" }), null);
});

test("A1：跨 owner 的 modelJobId 回的是写好的中文文案，不是 [object Object]", async () => {
  await withServer({ generationEnv: MULTI_ENV }, async ({ baseUrl, dataDir }) => {
    const auth = createAuth({ dataDir });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const alice = await login(baseUrl, "alice");

    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json", ...alice.headers },
      body: JSON.stringify({ name: "爱丽丝的小熊" })
    });
    assert.equal(project.status, 201, project.text);

    // 别人的任务：爱丽丝钉不进自己的部件任务里。
    const foreignJobId = "44444444-4444-4444-8444-444444444444";
    await seedLegacyJob(dataDir, foreignJobId, "9f0d3d4a-0000-4000-8000-000000000000");

    const taskId = "55555555-5555-4555-8555-555555555555";
    const refused = await json(
      `${baseUrl}/api/creative-projects/${project.body.id}/part-tasks/${taskId}/status`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...alice.headers },
        body: JSON.stringify({ status: "queued", modelJobId: foreignJobId })
      }
    );
    assert.equal(refused.status, 404, refused.text);
    assert.equal(refused.body.code, "MODEL_JOB_NOT_FOUND");
    assert.equal(refused.body.message, "找不到该本机生成结果。");
  });
});

// ---------------------------------------------------------------- A2 回归

test("A2：单用户模式下改一个不存在的档案，回的是 404 不是 400——「不存在」必须说得出口", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const ghost = "11111111-1111-4111-8111-111111111111";
    for (const [label, body] of [
      ["请求体不合法", { label: "x" }],
      ["请求体合法", PROFILE_INPUT],
      ["空对象", {}]
    ]) {
      const result = await json(`${baseUrl}/api/trial-profiles/${ghost}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      assert.equal(result.status, 404, `${label} → ${result.status} ${result.text}`);
    }
  });
});

test("A2：真实档案配上不合法的请求体，仍然是 400——记录存在时校验照跑", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const created = await json(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(PROFILE_INPUT)
    });
    assert.equal(created.status, 201, created.text);
    const rejected = await json(`${baseUrl}/api/trial-profiles/${created.body.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "x" })
    });
    assert.equal(rejected.status, 400, rejected.text);
  });
});

// ---------------------------------------------------------------- B 老数据的出口

test("门槛 3：多租户下四处「列全部」一个字都不多说，指名的那份只进服务端日志", async () => {
  const logged = [];
  await withServer({
    generationEnv: MULTI_ENV,
    log: (line) => logged.push(line)
  }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "alice", password: PASSWORD });

    const profileId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const jobId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const creativeId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    await mkdir(path.join(dataDir, "trial-profiles"), { recursive: true });
    await mkdir(path.join(dataDir, "projects"), { recursive: true });
    await writeFile(
      path.join(dataDir, "trial-profiles", `${profileId}.json`),
      JSON.stringify({ id: profileId, name: "老档案", updatedAt: "2026-01-01T00:00:00.000Z" }),
      "utf8"
    );
    await writeFile(
      path.join(dataDir, "projects", `${projectId}.json`),
      JSON.stringify({ id: projectId, name: "老玩偶", updatedAt: "2026-01-01T00:00:00.000Z" }),
      "utf8"
    );
    await seedLegacyJob(dataDir, jobId, null);
    await seedLegacyCreativeProject(dataDir, creativeId);

    const alice = await login(baseUrl, "alice");
    const listings = [
      ["/api/trial-profiles", profileId],
      ["/api/projects", projectId],
      ["/api/jobs", jobId],
      ["/api/creative-projects", creativeId]
    ];
    for (const [pathname, hiddenId] of listings) {
      const listed = await json(`${baseUrl}${pathname}`, { headers: alice.headers });
      assert.equal(listed.status, 200, `${pathname} ${listed.text}`);
      assert.deepEqual(listed.body.items, [], pathname);
      // 多租户下连「全站还有几条卡住」这个数都不发：归属未知的记录按定义不属于
      // 任何人，过滤不掉，于是 alice 那边多卡一条、bob 的响应体就跟着变——
      // 那是一条谁都能读的跨租户信道。四处必须给同一个答案：什么都不说。
      assert.deepEqual(
        Object.keys(listed.body).sort(),
        ["items", "total"],
        `${pathname} → ${listed.text}`
      );
      assert.equal(listed.text.includes(hiddenId), false, `${pathname} 把老记录的 id 说出去了`);
    }

    // 指名的那份只进服务端日志。
    const joined = logged.join("\n");
    for (const id of [profileId, projectId, jobId, creativeId]) {
      assert.equal(joined.includes(id), true, `服务端日志里没有 ${id}，运维就无从指派`);
    }
  });
});

test("门槛 7：不设租户变量时，三处老列表不多出归属计数，只多一份指名的 diagnostics", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    await seedLegacyJob(dataDir, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", null);
    for (const pathname of ["/api/trial-profiles", "/api/projects", "/api/jobs"]) {
      const listed = await json(`${baseUrl}${pathname}`);
      assert.equal(listed.status, 200, listed.text);
      // 单用户模式没有「谁」这个维度，unattributed 整个字段不该存在（不适用≠计数为 0）。
      assert.equal(Object.hasOwn(listed.body, "unattributed"), false, pathname);
      // **这是一处明说的门槛 7 偏离**：单用户模式下四处列表统一带 diagnostics，
      // 和 /api/creative-projects 一直以来的形状对齐。理由是坏记录必须被指名——
      // 改造前它是一个吵闹的 500，不报就成了「200 加安静地少一条」，
      // 而这台机器只有一个使用者，说出 id 不存在泄漏给谁的问题。
      assert.deepEqual(Object.keys(listed.body).sort(), ["diagnostics", "items", "total"], pathname);
      assert.deepEqual(listed.body.diagnostics, [], `${pathname} 一切正常时它必须是空的`);
    }
  });
});

test("门槛 3：单用户模式下坏掉的记录被指名报出来，不是 200 加安静地少一条", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    const brokenProfileId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const brokenCreativeId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await mkdir(path.join(dataDir, "trial-profiles"), { recursive: true });
    await writeFile(path.join(dataDir, "trial-profiles", `${brokenProfileId}.json`), "{ 坏掉的", "utf8");
    await mkdir(path.join(dataDir, "creative-projects", brokenCreativeId), { recursive: true });
    await writeFile(
      path.join(dataDir, "creative-projects", brokenCreativeId, "project.json"),
      "{ 坏掉的",
      "utf8"
    );

    const profiles = await json(`${baseUrl}/api/trial-profiles`);
    assert.equal(profiles.status, 200, profiles.text);
    assert.deepEqual(profiles.body.items, []);
    assert.equal(profiles.body.diagnostics.length, 1, profiles.text);
    assert.equal(profiles.body.diagnostics[0].id, brokenProfileId);
    assert.equal(profiles.body.diagnostics[0].code, "LEGACY_RECORD_CORRUPT");

    // 创意侧一直是这么答的；两处现在给的是同一种答案，不是两种。
    const creative = await json(`${baseUrl}/api/creative-projects`);
    assert.equal(creative.status, 200, creative.text);
    assert.deepEqual(
      creative.body.diagnostics,
      [{ projectId: brokenCreativeId, code: "CREATIVE_PROJECT_CORRUPT" }],
      creative.text
    );
  });
});

test("门槛 3：单用户模式下按 id 读多租户时期写的任务，照样读得到", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    const jobId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    await seedLegacyJob(dataDir, jobId, "d2a0a3f0-0000-4000-8000-000000000000");
    const listed = await json(`${baseUrl}/api/jobs`);
    assert.equal(listed.body.total, 1, listed.text);
    const single = await json(`${baseUrl}/api/jobs/${jobId}`);
    assert.equal(single.status, 200, single.text);
  });
});

// ---------------------------------------------------------------- C 界面

test("C1：多租户下问得出当前登录的是谁；单用户模式下这条路由压根不存在", async () => {
  await withServer({ generationEnv: MULTI_ENV }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "alice", password: PASSWORD });
    const anonymous = await json(`${baseUrl}/api/session`);
    assert.equal(anonymous.status, 401, anonymous.text);
    const alice = await login(baseUrl, "alice");
    const who = await json(`${baseUrl}/api/session`, { headers: alice.headers });
    assert.equal(who.status, 200, who.text);
    assert.equal(who.body.username, "alice");
    assert.match(who.body.expiresAt, /^\d{4}-\d{2}-\d{2}T/);
  });
  await withServer({}, async ({ baseUrl }) => {
    // 单用户模式没有会话这件事，但**不能用 404 说出口**：前端每次打开首页都要
    // 问一次「现在是不是多租户」，拿 404 当探测手段会让控制台恒挂一条红色报错
    // （改造前是零条），也让把 4xx 计数当健康指标的监控多一条噪声。
    const probed = await json(`${baseUrl}/api/session`);
    assert.equal(probed.status, 200, probed.text);
    assert.equal(probed.body.tenancy, "single");
    // 不给 username：这台机器上它**不适用**，回一个 null 会被读成
    // 「有这么个人、只是还不知道是谁」。
    assert.equal(Object.hasOwn(probed.body, "username"), false, probed.text);
  });
});

test("C1/C3：登出入口默认隐藏，靠会话查询才亮出来；页面里没有任何内联脚本或样式", async () => {
  const html = await readFile(path.join(projectRoot, "web", "index.html"), "utf8");
  assert.match(html, /id="session-bar"[^>]*hidden/, "登出区必须默认隐藏，否则单用户模式下会露出来");
  assert.match(html, /id="logout-button"/);
  assert.match(html, /id="ownership-notice"/);
  // CSP 是 script-src/style-src 'self'：内联的东西一律不会执行，只会静默失效。
  for (const file of ["index.html", "login.html"]) {
    const text = await readFile(path.join(projectRoot, "web", file), "utf8");
    assert.doesNotMatch(text, /<style[\s>]/, file);
    assert.doesNotMatch(text, /\sstyle="/, file);
    assert.doesNotMatch(text, /<script(?![^>]*\ssrc=)/, file);
  }
  const panel = await readFile(path.join(projectRoot, "web", "session-panel.js"), "utf8");
  assert.match(panel, /\/api\/session/);
});

// ---------------------------------------------------------------- D 成本上限

test("门槛 5：六个计费点在超限时全部拒绝，一个都不许漏", async () => {
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "0" } });
  await withServer({ quotaConfig, spawnGeneration: createInstantChild }, async ({ baseUrl }) => {
    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "小熊" })
    });
    assert.equal(project.status, 201, project.text);
    const base = `${baseUrl}/api/creative-projects/${project.body.id}`;
    const task = "55555555-5555-4555-8555-555555555555";

    const calls = [
      ["创意对话", `${base}/messages`, { content: "再胖一点。", requestId: "r1", baseDesignRevision: null }],
      ["概念图生成", `${base}/concept-assets/generate`, { requestId: "r2", roles: ["primary"] }],
      ["部件轮廓建模", `${base}/part-shapes/1/model`, {}],
      ["批量图解", `${base}/part-tasks/patterns`, { stitchesPer10cm: 20, roundsPer10cm: 22 }],
      ["单条图解", `${base}/part-tasks/${task}/pattern`, { stitchesPer10cm: 20, roundsPer10cm: 22 }]
    ];
    for (const [label, url, body] of calls) {
      const refused = await json(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      assert.equal(refused.status, 429, `${label} → ${refused.status} ${refused.text}`);
      assert.equal(refused.body.code, "USAGE_CALL_LIMIT_REACHED", label);
      // 「稍后再试」等于让人去轮询一个我们算得出来的时刻。
      assert.match(refused.body.resetsAt, /^\d{4}-\d{2}-\d{2}T/, label);
      assert.ok(Number(refused.retryAfter) > 0, label);
    }

    const form = new FormData();
    form.append("model", new Blob([STL], { type: "model/stl" }), "cube.stl");
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    const job = await json(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    assert.equal(job.status, 429, `POST /api/jobs → ${job.status} ${job.text}`);
  });
});

/** 两个球体、两个部件的项目：批量图解要跑起来必须走完整条前置链路。 */
const DESIGN_PART = (id, name) => ({
  id,
  name,
  quantity: 1,
  targetDimensionsMm: { x: 50, y: 50, z: 50 },
  mainAxis: "z",
  startSide: "positive",
  paletteId: "orange",
  construction: "crochet"
});

const DESIGN_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  parts: [DESIGN_PART("body", "身体"), DESIGN_PART("head", "头部")],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

async function readyTwoPartProject(baseUrl) {
  const spec = DESIGN_SPEC;
  const created = await json(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "批量图解" })
  });
  const base = `${baseUrl}/api/creative-projects/${created.body.id}`;
  const draft = await json(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: spec })
  });
  await fetch(`${base}/design-revisions/${draft.body.revision}/confirm`, { method: "POST" });

  const conceptForm = new FormData();
  conceptForm.append("image", new Blob([PNG]), "concept.png");
  conceptForm.append("role", "primary");
  const concept = await json(`${base}/concept-assets`, { method: "POST", body: conceptForm });
  await fetch(`${base}/concept-assets/${concept.body.id}/selection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "selected" })
  });

  const plan = await json(`${base}/part-plan`, { method: "POST" });
  await fetch(`${base}/part-plan/revisions/${plan.body.revision}/confirm`, { method: "POST" });

  const modelForm = new FormData();
  modelForm.append("model", new Blob([buildGlb({
    objects: [
      { name: "Body", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }) },
      { name: "Head", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }), translation: [0, 0, 0.1] }
    ],
    materials: []
  })]), "fox.glb");
  modelForm.append("sourceUnit", "meter");
  const asset = await json(`${base}/model-assets`, { method: "POST", body: modelForm });
  await fetch(`${base}/model-assets/${asset.body.id}/confirm`, { method: "POST" });

  const batch = await json(`${base}/part-tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  });
  for (const task of batch.body.items) {
    for (const status of ["awaiting-confirmation", "queued"]) {
      await fetch(`${base}/part-tasks/${task.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status })
      });
    }
  }
  return { base };
}

test("门槛 5：批量图解按条数计账，不是一整批算一次", async () => {
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "50" } });
  await withServer({ quotaConfig, spawnGeneration: createInstantChild }, async ({ baseUrl, dataDir }) => {
    const { base } = await readyTwoPartProject(baseUrl);
    const before = (await settledCalls(dataDir, "part-pattern")).length;
    const submitted = await json(`${base}/part-tasks/patterns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stitchesPer10cm: 20, roundsPer10cm: 22 })
    });
    assert.equal(submitted.status, 202, submitted.text);
    assert.equal(submitted.body.submitted, 2, submitted.text);
    const after = (await settledCalls(dataDir, "part-pattern")).length;
    assert.equal(after - before, 2, "两个部件提交了图解，账上就该有两笔");
  });
});

test("门槛 5：一条都没提交的批量请求，一笔账都不该记", async () => {
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "50" } });
  await withServer({ quotaConfig, spawnGeneration: createInstantChild }, async ({ baseUrl, dataDir }) => {
    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "空项目" })
    });
    const refused = await json(
      `${baseUrl}/api/creative-projects/${project.body.id}/part-tasks/patterns`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stitchesPer10cm: 20, roundsPer10cm: 22 })
      }
    );
    // 这个项目还没确认设计，整批都提交不了：提交不出去的请求不该被算成一次生成。
    assert.equal((await settledCalls(dataDir, "part-pattern")).length, 0, refused.text);
  });
});

test("D2：创意对话把厂商报的 usage 交出来；厂商没报时记的是 null，不是 0", async () => {
  const quotaConfig = await loadQuotaConfig({
    env: { CROCHETGEN_USAGE_MAX_TOKENS_PER_DAY: "1000", CROCHETGEN_USAGE_ON_UNKNOWN_USAGE: "allow" }
  });
  const fake = createFakeCreativeProvider();
  const reported = { usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 } };
  const provider = {
    async suggestDesign(input) {
      return { ...(await fake.suggestDesign(input)), usage: reported.usage };
    }
  };
  await withServer({ quotaConfig, creativeProvider: provider }, async ({ baseUrl, dataDir }) => {
    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "小熊" })
    });
    const say = (requestId, baseDesignRevision = null) => json(
      `${baseUrl}/api/creative-projects/${project.body.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "做一只小熊。", requestId, baseDesignRevision })
      }
    );
    const first = await say("r1");
    assert.equal(first.status, 201, first.text);
    let lines = await settledCalls(dataDir, "creative-suggestion");
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0].usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18 });

    // 厂商这次什么都没报：账上要写「不知道」，不能补一个 0 让账面显得比真实便宜。
    reported.usage = null;
    const second = await say("r2", first.body.designRevision.revision);
    assert.equal(second.status, 201, second.text);
    lines = await settledCalls(dataDir, "creative-suggestion");
    assert.equal(lines.length, 2);
    assert.equal(lines[1].usage, null);

    // 重放同一个 requestId 压根没调厂商，不该再记一笔。
    const replay = await say("r1");
    assert.equal(replay.status, 201, replay.text);
    lines = await settledCalls(dataDir, "creative-suggestion");
    assert.equal(lines.length, 2, "重放不花厂商的钱，就不该记账");
  });
});

test("D2：厂商报了用量，maxTokensPerDay 这一维才真的拦得住", async () => {
  const quotaConfig = await loadQuotaConfig({
    env: { CROCHETGEN_USAGE_MAX_TOKENS_PER_DAY: "20", CROCHETGEN_USAGE_ON_UNKNOWN_USAGE: "allow" }
  });
  const fake = createFakeCreativeProvider();
  const provider = {
    async suggestDesign(input) {
      return {
        ...(await fake.suggestDesign(input)),
        usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 }
      };
    }
  };
  await withServer({ quotaConfig, creativeProvider: provider }, async ({ baseUrl }) => {
    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "小熊" })
    });
    const say = (requestId) => json(`${baseUrl}/api/creative-projects/${project.body.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "做一只小熊。", requestId, baseDesignRevision: null })
    });
    assert.equal((await say("r1")).status, 201);
    const blocked = await say("r2");
    assert.equal(blocked.status, 429, blocked.text);
    assert.equal(blocked.body.code, "USAGE_TOKEN_LIMIT_REACHED", blocked.text);
  });
});

// ---------------------------------------------------------------- E 门槛 6 的收口

test("门槛 6：档案写盘失败时，两侧都不许把 dataDir 绝对路径回给调用方", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    // trial-profiles 本该是目录，这里放一个同名文件：写盘会以 EEXIST 失败。
    await writeFile(path.join(dataDir, "trial-profiles"), "占位", "utf8");
    const created = await json(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(PROFILE_INPUT)
    });
    assert.equal(created.status, 500, created.text);
    assert.equal(created.text.includes(dataDir), false, "POST 把 dataDir 绝对路径吐出去了");
    assert.doesNotMatch(created.text, /EEXIST|ENOTDIR|mkdir/, created.text);

    await rm(path.join(dataDir, "trial-profiles"));
    const id = "11111111-1111-4111-8111-111111111111";
    // 记录本该是文件，这里放一个同名目录：读盘会以 EISDIR 失败。
    await mkdir(path.join(dataDir, "trial-profiles", `${id}.json`), { recursive: true });
    const updated = await json(`${baseUrl}/api/trial-profiles/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(PROFILE_INPUT)
    });
    assert.equal(updated.status, 500, updated.text);
    assert.equal(updated.text.includes(dataDir), false, "PUT 把 dataDir 绝对路径吐出去了");
  });
});

test("门槛 6：生成子进程只拿白名单里的环境变量，模型厂商凭证与种子口令一律不传", async () => {
  const captured = [];
  const spawnGeneration = (command, args, options) => {
    captured.push(options.env);
    return createInstantChild();
  };
  const generationEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "",
    OPENAI_API_KEY: "sk-openai",
    DASHSCOPE_API_KEY: "sk-dashscope",
    DEEPSEEK_API_KEY: "sk-deepseek",
    GOOGLE_API_KEY: "sk-google",
    CROCHETGEN_SEED_PASSWORD: "seed-secret",
    CROCHETGEN_LLM_API_KEY: "sk-llm",
    CROCHETGEN_REMESHER_BIN: "remesher-from-config"
  };
  await withServer({ generationEnv, spawnGeneration }, async ({ baseUrl }) => {
    const form = new FormData();
    form.append("model", new Blob([STL], { type: "model/stl" }), "cube.stl");
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    const submitted = await json(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    assert.equal(submitted.status, 202, submitted.text);
    assert.equal(captured.length, 1);
    const childEnv = captured[0];
    for (const secret of [
      "OPENAI_API_KEY",
      "DASHSCOPE_API_KEY",
      "DEEPSEEK_API_KEY",
      "GOOGLE_API_KEY",
      "CROCHETGEN_LLM_API_KEY",
      // 单用户模式也要删：它以前只在多租户那条分支里被删掉。
      "CROCHETGEN_SEED_PASSWORD"
    ]) {
      assert.equal(Object.hasOwn(childEnv, secret), false, `${secret} 不该进生成子进程`);
    }
    // 生成器自己要读的那几个必须还在，否则白名单就把功能砍了。
    assert.equal(childEnv.CROCHETGEN_REMESHER_BIN, "remesher-from-config");
    assert.equal(childEnv.PATH, process.env.PATH);
  });
});

test("接线：登录失败就是 401，没有限速、没有 Retry-After、正确口令不用等", async () => {
  // 应用层的登录限速被明确移除了（两版都出了能锁住别人的洞，见 src/auth.mjs 头部）。
  // 这条守住 HTTP 边界上的表现：失败一律同一句 401，不带 Retry-After，
  // 连着失败之后正确口令照样立刻进得来。
  await withServer({ generationEnv: MULTI_ENV }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "alice", password: PASSWORD });
    const attempt = (password) => json(`${baseUrl}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password })
    });

    for (let index = 0; index < 6; index += 1) {
      const failure = await attempt("wrong-password");
      assert.equal(failure.status, 401, failure.text);
      // 把「你被限速了」说出去，等于告诉爆破方哪个用户名是真的。
      assert.equal(failure.body.code, "INVALID_CREDENTIALS", failure.text);
      assert.equal(failure.retryAfter, null, "没有限速就不该有「等多久再来」");
    }

    const correct = await attempt(PASSWORD);
    assert.equal(correct.status, 200, correct.text);
    assert.equal(correct.body.username, "alice");
  });
});

// ------------------------------------------------- E 本轮接线（第三轮复验点名的那几条）

test("W5：试钩报告说得出「有几条没算进来」，不是把归属不明的记录当成零", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    // 一条读不出来的创意项目：它不会进 listProjects 的 items，
    // 报告里的每个数都是拿 items 算的，所以它必须被指名说出来。
    const brokenId = "abababab-abab-4bab-8bab-abababababab";
    await mkdir(path.join(dataDir, "creative-projects", brokenId), { recursive: true });
    await writeFile(
      path.join(dataDir, "creative-projects", brokenId, "project.json"),
      "{ 坏掉的",
      "utf8"
    );

    const report = await json(`${baseUrl}/api/trial-report`);
    assert.equal(report.status, 200, report.text);
    assert.equal(report.body.cohort.projectCount, 0);
    // 「0 套项目」和「盘上有一条读不出来所以没算进去」不是同一件事。
    assert.deepEqual(
      report.body.cohort.excluded,
      [{ projectId: brokenId, code: "CREATIVE_PROJECT_CORRUPT" }],
      report.text
    );
  });
});

test("W5：创意项目列表读失败时，试钩报告必须失败，不许静默变成 0 套", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    // 把 creative-projects 做成一个文件：readdir 于是抛 ENOTDIR。
    // 这既不是 ENOENT（那才是「一条都没有」），也不是可以被填成 0 的东西。
    await writeFile(path.join(dataDir, "creative-projects"), "不是目录", "utf8");
    const report = await json(`${baseUrl}/api/trial-report`);
    assert.notEqual(report.status, 200, `读不出来却答了 200：${report.text}`);
    // 报告不能出现在一个失败的响应里——「还差 10 套」是个结论，读失败时我们没有结论。
    assert.equal(report.text.includes("shortfall"), false, report.text);
  });
});

test("W6：坏掉的项目文件回的是 CREATIVE_PROJECT_CORRUPT，不是一句笼统的服务器错误", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    const brokenId = "acacacac-acac-4cac-8cac-acacacacacac";
    await mkdir(path.join(dataDir, "creative-projects", brokenId), { recursive: true });
    await writeFile(
      path.join(dataDir, "creative-projects", brokenId, "project.json"),
      "{ 坏掉的",
      "utf8"
    );
    const read = await json(`${baseUrl}/api/creative-projects/${brokenId}`);
    // 「你的项目文件坏了」和「服务器出问题了」是两件事：前者拿着 code 就知道去修哪份数据。
    assert.equal(read.body.code, "CREATIVE_PROJECT_CORRUPT", read.text);
    assert.notEqual(read.body.message, "服务器暂时无法处理此请求。");
    // 白名单里的 code 之所以放行，前提是它的文案里没有本机路径。
    assert.equal(read.text.includes(dataDir), false, "错误文案里不能带 dataDir");
    assert.equal(/[A-Za-z]:\|\/tmp\//.test(read.body.message), false, read.body.message);
  });
});

test("W12：用量账本坏了，答的是 503 + USAGE_LOG_CORRUPT，日志里指名到哪个 owner 哪一天哪一行", async () => {
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "50" } });
  const logged = [];
  await withServer({
    quotaConfig,
    log: (line) => logged.push(line)
  }, async ({ baseUrl, dataDir }) => {
    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "小熊" })
    });
    const say = (requestId) => json(`${baseUrl}/api/creative-projects/${project.body.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "做一只小熊。", requestId, baseDesignRevision: null })
    });
    assert.equal((await say("r1")).status, 201);

    // 崩溃留下的半行：账本从这一行起就读不下去了。
    const owners = await readdir(path.join(dataDir, "usage"));
    const files = await readdir(path.join(dataDir, "usage", owners[0]));
    const ledger = path.join(dataDir, "usage", owners[0], files[0]);
    await writeFile(ledger, `${await readFile(ledger, "utf8")}{"type":"sett`, "utf8");

    const blocked = await say("r2");
    // 503 而不是那句固定的 500 文案：用户要能看出「不是你这次操作有问题」。
    assert.equal(blocked.status, 503, blocked.text);
    assert.equal(blocked.body.code, "USAGE_LOG_CORRUPT", blocked.text);
    assert.match(blocked.body.message, /行/, blocked.text);
    assert.equal(blocked.text.includes(dataDir), false, "对外的文案里不能带 dataDir");
    // 运维那一份要指名到 owner：对外那句只有日期和行号，判不出是谁的账本。
    const joined = logged.join("\n");
    assert.match(joined, /\[usage\] owner=/, joined);
    assert.match(joined, /jsonl 第 \d+ 行/, joined);
  });
});

test("W11：认证失败的原因进服务端日志，但一个字都不进响应体", async () => {
  const logged = [];
  await withServer({
    generationEnv: MULTI_ENV,
    log: (line) => logged.push(line)
  }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "alice", password: PASSWORD });
    const wrong = await json(`${baseUrl}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "wrong-password" })
    });
    assert.equal(wrong.status, 401, wrong.text);
    // 「用户不存在」和「口令错」必须是同一句话，否则登录页就成了用户名查询接口。
    assert.equal(wrong.text.includes("LOGIN_PASSWORD_MISMATCH"), false, wrong.text);
    assert.equal(Object.hasOwn(wrong.body, "reason"), false, wrong.text);

    // 但知道了不说也不行：一次 schemaVersion 变更或会话目录损坏会让所有人被静默登出。
    const joined = logged.join("\n");
    assert.match(joined, /\[auth\] .* login 认证失败：LOGIN_PASSWORD_MISMATCH/, joined);
    // 会话 id、用户名、口令一个都不许进日志：会话 id 是凭证本身。
    assert.equal(joined.includes(PASSWORD), false, "口令进日志了");
    assert.equal(joined.includes("alice"), false, "用户名进日志了");
  });
});

test("W11：匿名请求的 NO_SESSION 不刷日志——常态不该把真正的事故盖住", async () => {
  const logged = [];
  await withServer({
    generationEnv: MULTI_ENV,
    log: (line) => logged.push(line)
  }, async ({ baseUrl }) => {
    assert.equal((await raw(`${baseUrl}/api/jobs`)).status, 401);
    assert.equal(logged.some((line) => line.includes("NO_SESSION")), false, logged.join("\n"));
  });
});

test("W13：Phase 0 老接口的「找不到」也是中文——用户可见文案一律中文", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const missing = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";
    const paths = [
      `/api/jobs/${missing}`,
      `/api/jobs/${missing}/diagnostic.json`,
      `/api/jobs/${missing}/validation`,
      `/api/jobs/${missing}/preview`,
      `/api/jobs/${missing}/export/project.json`,
      `/api/jobs/${missing}/files/crochetgen-pattern.json`,
      `/api/projects/${missing}`
    ];
    for (const pathname of paths) {
      const missed = await json(`${baseUrl}${pathname}`);
      assert.equal(missed.status, 404, `${pathname} ${missed.text}`);
      // 中文一个都不少，英文一个都不剩。
      assert.match(missed.body.error, /[一-龥]/, pathname);
      assert.doesNotMatch(missed.body.error, /not found/i, pathname);
    }
  });
});

test("W8：一次请求 N 份产物就占 N 笔——概念图按要的张数占，占不下整笔拒绝", async () => {
  // 上限刚好 1：要两张图的请求必须整笔被拒，而不是「先出两张再说」。
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "1" } });
  await withServer({ quotaConfig }, async ({ baseUrl, dataDir }) => {
    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "小熊" })
    });
    const refused = await json(
      `${baseUrl}/api/creative-projects/${project.body.id}/concept-assets/generate`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: "c1", roles: ["primary", "back"] })
      }
    );
    assert.equal(refused.status, 429, refused.text);
    assert.equal(refused.body.code, "USAGE_CALL_LIMIT_REACHED", refused.text);
    // 要几笔、还剩几笔都要说出来，否则用户看到「已达上限」而账面还剩一笔只会以为我们算错了。
    assert.match(refused.body.message, /2/, refused.text);
    // 被拒的请求不留下半截占位。
    assert.deepEqual(await settledCalls(dataDir, "concept-image"), []);
  });
});

test("W12：Phase 0 老接口上账本坏了同样说得出口，不是那句固定的 500 文案", async () => {
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "50" } });
  await withServer({
    quotaConfig,
    spawnGeneration: createInstantChild
  }, async ({ baseUrl, dataDir }) => {
    const upload = () => {
      const form = new FormData();
      form.append("model", new Blob([STL], { type: "model/stl" }), "cube.stl");
      form.append("targetLongestMm", "50");
      form.append("stitchesPer10cm", "20");
      form.append("roundsPer10cm", "22");
      form.append("mainAxis", "z");
      form.append("startSide", "positive");
      form.append("sourceUnit", "mm");
      return json(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    };
    assert.equal((await upload()).status, 202);

    const owners = await readdir(path.join(dataDir, "usage"));
    const files = await readdir(path.join(dataDir, "usage", owners[0]));
    const ledger = path.join(dataDir, "usage", owners[0], files[0]);
    await writeFile(ledger, `${await readFile(ledger, "utf8")}{"type":"sett`, "utf8");

    const blocked = await upload();
    // 这条路由的响应形状是 Phase 0 的 { error }，但内容同样不该被抹成固定文案：
    // 「账本坏了」是仓库自己拥有的 code，文案里只有日期与行号，没有本机路径。
    assert.equal(blocked.status, 503, blocked.text);
    assert.notEqual(JSON.parse(blocked.text).error, "服务器暂时无法处理此请求。");
    assert.match(JSON.parse(blocked.text).error, /用量日志/, blocked.text);
    assert.equal(blocked.text.includes(dataDir), false, "对外的文案里不能带 dataDir");
  });
});

test("W2/W9/W10：前端三处接线——429 说得出恢复时刻、通知说得出下一步、模式探测不产生 404", async () => {
  const app = await readFile(path.join(projectRoot, "web", "app.js"), "utf8");
  const panel = await readFile(path.join(projectRoot, "web", "session-panel.js"), "utf8");

  // W9：成本上限的 429 走 { code, message, resetsAt }，只认 body.error 会把它变成「HTTP 429」。
  assert.match(app, /body\?\.message \?\? body\?\.error/, "responseJson 必须同时认两种错误形状");
  assert.match(app, /resetsAt/, "服务端算好的恢复时刻不能在唯一的消费方这里被丢掉");

  // W2：那句通知必须说得出下一步，否则用户看到的仍是一条无法行动的消息。
  assert.match(panel, /assign-owner\.mjs list/, "通知里要写清去哪儿指派");
  assert.match(panel, /没有被删除|没有丢失/, "空列表和「数据被删掉了」必须分得开");

  // W10：模式判据是 tenancy 字段，不是 404 状态码。
  assert.match(panel, /session\.tenancy/, "模式要从 tenancy 字段读");
  assert.doesNotMatch(panel, /status\s*===\s*404/, "不许再拿 404 当模式探测手段");

  // W7：多租户下响应里没有那个全站计数，前端也不该再去读它。
  for (const [name, source] of [["app.js", app], ["session-panel.js", panel]]) {
    assert.equal(source.includes("unattributed"), false, `${name} 还在读那个跨租户计数`);
  }
});

test("W8：部件轮廓建模按该修订下的部件数占——一次请求 N 份产物不该只算一笔", async () => {
  // 上限 1：一版有两个部件的轮廓要建两份模型，必须整笔被拒。
  // 上限 2 时同一个请求就该放行，且账上真的记两笔——那才叫按份数计。
  const shapeOf = (partId) => ({
    partId,
    mainAxis: "z",
    lengthMm: 50,
    crossSection: { x: 1, y: 1 },
    profile: [
      { t: 0.0, radiusMm: 0.0 },
      { t: 0.25, radiusMm: 17.68 },
      { t: 0.5, radiusMm: 25.0 },
      { t: 0.75, radiusMm: 17.68 },
      { t: 1.0, radiusMm: 0.0 }
    ],
    caps: { start: "closed", end: "closed" },
    source: "user-entered"
  });

  const run = async (maxCalls) => {
    const quotaConfig = await loadQuotaConfig({
      env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: String(maxCalls) }
    });
    let outcome;
    await withServer({
      quotaConfig,
      spawnGeneration: createInstantChild
    }, async ({ baseUrl, dataDir }) => {
      const { base } = await readyTwoPartProject(baseUrl);
      const saved = await json(`${base}/part-shapes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shapes: [shapeOf("body"), shapeOf("head")] })
      });
      assert.equal(saved.status, 201, saved.text);
      const generated = await json(`${base}/part-shapes/${saved.body.shapes.revision}/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      });
      outcome = {
        status: generated.status,
        text: generated.text,
        settled: (await settledCalls(dataDir, "part-shape-model")).length
      };
    });
    return outcome;
  };

  const refused = await run(1);
  assert.equal(refused.status, 429, refused.text);
  assert.match(refused.text, /2/, "要几笔得说出来");
  assert.equal(refused.settled, 0, "被拒的请求不留下半截占位");

  const allowed = await run(2);
  assert.equal(allowed.status, 201, allowed.text);
  assert.equal(allowed.settled, 2, "两个部件建了两份网格（装在同一份 GLB 里），账上就该有两笔");
});

// --------------------------------------------- F 第四轮：说假话的三处、两种 null、口径与接线

const SHAPE_OF = (partId) => ({
  partId,
  mainAxis: "z",
  lengthMm: 50,
  crossSection: { x: 1, y: 1 },
  profile: [
    { t: 0.0, radiusMm: 0.0 },
    { t: 0.25, radiusMm: 17.68 },
    { t: 0.5, radiusMm: 25.0 },
    { t: 0.75, radiusMm: 17.68 },
    { t: 1.0, radiusMm: 0.0 }
  ],
  caps: { start: "closed", end: "closed" },
  source: "user-entered"
});

/** 把这一段里发出的 process warning 收下来：路由级 500 的服务端痕迹就走这条路。 */
async function withWarnings(run) {
  const warnings = [];
  const collect = (warning) => warnings.push(String(warning?.message ?? warning));
  process.on("warning", collect);
  try {
    await run(warnings);
  } finally {
    process.off("warning", collect);
  }
}

test("W1：仓储层抛的英文诊断不许发给用户——同一个 code 对外只说那句中文", () => {
  // 服务层与仓储层抛的是同一个 code、两句不同的话。对外那一句只能由这份名单说了算，
  // 否则「今天恰好都经过服务层」这件事一变，用户就会收到一句英文。
  assert.equal(
    selfOwnedMessage({
      code: "MODEL_ASSET_CORRUPTED",
      message: "model asset metadata is not valid JSON"
    }),
    "模型资产数据已损坏。"
  );
  assert.equal(
    selfOwnedMessage({
      code: "CONCEPT_ASSET_CORRUPTED",
      message: "concept asset metadata is not valid JSON"
    }),
    "概念图数据已损坏。"
  );
  // 名单里写 null 的那些是「说它自己那句」：那几个 code 全仓只有一处抛，写的就是中文。
  assert.equal(
    selfOwnedMessage({ code: "CREATIVE_PROJECT_CORRUPT", message: "创意项目的元数据不是有效的 JSON。" }),
    "创意项目的元数据不是有效的 JSON。"
  );
});

test("W1：「概念图已生成但保存失败」这条必须到得了调用方，否则那个修复对外等于没做", () => {
  assert.equal(isSelfOwnedFailure({ code: "CONCEPT_ASSET_PERSIST_FAILED" }), true);
  assert.equal(
    selfOwnedMessage({ code: "CONCEPT_ASSET_PERSIST_FAILED", message: "概念图已生成但保存失败。" }),
    "概念图已生成但保存失败。"
  );
});

test("W1：存储目录被布置坏了不算「你的数据坏了」，不进名单", () => {
  // 这三个说的是这台机器上的目录被布置坏了——那正是「服务器出问题了」本身，
  // 用户拿着它一件事也做不了；而且同一组 code 在 auth-store 里说的是另一个子系统。
  for (const code of ["SYMLINK_NOT_ALLOWED", "PATH_OUTSIDE_STORE", "INVALID_STORE_DIRECTORY"]) {
    assert.equal(isSelfOwnedFailure({ code }), false, `${code} 不该被当成用户的数据问题`);
  }
});

test("W1：模型资产坏了说的是「模型资产数据已损坏」——绕过服务层的那条路也一样", async () => {
  await withServer({ spawnGeneration: createInstantChild }, async ({ baseUrl, dataDir }) => {
    const { base } = await readyTwoPartProject(baseUrl);
    const projectId = base.slice(base.lastIndexOf("/") + 1);
    const assetsDir = path.join(dataDir, "creative-projects", projectId, "model-assets");
    const metadata = (await readdir(assetsDir)).filter((name) => name.endsWith(".json"));
    assert.ok(metadata.length > 0, "夹具里应该已经有一份模型资产");
    for (const name of metadata) await writeFile(path.join(assetsDir, name), "{坏掉的 JSON", "utf8");

    // 经服务层这一条：model-asset-service 把它翻成中文。
    const viaService = await json(`${base}/model-assets`, { method: "GET" });
    assert.equal(viaService.status, 500, viaService.text);
    assert.equal(viaService.body.code, "MODEL_ASSET_CORRUPTED", viaService.text);
    assert.equal(viaService.body.message, "模型资产数据已损坏。", viaService.text);

    // 绕过服务层这一条：submitPatternBatch 直接调 modelAssetStore.listAssets，
    // 仓储抛的是英文诊断。对外必须是同一句中文，不能变成英文，也不能变成那句固定的 500。
    const viaStore = await json(`${base}/part-tasks/patterns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stitchesPer10cm: 20, roundsPer10cm: 22 })
    });
    assert.equal(viaStore.status, 500, viaStore.text);
    assert.equal(viaStore.body.code, "MODEL_ASSET_CORRUPTED", viaStore.text);
    assert.equal(viaStore.body.message, "模型资产数据已损坏。", viaStore.text);
    assert.equal(viaStore.text.includes(dataDir), false, "对外的文案里不能带 dataDir");
  });
});

test("W2：单用户模式跑一遍任务列表，不会把多租户时期写下的归属抹平", async () => {
  // 保护来自 legacy-store 的 writeJobRecord：它在写之前现读盘上那一份，
  // 不采信调用方带来的归属戳。web-server 这一侧不再另拼一份「盘上那份」的副本，
  // 那段代码从来没有改变过结果。这条测试守的是**结果**：归属还在。
  await withServer({}, async ({ baseUrl, dataDir }) => {
    const owned = "66666666-6666-4666-8666-666666666666";
    const ownerId = "9f0d3d4a-1111-4000-8000-000000000000";
    // 状态写成 queued：服务起来后第一次读到它就会把它改成 failed 并**回写盘上**。
    // 回写才是归属可能被抹掉的那一瞬；拿一条不会被回写的记录来测，
    // 测的就只是「没人写它」，守不住任何东西。
    await seedLegacyJob(dataDir, owned, ownerId, { status: "queued" });

    const listed = await json(`${baseUrl}/api/jobs`);
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.body.items.some((job) => job.id === owned), listed.text);

    const record = JSON.parse(await readFile(path.join(dataDir, "jobs", owned, "job.json"), "utf8"));
    assert.equal(record.status, "failed", "这条记录应该真的被回写过一次");
    assert.equal(record.ownerId, ownerId, "单用户模式写一遍就把多租户写下的归属抹掉了");
    // 归属只进盘，不进对外的任务形状。
    assert.equal(Object.hasOwn(listed.body.items.find((job) => job.id === owned), "ownerId"), false);
  });
});

test("W3：读不出来的记录给的下一步是「先去修数据」，不是那条跑不通的指派提示", async () => {
  const lines = [];
  await withServer({ log: (line) => lines.push(line) }, async ({ baseUrl, dataDir }) => {
    await mkdir(path.join(dataDir, "trial-profiles"), { recursive: true });
    await writeFile(
      path.join(dataDir, "trial-profiles", "77777777-7777-4777-8777-777777777777.json"),
      "{不是 JSON",
      "utf8"
    );
    const listed = await json(`${baseUrl}/api/trial-profiles`);
    assert.equal(listed.status, 200, listed.text);
  });
  const joined = lines.join("\n");
  assert.match(joined, /LEGACY_RECORD_CORRUPT/, joined);
  assert.ok(joined.includes(OWNERSHIP_REPAIR_HINT), `坏记录要说「先去修数据」：${joined}`);
  assert.equal(
    joined.includes(OWNERSHIP_ASSIGN_HINT),
    false,
    `坏记录不该附指派提示——assign-owner 自己就拒绝指派它们：${joined}`
  );
});

test("W4：一条称重坏了，那个项目指名进 excluded，报告不再假装它是零", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    const created = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "读不出来的项目" })
    });
    assert.equal(created.status, 201, created.text);
    const weighings = path.join(dataDir, "creative-projects", created.body.id, "trial-weighings");
    await mkdir(weighings, { recursive: true });
    await writeFile(path.join(weighings, "000001.json"), "{坏掉的称重", "utf8");

    const report = await json(`${baseUrl}/api/trial-report`);
    assert.equal(report.status, 200, report.text);
    // 报告仍然回一个 projectCount，但「有一条根本读不出来」必须跟着一起说出口：
    // 不说的话，这份报告和「盘上真的一个项目都没有」逐字节相同。
    assert.deepEqual(
      report.body.cohort.excluded,
      [{
        projectId: created.body.id,
        code: "TRIAL_WEIGHING_CORRUPT",
        message: "这个项目的试钩记录读不出来，没有算进首批统计。"
      }],
      report.text
    );
  });
});

test("W5：启动清点四类都点——只有 Phase 0 老数据的部署也必须被告知", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-census-"));
  const legacyJobId = "88888888-8888-4888-8888-888888888888";
  await seedLegacyJob(dataDir, legacyJobId, null);
  await mkdir(path.join(dataDir, "trial-profiles"), { recursive: true });
  await writeFile(
    path.join(dataDir, "trial-profiles", "99999999-9999-4999-8999-999999999999.json"),
    "{读不出来的档案",
    "utf8"
  );

  const written = [];
  await reportUnattributedAtStartup({ dataDir, stderr: { write: (line) => written.push(line) } });
  const joined = written.join("");
  assert.match(joined, new RegExp(`jobs 记录 ${legacyJobId} 未列出：OWNER_MISSING`), joined);
  assert.match(joined, /trial-profiles 记录 99999999-9999-4999-8999-999999999999 未列出：LEGACY_RECORD_CORRUPT/, joined);
  assert.ok(joined.includes(OWNERSHIP_ASSIGN_HINT), joined);
  assert.ok(joined.includes(OWNERSHIP_REPAIR_HINT), joined);
  await rm(dataDir, { recursive: true, force: true });
});

test("W6：候选线材少一条时，单用户模式在响应体里指名说出来，不只写服务端日志", async () => {
  await withServer({ spawnGeneration: createInstantChild }, async ({ baseUrl, dataDir }) => {
    const { base } = await readyTwoPartProject(baseUrl);
    await mkdir(path.join(dataDir, "trial-profiles"), { recursive: true });
    await writeFile(
      path.join(dataDir, "trial-profiles", "12121212-1212-4121-8121-121212121212.json"),
      "{坏掉的档案",
      "utf8"
    );
    const derived = await json(`${base}/palette`, { method: "POST" });
    assert.equal(derived.status, 201, derived.text);

    const candidates = await json(`${base}/palette/candidates`);
    assert.equal(candidates.status, 200, candidates.text);
    assert.deepEqual(
      candidates.body.diagnostics.map((entry) => [entry.scope, entry.id, entry.code]),
      [["trial-profiles", "12121212-1212-4121-8121-121212121212", "LEGACY_RECORD_CORRUPT"]],
      candidates.text
    );
  });
});

test("W11：落到 500 的创意路由必须在服务端留下痕迹，requestId 对得上", async () => {
  await withWarnings(async (warnings) => {
    await withServer({}, async ({ baseUrl, dataDir }) => {
      const created = await json(`${baseUrl}/api/creative-projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "会坏掉的项目" })
      });
      await writeFile(
        path.join(dataDir, "creative-projects", created.body.id, "project.json"),
        "{坏掉的项目",
        "utf8"
      );
      const broken = await json(`${baseUrl}/api/creative-projects/${created.body.id}`);
      assert.equal(broken.status, 500, broken.text);
      // 固定文案那条取舍成立的前提是「运维还能从日志里查到」。绝大多数创意路由
      // 走不到最外层的 catch-all，不在这里写就等于那个 requestId 对不上任何东西。
      assert.ok(
        warnings.some((line) => line.includes(broken.body.requestId)),
        `服务端一条痕迹都没有：${JSON.stringify(warnings)}`
      );
    });
  });
});

test("W12：一条没指派的老记录不会让每次刷新都多扫一遍全站", async () => {
  const lines = [];
  await withServer({
    generationEnv: MULTI_ENV,
    log: (line) => lines.push(line)
  }, async ({ baseUrl, dataDir }) => {
    const auth = createAuth({ dataDir });
    await auth.createUser({ username: "alice", password: PASSWORD });
    const alice = await login(baseUrl, "alice");
    await seedLegacyCreativeProject(dataDir, "13131313-1313-4131-8131-131313131313");

    for (let index = 0; index < 3; index += 1) {
      const listed = await json(`${baseUrl}/api/creative-projects`, { headers: alice.headers });
      assert.equal(listed.status, 200, listed.text);
    }
  });
  const named = lines.filter((line) => line.includes("13131313-1313-4131-8131-131313131313"));
  assert.equal(named.length, 1, `三次刷新扫了 ${named.length} 遍全站：${lines.join("\n")}`);
});

test("W14：按上界占额度被拒时，文案要说清那是上界，不然看起来就是我们算错了", async () => {
  const quotaConfig = await loadQuotaConfig({ env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "1" } });
  await withServer({ quotaConfig, spawnGeneration: createInstantChild }, async ({ baseUrl }) => {
    const { base } = await readyTwoPartProject(baseUrl);
    const refused = await json(`${base}/part-tasks/patterns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stitchesPer10cm: 20, roundsPer10cm: 22 })
    });
    assert.equal(refused.status, 429, refused.text);
    assert.equal(refused.body.code, "USAGE_CALL_LIMIT_REACHED", refused.text);
    assert.match(refused.body.message, /上界/, refused.text);
    assert.match(refused.body.message, /多占的会在提交完成后当场还回/, refused.text);
  });
});

test("接线：会话存不下来时答的是 503，不是「用户名或口令不正确」——口令明明是对的", async () => {
  const lines = [];
  await withServer({ generationEnv: MULTI_ENV, log: (line) => lines.push(line) }, async ({ baseUrl, dataDir }) => {
    const auth = createAuth({ dataDir });
    await auth.createUser({ username: "alice", password: PASSWORD });
    // sessions 这个目录被一个同名文件顶了：写会话必然失败，而口令是对的。
    await writeFile(path.join(dataDir, "auth", "sessions"), "不是目录", "utf8");

    const attempt = await raw(`${baseUrl}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: PASSWORD })
    });
    assert.equal(attempt.status, 503, attempt.text);
    const body = JSON.parse(attempt.text);
    assert.equal(body.code, "SESSION_PERSIST_FAILED", attempt.text);
    assert.match(body.message, /无法保存登录状态/, attempt.text);
    // 「什么时候会好」这里不知道，不许编一个时刻让人照着排期。
    assert.equal(attempt.retryAfter, null, "不该发 Retry-After");
    assert.equal(attempt.text.includes(dataDir), false, "对外的文案里不能带 dataDir");

    // 服务端这一半：运维要能分得清「目录被同名文件顶了」（EEXIST，永远不会好）
    // 与「备份工具占着」（EBUSY，一会儿就好）——这两者的处置完全不同。
    // 这里原来打的是包装层自己的 code（AUTH_RECORD_UNWRITABLE），
    // 跟 reason 说的是同一件事，一点新信息都没有，而注释与文档都在承诺这里有 errno。
    const line = lines.find((entry) => entry.includes("会话写不进去"));
    assert.ok(line, `日志里要有这一条，实际：${lines.join(" | ")}`);
    assert.match(line, /reason=SESSION_RECORD_UNWRITABLE/, line);
    assert.match(line, /errno=E[A-Z0-9]+/, `errno= 后面要是真的 errno，实际：${line}`);
    assert.equal(line.includes("AUTH_RECORD_UNWRITABLE"), false, "打的是包装层的 code，不是 errno");
    assert.equal(line.includes(dataDir), false, "日志里也不能带 dataDir");
  });
});

test("接线：概念图一次调用出 N 张共用一份用量，账上是一条 count=N 的条目且用量已知", async () => {
  const quotaConfig = await loadQuotaConfig({
    env: {
      CROCHETGEN_USAGE_MAX_TOKENS_PER_DAY: "1000",
      CROCHETGEN_USAGE_ON_UNKNOWN_USAGE: "deny"
    }
  });
  const fake = createFakeConceptProvider();
  const conceptProvider = {
    async generateConcepts(input) {
      const result = await fake.generateConcepts(input);
      return { ...result, usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 } };
    }
  };
  await withServer({ quotaConfig, conceptProvider }, async ({ baseUrl, dataDir }) => {
    const project = await json(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "小熊" })
    });
    const base = `${baseUrl}/api/creative-projects/${project.body.id}`;
    const draft = await json(`${base}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: null, designSpec: DESIGN_SPEC })
    });
    assert.equal(draft.status, 201, draft.text);
    await fetch(`${base}/design-revisions/${draft.body.revision}/confirm`, { method: "POST" });

    const first = await json(`${base}/concept-assets/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "c1", roles: ["primary", "back"] })
    });
    assert.equal(first.status, 201, first.text);

    // 账上是**一条** count=2 的条目：这两张共用厂商报的这一份用量。
    const entries = (await usageLines(dataDir))
      .filter((line) => line.type === "settle")
      .flatMap((line) => line.calls ?? [])
      .filter((call) => call.kind === "concept-image");
    assert.equal(entries.length, 1, JSON.stringify(entries));
    assert.equal(entries[0].count, 2, JSON.stringify(entries));
    assert.equal(entries[0].usage.totalTokens, 30, JSON.stringify(entries));
    // 计次仍然按产物份数：两张图就是两笔。
    assert.equal((await settledCalls(dataDir, "concept-image")).length, 2);

    // 这两笔的用量是**已知**的，所以 onUnknownUsage=deny 不该把下一次挡下来。
    // 旧写法把第二笔记成 null＝不知道，当天就退成下界，同一个 owner 后面全被拒。
    const second = await json(`${base}/concept-assets/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "c2", roles: ["primary", "back"] })
    });
    assert.equal(second.status, 201, second.text);
  });
});

test("接线：本机建模的用量是「不适用」，不是「不知道」——两种 null 必须分得清", async () => {
  const quotaConfig = await loadQuotaConfig({
    env: {
      CROCHETGEN_USAGE_MAX_TOKENS_PER_DAY: "1000",
      CROCHETGEN_USAGE_ON_UNKNOWN_USAGE: "deny"
    }
  });
  await withServer({
    quotaConfig,
    spawnGeneration: createInstantChild
  }, async ({ baseUrl, dataDir }) => {
    const { base } = await readyTwoPartProject(baseUrl);
    const saved = await json(`${base}/part-shapes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shapes: [SHAPE_OF("body"), SHAPE_OF("head")] })
    });
    assert.equal(saved.status, 201, saved.text);
    const generated = await json(`${base}/part-shapes/${saved.body.shapes.revision}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(generated.status, 201, generated.text);

    const entries = (await usageLines(dataDir))
      .filter((line) => line.type === "settle")
      .flatMap((line) => line.calls ?? [])
      .filter((call) => call.kind === "part-shape-model");
    assert.equal(entries.length, 1, JSON.stringify(entries));
    assert.equal(entries[0].count, 2, JSON.stringify(entries));
    // 这条链路上没有厂商，「token 用量」这件事**不适用**——不是「厂商没报，不知道」。
    assert.equal(entries[0].usage, "not-applicable", JSON.stringify(entries));

    // 所以 onUnknownUsage=deny 不该因为它把当天判成下界，把后面的调用全挡下来。
    const batch = await json(`${base}/part-tasks/patterns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stitchesPer10cm: 20, roundsPer10cm: 22 })
    });
    assert.notEqual(batch.status, 429, batch.text);
  });
});

test("接线：登录页只在 401 时说「你填的不对」，503 不能把输入框标成错的", async () => {
  const source = await readFile(path.join(projectRoot, "web", "login.js"), "utf8");
  // 服务端现在会回两种 503（登录服务繁忙、会话存不下），那两种里口令都是对的。
  // 无条件给输入框标 aria-invalid 等于对屏幕阅读器说「你填错了」，
  // 而他改多少遍都不会好。兜底文案同理：只有 401 能说「口令不正确」。
  assert.match(source, /blameInput: response\.status === 401/, "aria-invalid 必须按状态码分开判");
  assert.match(
    source,
    /response\.status === 401\s*\n?\s*\? "用户名或口令不正确。"/,
    "服务端没给 JSON 时的兜底文案也得看状态码"
  );
});
