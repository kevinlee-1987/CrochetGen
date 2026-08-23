#!/usr/bin/env node

// Phase B 概念图与部件任务烟测：覆盖 docs/phase-b-development-plan.md 7.1 的 13 个必备用例。
// 和 smoke-creative-workflow.mjs 一样会重启一次服务，证明磁盘上的状态可以完整恢复。
// 全程只用离线假 Provider 和本机生成结果，不调用任何真实付费服务。

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createCrochetGenServer } from "../src/web-server.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

// 最小合法 PNG。烟测关心的是流程，不是图片内容。
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

function completeSpec(overrides = {}) {
  return {
    name: "坐姿小狐狸",
    promptSummary: "22cm 高、大头短肢的橙色坐姿小狐狸。",
    targetDimensionsMm: { height: 220, width: 150, depth: 135 },
    style: ["大头", "短肢"],
    pose: "坐姿",
    difficulty: "beginner",
    palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
    parts: [
      {
        id: "body",
        name: "身体",
        quantity: 1,
        targetDimensionsMm: { x: 120, y: 130, z: 110 },
        mainAxis: "y",
        startSide: "negative",
        paletteId: "orange",
        construction: "crochet"
      },
      {
        id: "head",
        name: "头部",
        quantity: 1,
        targetDimensionsMm: { x: 92, y: 86, z: 88 },
        mainAxis: "y",
        startSide: "negative",
        paletteId: "orange",
        construction: "crochet"
      }
    ],
    accessories: [],
    fieldSources: Object.fromEntries([
      "name",
      "promptSummary",
      "targetDimensionsMm",
      "style",
      "pose",
      "difficulty",
      "palette",
      "parts",
      "accessories"
    ].map((field) => [field, "user-entered"])),
    ...overrides
  };
}

// 手工上传兜底的前置条件：先用既有 OBJ/STL 流程真正跑出一个成功的本机结果。
async function submitModelJob(baseUrl) {
  const modelFile = "sphere.stl";
  const form = new FormData();
  form.append(
    "model",
    new Blob([await readFile(path.join(projectRoot, "benchmarks", "models", modelFile))]),
    modelFile
  );
  form.append("targetLongestMm", "50");
  form.append("stitchesPer10cm", "20");
  form.append("roundsPer10cm", "22");
  form.append("mainAxis", "z");
  form.append("startSide", "positive");
  form.append("sourceUnit", "mm");
  form.append("gaugeConfirmed", "on");
  const created = await call(baseUrl, "/api/jobs", { method: "POST", form });
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const current = await call(baseUrl, `/api/jobs/${created.body.id}`);
    if (["succeeded", "failed"].includes(current.body.status)) return current.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("model job did not settle in time");
}

try {
  dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-concept-smoke-"));
  server = createCrochetGenServer({ dataDir });
  let baseUrl = await listen(server);

  // 1. 确认一版设计规格，才能进入概念图工作区。
  const created = await call(baseUrl, "/api/creative-projects", {
    method: "POST",
    body: { name: "小狐狸" }
  });
  assert.equal(created.status, 201, created.text);
  const projectId = created.body.id;
  const projectPath = `/api/creative-projects/${projectId}`;

  const draft = await call(baseUrl, `${projectPath}/design-spec`, {
    method: "PUT",
    body: { baseRevision: null, designSpec: completeSpec() }
  });
  assert.equal(draft.status, 201, draft.text);
  const confirmedDesign = await call(
    baseUrl,
    `${projectPath}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmedDesign.status, 200, confirmedDesign.text);
  const designRevision = confirmedDesign.body.revision;

  // 2 + 4. 上传自己的设计图，并同时标出一处「背面结构待确认」。
  // unclearRegions 是必需字段：看不清的结构必须显式标出，系统不得假装确定。
  const uploadForm = new FormData();
  uploadForm.append("image", new Blob([PNG]), "my-fox.png");
  uploadForm.append("role", "primary");
  uploadForm.append("unclearRegions", JSON.stringify(["背面结构未在图中体现"]));
  const uploaded = await call(baseUrl, `${projectPath}/concept-assets`, {
    method: "POST",
    form: uploadForm
  });
  assert.equal(uploaded.status, 201, uploaded.text);
  assert.equal(uploaded.body.source, "user-upload");
  assert.equal(uploaded.body.status, "candidate");
  assert.equal(uploaded.body.designRevision, designRevision);
  assert.deepEqual(uploaded.body.unclearRegions, ["背面结构未在图中体现"]);
  assert.equal(uploaded.body.provider, null, "用户上传的图不能伪装成提供商产出");

  // 5. 还没有选定概念图时不能确认部件计划：部件树是照着图拆的。
  const earlyPlan = await call(baseUrl, `${projectPath}/part-plan`, { method: "POST" });
  assert.equal(earlyPlan.status, 201, earlyPlan.text);
  const refusedConfirm = await call(
    baseUrl,
    `${projectPath}/part-plan/revisions/${earlyPlan.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(refusedConfirm.status, 409, refusedConfirm.text);
  assert.equal(refusedConfirm.body.code, "CONCEPT_NOT_SELECTED");

  // 2（续）. 把自己上传的图选为主参考图。
  const selectedUpload = await call(baseUrl, `${projectPath}/concept-assets/${uploaded.body.id}/selection`, {
    method: "POST",
    body: { status: "selected" }
  });
  assert.equal(selectedUpload.status, 200, selectedUpload.text);
  assert.equal(selectedUpload.body.status, "selected");

  // 3. 用离线假 Provider 生成候选图，拒绝其中一张，改选另一张。
  const generated = await call(baseUrl, `${projectPath}/concept-assets/generate`, {
    method: "POST",
    body: { requestId: "smoke-generate-1", roles: ["primary", "side"], seed: 4242 }
  });
  assert.equal(generated.status, 201, generated.text);
  assert.equal(generated.body.images.length, 2);
  for (const image of generated.body.images) {
    assert.equal(image.source, "provider");
    assert.equal(image.provider.name, "fake", "烟测必须全程跑离线假 Provider");
    assert.ok(image.unclearRegions.length > 0, "占位图必须说明它没有展示什么");
  }
  const [firstCandidate, secondCandidate] = generated.body.images;

  const replayed = await call(baseUrl, `${projectPath}/concept-assets/generate`, {
    method: "POST",
    body: { requestId: "smoke-generate-1", roles: ["primary", "side"], seed: 4242 }
  });
  assert.equal(replayed.status, 201, replayed.text);
  assert.deepEqual(
    replayed.body.images.map((image) => image.id),
    generated.body.images.map((image) => image.id),
    "同一 requestId 必须重放原结果，不能再生成一批"
  );

  const rejected = await call(baseUrl, `${projectPath}/concept-assets/${secondCandidate.id}/selection`, {
    method: "POST",
    body: { status: "rejected" }
  });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.body.status, "rejected");

  const selectedGenerated = await call(
    baseUrl,
    `${projectPath}/concept-assets/${firstCandidate.id}/selection`,
    { method: "POST", body: { status: "selected" } }
  );
  assert.equal(selectedGenerated.status, 200, selectedGenerated.text);

  const gallery = await call(baseUrl, `${projectPath}/concept-assets`);
  const byId = new Map(gallery.body.items.map((item) => [item.id, item]));
  assert.equal(byId.get(firstCandidate.id).status, "selected");
  assert.equal(byId.get(secondCandidate.id).status, "rejected", "被拒绝的图保留下来，不被删除");
  assert.equal(
    byId.get(uploaded.body.id).status,
    "candidate",
    "同角色选中新图后，旧的已选图降回候选而不是消失"
  );
  assert.equal(byId.get(uploaded.body.id).invalidation.stale, false);

  // 6. 从已确认设计推导的部件树上，把头部挂到身体下面。
  const plan = await call(baseUrl, `${projectPath}/part-plan`);
  assert.equal(plan.status, 200, plan.text);
  assert.deepEqual(plan.body.parts.map((part) => part.id), ["body", "head"]);
  const reparented = await call(baseUrl, `${projectPath}/part-plan`, {
    method: "PUT",
    body: {
      baseRevision: plan.body.revision,
      partPlan: {
        ...plan.body,
        parts: plan.body.parts.map((part) => part.id === "head" ? { ...part, parentPartId: "body" } : part)
      }
    }
  });
  assert.equal(reparented.status, 201, reparented.text);
  assert.equal(
    reparented.body.parts.find((part) => part.id === "head").parentPartId,
    "body"
  );

  // 7. 制造父子成环必须被拒绝，且不写入任何新修订。
  const cycle = await call(baseUrl, `${projectPath}/part-plan`, {
    method: "PUT",
    body: {
      baseRevision: reparented.body.revision,
      partPlan: {
        ...reparented.body,
        parts: reparented.body.parts.map((part) => part.id === "body"
          ? { ...part, parentPartId: "head" }
          : part)
      }
    }
  });
  assert.equal(cycle.status, 422, cycle.text);
  assert.ok(
    cycle.body.fieldErrors.some((error) => error.code === "PART_PARENT_CYCLE"),
    "成环必须返回字段级错误"
  );
  const afterCycle = await call(baseUrl, `${projectPath}/part-plan`);
  assert.equal(afterCycle.body.revision, reparented.body.revision, "被拒绝的保存不能留下修订");

  // 8. 确认部件计划。
  const confirmedPlan = await call(
    baseUrl,
    `${projectPath}/part-plan/revisions/${reparented.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmedPlan.status, 200, confirmedPlan.text);
  assert.equal(confirmedPlan.body.status, "confirmed");
  assert.equal(confirmedPlan.body.conceptAssetId, firstCandidate.id, "计划必须记住它照着哪张图确认的");
  assert.equal(confirmedPlan.body.invalidation.stale, false);

  // 9. 批量创建部件任务；重复提交不产生第二批。
  const batch = await call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} });
  assert.equal(batch.status, 201, batch.text);
  assert.equal(batch.body.created, 2);
  assert.equal(batch.body.partPlanRevision, confirmedPlan.body.revision);
  for (const task of batch.body.items) {
    assert.equal(task.status, "draft");
    assert.equal(task.provider, "manual-upload");
    assert.deepEqual(task.cost, { currency: null, amount: 0, estimated: false }, "本阶段不产生任何费用");
  }
  const resubmitted = await call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} });
  assert.equal(resubmitted.body.created, 0, "重复提交不能新建任务");
  assert.deepEqual(
    resubmitted.body.items.map((task) => task.id).sort(),
    batch.body.items.map((task) => task.id).sort()
  );
  const listedTasks = await call(baseUrl, `${projectPath}/part-tasks`);
  assert.equal(listedTasks.body.total, 2, "任务总数不变");

  const bodyTask = batch.body.items.find((task) => task.partId === "body");
  const headTask = batch.body.items.find((task) => task.partId === "head");

  // 10. 一个部件手工上传模型：绑定一个真正跑成功的本机生成结果。
  const job = await submitModelJob(baseUrl);
  assert.equal(job.status, "succeeded", "前置条件：本机生成必须成功");
  for (const status of ["awaiting-confirmation", "queued"]) {
    const moved = await call(baseUrl, `${projectPath}/part-tasks/${bodyTask.id}/status`, {
      method: "POST",
      body: { status }
    });
    assert.equal(moved.status, 200, moved.text);
  }
  const bound = await call(baseUrl, `${projectPath}/part-tasks/${bodyTask.id}/model`, {
    method: "POST",
    body: { modelJobId: job.id }
  });
  assert.equal(bound.status, 200, bound.text);
  assert.equal(bound.body.status, "succeeded");
  assert.equal(bound.body.modelJobId, job.id);
  assert.deepEqual(bound.body.cost, { currency: null, amount: 0, estimated: false }, "手工上传不产生费用");

  // 11. 另一个部件任务标记失败，其他部件和项目状态都不受影响。
  for (const status of ["awaiting-confirmation", "queued"]) {
    await call(baseUrl, `${projectPath}/part-tasks/${headTask.id}/status`, {
      method: "POST",
      body: { status }
    });
  }
  const failed = await call(baseUrl, `${projectPath}/part-tasks/${headTask.id}/status`, {
    method: "POST",
    body: { status: "failed", error: { code: "MANUAL_UPLOAD_REJECTED", message: "本机结果拓扑不通过。" } }
  });
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.body.status, "failed");

  const afterFailure = await call(baseUrl, `${projectPath}/part-tasks`);
  const bodyAfterFailure = afterFailure.body.items.find((task) => task.partId === "body");
  assert.equal(bodyAfterFailure.status, "succeeded", "一个部件失败不能牵连其他部件");
  assert.equal(bodyAfterFailure.modelJobId, job.id);
  const projectAfterFailure = await call(baseUrl, projectPath);
  assert.equal(projectAfterFailure.body.status, "design_confirmed", "单件失败不改变项目状态");

  // 12. 编辑已确认设计后，概念图和部件任务都显示为过期，但一件下游数据都不删。
  const beforeEdit = await call(baseUrl, `${projectPath}/part-tasks`);
  const edited = await call(baseUrl, `${projectPath}/design-spec`, {
    method: "PUT",
    body: { baseRevision: designRevision, designSpec: completeSpec({ pose: "站姿" }) }
  });
  assert.equal(edited.status, 201, edited.text);

  const staleGallery = await call(baseUrl, `${projectPath}/concept-assets`);
  const staleSelected = staleGallery.body.items.find((item) => item.id === firstCandidate.id);
  assert.equal(staleSelected.invalidation.stale, true, "已选概念图应随设计编辑过期");
  assert.equal(staleSelected.invalidation.requiresReselection, true, "过期的已选图必须重新确认");
  assert.equal(staleSelected.status, "selected", "只更新过期状态，不改动已有选择");

  const stalePlan = await call(baseUrl, `${projectPath}/part-plan`);
  assert.equal(stalePlan.body.invalidation.stale, true);
  assert.deepEqual(stalePlan.body.invalidation.reasons, ["DESIGN_CHANGED"]);

  const staleTasks = await call(baseUrl, `${projectPath}/part-tasks`);
  for (const task of staleTasks.body.items) {
    assert.equal(task.invalidation.stale, true, `${task.partId} 应随上游过期`);
  }
  const staleBodyTask = staleTasks.body.items.find((task) => task.partId === "body");
  assert.equal(staleBodyTask.invalidation.modelStale, true, "已绑定的模型跟着任务一起过期");
  assert.equal(staleBodyTask.modelJobId, job.id, "过期不删除已绑定的模型产物");

  assert.equal(staleTasks.body.total, beforeEdit.body.total, "只更新状态，不删除任何部件任务");
  assert.equal(staleGallery.body.total, gallery.body.total, "只更新状态，不删除任何概念图");

  // 13. 重启服务，全部状态必须原样恢复。
  const projectBefore = await call(baseUrl, projectPath);
  const planRevisionsBefore = await call(baseUrl, `${projectPath}/part-plan/revisions`);
  const imageBefore = await fetch(`${baseUrl}${projectPath}/concept-assets/${firstCandidate.id}/image`);
  const imageBytesBefore = Buffer.from(await imageBefore.arrayBuffer());

  await close(server);
  server = createCrochetGenServer({ dataDir });
  baseUrl = await listen(server);

  const projectAfter = await call(baseUrl, projectPath);
  assert.deepEqual(projectAfter.body, projectBefore.body, "重启后项目状态必须完全一致");
  const galleryAfter = await call(baseUrl, `${projectPath}/concept-assets`);
  assert.deepEqual(galleryAfter.body, staleGallery.body, "重启后概念图与失效结论必须一致");
  const tasksAfter = await call(baseUrl, `${projectPath}/part-tasks`);
  assert.deepEqual(tasksAfter.body, staleTasks.body, "重启后部件任务与失效结论必须一致");
  const planRevisionsAfter = await call(baseUrl, `${projectPath}/part-plan/revisions`);
  assert.deepEqual(planRevisionsAfter.body, planRevisionsBefore.body, "重启后部件计划历史必须一致");

  const imageAfter = await fetch(`${baseUrl}${projectPath}/concept-assets/${firstCandidate.id}/image`);
  assert.equal(imageAfter.headers.get("content-type"), "image/png");
  assert.deepEqual(
    Buffer.from(await imageAfter.arrayBuffer()),
    imageBytesBefore,
    "重启后概念图二进制内容必须逐字节一致"
  );

  // 安全：错误响应不能泄漏堆栈、内部路径或环境变量。
  const missing = await call(baseUrl, `${projectPath}/concept-assets/00000000-0000-4000-8000-000000000000`);
  assert.equal(missing.status, 404);
  for (const sample of [missing.text, refusedConfirm.text, cycle.text]) {
    assert.doesNotMatch(sample, /at [A-Za-z]+ \(/, "错误响应不能包含堆栈");
    assert.doesNotMatch(sample, /[A-Za-z]:\\\\|\/home\/|\/Users\//, "错误响应不能包含内部绝对路径");
    assert.doesNotMatch(sample, /CROCHETGEN_[A-Z_]+/, "错误响应不能包含环境变量名");
    assert.doesNotMatch(sample, /node_modules|file:\/\//, "错误响应不能包含模块路径");
  }

  process.stdout.write(`${JSON.stringify({
    status: "pass",
    projectId,
    designRevision,
    conceptAssets: galleryAfter.body.total,
    selectedConceptId: firstCandidate.id,
    partPlanRevision: confirmedPlan.body.revision,
    partPlanRevisions: planRevisionsAfter.body.total,
    partTasks: tasksAfter.body.total,
    boundModelJobId: job.id,
    failedTaskPart: "head",
    staleAfterDesignEdit: tasksAfter.body.items.every((task) => task.invalidation.stale),
    restoredAfterRestart: true
  })}\n`);
} finally {
  await close(server);
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}
