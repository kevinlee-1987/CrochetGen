import assert from "node:assert/strict";
import test from "node:test";

import {
  GATE_OUTCOMES,
  MAX_MODEL_PARTS,
  MODEL_FORMATS,
  MODEL_SOURCES,
  SOURCE_UNITS,
  UP_AXES,
  isReadyForPattern,
  unitScaleToMm,
  validateModelAsset,
  validateModelManifest
} from "../src/model-asset.mjs";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function manifest(overrides = {}) {
  return {
    sourceUnit: "meter",
    unitScaleToMm: 1000,
    upAxis: "y",
    objects: [
      {
        name: "Fox_Head",
        meshIndex: 0,
        primitiveCount: 1,
        materialSlots: ["Orange"],
        triangleCount: 4820,
        worldTransform: [...IDENTITY]
      }
    ],
    materials: [{ name: "Orange", baseColorHex: "#c96832", mappedPaletteId: "orange" }],
    unmapped: { objects: [], materials: [] },
    ...overrides
  };
}

function modelPart(overrides = {}) {
  return {
    objectName: "Fox_Head",
    partId: "head",
    normalizedSha256: "b".repeat(64),
    triangleCount: 4820,
    boundingBoxMm: { x: 92.4, y: 86.1, z: 88 },
    worldTransform: [...IDENTITY],
    gate: { outcome: "generatable", reasons: [], preflightVersion: "1.1.0" },
    ...overrides
  };
}

function modelAsset(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    id: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    revision: 1,
    partPlanRevision: 4,
    source: "user-upload",
    // 上传的模型没有轮廓修订可言——显式 null，不是省略。
    shapeRevision: null,
    originalFormat: "glb",
    originalName: "fox.glb",
    originalSha256: "a".repeat(64),
    byteLength: 1048576,
    normalizer: { name: "builtin", version: "1.0.0" },
    manifest: manifest(),
    parts: [modelPart()],
    confirmedAt: null,
    createdAt: "2026-08-23T10:00:00.000Z",
    ...overrides
  };
}

const codesOf = (result) => result.errors.map((error) => error.code);

test("合法的模型资产通过校验", () => {
  const result = validateModelAsset(modelAsset());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
});

test("枚举集合就是契约里写死的那几个", () => {
  // 生成的模型走的是和上传完全同一道门，这个字段只回答「谁给的」。
  assert.deepEqual(MODEL_SOURCES, ["user-upload", "generated-shape"]);
  assert.deepEqual(MODEL_FORMATS, ["glb", "gltf", "obj", "stl"]);
  assert.deepEqual(SOURCE_UNITS, ["meter", "centimeter", "millimeter", "unknown"]);
  assert.deepEqual(UP_AXES, ["y", "z"]);
  assert.deepEqual(GATE_OUTCOMES, [
    "generatable",
    "repair-and-recheck",
    "resplit",
    "regenerate",
    "unsupported"
  ]);
  assert.ok(MODEL_FORMATS.every((format) => format !== "fbx"), "本阶段明确不支持 FBX");
});

test("不支持的字段一律拒绝", () => {
  const result = validateModelAsset({ ...modelAsset(), bomEstimate: { grams: 120 } });
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("UNKNOWN_FIELD"), "BOM 是 Phase D 的事，不能渗进模型契约");
});

test("单位换算系数只能从源单位算出来，不能自己填一个", () => {
  assert.equal(unitScaleToMm("meter"), 1000);
  assert.equal(unitScaleToMm("centimeter"), 10);
  assert.equal(unitScaleToMm("millimeter"), 1);
  assert.equal(unitScaleToMm("unknown"), null, "单位未知时没有换算系数");

  const lying = validateModelAsset(modelAsset({ manifest: manifest({ unitScaleToMm: 1 }) }));
  assert.equal(lying.ok, false);
  assert.ok(codesOf(lying).includes("UNIT_SCALE_MISMATCH"), "换算系数必须与源单位一致");
});

test("源单位未知时可以保存，但换算系数必须是 null", () => {
  const stored = validateModelAsset(modelAsset({
    manifest: manifest({ sourceUnit: "unknown", unitScaleToMm: null })
  }));
  assert.equal(stored.ok, true, JSON.stringify(stored.errors));

  const guessed = validateModelAsset(modelAsset({
    manifest: manifest({ sourceUnit: "unknown", unitScaleToMm: 1000 })
  }));
  assert.equal(guessed.ok, false);
  assert.ok(codesOf(guessed).includes("UNIT_SCALE_MISMATCH"), "单位未知时不得偷偷套用默认的米");
});

test("源单位未知的模型不能进入图解", () => {
  const unknown = modelAsset({
    manifest: manifest({ sourceUnit: "unknown", unitScaleToMm: null }),
    confirmedAt: "2026-08-23T11:00:00.000Z"
  });
  assert.equal(isReadyForPattern(unknown, "Fox_Head"), false, "单位猜错会让整套尺寸失真");
});

test("未经人工确认的模型不能进入图解", () => {
  assert.equal(isReadyForPattern(modelAsset({ confirmedAt: null }), "Fox_Head"), false);
  assert.equal(
    isReadyForPattern(modelAsset({ confirmedAt: "2026-08-23T11:00:00.000Z" }), "Fox_Head"),
    true
  );
});

test("门禁没通过的部件不能进入图解", () => {
  for (const outcome of GATE_OUTCOMES.filter((entry) => entry !== "generatable")) {
    const asset = modelAsset({
      confirmedAt: "2026-08-23T11:00:00.000Z",
      parts: [modelPart({ gate: { outcome, reasons: ["原因说明。"], preflightVersion: "1.1.0" } })]
    });
    assert.equal(isReadyForPattern(asset, "Fox_Head"), false, `${outcome} 不得产出可试钩图解`);
  }
});

test("认不出的对象和材质必须显式列出，不能假装全识别了", () => {
  const missing = structuredClone(modelAsset());
  delete missing.manifest.unmapped;
  const result = validateModelAsset(missing);
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("MISSING_UNMAPPED"));

  const declared = validateModelAsset(modelAsset({
    manifest: manifest({
      materials: [{ name: "Material.003", baseColorHex: null, mappedPaletteId: null }],
      unmapped: { objects: ["Cube.001"], materials: ["Material.003"] }
    })
  }));
  assert.equal(declared.ok, true, JSON.stringify(declared.errors));
});

test("映射不出部件时 partId 是 null，绝不猜一个", () => {
  const unmapped = validateModelAsset(modelAsset({
    parts: [modelPart({ objectName: "Cube.001", partId: null })],
    manifest: manifest({
      objects: [{
        name: "Cube.001",
        meshIndex: 0,
        primitiveCount: 1,
        materialSlots: [],
        triangleCount: 12,
        worldTransform: [...IDENTITY]
      }],
      materials: [],
      unmapped: { objects: ["Cube.001"], materials: [] }
    })
  }));
  assert.equal(unmapped.ok, true, JSON.stringify(unmapped.errors));

  const bogus = validateModelAsset(modelAsset({ parts: [modelPart({ partId: "Head Part!" })] }));
  assert.equal(bogus.ok, false);
  assert.ok(codesOf(bogus).includes("INVALID_PART_ID"));
});

test("世界变换矩阵必须是 16 个有限数", () => {
  for (const transform of [IDENTITY.slice(0, 15), [...IDENTITY, 1], IDENTITY.map(() => Number.NaN)]) {
    const result = validateModelAsset(modelAsset({ parts: [modelPart({ worldTransform: transform })] }));
    assert.equal(result.ok, false);
    assert.ok(codesOf(result).includes("INVALID_TRANSFORM"));
  }
});

test("门禁没通过时必须给出具体原因，不能只说不支持", () => {
  const silent = validateModelAsset(modelAsset({
    parts: [modelPart({ gate: { outcome: "unsupported", reasons: [], preflightVersion: "1.1.0" } })]
  }));
  assert.equal(silent.ok, false);
  assert.ok(codesOf(silent).includes("MISSING_GATE_REASON"));

  const explained = validateModelAsset(modelAsset({
    parts: [modelPart({
      gate: {
        outcome: "resplit",
        reasons: ["该对象包含 3 个互不相连的连通体。"],
        preflightVersion: "1.1.0"
      }
    })]
  }));
  assert.equal(explained.ok, true, JSON.stringify(explained.errors));
});

test("通过门禁的部件不该带着失败原因", () => {
  const result = validateModelAsset(modelAsset({
    parts: [modelPart({
      gate: { outcome: "generatable", reasons: ["有孔洞。"], preflightVersion: "1.1.0" }
    })]
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("UNEXPECTED_GATE_REASON"));
});

test("同名对象不能出现两次，否则无法确定哪个部件对应哪个", () => {
  const result = validateModelAsset(modelAsset({
    parts: [modelPart(), modelPart({ normalizedSha256: "c".repeat(64) })]
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("DUPLICATE_OBJECT_NAME"));
});

test("一个部件都没有的模型是错误，不是空结果", () => {
  const result = validateModelAsset(modelAsset({ parts: [] }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("EMPTY_MODEL"));
});

test("部件数量有上限", () => {
  const parts = Array.from({ length: MAX_MODEL_PARTS + 1 }, (_, index) => modelPart({
    objectName: `Object_${index}`,
    partId: null
  }));
  const result = validateModelAsset(modelAsset({
    parts,
    manifest: manifest({
      objects: parts.map((part, index) => ({
        name: part.objectName,
        meshIndex: index,
        primitiveCount: 1,
        materialSlots: [],
        triangleCount: part.triangleCount,
        worldTransform: [...IDENTITY]
      })),
      materials: [],
      unmapped: { objects: parts.map((part) => part.objectName), materials: [] }
    })
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("TOO_MANY_MODEL_PARTS"));
});

test("原文件与标准化产物的哈希都必须在，谱系才成立", () => {
  const noOriginal = validateModelAsset(modelAsset({ originalSha256: "nope" }));
  assert.equal(noOriginal.ok, false);
  assert.ok(codesOf(noOriginal).includes("INVALID_HASH"));

  const noNormalized = validateModelAsset(modelAsset({
    parts: [modelPart({ normalizedSha256: null })]
  }));
  assert.equal(noNormalized.ok, false);
  assert.ok(codesOf(noNormalized).includes("INVALID_HASH"));
});

test("包围盒必须是三个正数毫米值", () => {
  for (const boundingBoxMm of [{ x: 0, y: 10, z: 10 }, { x: -1, y: 10, z: 10 }, { x: 10, y: 10 }]) {
    const result = validateModelAsset(modelAsset({ parts: [modelPart({ boundingBoxMm })] }));
    assert.equal(result.ok, false);
    assert.ok(codesOf(result).includes("INVALID_BOUNDING_BOX"));
  }
});

test("标准化器名称与版本必须记下来，否则产物无法追溯", () => {
  for (const normalizer of [null, { name: "builtin" }, { name: "", version: "1.0.0" }]) {
    const result = validateModelAsset(modelAsset({ normalizer }));
    assert.equal(result.ok, false);
    assert.ok(codesOf(result).includes("INVALID_NORMALIZER"));
  }
});

test("清单可以单独校验", () => {
  assert.equal(validateModelManifest(manifest()).ok, true);
  const broken = validateModelManifest(manifest({ upAxis: "x" }));
  assert.equal(broken.ok, false);
  assert.ok(broken.errors.map((error) => error.code).includes("INVALID_UP_AXIS"));
});

test("清单里的对象名必须能和部件清单对上", () => {
  const result = validateModelAsset(modelAsset({
    parts: [modelPart({ objectName: "Not_In_Manifest", partId: null })]
  }));
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes("PART_NOT_IN_MANIFEST"));
});

test("每个错误都带路径、代码和可读信息", () => {
  const result = validateModelAsset({ schemaVersion: "1.0.0" });
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
  for (const error of result.errors) {
    assert.equal(typeof error.path, "string");
    assert.ok(error.code.length > 0);
    assert.ok(error.message.length > 0);
  }
});

test("发布的 Schema 与运行时校验器保持一致", async () => {
  const { readFile } = await import("node:fs/promises");
  const schema = JSON.parse(
    await readFile(new URL("../schemas/model-asset-v2.schema.json", import.meta.url), "utf8")
  );

  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.source.enum, MODEL_SOURCES);
  assert.deepEqual(schema.properties.originalFormat.enum, MODEL_FORMATS);
  assert.equal(schema.properties.parts.maxItems, MAX_MODEL_PARTS);
  assert.equal(schema.properties.parts.minItems, 1);
  assert.deepEqual(schema.$defs.manifest.properties.sourceUnit.enum, SOURCE_UNITS);
  assert.deepEqual(schema.$defs.manifest.properties.upAxis.enum, UP_AXES);
  assert.deepEqual(schema.$defs.gate.properties.outcome.enum, GATE_OUTCOMES);

  const accepted = Object.keys(modelAsset());
  assert.deepEqual([...schema.required].sort(), accepted.sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), accepted.sort());
});
