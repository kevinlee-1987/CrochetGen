// 生成超时保护。
//
// 生成器跑在子进程里，所以卡住不会挂死服务进程——但任务会**永远停在 running**：
// 轮询的人永远等不到结果，子进程一直占着 CPU。比失败更糟，因为失败至少是个结论。
//
// 这条以前记在 TASKS 的 Someday 里（Phase 0 既有行为，见 phase-c-acceptance 第 8 节）。
// 这里用一个永不退出的假子进程把它测出来。

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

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

/** 一个永远不退出的子进程：正是「引擎卡住了」的样子。 */
function createHangingChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.resume = () => {};
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    // 真实子进程被杀掉之后会以非零码退出。
    setImmediate(() => child.emit("exit", 143));
    return true;
  };
  return child;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function submit(baseUrl) {
  const form = new FormData();
  form.append("model", new Blob([STL], { type: "model/stl" }), "cube.stl");
  form.append("targetLongestMm", "50");
  form.append("stitchesPer10cm", "20");
  form.append("roundsPer10cm", "22");
  form.append("mainAxis", "z");
  form.append("startSide", "positive");
  form.append("sourceUnit", "mm");
  const response = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text };
}

async function settle(baseUrl, jobId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/jobs/${jobId}`, { cache: "no-store" });
    const job = await response.json();
    if (job.status !== "running" && job.status !== "queued") return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("任务一直没有离开 running——超时保护没有生效");
}

async function withHangingServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-timeout-"));
  const children = [];
  const server = createCrochetGenServer({
    dataDir,
    generationTimeoutMs: 120,
    spawnGeneration: () => {
      const child = createHangingChild();
      children.push(child);
      return child;
    }
  });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir, children });
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("卡住的生成会被停掉，任务判失败而不是永远停在 running", async () => {
  await withHangingServer(async ({ baseUrl, children }) => {
    const submitted = await submit(baseUrl);
    assert.equal(submitted.status, 202, submitted.text);

    const job = await settle(baseUrl, submitted.body.jobId ?? submitted.body.id);
    assert.equal(job.status, "failed");
    assert.equal(children[0].killed, true, "子进程必须被杀掉，否则它会一直占着 CPU");
  });
});

test("超时的诊断和「生成器报错」分开——两者该做的事不同", async () => {
  await withHangingServer(async ({ baseUrl, dataDir }) => {
    const submitted = await submit(baseUrl);
    const jobId = submitted.body.jobId ?? submitted.body.id;
    await settle(baseUrl, jobId);

    const diagnostic = JSON.parse(await readFile(
      path.join(dataDir, "jobs", jobId, "crochetgen-diagnostic.json"),
      "utf8"
    ));
    assert.equal(diagnostic.error.code, "GENERATOR_TIMEOUT");
    assert.equal(diagnostic.error.stage, "generation");
    // 报错时用户能照着诊断改模型；超时说明这组参数根本没跑完，改模型不一定有用。
    assert.match(diagnostic.error.message, /秒仍未完成/);
    assert.match(diagnostic.error.nextAction, /目标尺寸|主轴/);
  });
});

test("超时的任务不会被当成成功——不产出可试钩图解", async () => {
  await withHangingServer(async ({ baseUrl }) => {
    const submitted = await submit(baseUrl);
    const jobId = submitted.body.jobId ?? submitted.body.id;
    const job = await settle(baseUrl, jobId);
    assert.equal(job.status, "failed");
    assert.notEqual(job.physicalStatus, "awaiting-trial");

    // 结果文件不该被当成可下载的产物。
    const pattern = await fetch(`${baseUrl}/api/jobs/${jobId}/files/crochetgen-pattern.json`);
    assert.notEqual(pattern.status, 200);
  });
});

test("诊断里不泄漏本机路径", async () => {
  await withHangingServer(async ({ baseUrl, dataDir }) => {
    const submitted = await submit(baseUrl);
    const jobId = submitted.body.jobId ?? submitted.body.id;
    await settle(baseUrl, jobId);
    const raw = await readFile(path.join(dataDir, "jobs", jobId, "crochetgen-diagnostic.json"), "utf8");
    assert.ok(!raw.includes(dataDir), "诊断是给用户看的，不该带本机路径");
    assert.ok(!/[A-Za-z]:\\\\/.test(raw));
  });
});

test("超时可以由环境变量配置——它是资源上限，不是领域阈值", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-timeout-env-"));
  const children = [];
  const server = createCrochetGenServer({
    dataDir,
    generationEnv: { ...process.env, CROCHETGEN_GENERATION_TIMEOUT_MS: "100" },
    spawnGeneration: () => {
      const child = createHangingChild();
      children.push(child);
      return child;
    }
  });
  const baseUrl = await listen(server);
  try {
    const submitted = await submit(baseUrl);
    const job = await settle(baseUrl, submitted.body.jobId ?? submitted.body.id);
    assert.equal(job.status, "failed");
    assert.equal(children[0].killed, true);
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("正常退出的生成不受超时影响，也不留下悬着的定时器", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-timeout-ok-"));
  const children = [];
  const server = createCrochetGenServer({
    dataDir,
    generationTimeoutMs: 5000,
    spawnGeneration: () => {
      const child = createHangingChild();
      children.push(child);
      // 立刻以非零码退出：走的是普通失败路径，不是超时路径。
      setImmediate(() => child.emit("exit", 1));
      return child;
    }
  });
  const baseUrl = await listen(server);
  try {
    const submitted = await submit(baseUrl);
    const jobId = submitted.body.jobId ?? submitted.body.id;
    const job = await settle(baseUrl, jobId);
    assert.equal(job.status, "failed");
    assert.equal(children[0].killed, false, "自己退了就不该再去杀它");

    const diagnostic = JSON.parse(await readFile(
      path.join(dataDir, "jobs", jobId, "crochetgen-diagnostic.json"),
      "utf8"
    ));
    // 先确认真的读到了一份诊断——否则这条断言会靠 undefined !== 字符串空过。
    assert.ok(diagnostic.error?.code, "普通失败也应当留下诊断");
    assert.notEqual(diagnostic.error.code, "GENERATOR_TIMEOUT", "普通失败不该被说成超时");
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});
