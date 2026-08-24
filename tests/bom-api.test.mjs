// D-09：BOM 的 HTTP 接口。
//
// 计算本身在 tests/bom-service.test.mjs 里逐条测过，这里只管接口那一层：
// 路由对不对、错误映射成什么状态码、推导字段有没有随响应一起给出去，
// 以及总览里的 BOM 那一环是不是真的开始产出了。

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
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-bom-api-"));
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
    body: JSON.stringify({ name: "BOM" })
  }));
  return `${baseUrl}/api/creative-projects/${created.body.id}`;
}

async function confirmedProject(baseUrl) {
  const base = await createProject(baseUrl);
  const draft = await json(await fetch(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  await fetch(`${base}/design-revisions/${draft.body.revision}/confirm`, { method: "POST" });
  return base;
}

/** 部件计划要确认，得先选定一张概念图——这是 Phase B 定下的前置条件。 */
async function confirmedPlan(baseUrl) {
  const base = await confirmedProject(baseUrl);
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
  assert.equal(plan.status, 201, plan.text);
  const confirmed = await json(await fetch(
    `${base}/part-plan/revisions/${plan.body.revision}/confirm`,
    { method: "POST" }
  ));
  assert.equal(confirmed.status, 200, confirmed.text);
  return base;
}

test("还没算过 BOM 时 GET 给 404，而不是一份空 BOM", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const missing = await json(await fetch(`${base}/bom`));
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body.code, "BOM_NOT_FOUND");
  });
});

test("没有已确认部件计划时拒绝计算，状态码是 409 而不是 500", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const rejected = await json(await fetch(`${base}/bom`, { method: "POST" }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "PART_PLAN_NOT_CONFIRMED");
    // 错误必须说清楚下一步该做什么，而不只是「不行」。
    assert.match(rejected.body.message, /部件计划/);
  });
});

test("部件计划确认了但还没有调色板时，拒绝的理由是调色板", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const rejected = await json(await fetch(`${base}/bom`, { method: "POST" }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "PALETTE_NOT_FOUND");
  });
});

test("有调色板但图解还没跑出来时，点名是哪个部件缺图解", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const palette = await json(await fetch(`${base}/palette`, { method: "POST" }));
    assert.equal(palette.status, 201, palette.text);

    const rejected = await json(await fetch(`${base}/bom`, { method: "POST" }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "PATTERNS_INCOMPLETE");
    assert.match(rejected.body.message, /body/, "要点名是哪个部件");
  });
});

test("不存在的修订号给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const missing = await json(await fetch(`${base}/bom/revisions/7`));
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body.code, "BOM_NOT_FOUND");
  });
});

test("不存在的项目给 404，不泄漏是不是存在过", async () => {
  await withServer(async ({ baseUrl }) => {
    const url = `${baseUrl}/api/creative-projects/99999999-9999-4999-8999-999999999999/bom`;
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(url, { method: "POST" })).status, 404);
  });
});

test("BOM 路由不接受 PUT/DELETE——修订是不可变的，没有「改一份 BOM」这回事", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const response = await fetch(`${base}/bom`, { method });
      assert.equal(response.status, 404, `${method} 不该被当成合法操作`);
    }
  });
});

test("总览里的 BOM 那一环在算过之前是空的，阶段是未开始", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedProject(baseUrl);
    const overview = await json(await fetch(`${base}/overview`));
    assert.equal(overview.status, 200, overview.text);
    assert.equal(overview.body.chain.bom, null, "没算过就是没有，不是一份零值 BOM");
    assert.equal(overview.body.downstreamState.bom, "not-started");
    // Phase D 的装配版本化还没做，这里仍然如实留空。
    assert.equal(overview.body.downstreamState.assembly, "not-started");
  });
});
