// C-11：项目级状态总览与精确失效传播的端到端验证。
// 重点不是"有没有这个接口"，而是"改一个部件只让该部件及其下游失效"。

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { buildProjectOverview, recommendNextStep } from "../web/creative-workspace.js";
import { buildGlb, sphereMesh } from "../scripts/glb-fixtures.mjs";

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

function twoSphereGlb() {
  return buildGlb({
    objects: [
      { name: "Body", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }) },
      { name: "Head", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }), translation: [0, 0, 0.1] }
    ],
    materials: []
  });
}

async function readyProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "状态总览" })
  }));
  const base = `${baseUrl}/api/creative-projects/${created.body.id}`;

  const draft = await json(await fetch(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  const design = await json(await fetch(
    `${base}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  ));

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
  const confirmedPlan = await json(await fetch(
    `${base}/part-plan/revisions/${plan.body.revision}/confirm`,
    { method: "POST" }
  ));

  const modelForm = new FormData();
  modelForm.append("model", new Blob([twoSphereGlb()]), "fox.glb");
  modelForm.append("sourceUnit", "meter");
  const asset = await json(await fetch(`${base}/model-assets`, { method: "POST", body: modelForm }));
  await fetch(`${base}/model-assets/${asset.body.id}/confirm`, { method: "POST" });

  return {
    base,
    projectId: created.body.id,
    designRevision: design.body.revision,
    planRevision: confirmedPlan.body.revision,
    plan: confirmedPlan.body,
    assetId: asset.body.id
  };
}

const overview = async (base) => (await json(await fetch(`${base}/overview`))).body;

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-overview-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
  }
}

test("总览给出完整的版本链", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, designRevision, planRevision, assetId } = await readyProject(baseUrl);
    const view = await overview(base);

    assert.equal(view.chain.design.confirmedRevision, designRevision);
    assert.ok(view.chain.concept.selectedAssetId, "已选概念图要在链上看得见");
    assert.equal(view.chain.partPlan.revision, planRevision);
    assert.equal(view.chain.partPlan.conceptAssetId, view.chain.concept.selectedAssetId);
    assert.equal(view.chain.models.total, 2);
    assert.equal(view.chain.models.ready, 2);
    assert.deepEqual(
      view.chain.models.items.map((item) => item.assetId),
      [assetId, assetId]
    );
    assert.equal(view.chain.patterns.total, 0, "还没有生成任何图解");
  });
});

test("downstreamState 按逐件状态推导，不再是 Phase A 的粗粒度规则", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const view = await overview(base);

    assert.equal(view.downstreamState.concept, "ready");
    assert.equal(view.downstreamState.partPlan, "ready");
    assert.equal(view.downstreamState.models, "ready", "两个部件都已就绪");
    assert.equal(view.downstreamState.patterns, "not-started");
    assert.equal(view.downstreamState.assembly, "not-started", "装配是 Phase D 的事");
    assert.equal(view.downstreamState.bom, "not-started");
  });
});

test("改一个部件只让该部件的模型过期，另一个部件不受影响", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, plan, planRevision } = await readyProject(baseUrl);

    // 只把头部的目标尺寸改掉，身体一个字段都不动。
    const nextPlan = {
      ...plan,
      parts: plan.parts.map((part) => part.id === "head"
        ? { ...part, targetDimensionsMm: { x: 50, y: 90, z: 50 } }
        : part)
    };
    const saved = await json(await fetch(`${base}/part-plan`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: planRevision, partPlan: nextPlan })
    }));
    const reconfirmed = await json(await fetch(
      `${base}/part-plan/revisions/${saved.body.revision}/confirm`,
      { method: "POST" }
    ));
    assert.equal(reconfirmed.status, 200, reconfirmed.text);

    const view = await overview(base);
    const byPart = Object.fromEntries(view.chain.models.items.map((item) => [item.partId, item]));
    assert.equal(byPart.head.stale, true, "改过的部件模型应当过期");
    assert.ok(byPart.head.reasons[0].length > 0, "必须说清楚为什么");
    assert.equal(byPart.body.stale, false, "没改的部件不该被牵连");

    assert.equal(view.chain.models.stale, 1);
    assert.equal(view.downstreamState.models, "stale");
    assert.equal(view.downstreamState.partPlan, "ready", "新确认的计划本身是最新的");
  });
});

test("编辑已确认设计后整条链依次过期，但一件下游数据都不删", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base, designRevision } = await readyProject(baseUrl);
    const before = await overview(base);

    const edited = await json(await fetch(`${base}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: designRevision,
        designSpec: { ...COMPLETE_SPEC, pose: "站姿" }
      })
    }));
    assert.equal(edited.status, 201, edited.text);

    const view = await overview(base);
    assert.equal(view.downstreamState.concept, "stale");
    assert.equal(view.downstreamState.partPlan, "stale");
    assert.equal(view.downstreamState.models, "stale");
    assert.equal(view.chain.concept.stale, true, "已选概念图过期");
    for (const item of view.chain.models.items) {
      assert.equal(item.stale, true, `${item.partId} 应随上游过期`);
    }

    // 只更新状态，不删除任何下游数据。
    assert.equal(view.chain.models.total, before.chain.models.total);
    assert.equal(view.chain.concept.total, before.chain.concept.total);
    assert.equal(view.chain.partPlan.revision, before.chain.partPlan.revision);
  });
});

test("重新上传并确认一份模型后，旧模型生成的图解显示为过期", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);

    // 先给身体生成一份图解。
    const tasks = await json(await fetch(`${base}/part-tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const bodyTask = tasks.body.items.find((task) => task.partId === "body");
    for (const status of ["awaiting-confirmation", "queued"]) {
      await fetch(`${base}/part-tasks/${bodyTask.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status })
      });
    }
    const assets = await json(await fetch(`${base}/model-assets`));
    const submitted = await json(await fetch(`${base}/part-tasks/${bodyTask.id}/pattern`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        modelAssetId: assets.body.items[0].id,
        objectName: "Body",
        stitchesPer10cm: 20,
        roundsPer10cm: 22
      })
    }));
    assert.equal(submitted.status, 202, submitted.text);

    const before = await overview(base);
    assert.equal(before.chain.patterns.total, 1);
    assert.equal(before.chain.patterns.stale, 0);

    // 再传一份同样含 Body 的模型并确认。
    const form = new FormData();
    form.append("model", new Blob([twoSphereGlb()]), "again.glb");
    form.append("sourceUnit", "meter");
    const newer = await json(await fetch(`${base}/model-assets`, { method: "POST", body: form }));
    await fetch(`${base}/model-assets/${newer.body.id}/confirm`, { method: "POST" });

    const view = await overview(base);
    assert.equal(view.chain.patterns.stale, 1, "图解是照旧模型生成的，应当过期");
    assert.match(view.chain.patterns.items[0].reasons.join(" "), /旧模型|更新/);
    assert.equal(view.downstreamState.patterns, "stale");
  });
});

test("什么都还没做的项目，每个阶段都是未开始而不是已过期", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "空项目" })
    }));
    const view = await overview(`${baseUrl}/api/creative-projects/${created.body.id}`);

    for (const stage of Object.keys(view.downstreamState)) {
      assert.equal(view.downstreamState[stage], "not-started", `${stage} 不该对尚未发生的事做表述`);
    }
    assert.equal(view.chain.partPlan, null);
    assert.equal(view.chain.models.total, 0);
  });
});

// ---- 界面读的必须是这一份，不是项目记录里那份 ----
//
// 这一组是补一个真实的洞。项目记录里持久化的 `downstreamState` 只推导 `concept`
// （`nextDownstreamState` 只算它，其余原样带过），而界面读的正是那一份——
// 于是**部件计划早就确认了、模型也传完了，进度列表还写着「未开始」**。
//
// 上面那些测试证明的是「端点推得对」，这一组证明的是「界面拿的是端点这一份」。
// 两件事分开测，因为出问题的从来是它们之间那条缝。

const projectRecord = async (base) => (await json(await fetch(base))).body;

test("**项目记录里那份 downstreamState 是不完整的**——这正是界面不能读它的原因", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const stored = (await projectRecord(base)).downstreamState;
    const derived = (await overview(base)).downstreamState;

    // 两份对同一件事给出不同答案，而只有后一份是真的。
    assert.equal(derived.partPlan, "ready");
    assert.equal(stored.partPlan, "not-started", "记录里这份没跟上，所以界面不能拿它当真相");
    assert.equal(derived.models, "ready");
    assert.equal(stored.models, "not-started");
  });
});

test("总览面板拿端点那一份来画进度列表，一件做完的事不会显示成未开始", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const view = buildProjectOverview(await projectRecord(base), await overview(base));
    const byKey = Object.fromEntries(view.downstream.map((stage) => [stage.key, stage.state]));

    assert.equal(byKey.partPlan, "ready");
    assert.equal(byKey.models, "ready");
    assert.equal(byKey.patterns, "not-started", "还没生成图解，这一项如实说未开始");
  });
});

test("**「下一步」跟着真实进度一路走到底**，不停在「去规划部件」", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const project = await projectRecord(base);

    // 拿记录里那份：它只知道设计确认了，所以只说得出「去部件工作区」。
    assert.match(
      recommendNextStep(project, project.downstreamState).label,
      /生成并确认部件计划/
    );
    // 拿端点那份：计划确认了、模型也齐了，下一格是生成图解。
    const view = await overview(base);
    assert.match(recommendNextStep(project, view.downstreamState).label, /批量生成图解/);
  });
});

test("什么都没做的项目，「下一步」说的是描述玩偶，不是下游任何一环", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "空项目" })
    }));
    const base = `${baseUrl}/api/creative-projects/${created.body.id}`;
    const view = await overview(base);
    const next = recommendNextStep(await projectRecord(base), view.downstreamState);
    assert.equal(next.workspace, "creative");
    assert.match(next.label, /描述你想钩的玩偶/);
  });
});

test("总览不泄漏堆栈或内部路径", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const text = (await fetch(`${base}/overview`)).text ? await (await fetch(`${base}/overview`)).text() : "";
    assert.doesNotMatch(text, /at [A-Za-z]+ \(/);
    assert.doesNotMatch(text, /[A-Za-z]:\\\\|\/home\/|\/Users\/|node_modules/);

    const missing = await json(await fetch(
      `${baseUrl}/api/creative-projects/00000000-0000-4000-8000-000000000000/overview`
    ));
    assert.equal(missing.status, 404, missing.text);
  });
});
