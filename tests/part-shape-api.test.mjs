// F-11：轮廓 → 模型资产 → 图解，一条不需要建模软件的本机闭环。
//
// 这个文件里最要紧的一条是**生成的模型走和上传完全同一道门**：
// 它必须经过标准化、语义映射和门禁，而不是被直接塞进部件任务。
// 门禁是「不通过就不产出可试钩图解」这条规矩的唯一实现处；
// 开第二条通路，就等于开了一个可以绕过它的口子，而那个口子迟早会被走。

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

// 目标尺寸取既有引擎已知能生成的那一组：50 毫米、主轴 z、正向起针。
const COMPLETE_SPEC = {
  name: "轮廓小球",
  promptSummary: "一个用来跑轮廓闭环的橙色小球。",
  targetDimensionsMm: { height: 60, width: 60, depth: 60 },
  style: ["简单"],
  pose: "站姿",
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

// 半径 25 毫米的球：2 × 25 × 1 = 50，与 targetDimensionsMm 的 x/y 对得上。
const bodyShape = (overrides = {}) => ({
  partId: "body",
  mainAxis: "z",
  lengthMm: 50,
  crossSection: { x: 1, y: 1 },
  profile: [
    { t: 0.0, radiusMm: 0.0 },
    { t: 0.125, radiusMm: 9.57 },
    { t: 0.25, radiusMm: 17.68 },
    { t: 0.375, radiusMm: 23.1 },
    { t: 0.5, radiusMm: 25.0 },
    { t: 0.625, radiusMm: 23.1 },
    { t: 0.75, radiusMm: 17.68 },
    { t: 0.875, radiusMm: 9.57 },
    { t: 1.0, radiusMm: 0.0 }
  ],
  caps: { start: "closed", end: "closed" },
  source: "user-entered",
  ...overrides
});

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-shape-api-"));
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
    body: JSON.stringify({ name: "轮廓" })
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

const post = (url, body) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body)
});

// ---- 最要紧的一条 ----

test("**生成的模型走和上传同一道门**：标准化、语义映射、门禁一个都不少", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const saved = await json(await post(`${base}/part-shapes`, { shapes: [bodyShape()] }));
    assert.equal(saved.status, 201, saved.text);

    const generated = await json(await post(`${base}/part-shapes/${saved.body.shapes.revision}/model`));
    assert.equal(generated.status, 201, generated.text);

    // 门禁真的跑过了——不是「待判定」，也不是被跳过。
    assert.equal(generated.body.parts.length, 1);
    assert.equal(generated.body.parts[0].gate.outcome, "generatable");
    assert.ok(generated.body.parts[0].gate.preflightVersion, "门禁版本要落下来");
    // 语义映射也跑过了：对象名就是 partId，所以天然对得上。
    assert.equal(generated.body.parts[0].partId, "body");
    // 标准化产物在：包围盒是从网格量出来的。
    assert.ok(generated.body.parts[0].boundingBoxMm.z > 0);
  });
});

test("谱系答得出：这个模型是生成的，且是哪一版轮廓出来的", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const saved = await json(await post(`${base}/part-shapes`, { shapes: [bodyShape()] }));
    const generated = await json(await post(`${base}/part-shapes/${saved.body.shapes.revision}/model`));
    assert.equal(generated.body.source, "generated-shape");
    assert.equal(generated.body.shapeRevision, saved.body.shapes.revision);
  });
});

test("上传那条路不受影响——两条并存，各自的来源分得清", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const listed = await json(await fetch(`${base}/model-assets`));
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.body.items.length, 0);

    const saved = await json(await post(`${base}/part-shapes`, { shapes: [bodyShape()] }));
    await post(`${base}/part-shapes/${saved.body.shapes.revision}/model`);
    const after = await json(await fetch(`${base}/model-assets`));
    assert.equal(after.body.items.length, 1);
    assert.equal(after.body.items[0].source, "generated-shape");
  });
});

test("生成的 GLB 原样落盘——人拿得到、改得动、也验得了", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const saved = await json(await post(`${base}/part-shapes`, { shapes: [bodyShape()] }));
    const generated = await json(await post(`${base}/part-shapes/${saved.body.shapes.revision}/model`));

    const original = await fetch(`${base}/model-assets/${generated.body.id}/original`);
    assert.equal(original.status, 200);
    const bytes = new Uint8Array(await original.arrayBuffer());
    // glTF 二进制的魔数是 "glTF"。
    assert.deepEqual([...bytes.subarray(0, 4)], [0x67, 0x6c, 0x54, 0x46]);
  });
});

// ---- 轮廓的把关 ----

test("轮廓与目标尺寸对不上时拒绝，并报出差多少毫米", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    // 半径给成 10：2 × 10 = 20，设计写的是 50，差 30 毫米。
    const rejected = await json(await post(`${base}/part-shapes`, {
      shapes: [bodyShape({
        profile: [{ t: 0, radiusMm: 0 }, { t: 0.5, radiusMm: 10 }, { t: 1, radiusMm: 0 }]
      })]
    }));
    assert.equal(rejected.status, 422, rejected.text);
    assert.equal(rejected.body.code, "PART_SHAPE_INVALID");
    assert.match(JSON.stringify(rejected.body.fieldErrors), /30/);
  });
});

test("封口端半径不为 0 时拒绝——那会漏出一圈开放边", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const rejected = await json(await post(`${base}/part-shapes`, {
      shapes: [bodyShape({
        profile: [{ t: 0, radiusMm: 25 }, { t: 0.5, radiusMm: 25 }, { t: 1, radiusMm: 0 }]
      })]
    }));
    assert.equal(rejected.status, 422, rejected.text);
    assert.match(JSON.stringify(rejected.body.fieldErrors), /CAP_RADIUS_MISMATCH/);
  });
});

test("**人手 POST 不能自称 ai-suggested**——那是在替模型陈述来源", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const saved = await json(await post(`${base}/part-shapes`, {
      shapes: [bodyShape({ source: "ai-suggested" })]
    }));
    // 这条路是人填的那条。写 ai-suggested 只会让谱系里出现一个答不出来的来源，
    // 而「这一版轮廓是哪一版提示词出的」将来一定会被问到。
    assert.equal(saved.status, 400, saved.text);
    assert.equal(saved.body.code, "SHAPE_SOURCE_NOT_ALLOWED");
  });
});

test("没有已确认部件计划时，取骨架与保存都拒绝", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const suggestion = await json(await fetch(`${base}/part-shapes/suggestion`));
    assert.equal(suggestion.status, 409, suggestion.text);
    assert.equal(suggestion.body.code, "PART_PLAN_NOT_CONFIRMED");

    const saved = await json(await post(`${base}/part-shapes`, { shapes: [bodyShape()] }));
    assert.equal(saved.status, 409, saved.text);
  });
});

test("骨架把尺寸带过来，但轮廓一律留空——那是造型，系统没有依据代填", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const suggestion = await json(await fetch(`${base}/part-shapes/suggestion`));
    assert.equal(suggestion.status, 200, suggestion.text);
    const part = suggestion.body.parts[0];
    assert.equal(part.partId, "body");
    assert.deepEqual(part.targetDimensionsMm, { x: 50, y: 50, z: 50 });
    assert.equal(part.mainAxis, "z");
    for (const field of ["lengthMm", "crossSection", "profile", "caps"]) {
      assert.equal(part[field], null, `${field} 不该被代填`);
    }
  });
});

// ---- 修订与路由 ----

test("改一版写成新修订，旧的一个字段不动", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    await post(`${base}/part-shapes`, { shapes: [bodyShape()] });
    const second = await json(await post(`${base}/part-shapes`, {
      shapes: [bodyShape({ crossSection: { x: 1, y: 1 }, lengthMm: 48 })]
    }));
    assert.equal(second.body.shapes.revision, 2);

    const first = await json(await fetch(`${base}/part-shapes/1`));
    assert.equal(first.body.shapes[0].lengthMm, 50);
    const latest = await json(await fetch(`${base}/part-shapes`));
    assert.equal(latest.body.revision, 2);
  });
});

test("还没有轮廓时给 404，不是一份空轮廓", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const missing = await json(await fetch(`${base}/part-shapes`));
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body.code, "PART_SHAPE_NOT_FOUND");
    assert.equal((await fetch(`${base}/part-shapes/3`)).status, 404);
    assert.equal((await post(`${base}/part-shapes/3/model`)).status, 404);
  });
});

test("轮廓修订不接受 PUT/DELETE——修订是不可变的", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      assert.equal((await fetch(`${base}/part-shapes`, { method })).status, 404);
      assert.equal((await fetch(`${base}/part-shapes/1`, { method })).status, 404);
    }
  });
});

test("不存在的项目给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = `${baseUrl}/api/creative-projects/99999999-9999-4999-8999-999999999999`;
    assert.equal((await fetch(`${base}/part-shapes`)).status, 404);
    assert.equal((await fetch(`${base}/part-shapes/suggestion`)).status, 404);
  });
});

// ---- F-09：AI 建议轮廓，走的是同一条「建议 → 人确认」的路 ----
//
// 这一段守的是三件事，每一件都对应一种「看起来正常但其实错了」：
//
// 1. **建议进不了部件任务**。轮廓决定要钩多大的东西，没人看过就不能拿去生成模型。
// 2. **谱系答得出**：这一版轮廓是哪一家、哪个型号、哪一版提示词出来的。
// 3. **对不上目标尺寸就整份拒绝，不落盘**——绝不拿模型给的数去覆盖设计里的尺寸。

const suggest = (base, requestId = "req-shape-1") => post(`${base}/part-shapes/suggestion`, { requestId });

test("AI 建议写成一版 ai-suggested 的轮廓修订，来源由服务端盖章", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const suggested = await json(await suggest(base));
    assert.equal(suggested.status, 201, suggested.text);
    assert.equal(suggested.body.shapes.shapes.length, 1);
    assert.equal(suggested.body.shapes.shapes[0].partId, "body");
    assert.equal(suggested.body.shapes.shapes[0].source, "ai-suggested");
    // 尺寸真的比对过了，不是「没比就通过」。
    assert.deepEqual(suggested.body.checkedDimensions, ["body"]);
  });
});

test("**建议在人确认之前进不了部件任务**——轮廓决定要钩多大的东西", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const suggested = await json(await suggest(base));
    const generated = await json(await post(`${base}/part-shapes/${suggested.body.shapes.revision}/model`));
    assert.equal(generated.status, 409, generated.text);
    assert.equal(generated.body.code, "SHAPES_NOT_CONFIRMED");
    assert.match(generated.body.message, /body/);
  });
});

test("人照着建议改完再存一版 user-confirmed，这一版就能生成模型", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const suggested = await json(await suggest(base));
    const confirmed = await json(await post(`${base}/part-shapes`, {
      shapes: suggested.body.shapes.shapes.map((shape) => ({ ...shape, source: "user-confirmed" }))
    }));
    assert.equal(confirmed.status, 201, confirmed.text);

    const generated = await json(await post(`${base}/part-shapes/${confirmed.body.shapes.revision}/model`));
    assert.equal(generated.status, 201, generated.text);
    // 建议出来的轮廓真的能过门禁——「AI 出造型、项目出网格」这条分工在这里闭合。
    assert.equal(generated.body.parts[0].gate.outcome, "generatable");
  });
});

test("谱系答得出：这一版轮廓是哪一家、哪个型号、哪一版提示词建议的", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const suggested = await json(await suggest(base));
    const lineage = suggested.body.shapes.suggestedBy;
    assert.equal(lineage.provider, "fake");
    assert.equal(lineage.promptVersion, "shape-v1");
    // 假 provider 没有提示词，指纹为空——不能让它编一个出来。
    assert.equal(lineage.promptSha256, null);

    // 重新读一遍：谱系落在修订本身，不是只在这一次响应里。
    const reread = await json(await fetch(`${base}/part-shapes/${suggested.body.shapes.revision}`));
    assert.deepEqual(reread.body.suggestedBy, lineage);
  });
});

test("给不出轮廓时说不知道，不默认塞一个球", async () => {
  const failing = {
    describe: () => ({ vendor: "fake", model: "fixture-v1", promptVersion: "shape-v1", promptSha256: null }),
    suggestDesignShapes: async () => ({
      provider: "fake",
      model: "fixture-v1",
      promptVersion: "shape-v1",
      promptSha256: null,
      shapes: [],
      missingInformation: ["body：拿不到主轴"],
      usage: null
    })
  };
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-shape-empty-"));
  const server = createCrochetGenServer({ dataDir, shapeProvider: failing });
  const baseUrl = await listen(server);
  try {
    const base = await confirmedPlan(baseUrl);
    const suggested = await json(await suggest(base));
    assert.equal(suggested.status, 422, suggested.text);
    assert.equal(suggested.body.code, "SHAPE_SUGGESTION_EMPTY");
    assert.match(suggested.body.message, /拿不到主轴/);
    // 一版空修订都没写下来。
    const listed = await json(await fetch(`${base}/part-shapes`));
    assert.equal(listed.status, 404, listed.text);
  } finally {
    await close(server);
  }
});

test("**对不上目标尺寸就整份拒绝，不落盘**，并报出差多少", async () => {
  const drifting = {
    describe: () => ({ vendor: "fake", model: "fixture-v1", promptVersion: "shape-v1", promptSha256: null }),
    suggestDesignShapes: async () => ({
      provider: "fake",
      model: "fixture-v1",
      promptVersion: "shape-v1",
      promptSha256: null,
      // 半径 30 毫米：2 × 30 = 60，而设计写的是 50。
      shapes: [{
        partId: "body",
        mainAxis: "z",
        lengthMm: 50,
        crossSection: { x: 1, y: 1 },
        profile: [{ t: 0, radiusMm: 0 }, { t: 0.5, radiusMm: 30 }, { t: 1, radiusMm: 0 }],
        caps: { start: "closed", end: "closed" }
      }],
      missingInformation: [],
      usage: null
    })
  };
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-shape-drift-"));
  const server = createCrochetGenServer({ dataDir, shapeProvider: drifting });
  const baseUrl = await listen(server);
  try {
    const base = await confirmedPlan(baseUrl);
    const suggested = await json(await suggest(base));
    assert.equal(suggested.status, 422, suggested.text);
    assert.equal(suggested.body.code, "PART_SHAPE_INVALID");
    const mismatch = suggested.body.fieldErrors.find((entry) => entry.code === "DIMENSION_MISMATCH");
    assert.ok(mismatch, suggested.text);
    // 差多少要说出来——这是两处独立填写、系统比对的全部意义。
    assert.match(mismatch.message, /差 10 毫米/);

    const listed = await json(await fetch(`${base}/part-shapes`));
    assert.equal(listed.status, 404, "不合法的建议一个字都不该落盘");
  } finally {
    await close(server);
  }
});

test("还没有已确认的部件计划时，建议这件事本身就不成立", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const suggested = await json(await suggest(base));
    assert.equal(suggested.status, 409, suggested.text);
    assert.equal(suggested.body.code, "PART_PLAN_NOT_CONFIRMED");
  });
});

test("请求 ID 缺失时是 400，不是把它当成厂商故障", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const suggested = await json(await post(`${base}/part-shapes/suggestion`, {}));
    assert.equal(suggested.status, 400, suggested.text);
    assert.equal(suggested.body.code, "INVALID_SHAPE_INPUT");
  });
});

test("待填骨架那条 GET 不受影响——它不调任何模型", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await confirmedPlan(baseUrl);
    const skeleton = await json(await fetch(`${base}/part-shapes/suggestion`));
    assert.equal(skeleton.status, 200, skeleton.text);
    assert.equal(skeleton.body.parts[0].profile, null, "轮廓一律留空，系统没有依据可以代填");
  });
});
