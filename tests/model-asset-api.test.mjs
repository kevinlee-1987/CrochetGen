import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { boxMesh, buildGlb, holedMesh, renderFixture } from "../scripts/glb-fixtures.mjs";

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

// 部件 id 刻意用 body / head，好让语义提取能命中夹具里的对象名。
const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [
    { id: "orange", label: "主体橙", hex: "#c96832" },
    { id: "cream", label: "腹部米", hex: "#f2e4ce" }
  ],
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
      paletteId: "cream",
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

async function readyProject(baseUrl, { confirmPlan = true } = {}) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "模型标准化" })
  }));
  const projectId = created.body.id;
  const base = projectUrl(baseUrl, projectId);

  const draft = await json(await fetch(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  await fetch(`${base}/design-revisions/${draft.body.revision}/confirm`, { method: "POST" });

  const form = new FormData();
  form.append("image", new Blob([PNG]), "concept.png");
  form.append("role", "primary");
  const asset = await json(await fetch(`${base}/concept-assets`, { method: "POST", body: form }));
  await fetch(`${base}/concept-assets/${asset.body.id}/selection`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "selected" })
  });

  const plan = await json(await fetch(`${base}/part-plan`, { method: "POST" }));
  let planRevision = plan.body.revision;
  if (confirmPlan) {
    const confirmed = await json(await fetch(
      `${base}/part-plan/revisions/${plan.body.revision}/confirm`,
      { method: "POST" }
    ));
    planRevision = confirmed.body.revision;
  }
  return { projectId, base, planRevision };
}

function uploadForm(bytes, { fileName = "fox.glb", sourceUnit = "meter", upAxis } = {}) {
  const form = new FormData();
  form.append("model", new Blob([bytes]), fileName);
  if (sourceUnit !== null) form.append("sourceUnit", sourceUnit);
  if (upAxis) form.append("upAxis", upAxis);
  return form;
}

function upload(base, bytes, options) {
  return fetch(`${base}/model-assets`, { method: "POST", body: uploadForm(bytes, options) });
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-model-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
  }
}

test("上传时就跑门禁，不留一个待判定的中间态", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("two-objects")));
    for (const part of created.body.parts) {
      assert.equal(part.gate.outcome, "generatable");
      assert.deepEqual(part.gate.reasons, []);
      assert.equal(part.gate.preflightVersion, "1.1.0", "必须记下门禁版本，结论才能复现");
    }
  });
});

test("门禁不通过的部件，即使人工确认过也永远不可试钩", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    // 名字能映射到 body，但网格缺一个面。
    const leaky = buildGlb({ objects: [{ name: "Body", ...holedMesh() }], materials: [] });
    const created = await json(await upload(base, leaky));
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.parts[0].gate.outcome, "repair-and-recheck");
    assert.ok(created.body.parts[0].gate.reasons[0].length > 0);

    const confirmed = await json(await fetch(`${base}/model-assets/${created.body.id}/confirm`, {
      method: "POST"
    }));
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(
      confirmed.body.readyForPattern,
      false,
      "不通过门禁的模型 100% 不得产出可试钩图解"
    );
  });
});

test("一个对象里有多个连通体时判重新拆件", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const twoShells = buildGlb({
      objects: [{
        name: "Body",
        positions: [
          ...boxMesh({ center: [-2, 0, 0] }).positions,
          ...boxMesh({ center: [2, 0, 0] }).positions
        ],
        indices: [
          ...boxMesh().indices,
          ...boxMesh().indices.map((index) => index + 8)
        ]
      }],
      materials: []
    });
    const created = await json(await upload(base, twoShells));
    assert.equal(created.body.parts[0].gate.outcome, "resplit");
    assert.match(created.body.parts[0].gate.reasons[0], /连通体/);
  });
});

test("上传一个多对象 GLB，拿回按对象拆好的部件清单", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const response = await upload(base, renderFixture("two-objects"));
    const created = await json(response);
    assert.equal(response.status, 201, created.text);

    assert.equal(created.body.source, "user-upload");
    assert.equal(created.body.originalFormat, "glb");
    assert.equal(created.body.originalName, "fox.glb");
    assert.equal(created.body.confirmedAt, null, "上传完还没有人工确认");
    assert.equal(created.body.manifest.sourceUnit, "meter");
    assert.equal(created.body.manifest.unitScaleToMm, 1000);
    assert.deepEqual(created.body.parts.map((part) => part.objectName), ["Body", "Head"]);
    assert.deepEqual(created.body.parts.map((part) => part.partId), ["body", "head"]);
    assert.deepEqual(created.body.manifest.unmapped, { objects: [], materials: [] });
  });
});

test("必须显式指定源单位，不指定就不给标准化", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);

    const missing = await json(await upload(base, renderFixture("single-box"), { sourceUnit: null }));
    assert.equal(missing.status, 422, missing.text);
    assert.equal(missing.body.code, "INVALID_PROJECT_INPUT");
    assert.ok(missing.body.fieldErrors.some((error) => error.path === "sourceUnit"));

    const unknown = await json(await upload(base, renderFixture("single-box"), { sourceUnit: "unknown" }));
    assert.equal(unknown.status, 422, unknown.text);
    assert.ok(
      unknown.body.fieldErrors.some((error) => error.path === "sourceUnit"),
      "单位猜错会让整套尺寸失真，不能用默认值糊弄过去"
    );
  });
});

test("模型必须挂在已确认的部件计划上", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl, { confirmPlan: false });
    const rejected = await json(await upload(base, renderFixture("single-box")));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "PART_PLAN_NOT_CONFIRMED");
  });
});

test("格式按内容判断，文件名说了不算", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const lying = await json(await upload(base, renderFixture("embedded-buffer"), { fileName: "fox.glb" }));
    assert.equal(lying.status, 201, lying.text);
    assert.equal(lying.body.originalFormat, "gltf", "内容是 glTF 文本，就按 glTF 记");
  });
});

test("不是模型的文件被拒绝", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const rejected = await json(await upload(base, Buffer.from("this is not a model", "utf8")));
    assert.equal(rejected.status, 415, rejected.text);
    assert.equal(rejected.body.code, "UNSUPPORTED_MODEL_FORMAT");
  });
});

test("解析失败时给出具体原因，不泄漏堆栈或内部路径", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const broken = Buffer.from(renderFixture("single-box"));
    broken.writeUInt32LE(1, 4); // 把版本改成 glTF 1.0

    const rejected = await json(await upload(base, broken));
    assert.equal(rejected.status, 422, rejected.text);
    assert.equal(rejected.body.code, "GLTF_UNSUPPORTED_VERSION");
    assert.doesNotMatch(rejected.text, /at [A-Za-z]+ \(/);
    assert.doesNotMatch(rejected.text, /[A-Za-z]:\\\\|\/home\/|\/Users\/|node_modules/);
  });
});

test("认不出的对象进入未映射，并说明为什么", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("unnamed")));
    assert.equal(created.status, 201, created.text);

    assert.deepEqual(created.body.parts.map((part) => part.partId), [null]);
    assert.deepEqual(created.body.manifest.unmapped.objects, ["Cube.001"]);
    const diagnostic = created.body.diagnostics.find((entry) => entry.name === "Cube.001");
    assert.equal(diagnostic.reason, "NO_MATCH");
    assert.ok(diagnostic.message.length > 0, "界面要能直接显示这句话");
  });
});

test("标准化前后对照可以单独取，重启后依然算得出来", async () => {
  await withServer(async ({ baseUrl, dataDir }) => {
    const { projectId, base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("two-objects")));

    const comparison = await json(await fetch(`${base}/model-assets/${created.body.id}/comparison`));
    assert.equal(comparison.status, 200, comparison.text);
    assert.equal(comparison.body.sourceUnit, "meter");
    assert.equal(comparison.body.axisConverted, false);
    assert.equal(comparison.body.objects.length, 2);
    for (const object of comparison.body.objects) {
      assert.equal(object.sourceTriangleCount, 12);
      assert.equal(object.normalizedTriangleCount, 12);
      assert.equal(object.droppedDegenerateTriangles, 0);
      assert.ok(object.boundingBoxMm.x > 0);
    }

    // 对照是从原文件重新算出来的，所以换个服务实例照样能给出同样的结果。
    const server = createCrochetGenServer({ dataDir });
    const restarted = await listen(server);
    try {
      const again = await json(await fetch(
        `${projectUrl(restarted, projectId)}/model-assets/${created.body.id}/comparison`
      ));
      assert.deepEqual(again.body, comparison.body);
    } finally {
      await close(server);
    }
  });
});

test("轴转换会在对照里说清楚", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("single-box"), { upAxis: "z" }));
    const comparison = await json(await fetch(`${base}/model-assets/${created.body.id}/comparison`));
    assert.equal(comparison.body.axisConverted, true);
    assert.equal(comparison.body.sourceUpAxis, "z");
    assert.equal(comparison.body.upAxis, "y");
  });
});

test("原文件和每个部件的标准化产物都能下载回来", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const bytes = renderFixture("two-objects");
    const created = await json(await upload(base, bytes));

    const original = await fetch(`${base}/model-assets/${created.body.id}/original`);
    assert.equal(original.status, 200);
    assert.equal(original.headers.get("content-type"), "model/gltf-binary", "二进制不该被挂上文本 charset");
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);

    const part = await fetch(
      `${base}/model-assets/${created.body.id}/part?object=${encodeURIComponent("Head")}`
    );
    assert.equal(part.status, 200);
    assert.equal(part.headers.get("content-type"), "model/stl");
    const stl = Buffer.from(await part.arrayBuffer());
    assert.match(stl.toString("utf8"), /^solid Head/);
  });
});

test("请求不存在的部件产物返回 404 而不是空文件", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("single-box")));
    const missing = await json(await fetch(`${base}/model-assets/${created.body.id}/part?object=Nope`));
    assert.equal(missing.status, 404, missing.text);
  });
});

test("用户可以手工把未映射的对象指定到某个部件", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("unnamed")));

    const response = await fetch(`${base}/model-assets/${created.body.id}/assignments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ objectName: "Cube.001", partId: "head" })
    });
    const assigned = await json(response);
    assert.equal(response.status, 200, assigned.text);
    assert.equal(assigned.body.revision, 2, "改映射写成新修订");
    assert.equal(assigned.body.parts[0].partId, "head");
    assert.deepEqual(assigned.body.manifest.unmapped.objects, []);
    assert.equal(
      assigned.body.parts[0].normalizedSha256,
      created.body.parts[0].normalizedSha256,
      "改映射不碰二进制"
    );
  });
});

test("手工指定不存在的部件被拒绝", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("unnamed")));
    const rejected = await json(await fetch(`${base}/model-assets/${created.body.id}/assignments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ objectName: "Cube.001", partId: "tail" })
    }));
    assert.equal(rejected.status, 422, rejected.text);
  });
});

test("人工确认后资产才算可用，且写成新修订", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("two-objects")));
    assert.equal(created.body.readyForPattern, false, "没确认之前不能进入图解");

    const response = await fetch(`${base}/model-assets/${created.body.id}/confirm`, { method: "POST" });
    const confirmed = await json(response);
    assert.equal(response.status, 200, confirmed.text);
    assert.equal(confirmed.body.revision, 2);
    assert.ok(confirmed.body.confirmedAt);
    // 三个前置条件齐了：单位已定、门禁通过、人工确认。
    assert.equal(confirmed.body.readyForPattern, true);

    const repeat = await json(await fetch(`${base}/model-assets/${created.body.id}/confirm`, { method: "POST" }));
    assert.equal(repeat.status, 409, "已确认的资产不能再确认一次");
  });
});

test("还有未映射对象时不能确认", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("unnamed")));
    const rejected = await json(await fetch(`${base}/model-assets/${created.body.id}/confirm`, { method: "POST" }));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "MODEL_HAS_UNMAPPED_OBJECTS");
  });
});

test("列出与读取单个模型资产", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const created = await json(await upload(base, renderFixture("two-objects")));

    const listed = await json(await fetch(`${base}/model-assets`));
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.body.total, 1);
    assert.equal(listed.body.items[0].id, created.body.id);
    assert.equal(listed.body.items[0].readyForPattern, false);

    const single = await json(await fetch(`${base}/model-assets/${created.body.id}`));
    assert.equal(single.status, 200, single.text);
    assert.equal(single.body.id, created.body.id);
  });
});

test("归档项目不能再上传模型", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    await fetch(`${base}/archive`, { method: "POST" });
    const rejected = await json(await upload(base, renderFixture("single-box")));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "INVALID_STATE_TRANSITION");
  });
});

test("重启后模型资产与产物完整恢复", async () => {
  await withServer(async ({ baseUrl, dataDir }) => {
    const { projectId, base } = await readyProject(baseUrl);
    const bytes = renderFixture("two-objects");
    const created = await json(await upload(base, bytes));
    await fetch(`${base}/model-assets/${created.body.id}/confirm`, { method: "POST" });

    const server = createCrochetGenServer({ dataDir });
    const restarted = await listen(server);
    try {
      const projectBase = projectUrl(restarted, projectId);
      const recovered = await json(await fetch(`${projectBase}/model-assets/${created.body.id}`));
      assert.equal(recovered.body.revision, 2);
      assert.ok(recovered.body.confirmedAt, "人工确认的记录跟着恢复");

      const original = await fetch(`${projectBase}/model-assets/${created.body.id}/original`);
      assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes, "原文件逐字节恢复");
    } finally {
      await close(server);
    }
  });
});

test("Phase B 的概念图与部件任务接口不受影响", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    await upload(base, renderFixture("two-objects"));

    assert.equal((await fetch(`${base}/concept-assets`)).status, 200);
    assert.equal((await fetch(`${base}/part-plan`)).status, 200);
    assert.equal((await fetch(`${base}/part-tasks`)).status, 200);
  });
});
