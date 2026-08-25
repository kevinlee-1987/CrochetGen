// 轮廓 → 水密网格（F-02）。
//
// 这个文件的全部价值是一句话：**产出的网格必过门禁，不是碰运气。**
//
// 靠的不是这里的代码有多小心，而是 F-01 的契约挡住了所有生成不出闭合体的输入：
// 封口端半径为 0、中途半径不为 0、t 严格递增。在这三条之上，
// 旋转体的封闭性是**构造出来的**——
//
// - 相邻两环之间铺满四边形（两个三角形），没有缝；
// - 封口端收敛到一个极点，用三角扇铺满；
// - 开口端补一个圆盘，同样用三角扇铺满。
//
// 每条边因此正好被两个三角形共用，`src/stl-preflight.mjs` 那条开放边检查
// 不可能不过。这就是 ADR-007 第 1 条说的「水密性是构造保证的」。
//
// 缠绕方向统一朝外：法线朝外是 C-03 定下的约定，标准化那一层依赖它。

import { buildGlb } from "./glb-writer.mjs";
import { crossSectionAxes } from "./part-shape.mjs";

/** 一圈多少个点。24 与既有球体夹具一致，也是已知能被引擎生成的密度。 */
export const RING_SEGMENTS = 24;

/**
 * 沿主轴切多少段。
 *
 * 不是控制点的个数——控制点只是折线的拐点，段数决定曲面有多平滑。
 * 32 段在 50 毫米量级下每段约 1.5 毫米，比钩针一圈的高度还细，
 * 再密下去图解也表达不出来。
 */
export const AXIAL_SEGMENTS = 32;

// 毫米 → 米。glTF 的长度单位是米，而轮廓是用毫米描述的
// （ADR-004：单位不确定就拒绝，所以这里必须写死一个明确的换算）。
const MM_TO_M = 0.001;

/** 在轮廓折线上取 t 处的半径。控制点之间线性插值。 */
function radiusAt(profile, t) {
  if (t <= profile[0].t) return profile[0].radiusMm;
  const last = profile[profile.length - 1];
  if (t >= last.t) return last.radiusMm;

  for (let index = 1; index < profile.length; index += 1) {
    const previous = profile[index - 1];
    const current = profile[index];
    if (t <= current.t) {
      const span = current.t - previous.t;
      // 契约保证 t 严格递增，所以 span 不会是 0。
      const ratio = (t - previous.t) / span;
      return previous.radiusMm + ((current.radiusMm - previous.radiusMm) * ratio);
    }
  }
  return last.radiusMm;
}

/**
 * 把主轴上的位置与截面上的两个分量，摆回 x/y/z。
 *
 * 横截面按轴名写（ADR-007 第 2 条），所以这里不需要任何「第一个轴是哪个」的约定。
 */
function toVertex(mainAxis, axialM, firstM, secondM) {
  const [first, second] = crossSectionAxes(mainAxis);
  const vertex = { x: 0, y: 0, z: 0 };
  vertex[mainAxis] = axialM;
  vertex[first] = firstM;
  vertex[second] = secondM;
  return [vertex.x, vertex.y, vertex.z];
}

/**
 * 从一条轮廓生成网格。
 *
 * 返回 `{ positions, indices }`，坐标以**米**为单位、主轴居中——
 * 和既有夹具（`sphereMesh`）同一套约定，走的是同一条标准化管线。
 */
export function buildShapeMesh(shape) {
  const { mainAxis, lengthMm, crossSection, profile, caps } = shape;
  const [firstAxis, secondAxis] = crossSectionAxes(mainAxis);
  const firstRatio = crossSection[firstAxis];
  const secondRatio = crossSection[secondAxis];

  const halfLengthM = (lengthMm * MM_TO_M) / 2;
  const positions = [];
  const indices = [];

  // 环所覆盖的 t 区间：封口端不铺环，那里是一个极点。
  const startsClosed = caps.start === "closed";
  const endsClosed = caps.end === "closed";
  const firstRingIndex = startsClosed ? 1 : 0;
  const lastRingIndex = endsClosed ? AXIAL_SEGMENTS - 1 : AXIAL_SEGMENTS;

  const ringStart = new Map();
  for (let step = firstRingIndex; step <= lastRingIndex; step += 1) {
    const t = step / AXIAL_SEGMENTS;
    const radiusM = radiusAt(profile, t) * MM_TO_M;
    const axialM = (t * lengthMm * MM_TO_M) - halfLengthM;
    ringStart.set(step, positions.length);
    for (let segment = 0; segment < RING_SEGMENTS; segment += 1) {
      const angle = (segment / RING_SEGMENTS) * Math.PI * 2;
      positions.push(toVertex(
        mainAxis,
        axialM,
        Math.cos(angle) * radiusM * firstRatio,
        Math.sin(angle) * radiusM * secondRatio
      ));
    }
  }

  // 环与环之间铺四边形。每条纵向边被左右两个三角形共用，没有缝。
  for (let step = firstRingIndex; step < lastRingIndex; step += 1) {
    const lower = ringStart.get(step);
    const upper = ringStart.get(step + 1);
    for (let segment = 0; segment < RING_SEGMENTS; segment += 1) {
      const next = (segment + 1) % RING_SEGMENTS;
      indices.push(lower + segment, lower + next, upper + segment);
      indices.push(lower + next, upper + next, upper + segment);
    }
  }

  /** 用三角扇把一端铺满：封口端收到极点，开口端补一个圆盘。 */
  const capEnd = (atStart) => {
    const step = atStart ? firstRingIndex : lastRingIndex;
    const ring = ringStart.get(step);
    const t = atStart ? 0 : 1;
    const axialM = (t * lengthMm * MM_TO_M) - halfLengthM;
    const centerIndex = positions.length;
    positions.push(toVertex(mainAxis, axialM, 0, 0));

    for (let segment = 0; segment < RING_SEGMENTS; segment += 1) {
      const next = (segment + 1) % RING_SEGMENTS;
      // 两端的绕序相反，法线才都朝外。
      if (atStart) indices.push(centerIndex, ring + next, ring + segment);
      else indices.push(centerIndex, ring + segment, ring + next);
    }
  };

  capEnd(true);
  capEnd(false);

  return { positions, indices };
}

/**
 * 把一份轮廓修订生成成一个 GLB，每个部件一个对象。
 *
 * 对象名就是 `partId`——C-04 的部件映射按对象名整词匹配，
 * 所以生成的模型天然映射得上，不需要人再对一遍。
 */
export function buildShapeGlb(shapes, { materials = [] } = {}) {
  if (!Array.isArray(shapes) || shapes.length === 0) {
    throw new TypeError("至少要有一条轮廓才生成得出模型。");
  }
  return buildGlb({
    objects: shapes.map((shape) => ({
      name: shape.partId,
      ...buildShapeMesh(shape)
    })),
    materials,
    generator: "crochetgen-shape-mesh"
  });
}
