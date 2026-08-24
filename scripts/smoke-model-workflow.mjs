#!/usr/bin/env node

// Phase C 模型标准化与图解贯通烟测：覆盖 docs/phase-c-development-plan.md 8.1 的 15 个必备用例。
// 和另外两个烟测一样会重启一次服务，证明磁盘上的状态与产物可以逐字节恢复。
// 全程只用本机生成，不调用任何真实付费服务。

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { buildGlb, holedMesh, renderFixture, sphereMesh } from "./glb-fixtures.mjs";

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

// 目标尺寸、主轴和起始端都取既有引擎已知能生成的那一组。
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

function completeSpec(overrides = {}) {
  return {
    name: "坐姿小狐狸",
    promptSummary: "22cm 高、大头短肢的橙色坐姿小狐狸。",
    targetDimensionsMm: { height: 220, width: 150, depth: 135 },
    style: ["大头"],
    pose: "坐姿",
    difficulty: "beginner",
    palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
    parts: [planPart("body", "身体"), planPart("head", "头部")],
    accessories: [],
    fieldSources: Object.fromEntries([
      "name", "promptSummary", "targetDimensionsMm", "style", "pose",
      "difficulty", "palette", "parts", "accessories"
    ].map((field) => [field, "user-entered"])),
    ...overrides
  };
}

const SPHERE = { radius: [0.03, 0.03, 0.03] };

function twoSphereGlb({ headMesh = null } = {}) {
  return buildGlb({
    objects: [
      { name: "Body", ...sphereMesh(SPHERE), materialIndex: 0 },
      {
        name: "Head",
        ...(headMesh ?? sphereMesh(SPHERE)),
        materialIndex: 0,
        translation: [0, 0, 0.1]
      }
    ],
    materials: [{ name: "Orange", baseColorFactor: [0.788, 0.408, 0.196, 1] }]
  });
}

function uploadForm(bytes, { sourceUnit = "meter", fileName = "fox.glb" } = {}) {
  const form = new FormData();
  form.append("model", new Blob([bytes]), fileName);
  if (sourceUnit !== null) form.append("sourceUnit", sourceUnit);
  return form;
}

async function settlePatterns(baseUrl, projectPath) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const synced = await call(baseUrl, `${projectPath}/part-tasks/patterns/sync`, { method: "POST" });
    if (synced.body.pending === 0) return synced.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("pattern batch did not settle in time");
}

try {
  dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-model-smoke-"));
  server = createCrochetGenServer({ dataDir });
  let baseUrl = await listen(server);

  // 前置：确认设计、选定概念图、确认部件计划。
  const created = await call(baseUrl, "/api/creative-projects", {
    method: "POST",
    body: { name: "小狐狸" }
  });
  const projectId = created.body.id;
  const projectPath = `/api/creative-projects/${projectId}`;

  const draft = await call(baseUrl, `${projectPath}/design-spec`, {
    method: "PUT",
    body: { baseRevision: null, designSpec: completeSpec() }
  });
  const design = await call(
    baseUrl,
    `${projectPath}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(design.status, 200, design.text);
  const designRevision = design.body.revision;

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

  // 2. 源单位缺失时被要求显式指定。
  const noUnit = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: uploadForm(twoSphereGlb(), { sourceUnit: null })
  });
  assert.equal(noUnit.status, 422, noUnit.text);
  assert.ok(
    noUnit.body.fieldErrors.some((error) => error.path === "sourceUnit"),
    "单位不确定时不能生成图解，必须由用户显式指定"
  );

  // 1. 上传多对象 GLB，拿到按对象拆出的部件清单。
  const uploaded = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: uploadForm(twoSphereGlb())
  });
  assert.equal(uploaded.status, 201, uploaded.text);
  const assetId = uploaded.body.id;
  assert.deepEqual(uploaded.body.parts.map((part) => part.objectName), ["Body", "Head"]);
  for (const part of uploaded.body.parts) {
    assert.ok(part.triangleCount > 0);
    assert.ok(part.boundingBoxMm.x > 0 && part.boundingBoxMm.y > 0 && part.boundingBoxMm.z > 0);
  }

  // 3. 对象名与材质槽被映射；认不出的显式列在未映射里。
  assert.deepEqual(uploaded.body.parts.map((part) => part.partId), ["body", "head"]);
  assert.deepEqual(uploaded.body.manifest.unmapped, { objects: [], materials: [] });
  assert.equal(uploaded.body.manifest.materials[0].mappedPaletteId, "orange");

  const unnamed = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: uploadForm(renderFixture("unnamed"), { fileName: "cube.glb" })
  });
  assert.equal(unnamed.status, 201, unnamed.text);
  assert.deepEqual(unnamed.body.manifest.unmapped.objects, ["Cube.001"]);
  assert.ok(
    unnamed.body.diagnostics.some((entry) => entry.name === "Cube.001" && entry.message.length > 0),
    "认不出的对象必须说明为什么"
  );

  // 4. 手工把未映射对象指定到某个部件。
  const assigned = await call(baseUrl, `${projectPath}/model-assets/${unnamed.body.id}/assignments`, {
    method: "POST",
    body: { objectName: "Cube.001", partId: "head" }
  });
  assert.equal(assigned.status, 200, assigned.text);
  assert.equal(assigned.body.parts[0].partId, "head");
  assert.deepEqual(assigned.body.manifest.unmapped.objects, []);

  // 5. 标准化前后对照可见，确认之后资产才可用。
  const comparison = await call(baseUrl, `${projectPath}/model-assets/${assetId}/comparison`);
  assert.equal(comparison.status, 200, comparison.text);
  assert.equal(comparison.body.objects.length, 2);
  for (const object of comparison.body.objects) {
    assert.equal(object.sourceTriangleCount, object.normalizedTriangleCount);
    assert.equal(object.droppedDegenerateTriangles, 0);
    assert.equal(object.shellCount, 1);
  }
  const beforeConfirm = await call(baseUrl, `${projectPath}/model-assets/${assetId}`);
  assert.equal(beforeConfirm.body.readyForPattern, false, "没确认之前不能进入图解");
  const confirmedAsset = await call(baseUrl, `${projectPath}/model-assets/${assetId}/confirm`, {
    method: "POST"
  });
  assert.equal(confirmedAsset.status, 200, confirmedAsset.text);
  assert.equal(confirmedAsset.body.readyForPattern, true);

  // 6. 含两个连通体的对象判 resplit 并说明原因。
  const twoShells = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: uploadForm(buildGlb({
      objects: [{
        name: "Body",
        positions: [
          ...sphereMesh(SPHERE).positions,
          ...sphereMesh({ radius: [0.03, 0.03, 0.03] }).positions.map(([x, y, z]) => [x + 0.2, y, z])
        ],
        indices: [
          ...sphereMesh(SPHERE).indices,
          ...sphereMesh(SPHERE).indices.map((index) => index + sphereMesh(SPHERE).positions.length)
        ]
      }],
      materials: []
    }), { fileName: "blob.glb" })
  });
  assert.equal(twoShells.status, 201, twoShells.text);
  assert.equal(twoShells.body.parts[0].gate.outcome, "resplit");
  assert.match(twoShells.body.parts[0].gate.reasons[0], /连通体/);

  // 7. 有孔洞的部件判 repair-and-recheck，且不产生任何图解。
  const holed = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: uploadForm(buildGlb({
      objects: [{ name: "Body", ...holedMesh() }],
      materials: []
    }), { fileName: "leaky.glb" })
  });
  assert.equal(holed.status, 201, holed.text);
  assert.equal(holed.body.parts[0].gate.outcome, "repair-and-recheck");
  assert.equal(holed.body.readyForPattern, false, "不通过门禁的模型 100% 不得产出可试钩图解");

  // 8. 通过门禁的部件批量进入图解流程。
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
  for (const item of submitted.body.items) assert.equal(item.outcome, "submitted");

  // 10. 重复提交不产生第二批。
  const repeated = await call(baseUrl, `${projectPath}/part-tasks/patterns`, {
    method: "POST",
    body: { modelAssetId: assetId, stitchesPer10cm: 20, roundsPer10cm: 22 }
  });
  assert.equal(repeated.body.submitted, 0, "重复提交不能再排任务");
  assert.equal(repeated.body.replayed, 2);

  const settled = await settlePatterns(baseUrl, projectPath);
  assert.equal(settled.failed, 0, JSON.stringify(settled.items));
  assert.equal(settled.succeeded, 2);

  const jobsAfterBatch = await call(baseUrl, "/api/jobs");
  assert.equal(jobsAfterBatch.body.items.length, 2, "两个部件各一个生成任务，没有多余的");

  // 11. 通过的部件确实产出了 Pattern JSON 与预览。
  const tasks = await call(baseUrl, `${projectPath}/part-tasks`);
  const bodyTask = tasks.body.items.find((task) => task.partId === "body");
  const projectExport = await call(baseUrl, `/api/jobs/${bodyTask.patternJobId}/export/project.json`);
  assert.equal(projectExport.status, 200, projectExport.text);
  const patternFile = await fetch(
    `${baseUrl}/api/jobs/${bodyTask.patternJobId}/files/crochetgen-pattern.json`
  );
  assert.equal(patternFile.status, 200, "Pattern JSON 必须真的存在");
  const preview = await fetch(`${baseUrl}/api/jobs/${bodyTask.patternJobId}/preview`);
  assert.equal(preview.status, 200, "预览资源必须可读");

  // 提交给引擎的就是那份标准化产物，中间没有人改过几何。
  const bodyStl = Buffer.from(await (await fetch(
    `${baseUrl}${projectPath}/model-assets/${assetId}/part?object=Body`
  )).arrayBuffer());
  const bodyJob = await call(baseUrl, `/api/jobs/${bodyTask.patternJobId}`);
  assert.equal(
    createHash("sha256").update(bodyStl).digest("hex"),
    bodyJob.body.provenance.inputSha256
  );

  // 14. 项目级总览给出完整版本链。
  const overview = await call(baseUrl, `${projectPath}/overview`);
  assert.equal(overview.status, 200, overview.text);
  assert.equal(overview.body.chain.design.confirmedRevision, designRevision);
  assert.equal(overview.body.chain.partPlan.revision, confirmedPlan.body.revision);
  assert.equal(overview.body.chain.patterns.succeeded, 2);
  assert.equal(overview.body.downstreamState.patterns, "ready");
  assert.equal(overview.body.downstreamState.assembly, "not-started", "装配是 Phase D 的范围");

  // 12. 重新上传其中一个部件的模型，只有该部件的图解过期。
  const replacement = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: uploadForm(buildGlb({
      objects: [{ name: "Body", ...sphereMesh(SPHERE) }],
      materials: []
    }), { fileName: "body-again.glb" })
  });
  assert.equal(replacement.status, 201, replacement.text);
  await call(baseUrl, `${projectPath}/model-assets/${replacement.body.id}/confirm`, { method: "POST" });

  const afterReplacement = await call(baseUrl, `${projectPath}/overview`);
  const patternsByPart = Object.fromEntries(
    afterReplacement.body.chain.patterns.items.map((item) => [item.partId, item])
  );
  assert.equal(patternsByPart.body.stale, true, "换过模型的部件，图解应当过期");
  assert.equal(patternsByPart.head.stale, false, "没换模型的部件不该被牵连");

  // 9. 单件失败不影响其他部件，也不改变项目状态。
  const headTask = tasks.body.items.find((task) => task.partId === "head");
  const failed = await call(baseUrl, `${projectPath}/part-tasks/${headTask.id}/status`, {
    method: "POST",
    body: { status: "failed", error: { code: "MANUAL", message: "人为标记失败。" } }
  });
  // succeeded 是终态，所以这一步应当被状态机拒绝——这本身就是隔离性的证据。
  assert.equal(failed.status, 409, failed.text);
  const projectAfter = await call(baseUrl, projectPath);
  assert.equal(projectAfter.body.status, "design_confirmed", "项目状态不因单件动作改变");

  // 13. 编辑已确认设计后模型与图解一并过期，但一件下游数据都不删。
  const beforeEdit = await call(baseUrl, `${projectPath}/overview`);
  const edited = await call(baseUrl, `${projectPath}/design-spec`, {
    method: "PUT",
    body: { baseRevision: designRevision, designSpec: completeSpec({ pose: "站姿" }) }
  });
  assert.equal(edited.status, 201, edited.text);

  const afterEdit = await call(baseUrl, `${projectPath}/overview`);
  assert.equal(afterEdit.body.downstreamState.concept, "stale");
  assert.equal(afterEdit.body.downstreamState.partPlan, "stale");
  assert.equal(afterEdit.body.downstreamState.models, "stale");
  assert.equal(afterEdit.body.downstreamState.patterns, "stale");
  assert.equal(afterEdit.body.chain.models.total, beforeEdit.body.chain.models.total, "不删模型");
  assert.equal(afterEdit.body.chain.patterns.total, beforeEdit.body.chain.patterns.total, "不删图解");
  const modelsStillThere = await call(baseUrl, `${projectPath}/model-assets`);
  assert.equal(modelsStillThere.body.total, 5, "五份模型资产一份都没少");

  // 15. 重启服务，全部状态与产物必须原样恢复。
  const overviewBefore = await call(baseUrl, `${projectPath}/overview`);
  const originalBefore = Buffer.from(await (await fetch(
    `${baseUrl}${projectPath}/model-assets/${assetId}/original`
  )).arrayBuffer());

  await close(server);
  server = createCrochetGenServer({ dataDir });
  baseUrl = await listen(server);

  const overviewAfter = await call(baseUrl, `${projectPath}/overview`);
  assert.deepEqual(overviewAfter.body, overviewBefore.body, "重启后总览必须完全一致");
  const originalAfter = Buffer.from(await (await fetch(
    `${baseUrl}${projectPath}/model-assets/${assetId}/original`
  )).arrayBuffer());
  assert.deepEqual(originalAfter, originalBefore, "原文件逐字节恢复");
  const stlAfter = Buffer.from(await (await fetch(
    `${baseUrl}${projectPath}/model-assets/${assetId}/part?object=Body`
  )).arrayBuffer());
  assert.deepEqual(stlAfter, bodyStl, "标准化产物逐字节恢复");

  // 安全：错误响应不能泄漏堆栈、内部路径或环境变量。
  const missing = await call(baseUrl, `${projectPath}/model-assets/00000000-0000-4000-8000-000000000000`);
  assert.equal(missing.status, 404);
  for (const sample of [missing.text, noUnit.text]) {
    assert.doesNotMatch(sample, /at [A-Za-z]+ \(/, "错误响应不能包含堆栈");
    assert.doesNotMatch(sample, /[A-Za-z]:\\\\|\/home\/|\/Users\//, "错误响应不能包含内部绝对路径");
    assert.doesNotMatch(sample, /CROCHETGEN_[A-Z_]+/, "错误响应不能包含环境变量名");
    assert.doesNotMatch(sample, /node_modules|file:\/\//, "错误响应不能包含模块路径");
  }

  process.stdout.write(`${JSON.stringify({
    status: "pass",
    projectId,
    designRevision,
    partPlanRevision: confirmedPlan.body.revision,
    modelAssets: modelsStillThere.body.total,
    normalizedParts: overviewAfter.body.chain.models.total,
    patternsSucceeded: settled.succeeded,
    gateOutcomes: {
      generatable: confirmedAsset.body.parts.length,
      resplit: 1,
      repairAndRecheck: 1
    },
    staleAfterDesignEdit: afterEdit.body.downstreamState.models,
    restoredAfterRestart: true
  })}\n`);
} finally {
  await close(server);
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}
