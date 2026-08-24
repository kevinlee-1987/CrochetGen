// C-12：Phase C 退出门槛的可执行版本。
// 逐条对应 docs/phase-c-development-plan.md 第 9 节，凡是能自动判定的都在这里判定。
// Lighthouse accessibility 和浏览器控制台两条需要真实浏览器，记在 docs/phase-c-acceptance.md 里。

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { parseGltf } from "../src/gltf-import.mjs";
import { normalizeModel } from "../src/model-normalizer.mjs";
import { gatePart } from "../src/model-gate.mjs";
import { GATE_OUTCOMES } from "../src/model-asset.mjs";
import { FIXTURES, buildGlb, holedMesh, renderFixture, sphereMesh } from "../scripts/glb-fixtures.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

const SPHERE = { radius: [0.03, 0.03, 0.03] };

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
      { name: "Body", ...sphereMesh(SPHERE), materialIndex: 0 },
      { name: "Head", ...sphereMesh(SPHERE), materialIndex: 0, translation: [0, 0, 0.1] }
    ],
    materials: [{ name: "Orange", baseColorFactor: [0.788, 0.408, 0.196, 1] }]
  });
}

async function readyProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Phase C 验收" })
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
  return { base, projectId: created.body.id };
}

function upload(base, bytes, { fileName = "m.glb", sourceUnit = "meter" } = {}) {
  const form = new FormData();
  form.append("model", new Blob([bytes]), fileName);
  form.append("sourceUnit", sourceUnit);
  return fetch(`${base}/model-assets`, { method: "POST", body: form });
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-phase-c-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
}

// 固定 GLB 测试集：每个夹具都必须落到一个明确的结论，没有一例可以静默通过。
// 五档必须都被真的覆盖到，否则「所有模型都被正确分类」是句空话。
const EXPECTED_GATE = {
  "single-box": "generatable",
  "sphere-body": "generatable",
  "two-objects": "generatable",
  "nested-transform": "generatable",
  unnamed: "generatable",
  "embedded-buffer": "generatable",
  "two-shells": "resplit",
  "holed-box": "repair-and-recheck",
  "wrong-proportions": "regenerate",
  torus: "unsupported"
};

test("固定 GLB 测试集里每个模型都被正确接受、分类或拒绝", () => {
  // 比例检查按一个接近立方的部件计划来判，所以长方体和小盒子会落到 regenerate。
  const reference = planPart("body", "身体");
  for (const name of Object.keys(FIXTURES)) {
    const parsed = parseGltf(renderFixture(name), { fileName: `${name}.${FIXTURES[name].extension}` });
    const normalized = normalizeModel(parsed, { sourceUnit: "meter" });
    for (const part of normalized.parts) {
      const gate = gatePart({ stl: part.stl, part, planPart: reference });
      assert.ok(GATE_OUTCOMES.includes(gate.outcome), `${name} 给出了五档之外的结论`);
      if (gate.outcome !== "generatable") {
        assert.ok(gate.reasons.length > 0, `${name} 没通过却没说为什么`);
      }
      assert.equal(gate.outcome, EXPECTED_GATE[name], `${name} 的结论与预期不符`);
    }
  }
  // 测试集必须覆盖全部五档，否则这条断言证明不了分类是完整的。
  assert.deepEqual(
    [...new Set(Object.values(EXPECTED_GATE))].sort(),
    [...GATE_OUTCOMES].sort(),
    "固定测试集必须覆盖五档分类的每一档"
  );
  assert.deepEqual(
    Object.keys(EXPECTED_GATE).sort(),
    Object.keys(FIXTURES).sort(),
    "每个夹具都要有明确预期，新增夹具不能悄悄漏判"
  );
});

test("不通过门禁的模型 100% 不发布可试钩图解", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const leaky = buildGlb({ objects: [{ name: "Body", ...holedMesh() }], materials: [] });
    const created = await json(await upload(base, leaky, { fileName: "leaky.glb" }));
    assert.equal(created.body.parts[0].gate.outcome, "repair-and-recheck");

    await fetch(`${base}/model-assets/${created.body.id}/confirm`, { method: "POST" });
    const confirmed = await json(await fetch(`${base}/model-assets/${created.body.id}`));
    assert.equal(confirmed.body.readyForPattern, false, "确认动作不能把未通过的模型抬成可试钩");

    const tasks = await json(await fetch(`${base}/part-tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    }));
    const task = tasks.body.items.find((entry) => entry.partId === "body");
    for (const status of ["awaiting-confirmation", "queued"]) {
      await fetch(`${base}/part-tasks/${task.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status })
      });
    }
    const rejected = await json(await fetch(`${base}/part-tasks/${task.id}/pattern`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        modelAssetId: created.body.id,
        objectName: "Body",
        stitchesPer10cm: 20,
        roundsPer10cm: 22
      })
    }));
    assert.equal(rejected.status, 409, rejected.text);

    const jobs = await json(await fetch(`${baseUrl}/api/jobs`));
    assert.equal(jobs.body.items.length, 0, "一个生成任务都不该被排出去");
  });
});

test("改一个部件只让该部件及其下游失效，其他部件保持有效", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, twoSphereGlb()));
    await fetch(`${base}/model-assets/${created.body.id}/confirm`, { method: "POST" });

    const plan = await json(await fetch(`${base}/part-plan`));
    const next = {
      ...plan.body,
      parts: plan.body.parts.map((part) => part.id === "head"
        ? { ...part, targetDimensionsMm: { x: 50, y: 95, z: 50 } }
        : part)
    };
    const saved = await json(await fetch(`${base}/part-plan`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: plan.body.revision, partPlan: next })
    }));
    await fetch(`${base}/part-plan/revisions/${saved.body.revision}/confirm`, { method: "POST" });

    const overview = await json(await fetch(`${base}/overview`));
    const byPart = Object.fromEntries(
      overview.body.chain.models.items.map((item) => [item.partId, item])
    );
    assert.equal(byPart.head.stale, true);
    assert.equal(byPart.body.stale, false, "没改的部件不该被牵连");
  });
});

test("上游改动只更新状态，不删除任何下游数据", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, twoSphereGlb()));
    await fetch(`${base}/model-assets/${created.body.id}/confirm`, { method: "POST" });
    const before = await json(await fetch(`${base}/overview`));

    const design = await json(await fetch(`${base}/design-revisions`));
    const confirmedRevision = design.body.items.find((item) => item.status === "confirmed").revision;
    await fetch(`${base}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: confirmedRevision,
        designSpec: { ...COMPLETE_SPEC, pose: "站姿" }
      })
    });

    const after = await json(await fetch(`${base}/overview`));
    assert.equal(after.body.downstreamState.models, "stale");
    assert.equal(after.body.chain.models.total, before.body.chain.models.total);

    // 产物本身仍然逐字节可读。
    const stl = await fetch(`${base}/model-assets/${created.body.id}/part?object=Body`);
    assert.equal(stl.status, 200, "过期不等于删除");
  });
});

test("整个 Phase C 流程不写入任何凭证或外部服务地址", async () => {
  await withServer(async ({ baseUrl, dataDir }) => {
    const { base } = await readyProject(baseUrl);
    await upload(base, twoSphereGlb());

    const files = [];
    const walk = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".json")) files.push(full);
      }
    };
    await walk(dataDir);
    assert.ok(files.length > 0, "应该确实写了东西，否则这条断言没有意义");

    for (const file of files) {
      const content = await readFile(file, "utf8");
      assert.doesNotMatch(content, /https?:\/\/(?!127\.0\.0\.1|localhost)/, `${file} 不能记录外部地址`);
      assert.doesNotMatch(content, /sk-[A-Za-z0-9]{8,}|api[_-]?key/i, `${file} 不能记录凭证`);
      assert.doesNotMatch(content, /Bearer\s+[A-Za-z0-9._-]{8,}/, `${file} 不能记录令牌`);
    }
  });
});

test("package.json 仍然是零 runtime 依赖", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8")
  );
  // ADR-004 的核心取舍：不引 Blender，也不引任何 npm 包。
  assert.equal(manifest.dependencies, undefined, "Phase C 不允许引入 runtime 依赖");
  assert.equal(manifest.devDependencies, undefined);
});

test("Phase 0、A、B 的入口在 Phase C 之后依然可用", async () => {
  await withServer(async ({ baseUrl }) => {
    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    for (const anchor of ["part-generation", "result-panel", "multi-part-projects", "job-history"]) {
      assert.ok(html.includes(anchor), `原有入口 #${anchor} 不能消失`);
    }
    // Phase C 新增的两个区块也必须在。
    assert.ok(html.includes("model-assets"));
    assert.ok(html.includes("pattern-batch"));

    const { base } = await readyProject(baseUrl);
    for (const route of ["/concept-assets", "/part-plan", "/part-tasks", "/model-assets", "/overview"]) {
      assert.equal((await fetch(`${base}${route}`)).status, 200, `${route} 应当可读`);
    }
    assert.equal((await fetch(`${baseUrl}/api/jobs`)).status, 200);
  });
});

test("OBJ 与 STL 明确回退到既有导入流程，不从模型资产这条路进", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const stl = Buffer.from("solid x\nendsolid x\n", "utf8");
    const rejected = await json(await upload(base, stl, { fileName: "x.stl" }));
    assert.equal(rejected.status, 415, rejected.text);
    assert.match(rejected.body.message, /导入已有模型/);
  });
});
