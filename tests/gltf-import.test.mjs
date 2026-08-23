import assert from "node:assert/strict";
import test from "node:test";

import {
  GltfImportError,
  MAX_GLTF_BYTES,
  SUPPORTED_PRIMITIVE_MODES,
  parseGltf
} from "../src/gltf-import.mjs";
import {
  FIXTURES,
  boxMesh,
  buildGlb,
  buildGltfDocument,
  buildGltfText,
  packGlb,
  renderFixture
} from "../scripts/glb-fixtures.mjs";

function expectRejection(input, code, options) {
  let error = null;
  try {
    parseGltf(input, options);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof GltfImportError, `期望 ${code}，但没有抛出 GltfImportError`);
  assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}：${error.message}`);
  return error;
}

test("解析一个最简单的 GLB", () => {
  const document = parseGltf(renderFixture("single-box"));
  assert.equal(document.format, "glb");
  assert.equal(document.generator, "crochetgen-fixture");
  assert.equal(document.objects.length, 1);

  const [object] = document.objects;
  assert.equal(object.name, "Body");
  assert.equal(object.primitives.length, 1);
  assert.equal(object.primitives[0].mode, 4);
  assert.equal(object.primitives[0].positions.length, 8, "长方体 8 个顶点");
  assert.equal(object.primitives[0].indices.length, 36, "12 个三角形");
  assert.equal(document.triangleCount, 12);
});

test("解析内嵌 base64 buffer 的 .gltf 文本", () => {
  const document = parseGltf(renderFixture("embedded-buffer"), { fileName: "box.gltf" });
  assert.equal(document.format, "gltf");
  assert.equal(document.objects[0].primitives[0].indices.length, 36);
});

test("节点局部变换按 TRS 或 matrix 解析出来，但不在这一层展平", () => {
  const document = parseGltf(renderFixture("nested-transform"));
  const byName = Object.fromEntries(document.objects.map((object) => [object.name, object]));

  assert.deepEqual(byName.Root.localMatrix, [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]);
  assert.deepEqual(byName.Child.localMatrix, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.1, 0, 0, 1]);
  // 展平是 C-03 的事，解析器只如实报告父子关系。
  assert.equal(byName.Child.parentIndex, byName.Root.nodeIndex);
  assert.equal(byName.Root.parentIndex, null);
});

test("材质名与基础色被读出来，取不到颜色时是 null", () => {
  const document = parseGltf(renderFixture("two-objects"));
  assert.deepEqual(document.materials.map((material) => material.name), ["Orange", "Cream"]);
  assert.equal(document.materials[0].baseColorHex, "#c96832");
  assert.equal(document.objects[1].primitives[0].materialIndex, 1);

  const noColor = parseGltf(buildGlb({
    objects: [{ name: "Body", ...boxMesh(), materialIndex: 0 }],
    materials: [{ name: "Plain", baseColorFactor: null }]
  }));
  assert.equal(noColor.materials[0].baseColorHex, null, "取不到颜色就是 null，不拿默认色顶上");
});

test("没有名字的节点如实报告为 null，不编一个", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  delete json.nodes[0].name;
  const document = parseGltf(packGlb(json, binary));
  assert.equal(document.objects[0].name, null);
});

test("GLB 容器头必须正确", () => {
  const valid = renderFixture("single-box");

  const badMagic = Buffer.from(valid);
  badMagic.writeUInt32LE(0x12345678, 0);
  expectRejection(badMagic, "GLTF_BAD_MAGIC");

  const badVersion = Buffer.from(valid);
  badVersion.writeUInt32LE(1, 4);
  expectRejection(badVersion, "GLTF_UNSUPPORTED_VERSION");

  const badLength = Buffer.from(valid);
  badLength.writeUInt32LE(valid.length + 100, 8);
  expectRejection(badLength, "GLTF_TRUNCATED");

  expectRejection(valid.subarray(0, 8), "GLTF_TRUNCATED");
});

test("声称的块长度超出文件时拒绝，而不是读到越界数据", () => {
  const valid = renderFixture("single-box");
  const overrun = Buffer.from(valid);
  overrun.writeUInt32LE(valid.length, 12);
  expectRejection(overrun, "GLTF_TRUNCATED");
});

test("第一个块必须是 JSON", () => {
  const valid = renderFixture("single-box");
  const swapped = Buffer.from(valid);
  swapped.writeUInt32LE(0x004e4942, 16);
  expectRejection(swapped, "GLTF_MISSING_JSON_CHUNK");
});

test("asset.version 必须是 2.0", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  json.asset.version = "1.0";
  expectRejection(packGlb(json, binary), "GLTF_UNSUPPORTED_VERSION");
});

test("外部 buffer URI 一律拒绝，不去碰本地文件系统或网络", () => {
  for (const uri of [
    "fox.bin",
    "./fox.bin",
    "../../../etc/passwd",
    "https://example.com/fox.bin",
    "file:///C:/secrets.bin"
  ]) {
    const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
    json.buffers[0].uri = uri;
    const error = expectRejection(packGlb(json, binary), "GLTF_EXTERNAL_RESOURCE");
    assert.ok(error.message.length > 0);
  }
});

test("data URI 必须是 base64，且长度要和声明一致", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  const good = { ...json, buffers: [{ ...json.buffers[0] }] };
  good.buffers[0].uri = `data:application/octet-stream;base64,${binary.toString("base64")}`;
  assert.equal(parseGltf(Buffer.from(JSON.stringify(good)), { fileName: "x.gltf" }).triangleCount, 12);

  const short = structuredClone(good);
  short.buffers[0].uri = `data:application/octet-stream;base64,${binary.subarray(0, 16).toString("base64")}`;
  expectRejection(Buffer.from(JSON.stringify(short)), "GLTF_BUFFER_LENGTH_MISMATCH", { fileName: "x.gltf" });

  const notBase64 = structuredClone(good);
  notBase64.buffers[0].uri = "data:application/octet-stream,plain-text";
  expectRejection(Buffer.from(JSON.stringify(notBase64)), "GLTF_EXTERNAL_RESOURCE", { fileName: "x.gltf" });
});

test("未实现的必需扩展一律拒绝，并说明是哪一个", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  json.extensionsRequired = ["KHR_draco_mesh_compression"];
  json.extensionsUsed = ["KHR_draco_mesh_compression"];
  const error = expectRejection(packGlb(json, binary), "GLTF_UNSUPPORTED_EXTENSION");
  assert.match(error.message, /KHR_draco_mesh_compression/, "必须说清楚是哪个扩展，而不是只说不支持");
});

test("只在 extensionsUsed 里出现的扩展不阻断解析", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  json.extensionsUsed = ["KHR_materials_emissive_strength"];
  assert.equal(parseGltf(packGlb(json, binary)).triangleCount, 12);
});

test("accessor 越界时拒绝，不截断也不补零", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  const overrun = structuredClone(json);
  overrun.accessors[0].count = 10_000;
  expectRejection(packGlb(overrun, binary), "GLTF_ACCESSOR_OUT_OF_RANGE");

  const offset = structuredClone(json);
  offset.accessors[0].byteOffset = json.bufferViews[0].byteLength;
  expectRejection(packGlb(offset, binary), "GLTF_ACCESSOR_OUT_OF_RANGE");
});

test("bufferView 越界时拒绝", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  const overrun = structuredClone(json);
  overrun.bufferViews[0].byteLength = binary.length + 1024;
  expectRejection(packGlb(overrun, binary), "GLTF_BUFFER_VIEW_OUT_OF_RANGE");

  const missingBuffer = structuredClone(json);
  missingBuffer.bufferViews[0].buffer = 7;
  expectRejection(packGlb(missingBuffer, binary), "GLTF_BUFFER_VIEW_OUT_OF_RANGE");
});

test("索引必须落在顶点数量之内", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  const broken = Buffer.from(binary);
  // 最后一个索引指向一个不存在的顶点。
  broken.writeUInt32LE(999, json.bufferViews[1].byteOffset + 35 * 4);
  expectRejection(packGlb(json, broken), "GLTF_INDEX_OUT_OF_RANGE");
});

test("稀疏 accessor 被明确拒绝，而不是静默忽略成错误几何", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  json.accessors[0].sparse = { count: 1, indices: {}, values: {} };
  expectRejection(packGlb(json, binary), "GLTF_UNSUPPORTED_ACCESSOR");
});

test("位置属性必须是 VEC3 浮点", () => {
  for (const patch of [{ type: "VEC2" }, { componentType: 5123 }]) {
    const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
    Object.assign(json.accessors[0], patch);
    expectRejection(packGlb(json, binary), "GLTF_UNSUPPORTED_ACCESSOR");
  }
});

test("缺少 POSITION 属性的图元被拒绝", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  delete json.meshes[0].primitives[0].attributes.POSITION;
  expectRejection(packGlb(json, binary), "GLTF_MISSING_POSITION");
});

test("点和线图元不是可钩织几何，明确拒绝", () => {
  assert.deepEqual(SUPPORTED_PRIMITIVE_MODES, [4, 5, 6]);
  for (const mode of [0, 1, 2, 3]) {
    const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
    json.meshes[0].primitives[0].mode = mode;
    expectRejection(packGlb(json, binary), "GLTF_UNSUPPORTED_PRIMITIVE_MODE");
  }
});

test("三角带与三角扇保留 mode，交给标准化那一层三角化", () => {
  for (const mode of [5, 6]) {
    const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
    json.meshes[0].primitives[0].mode = mode;
    const document = parseGltf(packGlb(json, binary));
    assert.equal(document.objects[0].primitives[0].mode, mode);
  }
});

test("没有任何可用网格的文件是错误，不是空结果", () => {
  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  json.nodes = [{ name: "Empty" }];
  json.scenes = [{ nodes: [0] }];
  expectRejection(packGlb(json, binary), "GLTF_NO_MESH");
});

test("超过大小与三角面上限时拒绝", () => {
  const huge = Buffer.alloc(MAX_GLTF_BYTES + 1);
  expectRejection(huge, "GLTF_TOO_LARGE");

  const { json, binary } = buildGltfDocument({ objects: [{ name: "X", ...boxMesh() }], materials: [] });
  const many = structuredClone(json);
  many.meshes[0].primitives = Array.from({ length: 20_000 }, () => ({
    attributes: { POSITION: 0 },
    indices: 1,
    mode: 4
  }));
  expectRejection(packGlb(many, binary), "GLTF_TOO_MANY_TRIANGLES");
});

test("节点成环时拒绝，不能无限递归", () => {
  const { json, binary } = buildGltfDocument({
    objects: [
      { name: "A", ...boxMesh() },
      { name: "B", ...boxMesh(), parent: "A" }
    ],
    materials: []
  });
  json.nodes[1].children = [0];
  expectRejection(packGlb(json, binary), "GLTF_NODE_CYCLE");
});

test("错误对象带上稳定的代码，并且不泄漏内部路径", () => {
  const error = expectRejection(Buffer.from("not a model at all"), "GLTF_BAD_MAGIC");
  assert.equal(error.name, "GltfImportError");
  assert.doesNotMatch(error.message, /[A-Za-z]:\\|\/home\/|\/Users\/|node_modules/);
});

test("每个夹具都能被解析器自己读回来", () => {
  for (const name of Object.keys(FIXTURES)) {
    const document = parseGltf(renderFixture(name), { fileName: `${name}.${FIXTURES[name].extension}` });
    assert.ok(document.triangleCount > 0, `${name} 应当有三角面`);
    assert.ok(document.objects.length > 0, `${name} 应当有对象`);
  }
});

test("夹具是确定性的：同一个名字永远产出逐字节相同的文件", () => {
  for (const name of Object.keys(FIXTURES)) {
    assert.deepEqual(renderFixture(name), renderFixture(name), `${name} 必须可复现`);
  }
});

test("两个壳的夹具确实是两个互不相连的壳", () => {
  const document = parseGltf(renderFixture("two-shells"));
  const [primitive] = document.objects[0].primitives;
  assert.equal(primitive.positions.length, 16, "两个长方体各 8 个顶点");
  assert.equal(primitive.indices.length, 72, "两个长方体各 12 个三角形");
});

test("有孔洞的夹具确实少了一个三角形", () => {
  const document = parseGltf(renderFixture("holed-box"));
  assert.equal(document.objects[0].primitives[0].indices.length, 33);
});

test("gltf 文本路径同样拒绝外部 URI", () => {
  const text = JSON.parse(buildGltfText({ objects: [{ name: "X", ...boxMesh() }], materials: [] }).toString("utf8"));
  text.buffers[0].uri = "sibling.bin";
  expectRejection(Buffer.from(JSON.stringify(text)), "GLTF_EXTERNAL_RESOURCE", { fileName: "x.gltf" });
});

test("非 JSON 文本按 gltf 解析时给出明确错误", () => {
  expectRejection(Buffer.from("{ not json"), "GLTF_INVALID_JSON", { fileName: "x.gltf" });
});
