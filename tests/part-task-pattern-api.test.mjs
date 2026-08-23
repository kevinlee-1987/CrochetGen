import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { holedMesh, buildGlb, renderFixture } from "../scripts/glb-fixtures.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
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
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/, text.slice(0, 200));
  return { status: response.status, body: JSON.parse(text), text };
}

const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  // 目标尺寸、主轴和起始端都取既有引擎已知能生成的那一组：
  // 这个测试要验的是贯通，不是去探引擎的边界。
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

const GAUGE = { stitchesPer10cm: 20, roundsPer10cm: 22 };

/** 走到「模型已确认、部件任务已排队」这一步。 */
async function readyForPattern(baseUrl, { fixture = "sphere-body", model = null } = {}) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "图解贯通" })
  }));
  const base = `${baseUrl}/api/creative-projects/${created.body.id}`;

  const draft = await json(await fetch(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  await fetch(`${base}/design-revisions/${draft.body.revision}/confirm`, { method: "POST" });

  const conceptForm = new FormData();
  conceptForm.append("image", new Blob([PNG]), "concept.png");
  conceptForm.append("role", "primary");
  const concept = await json(await fetch(`${base}/concept-assets`, { method: "POST", body: conceptForm }));
  await fetch(`${base}/concept-assets/${concept.body.id}/selection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "selected" })
  });

  const plan = await json(await fetch(`${base}/part-plan`, { method: "POST" }));
  await fetch(`${base}/part-plan/revisions/${plan.body.revision}/confirm`, { method: "POST" });

  const modelForm = new FormData();
  modelForm.append("model", new Blob([model ?? renderFixture(fixture)]), "body.glb");
  modelForm.append("sourceUnit", "meter");
  const asset = await json(await fetch(`${base}/model-assets`, { method: "POST", body: modelForm }));
  await fetch(`${base}/model-assets/${asset.body.id}/confirm`, { method: "POST" });

  const batch = await json(await fetch(`${base}/part-tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  }));
  const taskId = batch.body.items[0].id;
  for (const status of ["awaiting-confirmation", "queued"]) {
    await fetch(`${base}/part-tasks/${taskId}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status })
    });
  }
  return { base, taskId, asset: asset.body, projectId: created.body.id };
}

function submit(base, taskId, body) {
  return fetch(`${base}/part-tasks/${taskId}/pattern`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function settleJob(baseUrl, jobId) {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const current = await json(await fetch(`${baseUrl}/api/jobs/${jobId}`));
    if (["succeeded", "failed"].includes(current.body.status)) return current.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("pattern job did not settle in time");
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-pattern-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
  }
}

test("通过门禁的部件走完既有图解流程，产出真正的 Pattern JSON", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);

    const response = await submit(base, taskId, { modelAssetId: asset.id, objectName: "Body", ...GAUGE });
    const submitted = await json(response);
    assert.equal(response.status, 202, submitted.text);
    assert.equal(submitted.body.status, "running");
    assert.match(submitted.body.patternJobId, /^[0-9a-f-]{36}$/);
    assert.equal(submitted.body.modelAssetId, asset.id);
    assert.equal(submitted.body.modelPartObjectName, "Body");
    assert.equal(submitted.body.modelJobId, null, "Phase B 的手工绑定字段保持为空");

    const job = await settleJob(baseUrl, submitted.body.patternJobId);
    assert.equal(job.status, "succeeded", JSON.stringify(job.error));

    const synced = await json(await fetch(`${base}/part-tasks/${taskId}/pattern/sync`, { method: "POST" }));
    assert.equal(synced.body.status, "succeeded");
    assert.equal(synced.body.error, null);

    const pattern = await json(await fetch(`${baseUrl}/api/jobs/${job.id}/export/project.json`));
    assert.equal(pattern.status, 200, pattern.text);
  });
});

test("提交给图解引擎的就是那份标准化产物，一个字节都没变", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    const submitted = await json(await submit(base, taskId, {
      modelAssetId: asset.id,
      objectName: "Body",
      ...GAUGE
    }));
    const job = await settleJob(baseUrl, submitted.body.patternJobId);

    // 部件产物的哈希必须和生成任务记录的输入哈希一致，
    // 否则中间有人偷偷改了几何。
    const stl = Buffer.from(await (await fetch(
      `${base}/model-assets/${asset.id}/part?object=Body`
    )).arrayBuffer());
    assert.equal(createHash("sha256").update(stl).digest("hex"), job.provenance.inputSha256);
    assert.equal(createHash("sha256").update(stl).digest("hex"), asset.parts[0].normalizedSha256);
  });
});

test("图解锁定部件计划里的目标尺寸、方向和用户填的实测 gauge", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    const submitted = await json(await submit(base, taskId, {
      modelAssetId: asset.id,
      objectName: "Body",
      ...GAUGE
    }));
    const job = await settleJob(baseUrl, submitted.body.patternJobId);

    assert.equal(job.parameters.targetLongestMm, 50, "取部件计划里最长的那条边");
    assert.equal(job.parameters.mainAxis, "z");
    assert.equal(job.parameters.startSide, "positive");
    assert.equal(job.parameters.sourceUnit, "mm", "标准化产物一律是毫米");
    assert.equal(job.parameters.stitchesPer10cm, 20);
    assert.equal(job.parameters.roundsPer10cm, 22);
  });
});

test("实测 gauge 必须由用户提供，系统不替他填", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    const rejected = await json(await submit(base, taskId, {
      modelAssetId: asset.id,
      objectName: "Body"
    }));
    assert.equal(rejected.status, 422, rejected.text);
    assert.ok(rejected.body.fieldErrors.some((error) => error.path === "stitchesPer10cm"));
  });
});

test("重复提交不产生第二个图解任务", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    const body = { modelAssetId: asset.id, objectName: "Body", ...GAUGE };

    const first = await json(await submit(base, taskId, body));
    const second = await json(await submit(base, taskId, body));
    assert.equal(second.status, 200, "重放已有结果，而不是再排一个任务");
    assert.equal(second.body.patternJobId, first.body.patternJobId);

    const jobs = await json(await fetch(`${baseUrl}/api/jobs`));
    assert.equal(jobs.body.items.length, 1, "本机生成历史里只该有一个任务");
  });
});

test("门禁没通过的部件一律不得提交图解", async () => {
  await withServer(async ({ baseUrl }) => {
    const leaky = buildGlb({ objects: [{ name: "Body", ...holedMesh() }], materials: [] });
    const { base, taskId, asset } = await readyForPattern(baseUrl, { model: leaky });

    const rejected = await json(await submit(base, taskId, {
      modelAssetId: asset.id,
      objectName: "Body",
      ...GAUGE
    }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "MODEL_NOT_READY_FOR_PATTERN");
    assert.ok(rejected.body.message.length > 0, "要说清楚卡在哪一步");
  });
});

test("模型没有人工确认时不得提交图解", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    // 再传一份没确认的，拿它去提交。
    const form = new FormData();
    form.append("model", new Blob([renderFixture("sphere-body")]), "again.glb");
    form.append("sourceUnit", "meter");
    const unconfirmed = await json(await fetch(`${base}/model-assets`, { method: "POST", body: form }));

    const rejected = await json(await submit(base, taskId, {
      modelAssetId: unconfirmed.body.id,
      objectName: "Body",
      ...GAUGE
    }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "MODEL_NOT_READY_FOR_PATTERN");
    assert.equal(asset.confirmedAt, null, "前置条件：这里比较的是另一份资产");
  });
});

test("部件任务和模型部件对不上时拒绝", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    const rejected = await json(await submit(base, taskId, {
      modelAssetId: asset.id,
      objectName: "NotThere",
      ...GAUGE
    }));
    assert.equal(rejected.status, 404, rejected.text);
  });
});

test("任务状态不对时不得提交", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, asset } = await readyForPattern(baseUrl);
    const tasks = await json(await fetch(`${base}/part-tasks`));
    const draft = tasks.body.items[0];
    // 把它退回草稿。
    await fetch(`${base}/part-tasks/${draft.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "cancelled" })
    });
    await fetch(`${base}/part-tasks/${draft.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "draft" })
    });

    const rejected = await json(await submit(base, draft.id, {
      modelAssetId: asset.id,
      objectName: "Body",
      ...GAUGE
    }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "INVALID_TASK_TRANSITION");
  });
});

test("图解失败时任务标记失败并记下原因，模型资产不受影响", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    // 这个尺寸下引擎找不到可执行的候选，用来制造一次真实失败。
    const submitted = await json(await submit(base, taskId, {
      modelAssetId: asset.id,
      objectName: "Body",
      targetLongestMm: 60,
      ...GAUGE
    }));
    assert.equal(submitted.status, 202, submitted.text);

    const job = await settleJob(baseUrl, submitted.body.patternJobId);
    assert.equal(job.status, "failed", "前置条件：这一组参数应当生成失败");

    const synced = await json(await fetch(`${base}/part-tasks/${taskId}/pattern/sync`, { method: "POST" }));
    assert.equal(synced.body.status, "failed");
    assert.ok(synced.body.error.message.length > 0, "失败必须记录原因");
    assert.doesNotMatch(synced.body.error.message, /node_modules|at [A-Za-z]+ \(/);

    // 失败的是这一次生成，模型资产本身不该被动过。
    const stillThere = await json(await fetch(`${base}/model-assets/${asset.id}`));
    assert.equal(stillThere.body.readyForPattern, true);
  });
});

test("Phase B 的手工绑定路径依然可用，两条路互斥", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, taskId, asset } = await readyForPattern(baseUrl);
    const submitted = await json(await submit(base, taskId, {
      modelAssetId: asset.id,
      objectName: "Body",
      ...GAUGE
    }));
    const job = await settleJob(baseUrl, submitted.body.patternJobId);

    // 已经走了标准化这条路的任务，不能再去手工绑定另一个结果。
    const conflict = await json(await fetch(`${base}/part-tasks/${taskId}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ modelJobId: job.id })
    }));
    assert.equal(conflict.status, 409, conflict.text);
  });
});
