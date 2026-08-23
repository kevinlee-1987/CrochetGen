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

async function makeConfirmedProject(baseUrl, spec = COMPLETE_SPEC) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "部件计划" })
  }));
  const projectId = created.body.id;
  const draft = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: spec })
  }));
  const confirmed = await json(await fetch(
    `${baseUrl}/api/creative-projects/${projectId}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  ));
  return { projectId, designRevision: confirmed.body.revision };
}

async function selectConcept(baseUrl, projectId) {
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
  return asset.body.id;
}

const plan = (baseUrl, projectId) => `${baseUrl}/api/creative-projects/${projectId}/part-plan`;

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-part-plan-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

test("deriving a plan from a confirmed design carries ids, quantities and colours", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, designRevision } = await makeConfirmedProject(baseUrl);

    const missing = await fetch(plan(baseUrl, projectId));
    assert.equal(missing.status, 404);
    assert.equal((await json(missing)).body.code, "PART_PLAN_NOT_FOUND");

    const response = await fetch(plan(baseUrl, projectId), { method: "POST" });
    const derived = await json(response);
    assert.equal(response.status, 201, derived.text);
    assert.equal(derived.body.revision, 1);
    assert.equal(derived.body.status, "draft");
    assert.equal(derived.body.designRevision, designRevision);
    assert.deepEqual(derived.body.parts.map((part) => part.id), ["body", "arm"]);
    assert.deepEqual(derived.body.parts.map((part) => part.semanticType), ["body", "limb"]);
    assert.equal(derived.body.parts[1].quantity, 2);
    assert.equal(derived.body.parts[1].symmetryLabel, "left-right");
    assert.ok(derived.body.parts.every((part) => part.parentPartId === null), "父装配关系不由系统猜测");

    const latest = await json(await fetch(plan(baseUrl, projectId)));
    assert.equal(latest.body.revision, 1);
  });
});

test("a part smaller than the expressible gauge threshold is warned about but not blocked", async () => {
  await withServer(async ({ baseUrl }) => {
    const tiny = {
      ...COMPLETE_SPEC,
      parts: [{
        id: "nose",
        name: "鼻尖",
        quantity: 1,
        targetDimensionsMm: { x: 12, y: 12, z: 12 },
        mainAxis: "y",
        startSide: "negative",
        paletteId: "orange",
        construction: "crochet"
      }]
    };
    const { projectId } = await makeConfirmedProject(baseUrl, tiny);
    const derived = await json(await fetch(plan(baseUrl, projectId), { method: "POST" }));
    assert.match(derived.body.parts[0].gaugeWarning, /12 毫米/);
    assert.match(derived.body.parts[0].gaugeWarning, /阈值/);

    await selectConcept(baseUrl, projectId);
    const confirmed = await fetch(`${plan(baseUrl, projectId)}/revisions/1/confirm`, { method: "POST" });
    assert.equal(confirmed.status, 200, "gauge 警告不能阻断确认");
  });
});

test("saving an edited plan creates a new revision and rejects a stale baseRevision", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const derived = await json(await fetch(plan(baseUrl, projectId), { method: "POST" }));

    const edited = structuredClone(derived.body);
    edited.parts[1].parentPartId = "body";
    edited.parts[1].name = "前肢";

    const saveResponse = await fetch(plan(baseUrl, projectId), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, partPlan: edited })
    });
    const saved = await json(saveResponse);
    assert.equal(saveResponse.status, 201, saved.text);
    assert.equal(saved.body.revision, 2);
    assert.equal(saved.body.parts[1].parentPartId, "body");
    assert.equal(saved.body.parts[1].name, "前肢");

    const stale = await fetch(plan(baseUrl, projectId), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, partPlan: edited })
    });
    const conflict = await json(stale);
    assert.equal(stale.status, 409, conflict.text);
    assert.equal(conflict.body.code, "PART_PLAN_CONFLICT");
    assert.equal(conflict.body.currentRevision, 2);

    const revisions = await json(await fetch(`${plan(baseUrl, projectId)}/revisions`));
    assert.equal(revisions.body.total, 2, "历史修订不被覆盖");
  });
});

test("a parent cycle is rejected with a field error and no revision is written", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const derived = await json(await fetch(plan(baseUrl, projectId), { method: "POST" }));

    const cyclic = structuredClone(derived.body);
    cyclic.parts[0].parentPartId = "arm";
    cyclic.parts[1].parentPartId = "body";

    const response = await fetch(plan(baseUrl, projectId), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, partPlan: cyclic })
    });
    const rejected = await json(response);
    assert.equal(response.status, 422, rejected.text);
    assert.equal(rejected.body.code, "PART_PLAN_INVALID");
    assert.ok(rejected.body.fieldErrors.some((error) => error.code === "PART_PARENT_CYCLE"));

    const revisions = await json(await fetch(`${plan(baseUrl, projectId)}/revisions`));
    assert.equal(revisions.body.total, 1, "非法计划不能写入修订");
  });
});

test("a part may be switched to manual import or to a non-crochet accessory", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const derived = await json(await fetch(plan(baseUrl, projectId), { method: "POST" }));

    const edited = structuredClone(derived.body);
    edited.parts[0].construction = "manual-import";
    edited.parts[1].construction = "accessory";
    edited.parts[1].semanticType = "accessory";

    const saved = await json(await fetch(plan(baseUrl, projectId), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, partPlan: edited })
    }));
    assert.deepEqual(saved.body.parts.map((part) => part.construction), ["manual-import", "accessory"]);
  });
});

test("confirmation requires a selected concept image", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    await fetch(plan(baseUrl, projectId), { method: "POST" });

    const blocked = await fetch(`${plan(baseUrl, projectId)}/revisions/1/confirm`, { method: "POST" });
    const rejected = await json(blocked);
    assert.equal(blocked.status, 409, rejected.text);
    assert.equal(rejected.body.code, "CONCEPT_NOT_SELECTED");

    const conceptId = await selectConcept(baseUrl, projectId);
    const response = await fetch(`${plan(baseUrl, projectId)}/revisions/1/confirm`, { method: "POST" });
    const confirmed = await json(response);
    assert.equal(response.status, 200, confirmed.text);
    assert.equal(confirmed.body.status, "confirmed");
    assert.equal(confirmed.body.revision, 2, "确认发布新修订，不原地改写");
    assert.equal(confirmed.body.conceptAssetId, conceptId, "记录部件树是照着哪张概念图拆的");
    assert.match(confirmed.body.confirmedAt, /^\d{4}-\d{2}-\d{2}T/);

    const original = await json(await fetch(`${plan(baseUrl, projectId)}/revisions/1`));
    assert.equal(original.body.status, "draft", "旧修订保持不变");
  });
});

test("only the latest draft revision can be confirmed", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const derived = await json(await fetch(plan(baseUrl, projectId), { method: "POST" }));
    await fetch(plan(baseUrl, projectId), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, partPlan: derived.body })
    });
    await selectConcept(baseUrl, projectId);

    const stale = await fetch(`${plan(baseUrl, projectId)}/revisions/1/confirm`, { method: "POST" });
    const rejected = await json(stale);
    assert.equal(stale.status, 409, rejected.text);
    assert.equal(rejected.body.code, "PART_PLAN_CONFLICT");
    assert.equal(rejected.body.currentRevision, 2);
  });
});

test("part plans require a confirmed design and refuse archived projects", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "未确认" })
    }));
    const unconfirmed = await fetch(plan(baseUrl, created.body.id), { method: "POST" });
    assert.equal(unconfirmed.status, 409);
    assert.equal((await json(unconfirmed)).body.code, "DESIGN_NOT_CONFIRMED");

    const { projectId } = await makeConfirmedProject(baseUrl);
    await fetch(`${baseUrl}/api/creative-projects/${projectId}/archive`, { method: "POST" });
    const archived = await fetch(plan(baseUrl, projectId), { method: "POST" });
    assert.equal(archived.status, 409);
    assert.equal((await json(archived)).body.code, "INVALID_STATE_TRANSITION");
  });
});

test("part plan routes never leak stacks, paths or environment variables", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const samples = await Promise.all([
      fetch(plan(baseUrl, projectId)),
      fetch(`${plan(baseUrl, projectId)}/revisions/9/confirm`, { method: "POST" }),
      fetch(plan(baseUrl, projectId), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseRevision: null })
      })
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

test("deriving again after the design changes produces a fresh plan revision", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, designRevision } = await makeConfirmedProject(baseUrl);
    const first = await json(await fetch(plan(baseUrl, projectId), { method: "POST" }));
    assert.equal(first.body.designRevision, designRevision);

    const edited = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: designRevision, designSpec: { ...COMPLETE_SPEC, pose: "站姿" } })
    }));
    const reconfirmed = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/design-revisions/${edited.body.revision}/confirm`,
      { method: "POST" }
    ));

    const second = await json(await fetch(plan(baseUrl, projectId), { method: "POST" }));
    assert.equal(second.body.revision, 2);
    assert.equal(second.body.designRevision, reconfirmed.body.revision);

    const original = await json(await fetch(`${plan(baseUrl, projectId)}/revisions/1`));
    assert.equal(original.body.designRevision, designRevision, "旧计划仍记录它源自哪一版设计");
  });
});
