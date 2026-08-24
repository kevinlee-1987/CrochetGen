// D-11：项目包的 HTTP 接口。
//
// 一致性在 tests/project-package-service.test.mjs 里逐条测过，这里管接口那一层：
// 路由、响应头、ZIP 真的是一个能被解开的 ZIP，以及缺口能不能一路传到接口上。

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
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-package-api-"));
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
    body: JSON.stringify({ name: "项目包" })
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

/** 只够本测试用的 store 模式 ZIP 读取器。 */
function zipNames(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50, "结尾必须是中央目录结束记录");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const names = [];
  const decoder = new TextDecoder();
  for (let index = 0; index < count; index += 1) {
    const nameLength = view.getUint16(offset + 28, true);
    names.push(decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)));
    offset += 46 + nameLength;
  }
  return names;
}

test("没有已确认部件计划时两个接口都给 409", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const asJson = await json(await fetch(`${base}/package.json`));
    assert.equal(asJson.status, 409, asJson.text);
    assert.equal(asJson.body.code, "PART_PLAN_NOT_CONFIRMED");
    assert.equal((await fetch(`${base}/package.zip`)).status, 409);
  });
});

test("图解还没跑出来时照样导得出草稿，缺口写在包里", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const response = await fetch(`${base}/package.json`);
    const pkg = await json(response);
    assert.equal(pkg.status, 200, pkg.text);
    assert.equal(pkg.body.completeness.complete, false);

    const areas = pkg.body.completeness.missing.map((gap) => gap.area);
    assert.ok(areas.includes("patterns"), "缺图解要说");
    assert.ok(areas.includes("bom"), "没算 BOM 要说");
    assert.equal(pkg.body.bom, null);
    assert.equal(pkg.body.design.name, "坐姿小狐狸");
  });
});

test("package.json 是 UTF-8 JSON，中文原样回来", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const response = await fetch(`${base}/package.json`);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.match(response.headers.get("content-type"), /charset=utf-8/);
    const pkg = await response.json();
    assert.equal(pkg.partPlan.parts[0].name, "身体");
  });
});

test("package.zip 是可解开的 ZIP，带下载头", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const response = await fetch(`${base}/package.zip`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/zip");
    assert.match(response.headers.get("content-disposition"), /^attachment; filename="crochetgen-/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");

    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(response.headers.get("content-length"), String(bytes.length));
    assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04], "开头是 PK\\x03\\x04");
    const names = zipNames(bytes);
    assert.ok(names.includes("project-package.json"));
    assert.ok(names.includes("README.txt"));
  });
});

test("ZIP 里那份和 package.json 返回的除生成时间外完全一致", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const fromJson = await (await fetch(`${base}/package.json`)).json();
    const bytes = new Uint8Array(await (await fetch(`${base}/package.zip`)).arrayBuffer());

    // 从 ZIP 里把顶层那份取出来。
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = bytes.length - 22;
    const centralOffset = view.getUint32(eocd + 16, true);
    const localOffset = view.getUint32(centralOffset + 42, true);
    const size = view.getUint32(centralOffset + 24, true);
    const nameLength = view.getUint16(localOffset + 26, true);
    const extraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + nameLength + extraLength;
    const fromZip = JSON.parse(new TextDecoder().decode(bytes.subarray(start, start + size)));

    // 生成时间是两次请求各自的当下，其余必须一模一样。
    assert.deepEqual({ ...fromZip, generatedAt: null }, { ...fromJson, generatedAt: null });
  });
});

test("不存在的项目给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = `${baseUrl}/api/creative-projects/99999999-9999-4999-8999-999999999999`;
    assert.equal((await fetch(`${base}/package.json`)).status, 404);
    assert.equal((await fetch(`${base}/package.zip`)).status, 404);
  });
});

test("项目包是只读的，不接受 POST/PUT/DELETE", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    for (const method of ["POST", "PUT", "DELETE"]) {
      assert.equal((await fetch(`${base}/package.zip`, { method })).status, 404, `${method} 不该被接受`);
      assert.equal((await fetch(`${base}/package.json`, { method })).status, 404);
    }
  });
});
