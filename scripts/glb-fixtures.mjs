// 确定性 GLB 测试夹具。同一份输入永远产出逐字节相同的文件，
// 所以哈希可以直接写进测试，也可以用来验证标准化产物的可复现性。
//
// 这里刻意只用最基础的几何体：夹具要考的是解析器和门禁，不是造型能力。

const MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const COMPONENT_FLOAT = 5126;
const COMPONENT_UINT = 5125;
const MODE_TRIANGLES = 4;

function align4(value) {
  return (value + 3) & ~3;
}

/**
 * 轴对齐长方体，12 个三角形。顶点按面复制，保证每个面法向独立——
 * 这样它在拓扑上仍是一个闭合连通体，但顶点会被去重逻辑合并，正好用来验证去重。
 */
export function boxMesh({ size = [1, 1, 1], center = [0, 0, 0] } = {}) {
  const [sx, sy, sz] = size.map((value) => value / 2);
  const [cx, cy, cz] = center;
  const corners = [
    [cx - sx, cy - sy, cz - sz],
    [cx + sx, cy - sy, cz - sz],
    [cx + sx, cy + sy, cz - sz],
    [cx - sx, cy + sy, cz - sz],
    [cx - sx, cy - sy, cz + sz],
    [cx + sx, cy - sy, cz + sz],
    [cx + sx, cy + sy, cz + sz],
    [cx - sx, cy + sy, cz + sz]
  ];
  const faces = [
    [0, 3, 2], [0, 2, 1],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6],
    [3, 0, 4], [3, 4, 7]
  ];
  return { positions: corners, indices: faces.flat() };
}

const SPHERE_LONGITUDES = 24;
const SPHERE_LATITUDES = 16;

/**
 * UV 球，与 benchmarks/models 里那批基准模型同构。
 * 长方体过不了 remesher 的主轴切片检查，所以真正要跑通图解的夹具必须是球形。
 * 两极各用一个顶点，避免退化三角形。
 */
export function sphereMesh({ radius = [1, 1, 1] } = {}) {
  // 极点放在 Z 轴上，与 benchmarks/models 里那批已知可生成的球完全同构。
  const at = (phi, theta) => [
    radius[0] * Math.sin(phi) * Math.cos(theta),
    radius[1] * Math.sin(phi) * Math.sin(theta),
    radius[2] * Math.cos(phi)
  ];

  const positions = [at(0, 0)];
  const rings = [];
  for (let latitude = 1; latitude < SPHERE_LATITUDES; latitude += 1) {
    const ring = [];
    const phi = Math.PI * latitude / SPHERE_LATITUDES;
    for (let longitude = 0; longitude < SPHERE_LONGITUDES; longitude += 1) {
      const theta = 2 * Math.PI * longitude / SPHERE_LONGITUDES;
      ring.push(positions.push(at(phi, theta)) - 1);
    }
    rings.push(ring);
  }
  const bottom = positions.push(at(Math.PI, 0)) - 1;

  const faces = [];
  for (let longitude = 0; longitude < SPHERE_LONGITUDES; longitude += 1) {
    const next = (longitude + 1) % SPHERE_LONGITUDES;
    faces.push([0, rings[0][longitude], rings[0][next]]);
  }
  for (let index = 0; index < rings.length - 1; index += 1) {
    const upper = rings[index];
    const lower = rings[index + 1];
    for (let longitude = 0; longitude < SPHERE_LONGITUDES; longitude += 1) {
      const next = (longitude + 1) % SPHERE_LONGITUDES;
      faces.push([upper[longitude], lower[longitude], lower[next]]);
      faces.push([upper[longitude], lower[next], upper[next]]);
    }
  }
  const lastRing = rings.at(-1);
  for (let longitude = 0; longitude < SPHERE_LONGITUDES; longitude += 1) {
    const next = (longitude + 1) % SPHERE_LONGITUDES;
    faces.push([bottom, lastRing[next], lastRing[longitude]]);
  }
  return { positions, indices: faces.flat() };
}

const TORUS_MAJOR_SEGMENTS = 24;
const TORUS_MINOR_SEGMENTS = 12;

/**
 * 圆环。闭合、流形、单连通体，但欧拉特征是 0 而不是 2——
 * 连续螺旋短针表达不了贯通孔洞，门禁应当判 unsupported。
 * 测试集必须真的覆盖这一档，否则"所有模型都被正确分类"是句空话。
 */
export function torusMesh({ major = 0.05, minor = 0.015 } = {}) {
  const positions = [];
  for (let i = 0; i < TORUS_MAJOR_SEGMENTS; i += 1) {
    const theta = 2 * Math.PI * i / TORUS_MAJOR_SEGMENTS;
    for (let j = 0; j < TORUS_MINOR_SEGMENTS; j += 1) {
      const phi = 2 * Math.PI * j / TORUS_MINOR_SEGMENTS;
      const radius = major + minor * Math.cos(phi);
      positions.push([radius * Math.cos(theta), radius * Math.sin(theta), minor * Math.sin(phi)]);
    }
  }
  const at = (i, j) => (i % TORUS_MAJOR_SEGMENTS) * TORUS_MINOR_SEGMENTS + (j % TORUS_MINOR_SEGMENTS);
  const indices = [];
  for (let i = 0; i < TORUS_MAJOR_SEGMENTS; i += 1) {
    for (let j = 0; j < TORUS_MINOR_SEGMENTS; j += 1) {
      indices.push(at(i, j), at(i + 1, j), at(i + 1, j + 1));
      indices.push(at(i, j), at(i + 1, j + 1), at(i, j + 1));
    }
  }
  return { positions, indices };
}

/** 两个互不相连的长方体放在同一个 mesh 里：门禁应当判 resplit。 */
export function twoShellMesh() {
  const left = boxMesh({ size: [1, 1, 1], center: [-2, 0, 0] });
  const right = boxMesh({ size: [1, 1, 1], center: [2, 0, 0] });
  return {
    positions: [...left.positions, ...right.positions],
    indices: [...left.indices, ...right.indices.map((index) => index + left.positions.length)]
  };
}

/** 缺一个三角形的长方体：闭合性检查应当发现孔洞。 */
export function holedMesh() {
  const box = boxMesh();
  return { positions: box.positions, indices: box.indices.slice(0, box.indices.length - 3) };
}

function writeMeshBuffers(objects) {
  const chunks = [];
  const accessors = [];
  const bufferViews = [];
  let offset = 0;

  const push = (buffer, target) => {
    const padded = align4(offset);
    if (padded > offset) {
      chunks.push(Buffer.alloc(padded - offset));
      offset = padded;
    }
    chunks.push(buffer);
    const view = { buffer: 0, byteOffset: offset, byteLength: buffer.length, ...(target ? { target } : {}) };
    offset += buffer.length;
    bufferViews.push(view);
    return bufferViews.length - 1;
  };

  for (const object of objects) {
    const positions = Buffer.alloc(object.positions.length * 12);
    const minimum = [Infinity, Infinity, Infinity];
    const maximum = [-Infinity, -Infinity, -Infinity];
    object.positions.forEach((vertex, index) => {
      vertex.forEach((value, axis) => {
        positions.writeFloatLE(value, index * 12 + axis * 4);
        minimum[axis] = Math.min(minimum[axis], value);
        maximum[axis] = Math.max(maximum[axis], value);
      });
    });
    const positionView = push(positions, 34962);
    accessors.push({
      bufferView: positionView,
      componentType: COMPONENT_FLOAT,
      count: object.positions.length,
      type: "VEC3",
      min: minimum,
      max: maximum
    });

    const indices = Buffer.alloc(object.indices.length * 4);
    object.indices.forEach((value, index) => indices.writeUInt32LE(value, index * 4));
    const indexView = push(indices, 34963);
    accessors.push({
      bufferView: indexView,
      componentType: COMPONENT_UINT,
      count: object.indices.length,
      type: "SCALAR"
    });
  }

  return { binary: Buffer.concat(chunks), accessors, bufferViews };
}

/**
 * 从一份对象规格构造完整的 glTF JSON 与二进制块。
 * `objects[].matrix` 若给出则作为节点局部变换，`parent` 用于制造节点层级。
 */
export function buildGltfDocument({ objects, materials = [], generator = "crochetgen-fixture", extras = {} }) {
  const { binary, accessors, bufferViews } = writeMeshBuffers(objects);

  const meshes = objects.map((object, index) => ({
    name: `${object.name}_mesh`,
    primitives: [{
      attributes: { POSITION: index * 2 },
      indices: index * 2 + 1,
      mode: object.mode ?? MODE_TRIANGLES,
      ...(object.materialIndex === undefined ? {} : { material: object.materialIndex })
    }]
  }));

  const nodes = objects.map((object, index) => ({
    name: object.name,
    mesh: index,
    ...(object.matrix ? { matrix: object.matrix } : {}),
    ...(object.translation ? { translation: object.translation } : {}),
    ...(object.scale ? { scale: object.scale } : {})
  }));

  // 子节点挂到父节点下，制造需要展平的层级。
  const rootNodes = [];
  objects.forEach((object, index) => {
    if (!object.parent) {
      rootNodes.push(index);
      return;
    }
    const parentIndex = objects.findIndex((candidate) => candidate.name === object.parent);
    if (parentIndex < 0) throw new Error(`fixture parent not found: ${object.parent}`);
    nodes[parentIndex].children = [...(nodes[parentIndex].children ?? []), index];
  });

  const json = {
    asset: { version: "2.0", generator },
    scene: 0,
    scenes: [{ nodes: rootNodes }],
    nodes,
    meshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binary.length }],
    ...(materials.length
      ? {
        materials: materials.map((material) => ({
          name: material.name,
          // 没给基础色就不写 pbrMetallicRoughness——真实文件里"没设颜色"
          // 和"颜色是白色"是两回事，夹具不能替作者做决定。
          ...(material.baseColorFactor
            ? { pbrMetallicRoughness: { baseColorFactor: material.baseColorFactor } }
            : {})
        }))
      }
      : {}),
    ...extras
  };

  return { json, binary };
}

/** 打包成 GLB 容器。JSON 块用空格补齐，BIN 块用零补齐，都是规范要求。 */
export function packGlb(json, binary) {
  const jsonText = Buffer.from(JSON.stringify(json), "utf8");
  const jsonChunk = Buffer.alloc(align4(jsonText.length), 0x20);
  jsonText.copy(jsonChunk);

  const binChunk = Buffer.alloc(align4(binary.length), 0);
  binary.copy(binChunk);

  const totalLength = 12 + 8 + jsonChunk.length + (binChunk.length ? 8 + binChunk.length : 0);
  const output = Buffer.alloc(totalLength);
  let cursor = 0;
  output.writeUInt32LE(MAGIC, cursor); cursor += 4;
  output.writeUInt32LE(2, cursor); cursor += 4;
  output.writeUInt32LE(totalLength, cursor); cursor += 4;

  output.writeUInt32LE(jsonChunk.length, cursor); cursor += 4;
  output.writeUInt32LE(CHUNK_JSON, cursor); cursor += 4;
  jsonChunk.copy(output, cursor); cursor += jsonChunk.length;

  if (binChunk.length) {
    output.writeUInt32LE(binChunk.length, cursor); cursor += 4;
    output.writeUInt32LE(CHUNK_BIN, cursor); cursor += 4;
    binChunk.copy(output, cursor);
  }
  return output;
}

export function buildGlb(spec) {
  const { json, binary } = buildGltfDocument(spec);
  return packGlb(json, binary);
}

/** 内嵌 base64 buffer 的 .gltf 文本，用来验证非 GLB 这条路径。 */
export function buildGltfText(spec) {
  const { json, binary } = buildGltfDocument(spec);
  json.buffers[0].uri = `data:application/octet-stream;base64,${binary.toString("base64")}`;
  return Buffer.from(JSON.stringify(json, null, 2), "utf8");
}

const ORANGE = { name: "Orange", baseColorFactor: [0.788, 0.408, 0.196, 1] };
const CREAM = { name: "Cream", baseColorFactor: [0.949, 0.894, 0.808, 1] };

export const FIXTURES = {
  // 单个闭合长方体，最简单的可生成模型。
  "single-box": {
    extension: "glb",
    spec: {
      objects: [{ name: "Body", ...boxMesh({ size: [0.12, 0.13, 0.11] }), materialIndex: 0 }],
      materials: [ORANGE]
    }
  },
  // 两个对象、两种材质：验证按对象拆件与颜色语义提取。
  "two-objects": {
    extension: "glb",
    spec: {
      objects: [
        { name: "Body", ...boxMesh({ size: [0.12, 0.13, 0.11] }), materialIndex: 0 },
        {
          name: "Head",
          ...boxMesh({ size: [0.092, 0.086, 0.088] }),
          materialIndex: 1,
          translation: [0, 0.11, 0]
        }
      ],
      materials: [ORANGE, CREAM]
    }
  },
  // 子节点挂在父节点下并各自带变换：验证层级展平。
  "nested-transform": {
    extension: "glb",
    spec: {
      objects: [
        { name: "Root", ...boxMesh({ size: [0.1, 0.1, 0.1] }), scale: [2, 2, 2] },
        {
          name: "Child",
          ...boxMesh({ size: [0.05, 0.05, 0.05] }),
          parent: "Root",
          translation: [0.1, 0, 0]
        }
      ],
      materials: []
    }
  },
  // 一个对象里两个互不相连的壳：门禁应判 resplit。
  "two-shells": {
    extension: "glb",
    spec: { objects: [{ name: "Blob", ...twoShellMesh() }], materials: [] }
  },
  // 缺一个三角形：闭合性检查应发现孔洞。
  "holed-box": {
    extension: "glb",
    spec: { objects: [{ name: "Leaky", ...holedMesh() }], materials: [] }
  },
  // 认不出名字的对象和材质：应当进入 unmapped，而不是被猜成某个部件。
  "unnamed": {
    extension: "glb",
    spec: {
      objects: [{ name: "Cube.001", ...boxMesh(), materialIndex: 0 }],
      materials: [{ name: "Material.003" }]
    }
  },
  // 球形身体：唯一一个能真正走完既有图解引擎的夹具。
  // 长方体过不了主轴切片检查，所以贯通测试必须用它。
  "sphere-body": {
    extension: "glb",
    spec: {
      objects: [{ name: "Body", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }), materialIndex: 0 }],
      materials: [ORANGE]
    }
  },
  // 细长条冒充接近立方的部件：门禁应当判 regenerate。
  // 绝对尺寸会在生成图解时重新缩放，所以真正说明拿错模型的是比例。
  "wrong-proportions": {
    extension: "glb",
    spec: {
      objects: [{ name: "Body", ...boxMesh({ size: [0.02, 0.3, 0.02] }) }],
      materials: []
    }
  },
  // 贯通孔洞：连续螺旋短针表达不了，门禁应当判 unsupported。
  "torus": {
    extension: "glb",
    spec: { objects: [{ name: "Ring", ...torusMesh() }], materials: [] }
  },
  // 内嵌 base64 buffer 的 .gltf 文本这条路径。
  "embedded-buffer": {
    extension: "gltf",
    spec: { objects: [{ name: "Body", ...boxMesh() }], materials: [] }
  }
};

export function renderFixture(name) {
  const fixture = FIXTURES[name];
  if (!fixture) throw new Error(`unknown fixture: ${name}`);
  return fixture.extension === "gltf" ? buildGltfText(fixture.spec) : buildGlb(fixture.spec);
}
