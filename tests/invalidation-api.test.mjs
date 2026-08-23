import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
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
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  return { text, body: JSON.parse(text), status: response.status };
}

const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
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
      id: "arm",
      name: "手臂",
      quantity: 2,
      targetDimensionsMm: { x: 30, y: 70, z: 30 },
      mainAxis: "y",
      startSide: "negative",
      paletteId: "orange",
      construction: "crochet"
    }
  ],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

const projectUrl = (baseUrl, projectId) => `${baseUrl}/api/creative-projects/${projectId}`;

async function uploadConcept(baseUrl, projectId) {
  const form = new FormData();
  form.append("image", new Blob([PNG]), "concept.png");
  form.append("role", "primary");
  const uploaded = await json(await fetch(`${projectUrl(baseUrl, projectId)}/concept-assets`, {
    method: "POST",
    body: form
  }));
  assert.equal(uploaded.status, 201, uploaded.text);
  return uploaded.body;
}

function selectConcept(baseUrl, projectId, assetId) {
  return fetch(`${projectUrl(baseUrl, projectId)}/concept-assets/${assetId}/selection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "selected" })
  });
}

function putDesignSpec(baseUrl, projectId, baseRevision, designSpec) {
  return fetch(`${projectUrl(baseUrl, projectId)}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, designSpec })
  });
}

// 建一个走完「确认设计 → 选定概念图 → 确认部件计划 → 批量部件任务」的项目。
async function readyProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "失效传播" })
  }));
  const projectId = created.body.id;
  const draft = await json(await putDesignSpec(baseUrl, projectId, null, COMPLETE_SPEC));
  const confirmed = await json(await fetch(
    `${projectUrl(baseUrl, projectId)}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  ));
  assert.equal(confirmed.status, 200, confirmed.text);

  const asset = await uploadConcept(baseUrl, projectId);
  const selected = await json(await selectConcept(baseUrl, projectId, asset.id));
  assert.equal(selected.status, 200, selected.text);

  const plan = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-plan`, { method: "POST" }));
  const confirmedPlan = await json(await fetch(
    `${projectUrl(baseUrl, projectId)}/part-plan/revisions/${plan.body.revision}/confirm`,
    { method: "POST" }
  ));
  assert.equal(confirmedPlan.status, 200, confirmedPlan.text);

  const tasks = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  }));
  assert.equal(tasks.status, 201, tasks.text);

  return {
    projectId,
    designRevision: confirmed.body.revision,
    assetId: asset.id,
    planRevision: confirmedPlan.body.revision,
    taskIds: tasks.body.items.map((task) => task.id)
  };
}

async function readState(baseUrl, projectId) {
  const assets = await json(await fetch(`${projectUrl(baseUrl, projectId)}/concept-assets`));
  const plan = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-plan`));
  const tasks = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-tasks`));
  const revisions = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-plan/revisions`));
  return {
    assets: assets.body,
    plan: plan.body,
    tasks: tasks.body,
    revisions: revisions.body,
    taskByPart: Object.fromEntries(tasks.body.items.map((task) => [task.partId, task]))
  };
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-invalidation-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

test("刚走完全流程时概念图、部件计划和部件任务都不过期", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, assetId } = await readyProject(baseUrl);
    const state = await readState(baseUrl, projectId);

    const asset = state.assets.items.find((item) => item.id === assetId);
    assert.equal(asset.invalidation.stale, false);
    assert.equal(asset.invalidation.requiresReselection, false);
    assert.equal(state.plan.invalidation.stale, false);
    for (const task of state.tasks.items) {
      assert.equal(task.invalidation.stale, false, `${task.partId} 不该过期`);
      assert.equal(task.invalidation.modelStale, false);
    }
  });
});

test("编辑已确认设计后已选概念图过期并需要重新确认，下游一起过期", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, assetId, designRevision } = await readyProject(baseUrl);
    const before = await readState(baseUrl, projectId);

    const edited = await json(await putDesignSpec(baseUrl, projectId, designRevision, {
      ...COMPLETE_SPEC,
      promptSummary: "改成灰色坐姿小狐狸。"
    }));
    assert.equal(edited.status, 201, edited.text);

    const after = await readState(baseUrl, projectId);
    const asset = after.assets.items.find((item) => item.id === assetId);
    assert.equal(asset.invalidation.stale, true, "已选概念图应随设计编辑过期");
    assert.deepEqual(asset.invalidation.reasons, ["DESIGN_CHANGED"]);
    assert.equal(asset.invalidation.requiresReselection, true, "过期的已选图必须重新确认");
    assert.equal(asset.status, "selected", "只更新过期状态，不改动已有选择");

    assert.equal(after.plan.invalidation.stale, true);
    assert.deepEqual(after.plan.invalidation.reasons, ["DESIGN_CHANGED"]);
    for (const task of after.tasks.items) {
      assert.equal(task.invalidation.stale, true, `${task.partId} 应随上游过期`);
      assert.deepEqual(task.invalidation.reasons, ["PART_PLAN_STALE"]);
    }

    // 只更新状态，不删除任何下游数据。
    assert.equal(after.assets.total, before.assets.total);
    assert.equal(after.tasks.total, before.tasks.total);
    assert.equal(after.revisions.total, before.revisions.total);
    assert.deepEqual(
      after.tasks.items.map((task) => `${task.id}:${task.status}`).sort(),
      before.tasks.items.map((task) => `${task.id}:${task.status}`).sort()
    );
  });
});

test("概念图重新选择后已确认部件计划过期，旧图保留为候选", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, assetId } = await readyProject(baseUrl);
    const replacement = await uploadConcept(baseUrl, projectId);
    const selected = await json(await selectConcept(baseUrl, projectId, replacement.id));
    assert.equal(selected.status, 200, selected.text);

    const after = await readState(baseUrl, projectId);
    assert.equal(after.plan.invalidation.stale, true);
    assert.deepEqual(after.plan.invalidation.reasons, ["CONCEPT_RESELECTED"]);
    assert.equal(after.plan.conceptAssetId, assetId, "计划仍记着它当初确认时用的那张图");

    const previous = after.assets.items.find((item) => item.id === assetId);
    assert.equal(previous.status, "candidate", "旧图降回候选，不被删除");
    assert.equal(previous.invalidation.stale, false, "它仍属于当前设计修订");

    for (const task of after.tasks.items) {
      assert.deepEqual(task.invalidation.reasons, ["PART_PLAN_STALE"]);
    }
  });
});

test("部件计划确认内容变化只让改动过的部件任务过期", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, planRevision } = await readyProject(baseUrl);
    const before = await readState(baseUrl, projectId);

    const nextPlan = {
      ...before.plan,
      parts: before.plan.parts.map((part) => part.id === "arm" ? { ...part, quantity: 4 } : part)
    };
    const saved = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-plan`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: planRevision, partPlan: nextPlan })
    }));
    assert.equal(saved.status, 201, saved.text);
    const reconfirmed = await json(await fetch(
      `${projectUrl(baseUrl, projectId)}/part-plan/revisions/${saved.body.revision}/confirm`,
      { method: "POST" }
    ));
    assert.equal(reconfirmed.status, 200, reconfirmed.text);

    const after = await readState(baseUrl, projectId);
    assert.equal(after.plan.invalidation.stale, false, "新确认的计划本身是最新的");
    assert.equal(after.taskByPart.arm.invalidation.stale, true, "改过的部件任务应过期");
    assert.deepEqual(after.taskByPart.arm.invalidation.reasons, ["PART_PLAN_CHANGED"]);
    assert.equal(after.taskByPart.body.invalidation.stale, false, "没改的部件任务不该被牵连");

    assert.equal(after.tasks.total, before.tasks.total, "不删除任何部件任务");
  });
});

test("单个任务读取也带上同样的失效信息", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskIds, designRevision } = await readyProject(baseUrl);
    await putDesignSpec(baseUrl, projectId, designRevision, {
      ...COMPLETE_SPEC,
      promptSummary: "改成灰色坐姿小狐狸。"
    });
    const task = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-tasks/${taskIds[0]}`));
    assert.equal(task.status, 200, task.text);
    assert.equal(task.body.invalidation.stale, true);
    assert.deepEqual(task.body.invalidation.reasons, ["PART_PLAN_STALE"]);
  });
});

test("把带失效信息的部件计划原样存回去不会被当成非法字段", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, planRevision } = await readyProject(baseUrl);
    const current = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-plan`));
    assert.ok(current.body.invalidation, "读取时带 invalidation");

    const saved = await json(await fetch(`${projectUrl(baseUrl, projectId)}/part-plan`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: planRevision, partPlan: current.body })
    }));
    assert.equal(saved.status, 201, saved.text);
  });
});
