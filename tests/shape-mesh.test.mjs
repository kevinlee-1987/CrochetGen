// F-02：轮廓 → 水密网格。
//
// 这个测试文件只有一条真正重要的断言：**任何合法轮廓产出的网格，
// 走完真实管线之后，门禁必判 generatable。**
//
// 「走完真实管线」是关键——不是自己写一个简化的检查，而是
// parseGltf → normalizeModel → gatePart，和用户上传一个 GLB 走的是同一条路。
// 只有这样，「水密性是构造保证的」才不是一句自我声明。

import assert from "node:assert/strict";
import test from "node:test";

import { gatePart } from "../src/model-gate.mjs";
import { parseGltf } from "../src/gltf-import.mjs";
import { normalizeModel } from "../src/model-normalizer.mjs";
import { buildShapeGlb, buildShapeMesh } from "../src/shape-mesh.mjs";
import { validatePartShapeRevision } from "../src/part-shape.mjs";

const shape = (overrides = {}) => ({
  partId: "body",
  mainAxis: "z",
  lengthMm: 92,
  crossSection: { x: 1, y: 1 },
  profile: [
    { t: 0, radiusMm: 0 },
    { t: 0.25, radiusMm: 32.5 },
    { t: 0.5, radiusMm: 46 },
    { t: 0.75, radiusMm: 32.5 },
    { t: 1, radiusMm: 0 }
  ],
  caps: { start: "closed", end: "closed" },
  source: "user-entered",
  ...overrides
});

/** 走真实管线：解析 → 标准化 → 门禁。和用户上传一个 GLB 完全同一条路。 */
function gateGeneratedShape(shapeInput, { targetLongestMm = 50 } = {}) {
  const glb = buildShapeGlb([shapeInput]);
  const parsed = parseGltf(glb, { fileName: "generated.glb" });
  const normalized = normalizeModel(parsed, { sourceUnit: "meter" });
  const part = normalized.parts.find((entry) => entry.objectName === shapeInput.partId);
  assert.ok(part, "标准化之后必须找得到这个部件");
  return {
    part,
    gate: gatePart({
      stl: part.stl,
      part,
      planPart: { id: shapeInput.partId, targetDimensionsMm: null }
    }),
    targetLongestMm
  };
}

// ---- 唯一真正重要的那条 ----

test("**合法轮廓产出的网格，门禁必判 generatable**", () => {
  const { gate } = gateGeneratedShape(shape());
  assert.equal(gate.outcome, "generatable", JSON.stringify(gate.reasons));
  assert.deepEqual(gate.reasons, []);
});

test("各种形状都过：球、锥、水滴、束腰、扁体、开口筒", () => {
  const shapes = {
    球: shape(),
    锥: shape({
      profile: [{ t: 0, radiusMm: 46 }, { t: 1, radiusMm: 0 }],
      caps: { start: "open", end: "closed" }
    }),
    水滴: shape({
      profile: [
        { t: 0, radiusMm: 0 },
        { t: 0.7, radiusMm: 46 },
        { t: 0.9, radiusMm: 30 },
        { t: 1, radiusMm: 0 }
      ]
    }),
    束腰: shape({
      profile: [
        { t: 0, radiusMm: 0 },
        { t: 0.25, radiusMm: 46 },
        { t: 0.5, radiusMm: 28 },
        { t: 0.75, radiusMm: 46 },
        { t: 1, radiusMm: 0 }
      ]
    }),
    扁体: shape({ crossSection: { x: 1, y: 0.55 } }),
    开口筒: shape({
      profile: [{ t: 0, radiusMm: 30 }, { t: 1, radiusMm: 20 }],
      caps: { start: "open", end: "open" }
    })
  };

  for (const [name, entry] of Object.entries(shapes)) {
    const { gate } = gateGeneratedShape(entry);
    assert.equal(gate.outcome, "generatable", `${name}：${JSON.stringify(gate.reasons)}`);
  }
});

test("生成的网格是单连通体——不会被判 resplit", () => {
  const { part } = gateGeneratedShape(shape());
  assert.equal(part.shellCount, 1);
});

test("换主轴不改变结论——横截面按轴名写，摆回去不会错位", () => {
  for (const mainAxis of ["x", "y", "z"]) {
    const [first, second] = mainAxis === "x" ? ["y", "z"]
      : mainAxis === "y" ? ["z", "x"] : ["x", "y"];
    const { gate } = gateGeneratedShape(shape({
      mainAxis,
      crossSection: { [first]: 1, [second]: 0.8 }
    }));
    assert.equal(gate.outcome, "generatable", `${mainAxis}：${JSON.stringify(gate.reasons)}`);
  }
});

// ---- 尺寸对得上 ----

test("生成出来的包围盒和轮廓说的一致", () => {
  const { part } = gateGeneratedShape(shape({ lengthMm: 92, crossSection: { x: 1, y: 0.5 } }));
  const box = part.boundingBoxMm;
  // 主轴长度就是 lengthMm；截面是 2 × 最大半径 × 比例。
  assert.ok(Math.abs(box.z - 92) < 0.5, `主轴 ${box.z}`);
  assert.ok(Math.abs(box.x - 92) < 1.5, `x ${box.x}`);
  assert.ok(Math.abs(box.y - 46) < 1, `y ${box.y}`);
});

test("对象名就是 partId——C-04 的部件映射因此天然对得上", () => {
  const glb = buildShapeGlb([shape({ partId: "head" }), shape({ partId: "body" })]);
  const parsed = parseGltf(glb, { fileName: "generated.glb" });
  const normalized = normalizeModel(parsed, { sourceUnit: "meter" });
  assert.deepEqual(
    normalized.parts.map((entry) => entry.objectName).sort(),
    ["body", "head"]
  );
});

// ---- 网格本身 ----

test("每条边正好被两个三角形共用——这就是水密", () => {
  const { positions, indices } = buildShapeMesh(shape());
  const edges = new Map();
  for (let index = 0; index < indices.length; index += 3) {
    const triangle = [indices[index], indices[index + 1], indices[index + 2]];
    for (let corner = 0; corner < 3; corner += 1) {
      const a = triangle[corner];
      const b = triangle[(corner + 1) % 3];
      // 按位置去重：极点那一圈的顶点是同一个索引，但两端的中心点不是。
      const key = [Math.min(a, b), Math.max(a, b)].join(":");
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  const open = [...edges.values()].filter((count) => count !== 2);
  assert.equal(open.length, 0, `有 ${open.length} 条边不是被两个三角形共用`);
  assert.ok(positions.length > 0);
});

test("没有退化三角形——三个顶点不会重合", () => {
  const { positions, indices } = buildShapeMesh(shape());
  const same = (a, b) => a.every((value, axis) => Math.abs(value - b[axis]) < 1e-12);
  let degenerate = 0;
  for (let index = 0; index < indices.length; index += 3) {
    const [a, b, c] = [positions[indices[index]], positions[indices[index + 1]], positions[indices[index + 2]]];
    if (same(a, b) || same(b, c) || same(a, c)) degenerate += 1;
  }
  assert.equal(degenerate, 0);
});

test("相同轮廓产出逐字节相同的 GLB", () => {
  const first = buildShapeGlb([shape()]);
  const second = buildShapeGlb([shape()]);
  assert.deepEqual([...first], [...second]);
});

test("一条轮廓都没有时直接抛错，不产出一个空模型", () => {
  assert.throws(() => buildShapeGlb([]), TypeError);
  assert.throws(() => buildShapeGlb(null), TypeError);
});

// ---- 契约与生成器是同一套规矩 ----

test("契约放过的轮廓，生成器都生成得出并过门禁", () => {
  // 这条把 F-01 与 F-02 绑在一起：契约不是随便挡一挡，
  // 它挡住的正好是生成器生成不出闭合体的那些输入。
  const candidates = [
    shape(),
    shape({ caps: { start: "open", end: "closed" }, profile: [{ t: 0, radiusMm: 20 }, { t: 1, radiusMm: 0 }] }),
    shape({ crossSection: { x: 0.6, y: 1 } }),
    shape({ lengthMm: 12, profile: [{ t: 0, radiusMm: 0 }, { t: 0.5, radiusMm: 6 }, { t: 1, radiusMm: 0 }] })
  ];

  for (const candidate of candidates) {
    const contract = validatePartShapeRevision({
      schemaVersion: "1.0.0",
      id: "22222222-2222-4222-8222-222222222222",
      projectId: "11111111-1111-4111-8111-111111111111",
      revision: 1,
      designRevision: 2,
      shapes: [candidate],
      createdAt: "2026-08-25T10:00:00.000Z"
    });
    assert.equal(contract.ok, true, JSON.stringify(contract.errors));
    assert.equal(gateGeneratedShape(candidate).gate.outcome, "generatable");
  }
});
