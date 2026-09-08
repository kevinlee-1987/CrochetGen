#!/usr/bin/env node

// F-12：**不用建模软件的本机闭环**烟测。
//
// 覆盖的是 Phase F 那句分工——「AI 出造型与色彩，项目出网格」——落到端到端是否成立：
// 创意对话 → 设计规格 → 部件计划 → **半径轮廓** → 本机生成 GLB → 五档门禁 → 图解。
//
// 这里最要紧的一条断言是：**全程一次手工模型上传都没有发生**，
// 而产出的图解与手工上传那条路走的是同一道门（标准化 → 语义映射 → 门禁）。
// 门禁是「不通过就不产出可试钩图解」的唯一实现处；生成这条路要是绕开了它，
// 那条规矩就只剩一段注释。
//
// 和另外几个烟测一样会重启一次服务，证明磁盘上的状态与产物可以恢复。
// 全程只用本机生成，不调用任何真实付费服务。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCrochetGenServer } from "../src/web-server.mjs";

let server;
let dataDir;

async function listen(instance) {
  await new Promise((resolve, reject) => {
    instance.once("error", reject);
    instance.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${instance.address().port}`;
}

async function close(instance) {
  if (instance) await new Promise((resolve) => instance.close(resolve));
}

async function call(baseUrl, pathname, { method = "GET", body, form } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    cache: "no-store",
    ...(form
      ? { body: form }
      : body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  });
  const text = await response.text();
  assert.match(
    response.headers.get("content-type") ?? "",
    /^application\/json/,
    `${method} ${pathname} 应返回 JSON，实际收到：${text.slice(0, 200)}`
  );
  return { status: response.status, body: JSON.parse(text), text };
}

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

// 目标尺寸、主轴与起始端取既有引擎已知能生成的那一组。
const planPart = (id, name) => ({
  id,
  name,
  quantity: 1,
  targetDimensionsMm: { x: 50, y: 50, z: 50 },
  mainAxis: "z",
  startSide: "positive",
  paletteId: "orange",
  construction: "crochet"
});

const COMPLETE_SPEC = {
  name: "轮廓小狐狸",
  promptSummary: "两个 50 毫米球体拼出来的橙色小狐狸，用来跑本机闭环。",
  targetDimensionsMm: { height: 110, width: 60, depth: 60 },
  style: ["简单"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  parts: [planPart("body", "身体"), planPart("head", "头部")],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

// 半径 25 毫米的球，按 `25·sin(πt)` 采样九个控制点。
//
// **点数不是随手取的。** 五个控制点的折线近似在末端收得太急，引擎会报
// 「cannot normalize round 14 from 10 to 4 stitches」——
// 钩针一圈最多减掉一半针数（`dec` 是 2 并 1），而折线的收敛速率远快于真实球面。
// 契约通过、门禁通过，**不等于**引擎钩得出来（ADR-007「已知边界」）。
const SPHERE_PROFILE = [
  { t: 0, radiusMm: 0 },
  { t: 0.125, radiusMm: 9.57 },
  { t: 0.25, radiusMm: 17.68 },
  { t: 0.375, radiusMm: 23.1 },
  { t: 0.5, radiusMm: 25 },
  { t: 0.625, radiusMm: 23.1 },
  { t: 0.75, radiusMm: 17.68 },
  { t: 0.875, radiusMm: 9.57 },
  { t: 1, radiusMm: 0 }
];

const bodyShape = (partId) => ({
  partId,
  mainAxis: "z",
  lengthMm: 50,
  crossSection: { x: 1, y: 1 },
  profile: SPHERE_PROFILE,
  caps: { start: "closed", end: "closed" },
  source: "user-entered"
});

async function settlePatterns(baseUrl, projectPath) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const synced = await call(baseUrl, `${projectPath}/part-tasks/patterns/sync`, { method: "POST" });
    if (synced.body.pending === 0) return synced.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("pattern batch did not settle in time");
}

try {
  dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-generated-smoke-"));
  server = createCrochetGenServer({ dataDir });
  let baseUrl = await listen(server);

  // 1. 创意对话真的产出一份设计建议，且**每个字段都标着 ai-suggested**。
  const created = await call(baseUrl, "/api/creative-projects", {
    method: "POST",
    body: { name: "轮廓小狐狸", initialIdea: "做一只橙色的小狐狸" }
  });
  const projectId = created.body.id;
  const projectPath = `/api/creative-projects/${projectId}`;

  const said = await call(baseUrl, `${projectPath}/messages`, {
    method: "POST",
    body: { content: "做一只橙色小狐狸。", requestId: "req-1", baseDesignRevision: null }
  });
  assert.equal(said.status, 201, said.text);
  // `designRevision` 是整份修订对象，不是号码——这里要的是号码。
  const suggestedRevision = said.body.designRevision?.revision;
  assert.ok(suggestedRevision, `对话应当产出一份设计修订：${said.text}`);
  const suggested = await call(baseUrl, `${projectPath}/design-revisions/${suggestedRevision}`);
  for (const [field, source] of Object.entries(suggested.body.fieldSources)) {
    assert.equal(source, "ai-suggested", `${field} 的来源应当是 ai-suggested`);
  }

  // 2. 人接手把规格补完整并确认。AI 建议的东西在确认之前进不了下游。
  const draft = await call(baseUrl, `${projectPath}/design-spec`, {
    method: "PUT",
    body: { baseRevision: suggestedRevision, designSpec: COMPLETE_SPEC }
  });
  assert.equal(draft.status, 201, draft.text);
  const design = await call(
    baseUrl,
    `${projectPath}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(design.status, 200, design.text);
  const designRevision = design.body.revision;

  // 3. 概念图与部件计划。概念图不是这条闭环要证明的东西，用最短的路走过去。
  const conceptForm = new FormData();
  conceptForm.append("image", new Blob([PNG]), "concept.png");
  conceptForm.append("role", "primary");
  const concept = await call(baseUrl, `${projectPath}/concept-assets`, {
    method: "POST",
    form: conceptForm
  });
  await call(baseUrl, `${projectPath}/concept-assets/${concept.body.id}/selection`, {
    method: "POST",
    body: { status: "selected" }
  });
  const plan = await call(baseUrl, `${projectPath}/part-plan`, { method: "POST" });
  const confirmedPlan = await call(
    baseUrl,
    `${projectPath}/part-plan/revisions/${plan.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmedPlan.status, 200, confirmedPlan.text);

  // 4. 轮廓骨架：尺寸从部件计划带过来，**造型那几项一律留空**。
  //    系统没有依据可以代填一条轮廓（ADR-007 第 5 条）。
  const suggestion = await call(baseUrl, `${projectPath}/part-shapes/suggestion`);
  assert.equal(suggestion.status, 200, suggestion.text);
  assert.deepEqual(suggestion.body.parts.map((part) => part.partId).sort(), ["body", "head"]);
  for (const part of suggestion.body.parts) {
    assert.deepEqual(part.targetDimensionsMm, { x: 50, y: 50, z: 50 });
    assert.equal(part.profile, null, "轮廓是造型，系统不代填");
    assert.equal(part.crossSection, null);
    assert.equal(part.caps, null);
  }

  // 5. 轮廓与目标尺寸对不上时拒绝，并**报出差多少毫米**。
  //    两处独立填写、系统比对，是唯一能发现抄错的地方。
  const mismatched = await call(baseUrl, `${projectPath}/part-shapes`, {
    method: "POST",
    body: {
      shapes: [{
        ...bodyShape("body"),
        profile: [{ t: 0, radiusMm: 0 }, { t: 0.5, radiusMm: 10 }, { t: 1, radiusMm: 0 }]
      }]
    }
  });
  assert.equal(mismatched.status, 422, mismatched.text);
  assert.equal(mismatched.body.code, "PART_SHAPE_INVALID");
  assert.ok(
    mismatched.body.fieldErrors.some((error) => /30/.test(error.message)),
    `应当报出差 30 毫米：${mismatched.text}`
  );

  // 6. 人手保存的轮廓不能自称是 AI 建议的——那是在替模型陈述来源，
  //    而这一版根本没有谱系可落，「哪一版提示词出的」事后就答不出来了。
  const claiming = await call(baseUrl, `${projectPath}/part-shapes`, {
    method: "POST",
    body: { shapes: [{ ...bodyShape("body"), source: "ai-suggested" }, bodyShape("head")] }
  });
  assert.equal(claiming.status, 400, claiming.text);
  assert.equal(claiming.body.code, "SHAPE_SOURCE_NOT_ALLOWED");

  // 6.1 AI 建议轮廓（F-09）：建议即一版 ai-suggested 修订，谱系落在修订本身。
  const aiSuggested = await call(baseUrl, `${projectPath}/part-shapes/suggestion`, {
    method: "POST",
    body: { requestId: "smoke-shape-1" }
  });
  assert.equal(aiSuggested.status, 201, aiSuggested.text);
  assert.ok(
    aiSuggested.body.shapes.shapes.every((shape) => shape.source === "ai-suggested"),
    "来源由服务端盖章，模型说什么都不算数"
  );
  // 「这一版轮廓是哪一版提示词出来的」将来一定要答得出。
  assert.equal(aiSuggested.body.shapes.suggestedBy.promptVersion, "shape-v1");
  assert.deepEqual(aiSuggested.body.checkedDimensions.sort(), ["body", "head"]);

  // 6.2 建议在人确认之前不能拿去生成模型——轮廓决定要钩多大的东西。
  const refused = await call(
    baseUrl,
    `${projectPath}/part-shapes/${aiSuggested.body.shapes.revision}/model`,
    { method: "POST" }
  );
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.code, "SHAPES_NOT_CONFIRMED");
  assert.match(refused.body.message, /body/, "要指名是哪几个部件还没确认");

  // 7. 人确认过的轮廓落成新修订，再由它生成模型。
  const saved = await call(baseUrl, `${projectPath}/part-shapes`, {
    method: "POST",
    body: { shapes: [bodyShape("body"), bodyShape("head")] }
  });
  assert.equal(saved.status, 201, saved.text);
  const shapeRevision = saved.body.shapes.revision;

  const generated = await call(baseUrl, `${projectPath}/part-shapes/${shapeRevision}/model`, {
    method: "POST"
  });
  assert.equal(generated.status, 201, generated.text);
  const assetId = generated.body.id;

  // **走的是和上传完全同一道门**：标准化、语义映射、门禁一个都不少。
  assert.equal(generated.body.parts.length, 2);
  assert.deepEqual(generated.body.parts.map((part) => part.partId).sort(), ["body", "head"]);
  for (const part of generated.body.parts) {
    assert.equal(part.gate.outcome, "generatable", JSON.stringify(part.gate));
    assert.ok(part.gate.preflightVersion, "门禁版本要落下来，证明它真的跑过");
    assert.ok(part.triangleCount > 0);
    assert.ok(part.boundingBoxMm.z > 0, "包围盒是从网格量出来的");
  }
  // 谱系答得出：这是生成的，且是哪一版轮廓出来的。
  assert.equal(generated.body.source, "generated-shape");
  assert.equal(generated.body.shapeRevision, shapeRevision);

  // 生成的 GLB 原样落盘——人拿得到、改得动、也验得了。
  const original = await fetch(`${baseUrl}${projectPath}/model-assets/${assetId}/original`);
  assert.equal(original.status, 200);
  const magic = new Uint8Array(await original.arrayBuffer()).subarray(0, 4);
  assert.deepEqual([...magic], [0x67, 0x6c, 0x54, 0x46], "落盘的必须是真的 glTF 二进制");

  // 8. 门禁通过之后才进图解。
  await call(baseUrl, `${projectPath}/model-assets/${assetId}/confirm`, { method: "POST" });
  const batch = await call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} });
  assert.equal(batch.status, 201, batch.text);
  for (const task of batch.body.items) {
    for (const status of ["awaiting-confirmation", "queued"]) {
      await call(baseUrl, `${projectPath}/part-tasks/${task.id}/status`, {
        method: "POST",
        body: { status }
      });
    }
  }
  const submitted = await call(baseUrl, `${projectPath}/part-tasks/patterns`, {
    method: "POST",
    body: { modelAssetId: assetId, stitchesPer10cm: 20, roundsPer10cm: 22 }
  });
  assert.equal(submitted.status, 202, submitted.text);
  assert.equal(submitted.body.submitted, 2);

  const settled = await settlePatterns(baseUrl, projectPath);
  assert.equal(settled.failed, 0, JSON.stringify(settled.items));
  assert.equal(settled.succeeded, 2, "闭环的证明就是这两条图解真的生成出来了");

  // 9. **全程一次手工上传都没有发生。** 这是这个烟测存在的理由。
  const assets = await call(baseUrl, `${projectPath}/model-assets`);
  assert.equal(assets.body.items.length, 1, "只该有那一个生成出来的模型资产");
  assert.equal(assets.body.items[0].source, "generated-shape");
  assert.equal(
    assets.body.items.some((asset) => asset.source === "user-upload"),
    false,
    "这条闭环不允许出现任何手工上传"
  );

  // 10. 重启之后，磁盘上的状态与产物照样恢复得出来。
  await close(server);
  server = createCrochetGenServer({ dataDir });
  baseUrl = await listen(server);

  const restored = await call(baseUrl, `${projectPath}/model-assets/${assetId}`);
  assert.equal(restored.status, 200, restored.text);
  assert.equal(restored.body.source, "generated-shape");
  assert.equal(restored.body.shapeRevision, shapeRevision);
  const restoredShapes = await call(baseUrl, `${projectPath}/part-shapes/${shapeRevision}`);
  assert.equal(restoredShapes.status, 200, restoredShapes.text);
  assert.equal(restoredShapes.body.shapes.length, 2);

  const tasksAfter = await call(baseUrl, `${projectPath}/part-tasks`);
  const withPattern = tasksAfter.body.items.filter((task) => task.patternJobId);
  assert.equal(withPattern.length, 2, "两条图解的谱系重启后仍然在");

  process.stdout.write(`${JSON.stringify({
    status: "pass",
    projectId,
    designRevision,
    partPlanRevision: confirmedPlan.body.revision,
    shapeRevision,
    modelSource: restored.body.source,
    gateOutcomes: generated.body.parts.map((part) => part.gate.outcome),
    patternsSucceeded: settled.succeeded,
    manualUploads: 0,
    restoredAfterRestart: true
  })}\n`);
} finally {
  await close(server);
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}
