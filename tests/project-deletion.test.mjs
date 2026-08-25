// 删除一个创意项目及其全部数据（PRD §18.3 的删除权）。
//
// 这一组守的三条，每一条都对应一种「以为删了其实没删」或者「删错了」：
//
// 1. **项目目录之外的数据不能被漏掉。** 生成任务落在 `jobs/<id>/`，
//    只删项目目录，图解产物、输入模型、诊断日志会全部留下。
// 2. **别人还在用的生成任务不能删。** Phase 0 的多部件项目按 jobId 锁定结果版本，
//    漏掉这一处会把一个老玩偶项目的图解抽掉，而它看起来一切正常直到有人去下载。
// 3. **新增一类数据而忘了告诉删除这一侧，测试要红。** 不是等到有人问
//    「为什么删了还在」。

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PROJECT_DATA_KINDS,
  inventoryProject,
  deleteProjectData,
  uncountedDirectories
} from "../src/project-deletion.mjs";
import { createCrochetGenServer } from "../src/web-server.mjs";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PATTERN_JOB = "33333333-3333-4333-8333-333333333333";
const MODEL_JOB = "44444444-4444-4444-8444-444444444444";

async function seed() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-deletion-"));
  const projectDirectory = path.join(dataDir, "creative-projects", PROJECT);
  const write = async (relative, value) => {
    const target = path.join(projectDirectory, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(value), "utf8");
  };
  await write("project.json", { id: PROJECT, name: "小狐狸" });
  await write("conversations/c1.json", { id: "c1" });
  await write("design-revisions/000001.json", { revision: 1 });
  await write("concept-assets/a1.json", { id: "a1" });
  await write("bom/000001.json", { revision: 1 });
  await write("trial-weighings/000001.json", { revision: 1 });
  await write("part-tasks/t1.json", {
    id: "t1",
    patternJobId: PATTERN_JOB,
    modelJobId: MODEL_JOB
  });
  // 生成任务在项目目录**之外**——只删项目目录的话，这里的东西全部留下。
  for (const jobId of [PATTERN_JOB, MODEL_JOB]) {
    await mkdir(path.join(dataDir, "jobs", jobId, "result"), { recursive: true });
    await writeFile(path.join(dataDir, "jobs", jobId, "job.json"), JSON.stringify({ id: jobId }), "utf8");
    await writeFile(path.join(dataDir, "jobs", jobId, "input.stl"), "solid x endsolid x", "utf8");
  }
  return { dataDir, projectDirectory };
}

const inventoryOf = ({ dataDir, projectDirectory }) =>
  inventoryProject({ dataDir, projectId: PROJECT, projectDirectory });

test("盘点数得出每一类数据——删除留痕要说得出删了什么", async () => {
  const seeded = await seed();
  try {
    const inventory = await inventoryOf(seeded);
    assert.deepEqual(inventory.counts, {
      对话: 1,
      设计修订: 1,
      概念图: 1,
      部件任务: 1,
      "BOM 修订": 1,
      试钩称重: 1
    });
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

test("**项目目录之外的生成任务也被删掉**——只删目录会把图解与输入模型全留下", async () => {
  const seeded = await seed();
  try {
    const inventory = await inventoryOf(seeded);
    assert.deepEqual(inventory.jobs.deletable.sort(), [PATTERN_JOB, MODEL_JOB].sort());

    await deleteProjectData({ ...seeded, projectId: PROJECT, inventory });

    assert.deepEqual(await readdir(path.join(seeded.dataDir, "creative-projects")), []);
    assert.deepEqual(await readdir(path.join(seeded.dataDir, "jobs")), [], "生成任务目录要空掉");
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

test("**两个 job 字段都要看**：只看 patternJobId 会把模型那次生成留在盘上", async () => {
  const seeded = await seed();
  try {
    const inventory = await inventoryOf(seeded);
    assert.ok(inventory.jobs.deletable.includes(MODEL_JOB), "modelJobId 指的那次生成也要算进来");
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

// ---- 别人还在用的不能删 ----

test("**别的创意项目还在引用的生成任务要保留**", async () => {
  const seeded = await seed();
  try {
    const otherTasks = path.join(seeded.dataDir, "creative-projects", OTHER, "part-tasks");
    await mkdir(otherTasks, { recursive: true });
    await writeFile(path.join(otherTasks, "t9.json"), JSON.stringify({ patternJobId: PATTERN_JOB }), "utf8");

    const inventory = await inventoryOf(seeded);
    assert.deepEqual(inventory.jobs.keptForOthers, [PATTERN_JOB]);
    assert.deepEqual(inventory.jobs.deletable, [MODEL_JOB]);

    await deleteProjectData({ ...seeded, projectId: PROJECT, inventory });
    assert.deepEqual(await readdir(path.join(seeded.dataDir, "jobs")), [PATTERN_JOB]);
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

test("**Phase 0 的多部件项目按 jobId 锁定了结果版本，那些也不能删**", async () => {
  const seeded = await seed();
  try {
    // 漏掉这一处，删一个创意项目会把一个老玩偶项目的图解抽掉，
    // 而那个项目看起来一切正常，直到有人去下载。
    const legacy = path.join(seeded.dataDir, "projects");
    await mkdir(legacy, { recursive: true });
    await writeFile(
      path.join(legacy, "old.json"),
      JSON.stringify({ id: "old", parts: [{ jobId: MODEL_JOB }] }),
      "utf8"
    );
    const inventory = await inventoryOf(seeded);
    assert.deepEqual(inventory.jobs.keptForOthers, [MODEL_JOB]);
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

test("多部件项目读不出来时**当作它引用了全部**——删错了没法撤销，留下了还能再删", async () => {
  const seeded = await seed();
  try {
    const legacy = path.join(seeded.dataDir, "projects");
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, "broken.json"), "{ 坏掉的", "utf8");
    const inventory = await inventoryOf(seeded);
    assert.equal(inventory.jobs.deletable.length, 0, "拿不准就一个都不删");
    assert.equal(inventory.jobs.keptForOthers.length, 2);
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

test("部件任务读不出来时拒绝删除——把它引用的生成任务判成无人使用是危险的", async () => {
  const seeded = await seed();
  try {
    await writeFile(path.join(seeded.projectDirectory, "part-tasks", "bad.json"), "{ 坏掉的", "utf8");
    await assert.rejects(
      () => inventoryOf(seeded),
      (error) => error.code === "PART_TASK_UNREADABLE"
    );
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

// ---- 新增数据类型时要红 ----

test("**盘点表没覆盖到的子目录要被报出来**，而不是悄悄少数一类", async () => {
  const seeded = await seed();
  try {
    await mkdir(path.join(seeded.projectDirectory, "brand-new-thing"), { recursive: true });
    assert.deepEqual(await uncountedDirectories(seeded.projectDirectory), ["brand-new-thing"]);
  } finally {
    await rm(seeded.dataDir, { recursive: true, force: true });
  }
});

test("跑完一条真实流程之后，项目目录里不会冒出盘点表以外的东西", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-deletion-live-"));
  const server = createCrochetGenServer({ dataDir });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await (await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "小狐狸", initialIdea: "做一只橙色的小狐狸" })
    })).json();
    await fetch(`${baseUrl}/api/creative-projects/${created.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "再胖一点。", requestId: "req-1", baseDesignRevision: null })
    });
    const directory = path.join(dataDir, "creative-projects", created.id);
    const extra = await uncountedDirectories(directory);
    assert.deepEqual(
      extra,
      [],
      `项目目录里出现了盘点表没覆盖的子目录：${extra.join("、")}。`
      + `新增一类数据要同时加进 PROJECT_DATA_KINDS，否则删除留痕会少数一类。`
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("盘点表里的名字都是给人看的中文——它会原样出现在删除留痕里", () => {
  for (const [directory, label] of Object.entries(PROJECT_DATA_KINDS)) {
    assert.match(directory, /^[a-z-]+$/, directory);
    assert.ok(label.length > 0, directory);
  }
});

// ---- HTTP 层 ----

async function withProject(run, options = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-delete-api-"));
  const lines = [];
  const server = createCrochetGenServer({ dataDir, log: (line) => lines.push(line), ...options });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await (await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "会被删掉的小狐狸" })
    })).json();
    await run({ baseUrl, dataDir, projectId: created.id, lines });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
}

const remove = (baseUrl, projectId, body) => fetch(`${baseUrl}/api/creative-projects/${projectId}`, {
  method: "DELETE",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body)
});

test("**项目名打错就不删**——删除不可撤销，一个只需点一下的按钮迟早会被误点", async () => {
  await withProject(async ({ baseUrl, projectId, dataDir }) => {
    const refused = await remove(baseUrl, projectId, { confirmName: "别的名字" });
    // body 只能读一次：断言消息里顺手 await text()、后面再 json() 会炸。
    const text = await refused.text();
    assert.equal(refused.status, 400, text);
    const body = JSON.parse(text);
    assert.equal(body.code, "DELETE_CONFIRMATION_MISMATCH");
    // 要把正确的名字说出来，否则用户只能猜自己打错在哪。
    assert.match(body.message, /会被删掉的小狐狸/);
    // 而且项目还在。
    assert.deepEqual(await readdir(path.join(dataDir, "creative-projects")), [projectId]);
  });
});

test("名字对上就真的删掉，且盘上一个字节都不剩", async () => {
  await withProject(async ({ baseUrl, projectId, dataDir }) => {
    const done = await remove(baseUrl, projectId, { confirmName: "会被删掉的小狐狸" });
    assert.equal(done.status, 200, await done.text());
    assert.deepEqual(await readdir(path.join(dataDir, "creative-projects")), []);
    // 删掉之后再读要 404，不是「归档了但还在」。
    const gone = await fetch(`${baseUrl}/api/creative-projects/${projectId}`);
    assert.equal(gone.status, 404);
  });
});

test("**删除留痕说得出删了什么，但不含被删的内容**", async () => {
  await withProject(async ({ baseUrl, projectId, lines }) => {
    await remove(baseUrl, projectId, { confirmName: "会被删掉的小狐狸" });
    const line = lines.find((entry) => entry.includes("[deletion]"));
    assert.ok(line, `留痕要有这一条：${lines.join(" | ")}`);
    assert.match(line, new RegExp(projectId), "要说得出删的是哪个项目");
    // 留痕是为了出事时答得出发生过什么，不是把数据换个地方存着。
    assert.equal(line.includes("会被删掉的小狐狸"), false, "项目名是用户内容，不进留痕");
  });
});

test("删之前能先看会删掉什么——盘点不改任何东西", async () => {
  await withProject(async ({ baseUrl, projectId, dataDir }) => {
    const preview = await (await fetch(`${baseUrl}/api/creative-projects/${projectId}/deletion-preview`)).json();
    assert.equal(preview.project.name, "会被删掉的小狐狸");
    assert.ok(Object.hasOwn(preview, "counts"));
    assert.ok(Object.hasOwn(preview, "jobs"));
    // 看一眼不该动数据。
    assert.deepEqual(await readdir(path.join(dataDir, "creative-projects")), [projectId]);
  });
});

test("**别人的项目删不掉**，而且答的是 404 不是 403", async () => {
  const { createAuth } = await import("../src/auth.mjs");
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-delete-tenant-"));
  const server = createCrochetGenServer({ dataDir, generationEnv: { CROCHETGEN_TENANCY: "multi" } });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const auth = createAuth({ dataDir });
    for (const name of ["alice", "bob"]) {
      await auth.createUser({ username: name, password: "correct-horse-battery" });
    }
    const login = async (username) => {
      const response = await fetch(`${baseUrl}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: "correct-horse-battery" })
      });
      return response.headers.getSetCookie()[0].split(";")[0];
    };
    const aliceCookie = await login("alice");
    const project = await (await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: aliceCookie },
      body: JSON.stringify({ name: "爱丽丝的小熊" })
    })).json();

    const bobCookie = await login("bob");
    const refused = await fetch(`${baseUrl}/api/creative-projects/${project.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", cookie: bobCookie },
      body: JSON.stringify({ confirmName: "爱丽丝的小熊" })
    });
    // 403 会泄漏「这个 id 存在」。
    assert.equal(refused.status, 404, await refused.text());
    // 而且没被删掉。
    assert.deepEqual(await readdir(path.join(dataDir, "creative-projects")), [project.id]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});
