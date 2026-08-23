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
const JOB_ID = "44444444-4444-4444-8444-444444444444";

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

async function readyProject(baseUrl, { confirmPlan = true } = {}) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "部件任务" })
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

  const form = new FormData();
  form.append("image", new Blob([PNG]), "concept.png");
  form.append("role", "primary");
  const asset = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
    method: "POST",
    body: form
  }));
  await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets/${asset.body.id}/selection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "selected" })
  });

  const plan = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/part-plan`, { method: "POST" }));
  if (confirmPlan) {
    await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/part-plan/revisions/${plan.body.revision}/confirm`,
      { method: "POST" }
    );
  }
  return { projectId, planRevision: plan.body.revision + (confirmPlan ? 1 : 0) };
}

const tasksUrl = (baseUrl, projectId) => `${baseUrl}/api/creative-projects/${projectId}/part-tasks`;

function setStatus(baseUrl, projectId, taskId, body) {
  return fetch(`${tasksUrl(baseUrl, projectId)}/${taskId}/status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-part-task-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

test("creating a batch makes one draft task per modelled part", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, planRevision } = await readyProject(baseUrl);
    const response = await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    const created = await json(response);
    assert.equal(response.status, 201, created.text);
    assert.equal(created.body.created, 2);
    assert.equal(created.body.partPlanRevision, planRevision);
    assert.deepEqual(created.body.items.map((task) => task.partId).sort(), ["arm", "body"]);

    for (const task of created.body.items) {
      assert.equal(task.status, "draft");
      assert.equal(task.provider, "manual-upload");
      assert.equal(task.modelJobId, null);
      assert.deepEqual(task.cost, { currency: null, amount: 0, estimated: false });
      assert.match(task.idempotencyKey, /^[0-9a-f]{64}$/);
    }

    const listed = await json(await fetch(tasksUrl(baseUrl, projectId)));
    assert.equal(listed.body.total, 2);
  });
});

test("resubmitting the batch never creates a second set of tasks", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    const submit = () => fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });

    const first = await json(await submit());
    const second = await json(await submit());
    assert.equal(first.body.created, 2);
    assert.equal(second.body.created, 0, "重复提交不能新建任务");
    assert.deepEqual(
      second.body.items.map((task) => task.id).sort(),
      first.body.items.map((task) => task.id).sort()
    );

    const listed = await json(await fetch(tasksUrl(baseUrl, projectId)));
    assert.equal(listed.body.total, 2, "任务总数不变");
  });
});

test("a batch requires a confirmed part plan", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl, { confirmPlan: false });
    const response = await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    const rejected = await json(response);
    assert.equal(response.status, 409, rejected.text);
    assert.equal(rejected.body.code, "PART_PLAN_NOT_CONFIRMED");
  });
});

test("a task walks draft to succeeded only through user confirmation", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    const created = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const taskId = created.body.items[0].id;

    const skipped = await setStatus(baseUrl, projectId, taskId, { status: "queued" });
    const rejected = await json(skipped);
    assert.equal(skipped.status, 409, rejected.text);
    assert.equal(rejected.body.code, "INVALID_TASK_TRANSITION");
    assert.match(rejected.body.message, /draft/);

    assert.equal((await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" })).status, 200);
    assert.equal((await setStatus(baseUrl, projectId, taskId, { status: "queued" })).status, 200);
    assert.equal((await setStatus(baseUrl, projectId, taskId, { status: "running" })).status, 200);

    const done = await json(await setStatus(baseUrl, projectId, taskId, {
      status: "succeeded",
      modelJobId: JOB_ID
    }));
    assert.equal(done.body.status, "succeeded");
    assert.equal(done.body.modelJobId, JOB_ID);
    assert.notEqual(done.body.updatedAt, done.body.createdAt);
  });
});

test("succeeded is terminal", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    const created = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const taskId = created.body.items[0].id;
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });
    await setStatus(baseUrl, projectId, taskId, { status: "succeeded", modelJobId: JOB_ID });

    for (const status of ["draft", "failed", "cancelled", "running"]) {
      const response = await setStatus(baseUrl, projectId, taskId, { status });
      assert.equal(response.status, 409, `succeeded 不能再变为 ${status}`);
    }
  });
});

test("one failing part does not disturb the other parts", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    const created = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const [first, second] = created.body.items;

    await setStatus(baseUrl, projectId, first.id, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, first.id, { status: "queued" });
    const failed = await json(await setStatus(baseUrl, projectId, first.id, {
      status: "failed",
      error: { code: "MANUAL_UPLOAD_REJECTED", message: "模型未通过拓扑校验。" }
    }));
    assert.equal(failed.body.status, "failed");
    assert.equal(failed.body.error.code, "MANUAL_UPLOAD_REJECTED");

    await setStatus(baseUrl, projectId, second.id, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, second.id, { status: "queued" });
    const succeeded = await json(await setStatus(baseUrl, projectId, second.id, {
      status: "succeeded",
      modelJobId: JOB_ID
    }));
    assert.equal(succeeded.body.status, "succeeded");

    const listed = await json(await fetch(tasksUrl(baseUrl, projectId)));
    assert.deepEqual(
      listed.body.items.map((task) => task.status).sort(),
      ["failed", "succeeded"]
    );
  });
});

test("retrying a failed task clears the stale failure reason", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    const created = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const taskId = created.body.items[0].id;
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });
    await setStatus(baseUrl, projectId, taskId, {
      status: "failed",
      error: { code: "MANUAL_UPLOAD_REJECTED", message: "模型未通过拓扑校验。" }
    });

    const retried = await json(await setStatus(baseUrl, projectId, taskId, { status: "draft" }));
    assert.equal(retried.body.status, "draft");
    assert.equal(retried.body.error, null, "重来时不能留着已经不成立的失败原因");
    assert.equal(retried.body.modelJobId, null);
  });
});

test("a failed task must carry a reason", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    const created = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const taskId = created.body.items[0].id;
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });

    const response = await setStatus(baseUrl, projectId, taskId, { status: "failed" });
    const rejected = await json(response);
    assert.equal(response.status, 422, rejected.text);
    assert.ok(rejected.body.fieldErrors.some((error) => error.path === "error"));
  });
});

test("a task cannot be marked succeeded without naming a model result", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    const created = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const taskId = created.body.items[0].id;
    await setStatus(baseUrl, projectId, taskId, { status: "awaiting-confirmation" });
    await setStatus(baseUrl, projectId, taskId, { status: "queued" });

    const response = await setStatus(baseUrl, projectId, taskId, { status: "succeeded" });
    const rejected = await json(response);
    assert.equal(response.status, 422, rejected.text);
    assert.ok(rejected.body.fieldErrors.some((error) => error.path === "modelJobId"));
  });
});

test("a new plan revision gets its own tasks without touching the previous ones", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, planRevision } = await readyProject(baseUrl);
    const first = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));

    const plan = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/part-plan`));
    const edited = structuredClone(plan.body);
    edited.parts[0].name = "改名后的身体";
    const saved = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/part-plan`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: planRevision, partPlan: edited })
    }));
    await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/part-plan/revisions/${saved.body.revision}/confirm`,
      { method: "POST" }
    );

    const second = await json(await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    assert.equal(second.body.created, 2, "新的计划修订需要自己的任务");

    const listed = await json(await fetch(tasksUrl(baseUrl, projectId)));
    assert.equal(listed.body.total, 4);
    const revisions = new Set(listed.body.items.map((task) => task.partPlanRevision));
    assert.equal(revisions.size, 2);
    for (const task of first.body.items) {
      const still = listed.body.items.find((item) => item.id === task.id);
      assert.ok(still, "旧任务仍然保留");
    }
  });
});

test("part task routes refuse archived projects and never leak internals", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await readyProject(baseUrl);
    await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    await fetch(`${baseUrl}/api/creative-projects/${projectId}/archive`, { method: "POST" });

    const archived = await fetch(tasksUrl(baseUrl, projectId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(archived.status, 409);
    assert.equal((await json(archived)).body.code, "INVALID_STATE_TRANSITION");

    const samples = await Promise.all([
      fetch(`${tasksUrl(baseUrl, projectId)}/33333333-3333-4333-8333-333333333333`),
      setStatus(baseUrl, projectId, "33333333-3333-4333-8333-333333333333", { status: "queued" })
    ]);
    for (const response of samples) {
      assert.ok(response.status >= 400);
      const text = await response.text();
      assert.doesNotMatch(text, /at [A-Za-z]+ \(/);
      assert.doesNotMatch(text, /node_modules|file:\/\/\//);
      assert.doesNotMatch(text, /[A-Za-z]:\\\\|\/home\/[a-z]+\/|\/Users\/[A-Za-z]+\//);
      assert.doesNotMatch(text, /CROCHETGEN_[A-Z_]+/);
    }
  });
});
