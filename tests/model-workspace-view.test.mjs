// C-10：模型与图解工作区的视图构建器。
// 和 B-06/B-10 一样，判断逻辑全部放在纯函数里，DOM 渲染只负责把结果摆出来。

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildModelAssetView,
  buildNormalizationComparisonView,
  buildPatternBatchView,
  describeGateOutcome
} from "../web/creative-workspace.js";

function modelPart(overrides = {}) {
  return {
    objectName: "Body",
    partId: "body",
    normalizedSha256: "b".repeat(64),
    triangleCount: 720,
    boundingBoxMm: { x: 60, y: 60, z: 60 },
    worldTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    gate: { outcome: "generatable", reasons: [], preflightVersion: "1.1.0" },
    ...overrides
  };
}

function modelAsset(overrides = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    originalName: "fox.glb",
    originalFormat: "glb",
    byteLength: 13720,
    revision: 1,
    confirmedAt: null,
    readyForPattern: false,
    manifest: {
      sourceUnit: "meter",
      unitScaleToMm: 1000,
      upAxis: "y",
      objects: [],
      materials: [{ name: "Orange", baseColorHex: "#c96832", mappedPaletteId: "orange" }],
      unmapped: { objects: [], materials: [] }
    },
    parts: [modelPart()],
    createdAt: "2026-08-24T10:00:00.000Z",
    ...overrides
  };
}

const GATE_OUTCOMES = ["generatable", "repair-and-recheck", "resplit", "regenerate", "unsupported"];

test("门禁五档各有自己的文字标签，符号只是辅助", () => {
  const labels = GATE_OUTCOMES.map((outcome) => describeGateOutcome(outcome).label);
  assert.equal(new Set(labels).size, GATE_OUTCOMES.length, "五档的文字标签必须各不相同");
  for (const outcome of GATE_OUTCOMES) {
    const described = describeGateOutcome(outcome);
    assert.ok(described.label.length > 0);
    assert.ok(described.mark.length > 0);
    assert.ok(["ready", "warn", "muted", "neutral"].includes(described.tone));
  }
  assert.equal(describeGateOutcome("nonsense").label, "未知结论", "认不出的结论不能显示成空白");
});

test("模型工作区区分未确认部件计划、加载中、失败和空状态", () => {
  assert.equal(buildModelAssetView({ status: "ready", items: [], planConfirmed: false }).kind, "needs-plan");
  assert.equal(buildModelAssetView({ status: "loading", planConfirmed: true }).kind, "loading");

  const failed = buildModelAssetView({ status: "failed", error: "HTTP 500", planConfirmed: true });
  assert.equal(failed.kind, "failed");
  assert.equal(failed.retryable, true);

  const empty = buildModelAssetView({ status: "ready", items: [], planConfirmed: true });
  assert.equal(empty.kind, "empty");
  assert.match(empty.message, /上传/);
});

test("模型列表逐件展示门禁结论和它的原因", () => {
  const view = buildModelAssetView({
    status: "ready",
    planConfirmed: true,
    items: [modelAsset({
      parts: [
        modelPart(),
        modelPart({
          objectName: "Head",
          partId: "head",
          gate: {
            outcome: "resplit",
            reasons: ["这个对象里有 2 个互不相连的连通体。"],
            preflightVersion: "1.1.0"
          }
        })
      ]
    })]
  });

  assert.equal(view.kind, "ready");
  const [asset] = view.assets;
  assert.equal(asset.parts.length, 2);
  assert.equal(asset.parts[0].gate.label, describeGateOutcome("generatable").label);
  assert.equal(asset.parts[1].gate.label, describeGateOutcome("resplit").label);
  assert.match(asset.parts[1].reason, /连通体/, "不通过的原因必须直接显示出来");
  assert.equal(asset.parts[0].reason, null);
  assert.equal(asset.blockedCount, 1);
});

test("未映射的对象单独列出来并说明要用户指定", () => {
  const view = buildModelAssetView({
    status: "ready",
    planConfirmed: true,
    items: [modelAsset({
      parts: [modelPart({ objectName: "Cube.001", partId: null })],
      manifest: {
        ...modelAsset().manifest,
        unmapped: { objects: ["Cube.001"], materials: ["Material.003"] }
      }
    })]
  });
  const [asset] = view.assets;
  assert.deepEqual(asset.unmappedObjects, ["Cube.001"]);
  assert.deepEqual(asset.unmappedMaterials, ["Material.003"]);
  assert.match(asset.unmappedNotice, /指定/);
  assert.equal(asset.canConfirm, false, "还有未映射对象时不该让用户点确认");
});

test("全部映射好且未确认时才允许确认", () => {
  const pending = buildModelAssetView({ status: "ready", planConfirmed: true, items: [modelAsset()] });
  assert.equal(pending.assets[0].canConfirm, true);

  const confirmed = buildModelAssetView({
    status: "ready",
    planConfirmed: true,
    items: [modelAsset({ confirmedAt: "2026-08-24T11:00:00.000Z", readyForPattern: true })]
  });
  assert.equal(confirmed.assets[0].canConfirm, false, "确认过的不能再确认一次");
  assert.equal(confirmed.assets[0].readyLabel, "可进入图解");
});

test("确认过但门禁没通过的模型不显示为可进入图解", () => {
  const view = buildModelAssetView({
    status: "ready",
    planConfirmed: true,
    items: [modelAsset({
      confirmedAt: "2026-08-24T11:00:00.000Z",
      readyForPattern: false,
      parts: [modelPart({
        gate: { outcome: "repair-and-recheck", reasons: ["网格没有闭合。"], preflightVersion: "1.1.0" }
      })]
    })]
  });
  assert.notEqual(view.assets[0].readyLabel, "可进入图解");
  assert.match(view.assets[0].readyLabel, /不可|待/);
});

test("标准化前后对照把真正改变了的东西摆出来", () => {
  const view = buildNormalizationComparisonView({
    sourceUnit: "meter",
    unitScaleToMm: 1000,
    sourceUpAxis: "z",
    upAxis: "y",
    axisConverted: true,
    objects: [{
      objectName: "Body",
      sourceTriangleCount: 722,
      normalizedTriangleCount: 720,
      droppedDegenerateTriangles: 2,
      shellCount: 1,
      boundingBoxMm: { x: 60, y: 60, z: 60 }
    }]
  });

  assert.match(view.unitLabel, /米/);
  assert.equal(view.axisConverted, true);
  assert.match(view.axisNotice, /Z|z/);
  assert.equal(view.rows[0].droppedDegenerateTriangles, 2);
  assert.match(view.rows[0].changeNotice, /2/, "丢掉的三角形必须让用户看见");
  assert.equal(view.totalDropped, 2);
});

test("没有任何改动时对照如实说没有改动", () => {
  const view = buildNormalizationComparisonView({
    sourceUnit: "millimeter",
    unitScaleToMm: 1,
    sourceUpAxis: "y",
    upAxis: "y",
    axisConverted: false,
    objects: [{
      objectName: "Body",
      sourceTriangleCount: 720,
      normalizedTriangleCount: 720,
      droppedDegenerateTriangles: 0,
      shellCount: 1,
      boundingBoxMm: { x: 60, y: 60, z: 60 }
    }]
  });
  assert.equal(view.totalDropped, 0);
  assert.equal(view.axisNotice, null);
  assert.equal(view.rows[0].changeNotice, null);
});

test("多连通体在对照里就要提示，不等到门禁才说", () => {
  const view = buildNormalizationComparisonView({
    sourceUnit: "meter",
    unitScaleToMm: 1000,
    sourceUpAxis: "y",
    upAxis: "y",
    axisConverted: false,
    objects: [{
      objectName: "Blob",
      sourceTriangleCount: 24,
      normalizedTriangleCount: 24,
      droppedDegenerateTriangles: 0,
      shellCount: 2,
      boundingBoxMm: { x: 60, y: 20, z: 20 }
    }]
  });
  assert.match(view.rows[0].shellNotice, /2/);
});

test("批量图解结果逐件展示，被跳过的必须带原因", () => {
  const view = buildPatternBatchView({
    submitted: 1,
    replayed: 0,
    skipped: 1,
    items: [
      { taskId: "t1", partId: "body", outcome: "submitted", patternJobId: "j1", reason: null },
      { taskId: "t2", partId: "head", outcome: "skipped", patternJobId: null, reason: "网格没有闭合。" }
    ]
  }, { partNames: { body: "身体", head: "头部" } });

  assert.equal(view.rows.length, 2);
  assert.equal(view.rows[0].partName, "身体");
  assert.equal(view.rows[0].outcomeLabel, "已提交");
  assert.equal(view.rows[1].partName, "头部");
  assert.match(view.rows[1].reason, /闭合/);
  assert.match(view.summary, /1/);
});

test("批量结果里认不出的部件回退到 id，不显示空白", () => {
  const view = buildPatternBatchView({
    submitted: 0,
    replayed: 0,
    skipped: 1,
    items: [{ taskId: "t1", partId: "tail", outcome: "skipped", patternJobId: null, reason: "没有模型。" }]
  }, { partNames: {} });
  assert.equal(view.rows[0].partName, "tail");
});

test("整批都被跳过时给出一句总结，而不是一个空表", () => {
  const view = buildPatternBatchView({
    submitted: 0,
    replayed: 0,
    skipped: 2,
    items: [
      { taskId: "t1", partId: "body", outcome: "skipped", patternJobId: null, reason: "没有模型。" },
      { taskId: "t2", partId: "head", outcome: "skipped", patternJobId: null, reason: "没有模型。" }
    ]
  }, { partNames: {} });
  assert.equal(view.allSkipped, true);
  assert.match(view.summary, /2/);
});
