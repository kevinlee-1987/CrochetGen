// 模型标准化管线（C-03）：把解析出来的 glTF 文档变成既有图解引擎能吃的东西。
//
// 顺序是固定的：展平层级 → 三角化 → 应用世界变换 → 单位换算 → 轴归一 → 按对象拆件 → 连通性统计。
// 每一步都可能改变几何，所以每一步都必须是可解释的：
// 换算系数来自用户显式指定的单位，轴转换记下源朝向，被丢弃的退化三角形要计数。
//
// 这一层不做门禁判定。它只如实报告 shellCount、包围盒和三角面数，
// 由 C-07 把这些事实翻译成五档分类——事实和结论分开，出问题时能分别定位。

import { createHash } from "node:crypto";

import { unitScaleToMm } from "./model-asset.mjs";

export const NORMALIZER = Object.freeze({ name: "builtin", version: "1.0.0" });

export class ModelNormalizeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ModelNormalizeError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new ModelNormalizeError(code, message);
};

/** 列主序 4×4 相乘，与 glTF 约定一致。 */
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

function applyMatrix(matrix, [x, y, z]) {
  return [
    matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]
  ];
}

/** 只看左上 3×3 的行列式：负数说明变换含镜像，缠绕方向会被翻转。 */
function upperDeterminant(m) {
  return (
    m[0] * (m[5] * m[10] - m[9] * m[6])
    - m[4] * (m[1] * m[10] - m[9] * m[2])
    + m[8] * (m[1] * m[6] - m[5] * m[2])
  );
}

/**
 * 把祖先链上的局部矩阵依次乘到自己的局部矩阵上。
 * 解析器给出的 ancestorMatrices 包含不带网格的空节点，
 * 所以像 Blender 的 Empty 这类纯变换父节点不会被漏掉。
 */
function flattenTransforms(objects) {
  return objects.map((object) => {
    const chain = [...(object.ancestorMatrices ?? []), object.localMatrix];
    const worldTransform = chain.reduce(
      (accumulated, local) => (accumulated === null ? [...local] : multiply(accumulated, local)),
      null
    );
    return { object, worldTransform };
  });
}

/**
 * 把一个图元的索引展开成三角形。
 * 带和扇的缠绕规则是规范定死的：奇数号带三角形必须换序，否则法向一正一反。
 */
function toTriangles(primitive) {
  const { mode, indices } = primitive;
  const triangles = [];
  if (mode === 4) {
    for (let index = 0; index + 2 < indices.length; index += 3) {
      triangles.push([indices[index], indices[index + 1], indices[index + 2]]);
    }
    return triangles;
  }
  if (mode === 5) {
    for (let index = 0; index + 2 < indices.length; index += 1) {
      triangles.push(index % 2 === 0
        ? [indices[index], indices[index + 1], indices[index + 2]]
        : [indices[index + 1], indices[index], indices[index + 2]]);
    }
    return triangles;
  }
  // mode === 6，三角扇
  for (let index = 1; index + 1 < indices.length; index += 1) {
    triangles.push([indices[0], indices[index], indices[index + 1]]);
  }
  return triangles;
}

// 顶点按固定精度取整后再比较，避免浮点噪声把一个闭合壳拆成两个。
// 1e-6 毫米远小于任何钩织尺度，不会把真正分开的结构粘起来。
const VERTEX_EPSILON = 1e6;

function vertexKey([x, y, z]) {
  const round = (value) => Math.round(value * VERTEX_EPSILON) / VERTEX_EPSILON;
  return `${round(x)},${round(y)},${round(z)}`;
}

/** 并查集统计连通体数量。共享顶点即相连。 */
function countShells(triangles) {
  const ids = new Map();
  const parents = [];
  const idFor = (vertex) => {
    const key = vertexKey(vertex);
    if (!ids.has(key)) {
      ids.set(key, parents.length);
      parents.push(parents.length);
    }
    return ids.get(key);
  };
  const find = (id) => {
    let root = id;
    while (parents[root] !== root) root = parents[root];
    while (parents[id] !== id) {
      const next = parents[id];
      parents[id] = root;
      id = next;
    }
    return root;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parents[rootB] = rootA;
  };

  for (const [a, b, c] of triangles) {
    const ia = idFor(a);
    const ib = idFor(b);
    const ic = idFor(c);
    union(ia, ib);
    union(ib, ic);
  }
  const roots = new Set();
  for (let id = 0; id < parents.length; id += 1) roots.add(find(id));
  return roots.size;
}

function normal([a, b, c]) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0]
  ];
  const length = Math.hypot(n[0], n[1], n[2]);
  return length === 0 ? [0, 0, 0] : n.map((value) => value / length);
}

// 固定小数位输出：产物哈希必须只取决于几何，不取决于宿主的浮点打印习惯。
function stlNumber(value) {
  const fixed = (Object.is(value, -0) ? 0 : value).toFixed(6);
  return fixed === "-0.000000" ? "0.000000" : fixed;
}

function toAsciiStl(name, triangles) {
  const lines = [`solid ${name}`];
  for (const triangle of triangles) {
    lines.push(`  facet normal ${normal(triangle).map(stlNumber).join(" ")}`, "    outer loop");
    for (const vertex of triangle) lines.push(`      vertex ${vertex.map(stlNumber).join(" ")}`);
    lines.push("    endloop", "  endfacet");
  }
  lines.push(`endsolid ${name}`, "");
  return Buffer.from(lines.join("\n"), "utf8");
}

/**
 * 标准化一个已解析的 glTF 文档。
 *
 * `sourceUnit` 必须由调用方显式给出，`unknown` 直接拒绝：
 * 单位猜错不会产生一个"差不多"的结果，而是让整套尺寸和 gauge 一起失真（ADR-004）。
 * `upAxis` 是源文件的朝向，产物统一转成 Y 轴向上。
 */
export function normalizeModel(document, { sourceUnit, upAxis = "y" } = {}) {
  const scale = unitScaleToMm(sourceUnit);
  if (scale === null || scale === undefined) {
    fail(
      "NORMALIZE_UNIT_UNKNOWN",
      "源单位未确定，无法换算成毫米。请先显式指定模型的长度单位再继续。"
    );
  }
  if (!["y", "z"].includes(upAxis)) {
    fail("NORMALIZE_UNSUPPORTED_AXIS", `上方向轴只支持 y 或 z，收到的是 ${upAxis}。`);
  }

  const flattened = flattenTransforms(document.objects);
  const objects = [];
  const parts = [];

  flattened.forEach(({ object, worldTransform }, index) => {
    // 拆件需要一个稳定的键。源文件没给名字时补一个，但要让人看得出是系统补的。
    const namedInSource = typeof object.name === "string" && object.name.length > 0;
    const name = namedInSource ? object.name : `object-${index}`;

    const mirrored = upperDeterminant(worldTransform) < 0;
    const triangles = [];
    let dropped = 0;

    for (const primitive of object.primitives) {
      for (const [ia, ib, ic] of toTriangles(primitive)) {
        // 索引退化的三角形是编码产物（带的重启常这么写），不是几何。
        // 丢掉它是对的，但必须计数——静默处理会让下游以为面数本来就是这样。
        if (ia === ib || ib === ic || ia === ic) {
          dropped += 1;
          continue;
        }
        const corners = [ia, ib, ic].map((vertexIndex) => {
          const world = applyMatrix(worldTransform, primitive.positions[vertexIndex]);
          const scaled = world.map((value) => value * scale);
          // 统一到 Y 轴向上：绕 X 轴转 -90 度，(x, y, z) → (x, z, -y)。
          return upAxis === "z" ? [scaled[0], scaled[2], -scaled[1]] : scaled;
        });
        // 含镜像的变换会把缠绕方向翻过来，不换回去整个模型的法向就朝内。
        triangles.push(mirrored ? [corners[0], corners[2], corners[1]] : corners);
      }
    }

    if (!triangles.length) {
      fail("NORMALIZE_EMPTY_PART", `对象「${name}」标准化后没有任何三角形。`);
    }

    const minimum = [Infinity, Infinity, Infinity];
    const maximum = [-Infinity, -Infinity, -Infinity];
    for (const triangle of triangles) {
      for (const vertex of triangle) {
        for (let axis = 0; axis < 3; axis += 1) {
          minimum[axis] = Math.min(minimum[axis], vertex[axis]);
          maximum[axis] = Math.max(maximum[axis], vertex[axis]);
        }
      }
    }
    const boundingBoxMm = {
      x: maximum[0] - minimum[0],
      y: maximum[1] - minimum[1],
      z: maximum[2] - minimum[2]
    };
    if (["x", "y", "z"].some((axis) => !(boundingBoxMm[axis] > 0))) {
      fail("NORMALIZE_FLAT_PART", `对象「${name}」在某个方向上厚度为零，钩不出实体。`);
    }

    const materialSlots = [...new Set(
      object.primitives
        .map((primitive) => document.materials[primitive.materialIndex]?.name)
        .filter((slot) => typeof slot === "string" && slot.length > 0)
    )];

    objects.push({
      name,
      namedInSource,
      meshIndex: object.meshIndex,
      primitiveCount: object.primitives.length,
      materialSlots,
      triangleCount: triangles.length,
      worldTransform
    });

    const stl = toAsciiStl(name, triangles);
    parts.push({
      objectName: name,
      triangleCount: triangles.length,
      droppedDegenerateTriangles: dropped,
      // 事实而非结论：多壳意味着什么由 C-07 判定。
      shellCount: countShells(triangles),
      boundingBoxMm,
      worldTransform,
      stl,
      sha256: createHash("sha256").update(stl).digest("hex")
    });
  });

  return {
    normalizer: NORMALIZER,
    sourceUnit,
    unitScaleToMm: scale,
    sourceUpAxis: upAxis,
    // 产物一律 Y 轴向上，源朝向单独记在 sourceUpAxis 里。
    upAxis: "y",
    objects,
    materials: document.materials.map((material) => ({
      name: material.name,
      baseColorHex: material.baseColorHex
    })),
    parts
  };
}
