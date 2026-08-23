import assert from "node:assert/strict";
import test from "node:test";

import { parseGltf } from "../src/gltf-import.mjs";
import { validateModelManifest } from "../src/model-asset.mjs";
import { normalizeModel } from "../src/model-normalizer.mjs";
import {
  UNMAPPED_REASONS,
  assignPartManually,
  extractSemantics,
  mapMaterialToPalette,
  mapObjectToPart
} from "../src/model-semantics.mjs";
import { boxMesh, buildGlb, renderFixture } from "../scripts/glb-fixtures.mjs";

const PARTS = [
  { id: "body", name: "身体", quantity: 1 },
  { id: "head", name: "头部", quantity: 1 },
  { id: "arm", name: "手臂", quantity: 2 }
];

const PALETTE = [
  { id: "orange", label: "主体橙", hex: "#c96832" },
  { id: "cream", label: "腹部米", hex: "#f2e4ce" }
];

function normalized(spec, options = {}) {
  return normalizeModel(parseGltf(buildGlb(spec)), { sourceUnit: "meter", ...options });
}

function fixture(name) {
  return normalizeModel(parseGltf(renderFixture(name)), { sourceUnit: "meter" });
}

test("对象名精确命中部件 id 或名称时映射成功", () => {
  assert.equal(mapObjectToPart("body", PARTS).partId, "body");
  assert.equal(mapObjectToPart("Body", PARTS).partId, "body", "大小写不影响");
  assert.equal(mapObjectToPart("头部", PARTS).partId, "head", "中文部件名也能命中");
  assert.equal(mapObjectToPart("Head.001", PARTS).partId, "head", "导出工具的 .001 后缀被忽略");
});

test("对象名里作为独立词出现的部件 id 能命中", () => {
  assert.equal(mapObjectToPart("Fox_Head", PARTS).partId, "head");
  assert.equal(mapObjectToPart("Fox-Body-Mesh", PARTS).partId, "body");
  assert.equal(mapObjectToPart("Arm L", PARTS).partId, "arm");
});

test("部件 id 只是别的词的一部分时不算命中", () => {
  // "headphone" 里有 head，但它不是头部。子串匹配会在这里出错。
  assert.equal(mapObjectToPart("Headphones", PARTS).partId, null);
  assert.equal(mapObjectToPart("Embodiment", PARTS).partId, null);
});

test("同时命中多个部件时拒绝映射，而不是挑一个", () => {
  const result = mapObjectToPart("Head_And_Body", PARTS);
  assert.equal(result.partId, null);
  assert.equal(result.reason, UNMAPPED_REASONS.AMBIGUOUS);
  assert.ok(result.candidates.includes("head") && result.candidates.includes("body"));
});

test("认不出的对象名给出明确原因", () => {
  const result = mapObjectToPart("Cube.001", PARTS);
  assert.equal(result.partId, null);
  assert.equal(result.reason, UNMAPPED_REASONS.NO_MATCH);
});

test("材质按颜色或名称映射到调色板条目", () => {
  assert.equal(mapMaterialToPalette({ name: "X", baseColorHex: "#c96832" }, PALETTE).paletteId, "orange");
  assert.equal(mapMaterialToPalette({ name: "X", baseColorHex: "#C96832" }, PALETTE).paletteId, "orange");
  assert.equal(mapMaterialToPalette({ name: "cream", baseColorHex: null }, PALETTE).paletteId, "cream");
  assert.equal(mapMaterialToPalette({ name: "腹部米", baseColorHex: null }, PALETTE).paletteId, "cream");
});

test("颜色相近但不相等的材质不算命中，绝不做最近色匹配", () => {
  const result = mapMaterialToPalette({ name: "Material.003", baseColorHex: "#c96833" }, PALETTE);
  assert.equal(result.paletteId, null, "差一个色阶也是另一种线");
  assert.equal(result.reason, UNMAPPED_REASONS.NO_MATCH);
});

test("材质同时命中两个调色板条目时拒绝映射", () => {
  const twins = [
    { id: "orange", label: "主体橙", hex: "#c96832" },
    { id: "orange-alt", label: "备用橙", hex: "#c96832" }
  ];
  const result = mapMaterialToPalette({ name: "X", baseColorHex: "#c96832" }, twins);
  assert.equal(result.paletteId, null);
  assert.equal(result.reason, UNMAPPED_REASONS.AMBIGUOUS);
});

test("完整提取产出一份合法的 ModelManifest", () => {
  const semantics = extractSemantics(fixture("two-objects"), { parts: PARTS, palette: PALETTE });
  const validation = validateModelManifest(semantics.manifest);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));

  assert.equal(semantics.manifest.sourceUnit, "meter");
  assert.equal(semantics.manifest.unitScaleToMm, 1000);
  assert.equal(semantics.manifest.upAxis, "y");
  assert.deepEqual(semantics.manifest.objects.map((object) => object.name), ["Body", "Head"]);
});

test("映射结果同时体现在 manifest 的材质上和部件分配上", () => {
  const semantics = extractSemantics(fixture("two-objects"), { parts: PARTS, palette: PALETTE });
  assert.deepEqual(
    semantics.manifest.materials.map((material) => material.mappedPaletteId),
    ["orange", "cream"]
  );
  assert.deepEqual(semantics.partAssignments, [
    { objectName: "Body", partId: "body" },
    { objectName: "Head", partId: "head" }
  ]);
  assert.deepEqual(semantics.manifest.unmapped, { objects: [], materials: [] });
});

test("认不出的对象和材质进入 unmapped，并带上可读的原因", () => {
  const semantics = extractSemantics(fixture("unnamed"), { parts: PARTS, palette: PALETTE });
  assert.deepEqual(semantics.manifest.unmapped.objects, ["Cube.001"]);
  assert.deepEqual(semantics.manifest.unmapped.materials, ["Material.003"]);
  assert.deepEqual(semantics.partAssignments, [{ objectName: "Cube.001", partId: null }]);

  const diagnostic = semantics.diagnostics.find((entry) => entry.name === "Cube.001");
  assert.equal(diagnostic.kind, "object");
  assert.equal(diagnostic.reason, UNMAPPED_REASONS.NO_MATCH);
  assert.ok(diagnostic.message.length > 0, "界面要能直接显示这句话");
});

test("系统补出来的对象名不会被当成映射线索", () => {
  const document = parseGltf(buildGlb({ objects: [{ name: "Body", ...boxMesh() }], materials: [] }));
  document.objects[0].name = null;
  const semantics = extractSemantics(
    normalizeModel(document, { sourceUnit: "meter" }),
    { parts: PARTS, palette: PALETTE }
  );

  assert.equal(semantics.manifest.objects[0].name, "object-0");
  assert.equal(semantics.partAssignments[0].partId, null);
  const diagnostic = semantics.diagnostics.find((entry) => entry.name === "object-0");
  assert.equal(diagnostic.reason, UNMAPPED_REASONS.UNNAMED);
});

test("多个对象映射到同一部件时，不超过该部件数量就都算数", () => {
  const semantics = extractSemantics(
    normalized({
      objects: [
        { name: "Arm_L", ...boxMesh({ size: [0.03, 0.07, 0.03], center: [-0.1, 0, 0] }) },
        { name: "Arm_R", ...boxMesh({ size: [0.03, 0.07, 0.03], center: [0.1, 0, 0] }) }
      ],
      materials: []
    }),
    { parts: PARTS, palette: PALETTE }
  );
  // arm 的数量是 2，两个对象都指向它是合理的。
  assert.deepEqual(semantics.partAssignments, [
    { objectName: "Arm_L", partId: "arm" },
    { objectName: "Arm_R", partId: "arm" }
  ]);
  assert.deepEqual(semantics.manifest.unmapped.objects, []);
});

test("映射到同一部件的对象超过该部件数量时全部退回未映射", () => {
  const semantics = extractSemantics(
    normalized({
      objects: [
        { name: "Body_A", ...boxMesh({ size: [0.1, 0.1, 0.1], center: [-0.3, 0, 0] }) },
        { name: "Body_B", ...boxMesh({ size: [0.1, 0.1, 0.1], center: [0.3, 0, 0] }) }
      ],
      materials: []
    }),
    { parts: PARTS, palette: PALETTE }
  );
  // body 的数量是 1，两个对象都说自己是身体，就说不清哪个才是。
  assert.deepEqual(semantics.partAssignments.map((entry) => entry.partId), [null, null]);
  assert.deepEqual(semantics.manifest.unmapped.objects.sort(), ["Body_A", "Body_B"]);
  for (const name of ["Body_A", "Body_B"]) {
    const diagnostic = semantics.diagnostics.find((entry) => entry.name === name);
    assert.equal(diagnostic.reason, UNMAPPED_REASONS.QUANTITY_EXCEEDED);
  }
});

test("没有部件计划时一律不映射，而不是随便猜", () => {
  const semantics = extractSemantics(fixture("two-objects"), { parts: [], palette: [] });
  assert.deepEqual(semantics.partAssignments.map((entry) => entry.partId), [null, null]);
  assert.deepEqual(semantics.manifest.unmapped.objects, ["Body", "Head"]);
});

test("用户可以手工把未映射的对象指定到某个部件", () => {
  const semantics = extractSemantics(fixture("unnamed"), { parts: PARTS, palette: PALETTE });
  const updated = assignPartManually(semantics, { objectName: "Cube.001", partId: "head", parts: PARTS });

  assert.deepEqual(updated.partAssignments, [{ objectName: "Cube.001", partId: "head" }]);
  assert.deepEqual(updated.manifest.unmapped.objects, [], "手工指定后就不再是未映射");
  assert.equal(validateModelManifest(updated.manifest).ok, true);
  // 原对象不被改动，便于界面做撤销。
  assert.deepEqual(semantics.partAssignments, [{ objectName: "Cube.001", partId: null }]);
});

test("手工指定也可以撤回成未映射", () => {
  const semantics = extractSemantics(fixture("two-objects"), { parts: PARTS, palette: PALETTE });
  const cleared = assignPartManually(semantics, { objectName: "Body", partId: null, parts: PARTS });
  assert.equal(cleared.partAssignments.find((entry) => entry.objectName === "Body").partId, null);
  assert.ok(cleared.manifest.unmapped.objects.includes("Body"));
});

test("手工指定不存在的部件或对象会被拒绝", () => {
  const semantics = extractSemantics(fixture("two-objects"), { parts: PARTS, palette: PALETTE });
  assert.throws(
    () => assignPartManually(semantics, { objectName: "Body", partId: "tail", parts: PARTS }),
    /tail/
  );
  assert.throws(
    () => assignPartManually(semantics, { objectName: "Nope", partId: "head", parts: PARTS }),
    /Nope/
  );
});

test("手工指定可以突破数量上限，但那是用户的决定不是系统的猜测", () => {
  const semantics = extractSemantics(fixture("two-objects"), { parts: PARTS, palette: PALETTE });
  const updated = assignPartManually(semantics, { objectName: "Head", partId: "body", parts: PARTS });
  assert.equal(updated.partAssignments.find((entry) => entry.objectName === "Head").partId, "body");
});

test("提取不改动标准化结果里的几何", () => {
  const source = fixture("two-objects");
  const before = source.parts.map((part) => part.sha256);
  extractSemantics(source, { parts: PARTS, palette: PALETTE });
  assert.deepEqual(source.parts.map((part) => part.sha256), before);
});

test("没有名字的材质拿到稳定占位名，manifest 仍然合法", () => {
  // glTF 里材质不写 name 很常见。让它一路带着 null 走会做出一份非法的 manifest。
  const document = parseGltf(buildGlb({
    objects: [{ name: "Body", ...boxMesh(), materialIndex: 0 }],
    materials: [{ name: "Orange", baseColorFactor: [0.788, 0.408, 0.196, 1] }]
  }));
  document.materials[0].name = null;

  const semantics = extractSemantics(
    normalizeModel(document, { sourceUnit: "meter" }),
    { parts: PARTS, palette: PALETTE }
  );
  assert.equal(validateModelManifest(semantics.manifest).ok, true,
    JSON.stringify(validateModelManifest(semantics.manifest).errors));
  assert.equal(semantics.manifest.materials[0].name, "material-0");
  // 名字是系统补的，但颜色是真的，所以仍然应当按颜色映射成功。
  assert.equal(semantics.manifest.materials[0].mappedPaletteId, "orange");
});

test("没有名字又认不出颜色的材质进入 unmapped 而不是塞个 null 进去", () => {
  const document = parseGltf(buildGlb({
    objects: [{ name: "Body", ...boxMesh(), materialIndex: 0 }],
    materials: [{ name: "Whatever" }]
  }));
  document.materials[0].name = null;

  const semantics = extractSemantics(
    normalizeModel(document, { sourceUnit: "meter" }),
    { parts: PARTS, palette: PALETTE }
  );
  assert.equal(validateModelManifest(semantics.manifest).ok, true);
  assert.deepEqual(semantics.manifest.unmapped.materials, ["material-0"]);
});

test("清单记的是源文件的朝向轴，不是标准化之后的", () => {
  // 标准化产物永远是 Y 轴向上，把它记进清单等于什么都没说。
  // 清单描述的是源文件，所以这里要记住它本来是 Z 轴向上的——
  // 否则以后无法从原文件复现出同一份产物，谱系就断了。
  const document = parseGltf(buildGlb({ objects: [{ name: "Body", ...boxMesh() }], materials: [] }));
  const zUp = extractSemantics(
    normalizeModel(document, { sourceUnit: "meter", upAxis: "z" }),
    { parts: PARTS, palette: PALETTE }
  );
  assert.equal(zUp.manifest.upAxis, "z");
  assert.equal(validateModelManifest(zUp.manifest).ok, true);

  const yUp = extractSemantics(
    normalizeModel(document, { sourceUnit: "meter", upAxis: "y" }),
    { parts: PARTS, palette: PALETTE }
  );
  assert.equal(yUp.manifest.upAxis, "y");
});
