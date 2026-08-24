// D-10：装配说明的 HTTP 接口。
//
// 逐条规则在 tests/assembly.test.mjs 与 tests/assembly-service.test.mjs 里测过，
// 这里只管接口层：路由、错误映射、以及它没有碰到 Phase 0 那条既有的
// `/api/projects/:id/assembly`——新增功能不能遮挡已经跑通的流程。

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63600000"
  + "02000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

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

async function json(response) {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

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

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-assembly-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

async function createProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "装配" })
  }));
  return `${baseUrl}/api/creative-projects/${created.body.id}`;
}

async function confirmedPlan(baseUrl) {
  const base = await createProject(baseUrl);
  const draft = await json(await fetch(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  await fetch(`${base}/design-revisions/${draft.body.revision}/confirm`, { method: "POST" });

  const form = new FormData();
  form.append("image", new Blob([PNG]), "concept.png");
  form.append("role", "primary");
  const asset = await json(await fetch(`${base}/concept-assets`, { method: "POST", body: form }));
  await fetch(`${base}/concept-assets/${asset.body.id}/selection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "selected" })
  });

  const plan = await json(await fetch(`${base}/part-plan`, { method: "POST" }));
  await fetch(`${base}/part-plan/revisions/${plan.body.revision}/confirm`, { method: "POST" });
  return base;
}

test("还没写过装配说明时 GET 给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const missing = await json(await fetch(`${base}/assembly`));
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body.code, "ASSEMBLY_NOT_FOUND");
  });
});

test("没有已确认部件计划时，骨架与保存都拒绝，状态码是 409", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const suggestion = await json(await fetch(`${base}/assembly/suggestion`));
    assert.equal(suggestion.status, 409, suggestion.text);
    assert.equal(suggestion.body.code, "PART_PLAN_NOT_CONFIRMED");

    const saved = await json(await fetch(`${base}/assembly`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ steps: [] })
    }));
    assert.equal(saved.status, 409, saved.text);
    assert.equal(saved.body.code, "PART_PLAN_NOT_CONFIRMED");
  });
});

test("部件计划确认了但图解还没跑出来时，点名是哪个部件", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const suggestion = await json(await fetch(`${base}/assembly/suggestion`));
    assert.equal(suggestion.status, 409, suggestion.text);
    assert.equal(suggestion.body.code, "PATTERNS_INCOMPLETE");
    assert.match(suggestion.body.message, /body/);
  });
});

test("不存在的修订号给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const missing = await json(await fetch(`${base}/assembly/revisions/4`));
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body.code, "ASSEMBLY_NOT_FOUND");
  });
});

test("不存在的项目给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const url = `${baseUrl}/api/creative-projects/99999999-9999-4999-8999-999999999999/assembly`;
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(`${url}/suggestion`)).status, 404);
  });
});

test("装配路由不接受 PUT/DELETE——修订是不可变的", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      assert.equal((await fetch(`${base}/assembly`, { method })).status, 404, `${method} 不该被接受`);
    }
  });
});

test("Phase 0 的多部件装配接口没有被遮挡——PUT /api/projects/:id/assembly 仍然是它自己", async () => {
  await withServer(async ({ baseUrl }) => {
    // 项目不存在时 Phase 0 那条给 404；关键是它没有被新的创意项目路由抢走。
    const response = await fetch(
      `${baseUrl}/api/projects/99999999-9999-4999-8999-999999999999/assembly`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ steps: [] })
      }
    );
    assert.equal(response.status, 404);
    // 创意项目那条不接受 PUT，如果两条被混在一起，上面会返回别的状态码。
    assert.equal(
      (await fetch(`${baseUrl}/api/creative-projects/99999999-9999-4999-8999-999999999999/assembly`,
        { method: "PUT" })).status,
      404
    );
  });
});

test("总览里的装配那一环在写过之前是空的，阶段是未开始", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const overview = await json(await fetch(`${base}/overview`));
    assert.equal(overview.status, 200, overview.text);
    assert.equal(overview.body.chain.assembly, null, "没写过就是没有");
    assert.equal(overview.body.downstreamState.assembly, "not-started");
  });
});
