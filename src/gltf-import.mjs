// glTF 2.0 / GLB 解析器，纯 JS 零依赖（ADR-004）。
//
// 这一层只做「如实读出文件里有什么」：节点、局部变换、图元、顶点与索引、材质。
// 变换展平、单位换算、三角化和按对象拆件都在标准化那一层（C-03），
// 这样解析出错和标准化出错永远是两类可以分开定位的问题。
//
// 安全立场：只读文件本身。任何指向外部的资源引用一律拒绝，
// 任何越界读取一律拒绝——不截断、不补零。畸形文件应当报错，不应当产出"差不多"的几何。

const MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

export const MAX_GLTF_BYTES = 25 * 1024 * 1024;
export const MAX_TRIANGLES = 50_000;
// 4=TRIANGLES、5=TRIANGLE_STRIP、6=TRIANGLE_FAN。带和扇的三角化留给 C-03。
export const SUPPORTED_PRIMITIVE_MODES = [4, 5, 6];
// 本阶段不实现任何 glTF 扩展。出现在 extensionsRequired 里就必须拒绝。
export const SUPPORTED_EXTENSIONS = [];

const COMPONENT_TYPES = {
  5120: { bytes: 1, signed: true, integer: true },
  5121: { bytes: 1, signed: false, integer: true },
  5122: { bytes: 2, signed: true, integer: true },
  5123: { bytes: 2, signed: false, integer: true },
  5125: { bytes: 4, signed: false, integer: true },
  5126: { bytes: 4, signed: false, integer: false }
};
const TYPE_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const INDEX_COMPONENT_TYPES = [5121, 5123, 5125];

export class GltfImportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "GltfImportError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new GltfImportError(code, message);
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function identityMatrix() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/** 列主序 4×4 相乘，与 glTF 的 matrix 约定一致。 */
function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

function fromTranslationRotationScale(node) {
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];

  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1
  ];
}

function localMatrixOf(node, index) {
  if (node.matrix !== undefined) {
    if (!Array.isArray(node.matrix) || node.matrix.length !== 16
      || node.matrix.some((entry) => typeof entry !== "number" || !Number.isFinite(entry))) {
      fail("GLTF_INVALID_NODE", `节点 ${index} 的变换矩阵必须是 16 个有限数。`);
    }
    return [...node.matrix];
  }
  for (const [field, length] of [["translation", 3], ["rotation", 4], ["scale", 3]]) {
    const entry = node[field];
    if (entry === undefined) continue;
    if (!Array.isArray(entry) || entry.length !== length
      || entry.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
      fail("GLTF_INVALID_NODE", `节点 ${index} 的 ${field} 必须是 ${length} 个有限数。`);
    }
  }
  return fromTranslationRotationScale(node);
}

function parseGlbContainer(buffer) {
  if (buffer.length < 12) fail("GLTF_TRUNCATED", "GLB 文件太短，连文件头都不完整。");
  if (buffer.readUInt32LE(0) !== MAGIC) fail("GLTF_BAD_MAGIC", "这不是一个 glTF/GLB 文件。");

  const version = buffer.readUInt32LE(4);
  if (version !== 2) fail("GLTF_UNSUPPORTED_VERSION", `只支持 glTF 2.0，文件声明的是版本 ${version}。`);

  const declaredLength = buffer.readUInt32LE(8);
  if (declaredLength !== buffer.length) {
    fail("GLTF_TRUNCATED", "GLB 声明的总长度与实际文件大小不一致。");
  }

  let cursor = 12;
  let json = null;
  let binary = Buffer.alloc(0);
  let first = true;
  while (cursor + 8 <= buffer.length) {
    const chunkLength = buffer.readUInt32LE(cursor);
    const chunkType = buffer.readUInt32LE(cursor + 4);
    cursor += 8;
    // 块长度是文件里写的数字，必须先验证再用它去切。
    if (chunkLength > buffer.length - cursor) {
      fail("GLTF_TRUNCATED", "GLB 数据块声明的长度超出了文件范围。");
    }
    const chunk = buffer.subarray(cursor, cursor + chunkLength);
    cursor += chunkLength;

    if (first) {
      if (chunkType !== CHUNK_JSON) fail("GLTF_MISSING_JSON_CHUNK", "GLB 的第一个数据块必须是 JSON。");
      json = chunk;
      first = false;
    } else if (chunkType === CHUNK_BIN && binary.length === 0) {
      binary = chunk;
    }
    // 规范允许存在其他块，忽略它们是安全的：它们不参与几何。
  }
  if (json === null) fail("GLTF_MISSING_JSON_CHUNK", "GLB 缺少 JSON 数据块。");
  return { json, binary };
}

function parseJsonText(text) {
  try {
    return JSON.parse(text);
  } catch {
    return fail("GLTF_INVALID_JSON", "glTF 文件不是合法的 JSON。");
  }
}

const DATA_URI_PATTERN = /^data:[^,]*;base64,(.*)$/s;

function resolveBuffers(json, embeddedBinary) {
  const declared = Array.isArray(json.buffers) ? json.buffers : [];
  return declared.map((entry, index) => {
    if (!isPlainObject(entry)) fail("GLTF_INVALID_BUFFER", `buffer ${index} 不是结构化对象。`);
    const byteLength = entry.byteLength;
    if (!Number.isInteger(byteLength) || byteLength < 0) {
      fail("GLTF_INVALID_BUFFER", `buffer ${index} 的 byteLength 不合法。`);
    }

    if (entry.uri === undefined) {
      // 没有 uri 的 buffer 指的是 GLB 的 BIN 块。
      if (embeddedBinary.length < byteLength) {
        fail("GLTF_BUFFER_LENGTH_MISMATCH", `buffer ${index} 声明的长度超过了 GLB 内嵌数据。`);
      }
      return embeddedBinary.subarray(0, byteLength);
    }

    if (typeof entry.uri !== "string") fail("GLTF_INVALID_BUFFER", `buffer ${index} 的 uri 必须是文本。`);
    const match = DATA_URI_PATTERN.exec(entry.uri);
    if (!match) {
      // 相对路径、绝对路径、http、file 全部走这里。解析器不碰文件系统也不碰网络。
      fail(
        "GLTF_EXTERNAL_RESOURCE",
        `buffer ${index} 引用了外部资源，只接受文件自身内嵌的数据。请导出为自包含的 GLB 或内嵌 base64 的 glTF。`
      );
    }
    const decoded = Buffer.from(match[1], "base64");
    if (decoded.length !== byteLength) {
      fail("GLTF_BUFFER_LENGTH_MISMATCH", `buffer ${index} 的实际长度与声明的 byteLength 不一致。`);
    }
    return decoded;
  });
}

function resolveBufferView(json, buffers, index) {
  const views = Array.isArray(json.bufferViews) ? json.bufferViews : [];
  const view = views[index];
  if (!isPlainObject(view)) fail("GLTF_BUFFER_VIEW_OUT_OF_RANGE", `bufferView ${index} 不存在。`);

  const bufferIndex = view.buffer;
  if (!Number.isInteger(bufferIndex) || bufferIndex < 0 || bufferIndex >= buffers.length) {
    fail("GLTF_BUFFER_VIEW_OUT_OF_RANGE", `bufferView ${index} 指向了不存在的 buffer。`);
  }
  const byteOffset = view.byteOffset ?? 0;
  const byteLength = view.byteLength;
  if (!Number.isInteger(byteOffset) || byteOffset < 0
    || !Number.isInteger(byteLength) || byteLength < 0) {
    fail("GLTF_BUFFER_VIEW_OUT_OF_RANGE", `bufferView ${index} 的偏移或长度不合法。`);
  }
  const buffer = buffers[bufferIndex];
  if (byteOffset + byteLength > buffer.length) {
    fail("GLTF_BUFFER_VIEW_OUT_OF_RANGE", `bufferView ${index} 超出了它所在 buffer 的范围。`);
  }
  return {
    data: buffer.subarray(byteOffset, byteOffset + byteLength),
    byteStride: view.byteStride ?? null,
    byteLength
  };
}

function readComponent(data, offset, componentType) {
  switch (componentType) {
    case 5120: return data.readInt8(offset);
    case 5121: return data.readUInt8(offset);
    case 5122: return data.readInt16LE(offset);
    case 5123: return data.readUInt16LE(offset);
    case 5125: return data.readUInt32LE(offset);
    case 5126: return data.readFloatLE(offset);
    default: return fail("GLTF_UNSUPPORTED_ACCESSOR", `不支持的分量类型 ${componentType}。`);
  }
}

function readAccessor(json, buffers, index, { expectType, expectComponentTypes, label }) {
  const accessors = Array.isArray(json.accessors) ? json.accessors : [];
  const accessor = accessors[index];
  if (!isPlainObject(accessor)) fail("GLTF_ACCESSOR_OUT_OF_RANGE", `accessor ${index} 不存在。`);

  // 稀疏 accessor 会用补丁覆盖部分数据。不实现却照常读基础数据会得到一份
  // 看起来正常、实际错误的几何——这比报错危险得多，所以明确拒绝。
  if (accessor.sparse !== undefined) {
    fail("GLTF_UNSUPPORTED_ACCESSOR", `${label} 使用了稀疏 accessor，本阶段不支持。`);
  }
  if (!Object.hasOwn(TYPE_COMPONENTS, accessor.type)) {
    fail("GLTF_UNSUPPORTED_ACCESSOR", `${label} 的类型 ${accessor.type} 不支持。`);
  }
  if (expectType && accessor.type !== expectType) {
    fail("GLTF_UNSUPPORTED_ACCESSOR", `${label} 必须是 ${expectType}，实际是 ${accessor.type}。`);
  }
  const component = COMPONENT_TYPES[accessor.componentType];
  if (!component) {
    fail("GLTF_UNSUPPORTED_ACCESSOR", `${label} 的分量类型 ${accessor.componentType} 不支持。`);
  }
  if (expectComponentTypes && !expectComponentTypes.includes(accessor.componentType)) {
    fail("GLTF_UNSUPPORTED_ACCESSOR", `${label} 的分量类型 ${accessor.componentType} 不适用于此处。`);
  }
  const count = accessor.count;
  if (!Number.isInteger(count) || count < 1) {
    fail("GLTF_ACCESSOR_OUT_OF_RANGE", `${label} 的元素数量不合法。`);
  }

  if (accessor.bufferView === undefined) {
    fail("GLTF_UNSUPPORTED_ACCESSOR", `${label} 没有 bufferView，本阶段不支持零填充 accessor。`);
  }
  const view = resolveBufferView(json, buffers, accessor.bufferView);
  const components = TYPE_COMPONENTS[accessor.type];
  const elementBytes = components * component.bytes;
  const stride = view.byteStride ?? elementBytes;
  if (stride < elementBytes) {
    fail("GLTF_ACCESSOR_OUT_OF_RANGE", `${label} 的 byteStride 小于单个元素的大小。`);
  }
  const byteOffset = accessor.byteOffset ?? 0;
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    fail("GLTF_ACCESSOR_OUT_OF_RANGE", `${label} 的 byteOffset 不合法。`);
  }
  // 最后一个元素的末尾也必须落在 bufferView 之内。差一个字节都拒绝。
  const required = byteOffset + (count - 1) * stride + elementBytes;
  if (required > view.byteLength) {
    fail("GLTF_ACCESSOR_OUT_OF_RANGE", `${label} 要读取的数据超出了它所在 bufferView 的范围。`);
  }

  const values = [];
  for (let element = 0; element < count; element += 1) {
    const base = byteOffset + element * stride;
    if (components === 1) {
      values.push(readComponent(view.data, base, accessor.componentType));
      continue;
    }
    const tuple = [];
    for (let component_ = 0; component_ < components; component_ += 1) {
      tuple.push(readComponent(view.data, base + component_ * component.bytes, accessor.componentType));
    }
    values.push(tuple);
  }
  return values;
}

function toHex(factor) {
  const channel = (value) => {
    const clamped = Math.min(1, Math.max(0, value));
    return Math.round(clamped * 255).toString(16).padStart(2, "0");
  };
  return `#${channel(factor[0])}${channel(factor[1])}${channel(factor[2])}`;
}

function readMaterials(json) {
  const declared = Array.isArray(json.materials) ? json.materials : [];
  return declared.map((material, index) => {
    const factor = material?.pbrMetallicRoughness?.baseColorFactor;
    const usable = Array.isArray(factor)
      && factor.length >= 3
      && factor.slice(0, 3).every((value) => typeof value === "number" && Number.isFinite(value));
    return {
      index,
      name: typeof material?.name === "string" && material.name.length ? material.name : null,
      // 读不到基础色就是 null。拿一个默认色顶上会让下游以为颜色是确定的。
      baseColorHex: usable ? toHex(factor) : null
    };
  });
}

/** 深度优先遍历场景，记录每个带网格的节点及其父节点。成环即拒绝。 */
function collectMeshNodes(json) {
  const nodes = Array.isArray(json.nodes) ? json.nodes : [];
  const scenes = Array.isArray(json.scenes) ? json.scenes : [];
  const sceneIndex = Number.isInteger(json.scene) ? json.scene : 0;
  const roots = Array.isArray(scenes[sceneIndex]?.nodes)
    ? scenes[sceneIndex].nodes
    : nodes.map((_, index) => index);

  const collected = [];
  const onPath = new Set();
  const visit = (index, parentIndex) => {
    if (!Number.isInteger(index) || index < 0 || index >= nodes.length) {
      fail("GLTF_INVALID_NODE", `场景引用了不存在的节点 ${index}。`);
    }
    if (onPath.has(index)) fail("GLTF_NODE_CYCLE", "节点层级中存在环。");
    onPath.add(index);

    const node = nodes[index];
    if (!isPlainObject(node)) fail("GLTF_INVALID_NODE", `节点 ${index} 不是结构化对象。`);
    if (node.mesh !== undefined) {
      collected.push({ nodeIndex: index, parentIndex, node });
    }
    for (const child of node.children ?? []) visit(child, index);

    onPath.delete(index);
  };
  for (const root of roots) visit(root, null);
  return collected;
}

/**
 * 解析一个 GLB 或 glTF 文件。
 * `fileName` 只用来决定按哪种容器解析；后缀不可信时以内容为准（GLB 魔数优先）。
 */
export function parseGltf(input, { fileName = "" } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length > MAX_GLTF_BYTES) {
    fail("GLTF_TOO_LARGE", `模型文件超过 ${Math.round(MAX_GLTF_BYTES / 1024 / 1024)} MB 上限。`);
  }
  if (buffer.length === 0) fail("GLTF_TRUNCATED", "模型文件是空的。");

  const looksLikeGlb = buffer.length >= 4 && buffer.readUInt32LE(0) === MAGIC;
  const treatAsText = !looksLikeGlb && (fileName.toLowerCase().endsWith(".gltf") || buffer[0] === 0x7b);

  let json;
  let embeddedBinary = Buffer.alloc(0);
  let format;
  if (looksLikeGlb) {
    const container = parseGlbContainer(buffer);
    json = parseJsonText(container.json.toString("utf8"));
    embeddedBinary = container.binary;
    format = "glb";
  } else if (treatAsText) {
    json = parseJsonText(buffer.toString("utf8"));
    format = "gltf";
  } else {
    fail("GLTF_BAD_MAGIC", "这不是一个 glTF/GLB 文件。");
  }

  if (!isPlainObject(json)) fail("GLTF_INVALID_JSON", "glTF 根节点必须是对象。");
  if (json.asset?.version !== "2.0") {
    fail("GLTF_UNSUPPORTED_VERSION", `只支持 glTF 2.0，文件声明的是 ${json.asset?.version ?? "未知版本"}。`);
  }

  // 只说"不支持扩展"没用，必须说清楚是哪一个，用户才知道导出时要关掉什么。
  const required = Array.isArray(json.extensionsRequired) ? json.extensionsRequired : [];
  const missing = required.filter((name) => !SUPPORTED_EXTENSIONS.includes(name));
  if (missing.length) {
    fail("GLTF_UNSUPPORTED_EXTENSION", `文件要求以下 glTF 扩展，本阶段不支持：${missing.join("、")}。`);
  }

  const buffers = resolveBuffers(json, embeddedBinary);
  const materials = readMaterials(json);
  const meshNodes = collectMeshNodes(json);
  if (!meshNodes.length) fail("GLTF_NO_MESH", "文件里没有任何网格对象。");

  const meshes = Array.isArray(json.meshes) ? json.meshes : [];
  let triangleCount = 0;
  const objects = meshNodes.map(({ nodeIndex, parentIndex, node }) => {
    const mesh = meshes[node.mesh];
    if (!isPlainObject(mesh)) fail("GLTF_NO_MESH", `节点 ${nodeIndex} 指向了不存在的网格。`);
    const primitives = Array.isArray(mesh.primitives) ? mesh.primitives : [];
    if (!primitives.length) fail("GLTF_NO_MESH", `网格 ${node.mesh} 没有任何图元。`);

    const parsed = primitives.map((primitive, primitiveIndex) => {
      const label = `节点 ${nodeIndex} 的图元 ${primitiveIndex}`;
      const mode = primitive.mode ?? 4;
      if (!SUPPORTED_PRIMITIVE_MODES.includes(mode)) {
        fail(
          "GLTF_UNSUPPORTED_PRIMITIVE_MODE",
          `${label} 是点或线（mode ${mode}），不是可钩织的面几何。`
        );
      }
      const positionAccessor = primitive.attributes?.POSITION;
      if (positionAccessor === undefined) {
        fail("GLTF_MISSING_POSITION", `${label} 缺少 POSITION 属性。`);
      }
      const positions = readAccessor(json, buffers, positionAccessor, {
        expectType: "VEC3",
        expectComponentTypes: [5126],
        label: `${label} 的 POSITION`
      });

      let indices;
      if (primitive.indices === undefined) {
        indices = positions.map((_, index) => index);
      } else {
        indices = readAccessor(json, buffers, primitive.indices, {
          expectType: "SCALAR",
          expectComponentTypes: INDEX_COMPONENT_TYPES,
          label: `${label} 的索引`
        });
        for (const index of indices) {
          if (index >= positions.length) {
            fail("GLTF_INDEX_OUT_OF_RANGE", `${label} 的索引指向了不存在的顶点。`);
          }
        }
      }

      // 带和扇的三角形数各是 count-2，这里只用来卡上限，真正的三角化在 C-03。
      triangleCount += mode === 4 ? Math.floor(indices.length / 3) : Math.max(0, indices.length - 2);
      if (triangleCount > MAX_TRIANGLES) {
        fail("GLTF_TOO_MANY_TRIANGLES", `模型超过 ${MAX_TRIANGLES} 个三角面的上限。`);
      }

      return {
        mode,
        materialIndex: Number.isInteger(primitive.material) ? primitive.material : null,
        positions,
        indices
      };
    });

    return {
      nodeIndex,
      parentIndex,
      // 读不到名字就是 null，不用索引编一个出来。
      name: typeof node.name === "string" && node.name.length ? node.name : null,
      meshIndex: node.mesh,
      localMatrix: localMatrixOf(node, nodeIndex),
      primitives: parsed
    };
  });

  return {
    format,
    generator: typeof json.asset?.generator === "string" ? json.asset.generator : null,
    objects,
    materials,
    triangleCount
  };
}
