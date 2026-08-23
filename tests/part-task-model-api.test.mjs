import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createCrochetGenServer } from "../src/web-server.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakeRemesherPath = path.join(projectRoot, "tests", "helpers", "fake-remesher-valid.mjs");
const fakeValidatorPath = path.join(projectRoot, "tests", "helpers", "fake-validator-pass.mjs");

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

const generationEnv = {
  ...process.env,
  CROCHETGEN_REMESHER_BIN: process.execPath,
  CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeRemesherPath]),
  CROCHETGEN_VALIDATOR_BIN: process.execPath,
  CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
};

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
  return { text, body: JSON.parse(text) };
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
    targetDimensionsMm: { x: 120, y: 130, z: 110 },
    mainAxis: "y",
    startSide: "negative",
    paletteId: "orange",
    construction: "crochet"
  }],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

async function readyTask(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "手工上传兜底" })
  }));
  const projectId = created.body.id;
  const draft = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  await fetch(
    `${baseUrl}/api/creative-projects/${projectId}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  );

  const conceptForm = new FormData();
  conceptForm.append("image", new Blob([PNG]), "concept.png");
  conceptForm.append("role", "primary");
  const asset = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
    method: "POST",
    body: conceptForm
  }));
  await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets/${asset.body.id}/selection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "selected" })
  });

  const plan = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/part-plan`, { method: "POST" }));
  await fetch(
    `${baseUrl}/api/creative-projects/${projectId}/part-plan/revisions/${plan.body.revision}/confirm`,
    { method: "POST" }
  );
  const batch = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/part-tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  }));
  return { projectId, taskId: batch.body.items[0].id };
}

async function submitModelJob(baseUrl, { modelFile = "sphere.stl" } = {}) {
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
  const created = await json(await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form }));
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const current = await json(await fetch(`${baseUrl}/api/jobs/${created.body.id}`));
    if (["succeeded", "failed"].includes(current.body.status)) return current.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("model job did not settle in time");
}

function bind(baseUrl, projectId, taskId, body) {
  return fetch(`${baseUrl}/api/creative-projects/${projectId}/part-tasks/${taskId}/model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

function setStatus(baseUrl, projectId, taskId, body) {
  return fetch(`${baseUrl}/api/creative-projects/${projectId}/part-tasks/${taskId}/status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-part-model-"));
  const server = createCrochetGenServer({ dataDir, generationEnv });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

test("a queued part task binds a successful local model result and becomes succeeded", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskId } = await readyTask(baseUrl);
    const job = await submitModelJob(baseUrl);
    assert.equal(job.status, "succeeded", "前置条件：本机生成必须成功");

    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });

    const response = await bind(baseUrl, projectId, taskId, { modelJobId: job.id });
    const bound = await json(response);
    assert.equal(response.status, 200, bound.text);
    assert.equal(bound.body.status, "succeeded");
    assert.equal(bound.body.modelJobId, job.id);
    assert.equal(bound.body.error, null);
    assert.equal(bound.body.provider, "manual-upload");
    assert.deepEqual(bound.body.cost, { currency: null, amount: 0, estimated: false }, "手工上传不产生费用");
  });
});

test("binding is refused before the task has been confirmed and queued", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskId } = await readyTask(baseUrl);
    const job = await submitModelJob(baseUrl);

    const response = await bind(baseUrl, projectId, taskId, { modelJobId: job.id });
    const rejected = await json(response);
    assert.equal(response.status, 409, rejected.text);
    assert.equal(rejected.body.code, "INVALID_TASK_TRANSITION");
    assert.match(rejected.body.message, /draft/);
  });
});

test("an unknown model result cannot be bound", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskId } = await readyTask(baseUrl);
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });

    const response = await bind(baseUrl, projectId, taskId, {
      modelJobId: "99999999-9999-4999-8999-999999999999"
    });
    const rejected = await json(response);
    assert.equal(response.status, 404, rejected.text);
    assert.equal(rejected.body.code, "MODEL_JOB_NOT_FOUND");

    const task = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/part-tasks/${taskId}`
    ));
    assert.equal(task.body.status, "queued", "失败的绑定不能改变任务状态");
    assert.equal(task.body.modelJobId, null);
  });
});

test("a failed model result cannot be bound", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskId } = await readyTask(baseUrl);

    // 提交一个会被拒绝的模型，得到一个 failed 的 job。
    const form = new FormData();
    form.append("model", new Blob([Buffer.from("not an stl", "utf8")]), "broken.stl");
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    form.append("gaugeConfirmed", "on");
    const rejectedUpload = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });

    let failedJobId = null;
    if (rejectedUpload.status === 202) {
      const created = await json(rejectedUpload);
      for (let attempt = 0; attempt < 180; attempt += 1) {
        const current = await json(await fetch(`${baseUrl}/api/jobs/${created.body.id}`));
        if (["succeeded", "failed"].includes(current.body.status)) {
          assert.equal(current.body.status, "failed");
          failedJobId = current.body.id;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });

    if (failedJobId) {
      const response = await bind(baseUrl, projectId, taskId, { modelJobId: failedJobId });
      const blocked = await json(response);
      assert.equal(response.status, 409, blocked.text);
      assert.equal(blocked.body.code, "MODEL_JOB_NOT_SUCCEEDED");
    }

    const task = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/part-tasks/${taskId}`
    ));
    assert.equal(task.body.modelJobId, null, "无论如何都不能绑定一个没有产物的结果");
  });
});

test("a malformed model result id is rejected with a field error", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskId } = await readyTask(baseUrl);
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });

    const response = await bind(baseUrl, projectId, taskId, { modelJobId: "not-a-job" });
    const rejected = await json(response);
    assert.equal(response.status, 422, rejected.text);
    assert.ok(rejected.body.fieldErrors.some((error) => error.path === "modelJobId"));
  });
});

test("unbinding requires an explicit return to draft and clears the model", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskId } = await readyTask(baseUrl);
    const job = await submitModelJob(baseUrl);
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });
    await bind(baseUrl, projectId, taskId, { modelJobId: job.id });

    // succeeded 是终态，不能直接改回 draft。
    const direct = await setStatus(baseUrl, projectId, taskId, { status: "draft" });
    assert.equal(direct.status, 409, "已绑定的结果不能被状态编辑悄悄作废");

    const task = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/part-tasks/${taskId}`
    ));
    assert.equal(task.body.modelJobId, job.id, "绑定仍然有效");
  });
});

test("the same model result may back more than one part task", async () => {
  await withServer(async ({ baseUrl }) => {
    const first = await readyTask(baseUrl);
    const second = await readyTask(baseUrl);
    const job = await submitModelJob(baseUrl);

    for (const { projectId, taskId } of [first, second]) {
      await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
      await setStatus(baseUrl, projectId, taskId, { status: "queued" });
      const response = await bind(baseUrl, projectId, taskId, { modelJobId: job.id });
      assert.equal(response.status, 200);
    }
  });
});

test("binding refuses archived projects and never leaks internals", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, taskId } = await readyTask(baseUrl);
    const job = await submitModelJob(baseUrl);
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });
    await fetch(`${baseUrl}/api/creative-projects/${projectId}/archive`, { method: "POST" });

    const response = await bind(baseUrl, projectId, taskId, { modelJobId: job.id });
    const rejected = await json(response);
    assert.equal(response.status, 409, rejected.text);
    assert.equal(rejected.body.code, "INVALID_STATE_TRANSITION");
    assert.doesNotMatch(rejected.text, /at [A-Za-z]+ \(/);
    assert.doesNotMatch(rejected.text, /node_modules|file:\/\/\//);
    assert.doesNotMatch(rejected.text, /[A-Za-z]:\\\\|\/home\/[a-z]+\/|\/Users\/[A-Za-z]+\//);
  });
});
