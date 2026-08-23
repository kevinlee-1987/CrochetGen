import assert from "node:assert/strict";
import test from "node:test";

import { parseGltf } from "../src/gltf-import.mjs";
import { ModelNormalizeError, NORMALIZER, normalizeModel } from "../src/model-normalizer.mjs";
import { inspectStlBuffer } from "../src/stl-preflight.mjs";
import { boxMesh, buildGlb, renderFixture, twoShellMesh } from "../scripts/glb-fixtures.mjs";

const parse = (name) => parseGltf(renderFixture(name));
const parseSpec = (spec) => parseGltf(buildGlb(spec));

function expectRejection(run, code) {
  let error = null;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ModelNormalizeError, `期望 ${code}，但没有抛出 ModelNormalizeError`);
  assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}：${error.message}`);
  return error;
}

/** 闭合且朝外缠绕的网格有正的有向体积。缠绕反了就是负的。 */
function signedVolume(triangles) {
  let total = 0;
  for (const [a, b, c] of triangles) {
    total += (
      a[0] * (b[1] * c[2] - b[2] * c[1])
      - a[1] * (b[0] * c[2] - b[2] * c[0])
      + a[2] * (b[0] * c[1] - b[1] * c[0])
    ) / 6;
  }
  return total;
}

function trianglesOf(stl) {
  const text = stl.toString("utf8");
  const vertices = [...text.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)]
    .map((match) => [Number(match[1]), Number(match[2]), Number(match[3])]);
  const triangles = [];
  for (let index = 0; index < vertices.length; index += 3) {
    triangles.push(vertices.slice(index, index + 3));
  }
  return triangles;
}

test("最简单的模型标准化成一个部件", () => {
  const result = normalizeModel(parse("single-box"), { sourceUnit: "meter" });

  assert.equal(result.sourceUnit, "meter");
  assert.equal(result.unitScaleToMm, 1000);
  assert.equal(result.upAxis, "y");
  assert.equal(result.parts.length, 1);

  const [part] = result.parts;
  assert.equal(part.objectName, "Body");
  assert.equal(part.triangleCount, 12);
  assert.equal(part.shellCount, 1);
  // 0.12 米 = 120 毫米。
  assert.equal(Math.round(part.boundingBoxMm.x), 120);
  assert.equal(Math.round(part.boundingBoxMm.y), 130);
  assert.equal(Math.round(part.boundingBoxMm.z), 110);
  assert.match(part.sha256, /^[0-9a-f]{64}$/);
});

test("源单位未知时拒绝标准化，不套默认值", () => {
  expectRejection(() => normalizeModel(parse("single-box"), { sourceUnit: "unknown" }), "NORMALIZE_UNIT_UNKNOWN");
  expectRejection(() => normalizeModel(parse("single-box"), {}), "NORMALIZE_UNIT_UNKNOWN");
});

test("厘米和毫米各自按自己的系数换算", () => {
  const centimeter = normalizeModel(parse("single-box"), { sourceUnit: "centimeter" });
  assert.equal(Math.round(centimeter.parts[0].boundingBoxMm.x * 100), 120, "0.12 厘米 = 1.2 毫米");

  const millimeter = normalizeModel(parse("single-box"), { sourceUnit: "millimeter" });
  assert.equal(Math.round(millimeter.parts[0].boundingBoxMm.x * 1000), 120);
});

test("节点层级变换被展平成每个对象一个世界矩阵", () => {
  const result = normalizeModel(parse("nested-transform"), { sourceUnit: "meter" });
  const byName = Object.fromEntries(result.objects.map((object) => [object.name, object]));

  // Root 放大 2 倍，Child 在 Root 之下再平移 0.1，世界平移应当是 0.2。
  assert.deepEqual(byName.Root.worldTransform, [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]);
  assert.deepEqual(byName.Child.worldTransform, [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0.2, 0, 0, 1]);

  const child = result.parts.find((part) => part.objectName === "Child");
  // 0.05 米的盒子被放大 2 倍 = 0.1 米 = 100 毫米。
  assert.equal(Math.round(child.boundingBoxMm.x), 100);
});

test("按对象拆件，每个对象产出自己的 STL", () => {
  const result = normalizeModel(parse("two-objects"), { sourceUnit: "meter" });
  assert.deepEqual(result.parts.map((part) => part.objectName), ["Body", "Head"]);
  assert.notEqual(result.parts[0].sha256, result.parts[1].sha256, "两个部件不能共用同一份产物");
  for (const part of result.parts) {
    assert.equal(part.shellCount, 1);
    assert.equal(inspectStlBuffer(part.stl).triangleCount, 12);
  }
});

test("一个对象里的多个连通体如实报告，不静默合并成一件", () => {
  const result = normalizeModel(parse("two-shells"), { sourceUnit: "meter" });
  assert.equal(result.parts.length, 1, "拆件按对象，两个壳仍在同一个对象里");
  assert.equal(result.parts[0].shellCount, 2, "必须报告它其实是两个互不相连的壳");
  assert.equal(result.parts[0].triangleCount, 24);
});

test("三角带按正确的缠绕规则三角化", () => {
  // 4 个顶点的三角带产出 2 个三角形：(0,1,2) 和 (2,1,3)。
  // 顶点刻意不共面，否则会先被「厚度为零」的检查挡住。
  const strip = parseSpec({
    objects: [{
      name: "Strip",
      positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 1]],
      indices: [0, 1, 2, 3],
      mode: 5
    }],
    materials: []
  });
  const result = normalizeModel(strip, { sourceUnit: "millimeter" });
  assert.equal(result.parts[0].triangleCount, 2);

  const triangles = trianglesOf(result.parts[0].stl);
  // 奇数号三角形必须换序，否则法向会一正一反。
  assert.deepEqual(triangles[0], [[0, 0, 0], [1, 0, 0], [0, 1, 0]]);
  assert.deepEqual(triangles[1], [[0, 1, 0], [1, 0, 0], [1, 1, 1]]);
});

test("三角扇按正确的缠绕规则三角化", () => {
  const fan = parseSpec({
    objects: [{
      name: "Fan",
      positions: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 1]],
      indices: [0, 1, 2, 3],
      mode: 6
    }],
    materials: []
  });
  const result = normalizeModel(fan, { sourceUnit: "millimeter" });
  assert.equal(result.parts[0].triangleCount, 2);

  const triangles = trianglesOf(result.parts[0].stl);
  assert.deepEqual(triangles[0], [[0, 0, 0], [1, 0, 0], [1, 1, 0]]);
  assert.deepEqual(triangles[1], [[0, 0, 0], [1, 1, 0], [0, 1, 1]]);
});

test("镜像变换会翻转缠绕方向，必须换回来", () => {
  const upright = normalizeModel(
    parseSpec({ objects: [{ name: "Box", ...boxMesh() }], materials: [] }),
    { sourceUnit: "millimeter" }
  );
  assert.ok(signedVolume(trianglesOf(upright.parts[0].stl)) > 0, "前置条件：原始盒子朝外缠绕");

  const mirrored = normalizeModel(
    parseSpec({ objects: [{ name: "Box", ...boxMesh(), scale: [-1, 1, 1] }], materials: [] }),
    { sourceUnit: "millimeter" }
  );
  assert.ok(
    signedVolume(trianglesOf(mirrored.parts[0].stl)) > 0,
    "负行列式变换后必须把三角形换序，否则整个模型的法向朝内"
  );
});

test("Z 轴向上的模型被转成统一的 Y 轴向上", () => {
  const document = parseSpec({
    objects: [{ name: "Tall", ...boxMesh({ size: [1, 1, 3] }) }],
    materials: []
  });

  const asIs = normalizeModel(document, { sourceUnit: "millimeter", upAxis: "y" });
  assert.equal(Math.round(asIs.parts[0].boundingBoxMm.z), 3, "不转换时长边在 z");

  const converted = normalizeModel(document, { sourceUnit: "millimeter", upAxis: "z" });
  assert.equal(converted.upAxis, "y", "标准化后统一是 Y 轴向上");
  assert.equal(converted.sourceUpAxis, "z", "但要记住源文件本来是什么");
  assert.equal(Math.round(converted.parts[0].boundingBoxMm.y), 3, "转换后长边应当在 y");
  assert.equal(Math.round(converted.parts[0].boundingBoxMm.z), 1);
});

test("轴转换不会把模型翻成内外相反", () => {
  const converted = normalizeModel(
    parseSpec({ objects: [{ name: "Box", ...boxMesh() }], materials: [] }),
    { sourceUnit: "millimeter", upAxis: "z" }
  );
  assert.ok(signedVolume(trianglesOf(converted.parts[0].stl)) > 0);
});

test("索引退化的三角形被丢弃，但要报出来而不是悄悄处理", () => {
  const withDegenerate = parseSpec({
    objects: [{
      name: "Box",
      positions: boxMesh().positions,
      // 追加一个两个顶点相同的三角形：它不是几何，是编码产物。
      indices: [...boxMesh().indices, 0, 0, 1]
    }],
    materials: []
  });
  const result = normalizeModel(withDegenerate, { sourceUnit: "millimeter" });
  assert.equal(result.parts[0].triangleCount, 12, "退化三角形不进入产物");
  assert.equal(result.parts[0].droppedDegenerateTriangles, 1, "但必须计数，不能静默");
});

test("材质槽与颜色随对象记录下来", () => {
  const result = normalizeModel(parse("two-objects"), { sourceUnit: "meter" });
  assert.deepEqual(result.objects[0].materialSlots, ["Orange"]);
  assert.deepEqual(result.objects[1].materialSlots, ["Cream"]);
  assert.deepEqual(result.materials.map((material) => material.baseColorHex), ["#c96832", "#f2e4ce"]);
});

test("认不出名字的对象和材质如实保留原名，不在这一层改写", () => {
  const result = normalizeModel(parse("unnamed"), { sourceUnit: "meter" });
  assert.equal(result.objects[0].name, "Cube.001");
  assert.equal(result.materials[0].name, "Material.003");
  assert.equal(result.materials[0].baseColorHex, null);
});

test("没有名字的对象拿到一个稳定的占位名，并标记出来", () => {
  const document = parseSpec({ objects: [{ name: "A", ...boxMesh() }], materials: [] });
  document.objects[0].name = null;
  const result = normalizeModel(document, { sourceUnit: "millimeter" });
  assert.equal(result.objects[0].name, "object-0", "拆件需要一个键，但必须看得出是系统补的");
  assert.equal(result.objects[0].namedInSource, false);
});

test("产出的 STL 能被既有门禁读回来，这是贯通的前提", () => {
  const result = normalizeModel(parse("single-box"), { sourceUnit: "meter" });
  const inspected = inspectStlBuffer(result.parts[0].stl);
  assert.equal(inspected.format, "ascii-stl");
  assert.equal(inspected.triangleCount, 12);
  assert.equal(Math.round(inspected.boundingBoxModelUnits[0]), 120);
});

test("标准化是确定性的：同一输入永远得到同一份产物", () => {
  const first = normalizeModel(parse("two-objects"), { sourceUnit: "meter" });
  const second = normalizeModel(parse("two-objects"), { sourceUnit: "meter" });
  assert.deepEqual(
    first.parts.map((part) => part.sha256),
    second.parts.map((part) => part.sha256)
  );
  assert.deepEqual(first.parts[0].stl, second.parts[0].stl);
});

test("标准化器名称与版本随结果一起返回", () => {
  const result = normalizeModel(parse("single-box"), { sourceUnit: "meter" });
  assert.deepEqual(result.normalizer, NORMALIZER);
  assert.equal(NORMALIZER.name, "builtin");
  assert.match(NORMALIZER.version, /^\d+\.\d+\.\d+$/);
});

test("退化到没有任何三角形的对象是错误，不是空部件", () => {
  const document = parseSpec({
    objects: [{ name: "Flat", positions: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], indices: [0, 0, 0] }],
    materials: []
  });
  expectRejection(() => normalizeModel(document, { sourceUnit: "millimeter" }), "NORMALIZE_EMPTY_PART");
});

test("包围盒任一边为零时拒绝，那样的部件钩不出来", () => {
  const flat = parseSpec({
    objects: [{
      name: "Plane",
      positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
      indices: [0, 1, 2]
    }],
    materials: []
  });
  expectRejection(() => normalizeModel(flat, { sourceUnit: "millimeter" }), "NORMALIZE_FLAT_PART");
});

test("错误对象带上稳定的代码，且不泄漏内部路径", () => {
  const error = expectRejection(
    () => normalizeModel(parse("single-box"), { sourceUnit: "unknown" }),
    "NORMALIZE_UNIT_UNKNOWN"
  );
  assert.equal(error.name, "ModelNormalizeError");
  assert.doesNotMatch(error.message, /[A-Za-z]:\\|\/home\/|\/Users\/|node_modules/);
});

test("每个夹具都能走完标准化", () => {
  for (const name of ["single-box", "two-objects", "nested-transform", "two-shells", "unnamed"]) {
    const result = normalizeModel(parse(name), { sourceUnit: "meter" });
    assert.ok(result.parts.length > 0, `${name} 应当产出部件`);
    for (const part of result.parts) {
      assert.ok(part.triangleCount > 0);
      assert.ok(inspectStlBuffer(part.stl).triangleCount === part.triangleCount);
    }
  }
});

test("没有网格的空父节点带的变换不能被丢掉", () => {
  // Blender 常把 Empty 当作父节点，它自己不带网格但带缩放和平移。
  // 只沿"带网格的节点"这条链往上乘，会把这类变换整个漏掉，模型就跑位了。
  const document = parseSpec({ objects: [{ name: "Child", ...boxMesh({ size: [1, 1, 1] }) }], materials: [] });
  const result = normalizeModel(document, { sourceUnit: "millimeter" });
  assert.equal(Math.round(result.parts[0].boundingBoxMm.x), 1, "前置条件：未加父变换时是 1 毫米");

  const nested = parseGltf(buildGlb({
    objects: [
      { name: "Empty", ...boxMesh(), scale: [4, 4, 4] },
      { name: "Child", ...boxMesh({ size: [1, 1, 1] }), parent: "Empty" }
    ],
    materials: []
  }));
  // 把父节点的网格摘掉，让它变成一个纯变换节点。
  const emptyParent = nested.objects.find((object) => object.name === "Empty");
  const childIndex = nested.objects.findIndex((object) => object.name === "Child");
  nested.objects = [{
    ...nested.objects[childIndex],
    ancestorMatrices: [emptyParent.localMatrix]
  }];

  const scaled = normalizeModel(nested, { sourceUnit: "millimeter" });
  assert.equal(
    Math.round(scaled.parts[0].boundingBoxMm.x),
    4,
    "空父节点的 4 倍缩放必须算进来"
  );
});
