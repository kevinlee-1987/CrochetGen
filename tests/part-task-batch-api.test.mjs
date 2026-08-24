import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { buildGlb, holedMesh, sphereMesh } from "../scripts/glb-fixtures.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

const GAUGE = { stitchesPer10cm: 20, roundsPer10cm: 22 };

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

// 两个部件都用与基准球同构的球体，参数取引擎已知能生成的那一组。
function planPart(id, name) {
  return {
    id,
    name,
    quantity: 1,
    targetDimensionsMm: { x: 50, y: 50, z: 50 },
    mainAxis: "z",
    startSide: "positive",
    paletteId: "orange",
    construction: "crochet"
  };
}

const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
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
  ].map((field) => [field, "user-entered"]))
};

function twoSphereGlb({ headMesh = null } = {}) {
  return buildGlb({
    objects: [
      { name: "Body", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }) },
      {
        name: "Head",
        ...(headMesh ?? sphereMesh({ radius: [0.03, 0.03, 0.03] })),
        translation: [0, 0, 0.1]
      }
    ],
    materials: []
  });
}

async function readyProject(baseUrl, { model = null } = {}) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "批量图解" })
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
  modelForm.append("model", new Blob([model ?? twoSphereGlb()]), "fox.glb");
  modelForm.append("sourceUnit", "meter");
  const asset = await json(await fetch(`${base}/model-assets`, { method: "POST", body: modelForm }));
  await fetch(`${base}/model-assets/${asset.body.id}/confirm`, { method: "POST" });

  const batch = await json(await fetch(`${base}/part-tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  }));
  for (const task of batch.body.items) {
    for (const status of ["awaiting-confirmation", "queued"]) {
      await fetch(`${base}/part-tasks/${task.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status })
      });
    }
  }
  return { base, projectId: created.body.id, asset: asset.body, tasks: batch.body.items };
}

function submitBatch(base, body = {}) {
  return fetch(`${base}/part-tasks/patterns`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...GAUGE, ...body })
  });
}

async function settleAll(baseUrl, base) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const synced = await json(await fetch(`${base}/part-tasks/patterns/sync`, { method: "POST" }));
    if (synced.body.pending === 0) return synced.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("batch did not settle in time");
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-batch-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
  }
}

test("一次为所有已就绪的部件提交图解，逐件报告状态", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const response = await submitBatch(base);
    const submitted = await json(response);
    assert.equal(response.status, 202, submitted.text);

    assert.equal(submitted.body.submitted, 2);
    assert.equal(submitted.body.replayed, 0);
    assert.equal(submitted.body.skipped, 0);
    assert.deepEqual(submitted.body.items.map((item) => item.partId).sort(), ["body", "head"]);
    for (const item of submitted.body.items) {
      assert.equal(item.outcome, "submitted");
      assert.match(item.patternJobId, /^[0-9a-f-]{36}$/);
      assert.equal(item.reason, null);
    }
  });
});

test("批量提交后逐件同步，全部成功", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    await submitBatch(base);
    const settled = await settleAll(baseUrl, base);

    assert.equal(settled.pending, 0);
    assert.equal(settled.failed, 0);
    assert.equal(settled.succeeded, 2);

    const tasks = await json(await fetch(`${base}/part-tasks`));
    for (const task of tasks.body.items) {
      assert.equal(task.status, "succeeded");
      assert.match(task.patternJobId, /^[0-9a-f-]{36}$/);
    }
  });
});

test("重复提交不产生第二批图解任务", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const first = await json(await submitBatch(base));
    const second = await json(await submitBatch(base));

    assert.equal(second.body.submitted, 0, "重复提交不能再排任务");
    assert.equal(second.body.replayed, 2);
    assert.deepEqual(
      second.body.items.map((item) => item.patternJobId).sort(),
      first.body.items.map((item) => item.patternJobId).sort()
    );

    const jobs = await json(await fetch(`${baseUrl}/api/jobs`));
    assert.equal(jobs.body.items.length, 2, "本机生成历史里只该有两个任务");
  });
});

test("一个部件门禁不通过时被跳过并说明原因，其他部件照常提交", async () => {
  await withServer(async ({ baseUrl }) => {
    // 头部缺一个面，过不了门禁；身体是好的。
    const { base } = await readyProject(baseUrl, { model: twoSphereGlb({ headMesh: holedMesh() }) });
    const submitted = await json(await submitBatch(base));

    assert.equal(submitted.body.submitted, 1);
    assert.equal(submitted.body.skipped, 1);

    const head = submitted.body.items.find((item) => item.partId === "head");
    assert.equal(head.outcome, "skipped");
    assert.equal(head.patternJobId, null);
    assert.ok(head.reason.length > 0, "被跳过必须说清楚为什么");

    const body = submitted.body.items.find((item) => item.partId === "body");
    assert.equal(body.outcome, "submitted", "一个部件不合格不该拖住其他部件");
  });
});

test("单件生成失败不影响其他部件，也不改变项目状态", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, tasks } = await readyProject(baseUrl);
    // 单独给头部一个引擎跑不出来的尺寸，身体走批量的正常尺寸。
    const head = tasks.find((task) => task.partId === "head");
    const asset = await json(await fetch(`${base}/model-assets`));
    await fetch(`${base}/part-tasks/${head.id}/pattern`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        modelAssetId: asset.body.items[0].id,
        objectName: "Head",
        targetLongestMm: 60,
        ...GAUGE
      })
    });
    await submitBatch(base);
    const settled = await settleAll(baseUrl, base);

    assert.equal(settled.succeeded, 1);
    assert.equal(settled.failed, 1);

    const listed = await json(await fetch(`${base}/part-tasks`));
    const byPart = Object.fromEntries(listed.body.items.map((task) => [task.partId, task]));
    assert.equal(byPart.body.status, "succeeded");
    assert.equal(byPart.head.status, "failed");
    assert.ok(byPart.head.error.message.length > 0);

    const project = await json(await fetch(base));
    assert.equal(project.body.status, "design_confirmed", "单件失败不改变项目状态");
  });
});

test("没有已确认模型的部件被跳过，而不是拿别的模型顶上", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl, {
      model: buildGlb({
        objects: [{ name: "Body", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }) }],
        materials: []
      })
    });
    const submitted = await json(await submitBatch(base));

    assert.equal(submitted.body.submitted, 1);
    const head = submitted.body.items.find((item) => item.partId === "head");
    assert.equal(head.outcome, "skipped");
    assert.match(head.reason, /模型/);
  });
});

test("同一个部件有多份已确认模型时跳过，不替用户挑一个", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    // 再传一份同样含 Body 与 Head 的模型并确认，于是每个部件都有两个候选。
    const form = new FormData();
    form.append("model", new Blob([twoSphereGlb()]), "again.glb");
    form.append("sourceUnit", "meter");
    const second = await json(await fetch(`${base}/model-assets`, { method: "POST", body: form }));
    await fetch(`${base}/model-assets/${second.body.id}/confirm`, { method: "POST" });

    const submitted = await json(await submitBatch(base));
    assert.equal(submitted.body.submitted, 0);
    assert.equal(submitted.body.skipped, 2);
    for (const item of submitted.body.items) {
      assert.match(item.reason, /多|指定/, "要让用户自己选，而不是系统挑一个");
    }

    // 显式指定就能继续。
    const chosen = await json(await submitBatch(base, { modelAssetId: second.body.id }));
    assert.equal(chosen.body.submitted, 2);
  });
});

test("实测 gauge 缺失时整批都不提交", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const rejected = await json(await fetch(`${base}/part-tasks/patterns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    assert.equal(rejected.status, 422, rejected.text);
    assert.ok(rejected.body.fieldErrors.some((error) => error.path === "stitchesPer10cm"));

    const jobs = await json(await fetch(`${baseUrl}/api/jobs`));
    assert.equal(jobs.body.items.length, 0, "校验失败不能排出半批任务");
  });
});

test("状态不对的任务被跳过，不打断整批", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, tasks } = await readyProject(baseUrl);
    const head = tasks.find((task) => task.partId === "head");
    await fetch(`${base}/part-tasks/${head.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "cancelled" })
    });

    const submitted = await json(await submitBatch(base));
    assert.equal(submitted.body.submitted, 1);
    const skipped = submitted.body.items.find((item) => item.partId === "head");
    assert.equal(skipped.outcome, "skipped");
    assert.ok(skipped.reason.length > 0);
  });
});

test("还没跑完时同步如实报告仍在进行，不猜一个结果", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    await submitBatch(base);
    const immediate = await json(await fetch(`${base}/part-tasks/patterns/sync`, { method: "POST" }));
    assert.equal(immediate.status, 200, immediate.text);
    assert.equal(immediate.body.pending + immediate.body.succeeded + immediate.body.failed, 2);
    await settleAll(baseUrl, base);
  });
});

test("没有任何可提交的部件时如实返回空批，而不是报错", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, tasks } = await readyProject(baseUrl);
    for (const task of tasks) {
      await fetch(`${base}/part-tasks/${task.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "cancelled" })
      });
    }
    const submitted = await json(await submitBatch(base));
    assert.equal(submitted.status, 202, submitted.text);
    assert.equal(submitted.body.submitted, 0);
    assert.equal(submitted.body.skipped, 2);
  });
});
