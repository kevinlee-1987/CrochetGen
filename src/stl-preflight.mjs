import { readFile } from "node:fs/promises";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TRIANGLES = 50_000;
const AXIS_SLICE_COUNT = 21;
const MIN_TRIANGLE_QUALITY = 1e-6;

function counted(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function vertexKey(vertex) {
  return vertex.map((value) => Object.is(value, -0) ? "0" : value.toPrecision(17)).join(",");
}

function normalizedAxis(axis) {
  const values = Array.isArray(axis) && axis.length === 3 ? axis.map(Number) : [0, 0, 1];
  const magnitude = Math.hypot(...values);
  if (!values.every(Number.isFinite) || !(magnitude > 0)) {
    throw new Error("seed_axis must contain three finite numbers and cannot be zero");
  }
  return values.map((value) => value / magnitude);
}

function dot(vertex, axis) {
  return vertex[0] * axis[0] + vertex[1] * axis[1] + vertex[2] * axis[2];
}

function subtract(left, right) {
  return [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
}

function cross(left, right) {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0]
  ];
}

function segmentIntersectsTriangle(start, end, triangle) {
  const direction = subtract(end, start);
  const edge1 = subtract(triangle[1], triangle[0]);
  const edge2 = subtract(triangle[2], triangle[0]);
  const h = cross(direction, edge2);
  const determinant = dot(edge1, h);
  const determinantScale = Math.hypot(...direction) * Math.hypot(...edge1) * Math.hypot(...edge2);
  if (Math.abs(determinant) <= determinantScale * 1e-12) return false;
  const inverse = 1 / determinant;
  const fromVertex = subtract(start, triangle[0]);
  const u = inverse * dot(fromVertex, h);
  const parameterEpsilon = 1e-9;
  if (u < -parameterEpsilon || u > 1 + parameterEpsilon) return false;
  const q = cross(fromVertex, edge1);
  const v = inverse * dot(direction, q);
  if (v < -parameterEpsilon || u + v > 1 + parameterEpsilon) return false;
  const t = inverse * dot(edge2, q);
  return t >= -parameterEpsilon && t <= 1 + parameterEpsilon;
}

function orientation2d(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function pointOnSegment2d(point, start, end, epsilon) {
  return Math.abs(orientation2d(start, end, point)) <= epsilon
    && point[0] >= Math.min(start[0], end[0]) - epsilon
    && point[0] <= Math.max(start[0], end[0]) + epsilon
    && point[1] >= Math.min(start[1], end[1]) - epsilon
    && point[1] <= Math.max(start[1], end[1]) + epsilon;
}

function segmentsIntersect2d(a, b, c, d, epsilon) {
  const abC = orientation2d(a, b, c);
  const abD = orientation2d(a, b, d);
  const cdA = orientation2d(c, d, a);
  const cdB = orientation2d(c, d, b);
  if (((abC > epsilon && abD < -epsilon) || (abC < -epsilon && abD > epsilon))
    && ((cdA > epsilon && cdB < -epsilon) || (cdA < -epsilon && cdB > epsilon))) {
    return true;
  }
  return pointOnSegment2d(c, a, b, epsilon)
    || pointOnSegment2d(d, a, b, epsilon)
    || pointOnSegment2d(a, c, d, epsilon)
    || pointOnSegment2d(b, c, d, epsilon);
}

function pointInTriangle2d(point, triangle, epsilon) {
  const signs = [
    orientation2d(triangle[0], triangle[1], point),
    orientation2d(triangle[1], triangle[2], point),
    orientation2d(triangle[2], triangle[0], point)
  ];
  return signs.every((value) => value >= -epsilon)
    || signs.every((value) => value <= epsilon);
}

function coplanarTrianglesOverlap(left, right) {
  const normal = cross(subtract(left[1], left[0]), subtract(left[2], left[0]));
  const normalMagnitude = Math.hypot(...normal);
  if (!(normalMagnitude > 0)) return false;
  const unitNormal = normal.map((value) => value / normalMagnitude);
  const coordinateScale = Math.max(
    1,
    ...left.flat().map(Math.abs),
    ...right.flat().map(Math.abs)
  );
  const planeEpsilon = coordinateScale * 1e-10;
  if (right.some((vertex) => Math.abs(dot(subtract(vertex, left[0]), unitNormal)) > planeEpsilon)) {
    return false;
  }
  const dropAxis = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
  const project = (vertex) => vertex.filter((_, axis) => axis !== dropAxis);
  const left2d = left.map(project);
  const right2d = right.map(project);
  const epsilon2d = coordinateScale * coordinateScale * 1e-10;
  const edges = [[0, 1], [1, 2], [2, 0]];
  for (const [a, b] of edges) {
    for (const [c, d] of edges) {
      if (segmentsIntersect2d(left2d[a], left2d[b], right2d[c], right2d[d], epsilon2d)) {
        return true;
      }
    }
  }
  return pointInTriangle2d(left2d[0], right2d, epsilon2d)
    || pointInTriangle2d(right2d[0], left2d, epsilon2d);
}

function trianglesIntersect(left, right) {
  const edges = [[0, 1], [1, 2], [2, 0]];
  return edges.some(([start, end]) => segmentIntersectsTriangle(left[start], left[end], right))
    || edges.some(([start, end]) => segmentIntersectsTriangle(right[start], right[end], left))
    || coplanarTrianglesOverlap(left, right);
}

function triangleBounds(triangle) {
  const minimum = [...triangle[0]];
  const maximum = [...triangle[0]];
  for (const vertex of triangle.slice(1)) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis], vertex[axis]);
      maximum[axis] = Math.max(maximum[axis], vertex[axis]);
    }
  }
  return { minimum, maximum };
}

function mergeBounds(items) {
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  for (const item of items) {
    for (let axis = 0; axis < 3; axis += 1) {
      minimum[axis] = Math.min(minimum[axis], item.minimum[axis]);
      maximum[axis] = Math.max(maximum[axis], item.maximum[axis]);
    }
  }
  return { minimum, maximum };
}

function buildBvh(items) {
  const bounds = mergeBounds(items);
  if (items.length <= 8) return { ...bounds, count: items.length, items };
  const extents = bounds.maximum.map((value, axis) => value - bounds.minimum[axis]);
  const axis = extents.indexOf(Math.max(...extents));
  items.sort((left, right) => (
    left.minimum[axis] + left.maximum[axis] - right.minimum[axis] - right.maximum[axis]
  ));
  const middle = Math.floor(items.length / 2);
  return {
    ...bounds,
    count: items.length,
    left: buildBvh(items.slice(0, middle)),
    right: buildBvh(items.slice(middle))
  };
}

function boundsOverlap(left, right, epsilon) {
  return [0, 1, 2].every((axis) => (
    left.minimum[axis] <= right.maximum[axis] + epsilon
    && right.minimum[axis] <= left.maximum[axis] + epsilon
  ));
}

function intersectingLeafPair(left, right, sameLeaf) {
  for (let leftIndex = 0; leftIndex < left.items.length; leftIndex += 1) {
    const rightStart = sameLeaf ? leftIndex + 1 : 0;
    for (let rightIndex = rightStart; rightIndex < right.items.length; rightIndex += 1) {
      const leftItem = left.items[leftIndex];
      const rightItem = right.items[rightIndex];
      if (leftItem.vertexIds.some((id) => rightItem.vertexIds.includes(id))) continue;
      if (!boundsOverlap(leftItem, rightItem, 0)) continue;
      if (trianglesIntersect(leftItem.triangle, rightItem.triangle)) {
        return [leftItem.index, rightItem.index];
      }
    }
  }
  return null;
}

function intersectingNodes(left, right, epsilon) {
  if (!boundsOverlap(left, right, epsilon)) return null;
  if (left.items && right.items) return intersectingLeafPair(left, right, left === right);
  if (!left.items && (right.items || left.count >= right.count)) {
    return intersectingNodes(left.left, right, epsilon)
      ?? intersectingNodes(left.right, right, epsilon);
  }
  return intersectingNodes(left, right.left, epsilon)
    ?? intersectingNodes(left, right.right, epsilon);
}

function findSelfIntersection(triangles, triangleVertexIds) {
  const items = triangles.map((triangle, index) => ({
    index,
    triangle,
    vertexIds: triangleVertexIds[index],
    ...triangleBounds(triangle)
  }));
  const tree = buildBvh(items);
  const diagonal = Math.hypot(...tree.maximum.map((value, axis) => value - tree.minimum[axis]));
  const epsilon = Math.max(diagonal * 1e-12, Number.EPSILON * 64);
  const within = (node) => {
    if (node.items) return intersectingLeafPair(node, node, true);
    return within(node.left)
      ?? within(node.right)
      ?? intersectingNodes(node.left, node.right, epsilon);
  };
  return within(tree);
}

function sliceSegments(triangles, axis, position, epsilon) {
  const segments = [];
  for (const triangle of triangles) {
    const distances = triangle.map((vertex) => dot(vertex, axis) - position);
    if (distances.every((distance) => distance > epsilon)
      || distances.every((distance) => distance < -epsilon)) {
      continue;
    }
    if (distances.every((distance) => Math.abs(distance) <= epsilon)) continue;
    const points = [];
    for (const [leftIndex, rightIndex] of [[0, 1], [1, 2], [2, 0]]) {
      const leftDistance = distances[leftIndex];
      const rightDistance = distances[rightIndex];
      const left = triangle[leftIndex];
      const right = triangle[rightIndex];
      if (Math.abs(leftDistance) <= epsilon) points.push(left);
      if (leftDistance * rightDistance < -(epsilon * epsilon)) {
        const ratio = leftDistance / (leftDistance - rightDistance);
        points.push(left.map((value, coordinate) => (
          value + ratio * (right[coordinate] - value)
        )));
      }
    }
    const unique = [];
    for (const point of points) {
      if (!unique.some((other) => Math.hypot(
        point[0] - other[0], point[1] - other[1], point[2] - other[2]
      ) <= epsilon)) {
        unique.push(point);
      }
    }
    if (unique.length === 2) segments.push(unique);
  }
  return segments;
}

function segmentComponentCount(segments, epsilon) {
  const pointIds = new Map();
  const parents = [];
  const idFor = (point) => {
    const key = point.map((value) => Math.round(value / epsilon)).join(",");
    if (!pointIds.has(key)) {
      pointIds.set(key, pointIds.size);
      parents.push(parents.length);
    }
    return pointIds.get(key);
  };
  const find = (id) => {
    while (parents[id] !== id) {
      parents[id] = parents[parents[id]];
      id = parents[id];
    }
    return id;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };
  for (const [left, right] of segments) union(idFor(left), idFor(right));
  return new Set(parents.map((_, id) => find(id))).size;
}

export function preflightAxisSlices(inputGeometry, seedAxis) {
  const axis = normalizedAxis(seedAxis);
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const triangle of inputGeometry.triangles) {
    for (const vertex of triangle) {
      const projection = dot(vertex, axis);
      minimum = Math.min(minimum, projection);
      maximum = Math.max(maximum, projection);
    }
  }
  const span = maximum - minimum;
  if (!(span > 0)) throw new Error("model has no extent along seed_axis");
  const epsilon = Math.max(span * 1e-9, Number.EPSILON * 64);
  const slices = [];
  for (let index = 0; index < AXIS_SLICE_COUNT; index += 1) {
    const fraction = (index + 0.5) / AXIS_SLICE_COUNT;
    const position = minimum + fraction * span;
    const segments = sliceSegments(inputGeometry.triangles, axis, position, epsilon);
    const contourCount = segmentComponentCount(segments, epsilon * 32);
    if (contourCount > 1) {
      throw new Error(
        `unsupported STL shape: found ${contourCount} multiple contours in an axis slice at ${(fraction * 100).toFixed(1)}%`
      );
    }
    slices.push({
      fraction,
      contourCount,
      perimeterModelUnits: segments.reduce((total, [left, right]) => total + Math.hypot(
        right[0] - left[0], right[1] - left[1], right[2] - left[2]
      ), 0)
    });
  }
  return { axis, spanModelUnits: span, slices };
}

export function preflightThinStructure(axisReport, mmPerModelUnit, stitchWidthMm) {
  const effectiveSlices = axisReport.slices.filter(
    ({ fraction, contourCount }) => fraction >= 0.1 && fraction <= 0.9 && contourCount === 1
  );
  const measured = effectiveSlices.map((slice) => ({
    ...slice,
    circumferenceStitches: slice.perimeterModelUnits * mmPerModelUnit / stitchWidthMm
  }));
  const minimum = measured.reduce(
    (current, slice) => current === null || slice.circumferenceStitches < current.circumferenceStitches
      ? slice
      : current,
    null
  );
  if (minimum && minimum.circumferenceStitches < 4) {
    throw new Error(
      `unsupported physical target: thin structure is ${minimum.circumferenceStitches.toFixed(1)} stitches around at ${(minimum.fraction * 100).toFixed(1)}%; at least 4 stitches are required—enlarge the target or use a finer gauge`
    );
  }
  return minimum;
}

function parseBinary(buffer, triangleCount) {
  const triangles = [];
  for (let index = 0; index < triangleCount; index += 1) {
    const base = 84 + index * 50 + 12;
    const triangle = [];
    for (let vertex = 0; vertex < 3; vertex += 1) {
      const offset = base + vertex * 12;
      triangle.push([
        buffer.readFloatLE(offset),
        buffer.readFloatLE(offset + 4),
        buffer.readFloatLE(offset + 8)
      ]);
    }
    triangles.push(triangle);
  }
  return triangles;
}

function parseAscii(buffer) {
  const text = buffer.toString("utf8");
  const vertices = [];
  const pattern = /\bvertex\s+([^\s]+)\s+([^\s]+)\s+([^\s]+)/gi;
  for (const match of text.matchAll(pattern)) {
    const vertex = match.slice(1, 4).map(Number);
    if (vertex.some((value) => !Number.isFinite(value))) {
      throw new Error("invalid ASCII STL vertex coordinate");
    }
    vertices.push(vertex);
  }
  if (vertices.length === 0 || vertices.length % 3 !== 0) {
    throw new Error("invalid ASCII STL: expected three vertices per facet");
  }
  return Array.from(
    { length: vertices.length / 3 },
    (_, index) => vertices.slice(index * 3, index * 3 + 3)
  );
}

function parseStl(buffer) {
  if (buffer.length >= 84) {
    const triangleCount = buffer.readUInt32LE(80);
    const expectedLength = 84 + triangleCount * 50;
    if (expectedLength === buffer.length) {
      if (triangleCount > MAX_TRIANGLES) {
        throw new Error(`STL exceeds the ${MAX_TRIANGLES} triangle limit`);
      }
      return parseBinary(buffer, triangleCount);
    }
  }
  return parseAscii(buffer);
}

export function inspectStlBuffer(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error("STL exceeds the 25 MB file limit");
  }
  let format = "ascii-stl";
  if (buffer.length >= 84) {
    const triangleCount = buffer.readUInt32LE(80);
    if (84 + triangleCount * 50 === buffer.length) format = "binary-stl";
  }
  const triangles = parseStl(buffer);
  if (triangles.length > MAX_TRIANGLES) {
    throw new Error(`STL exceeds the ${MAX_TRIANGLES} triangle limit`);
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
  return {
    format,
    fileSizeBytes: buffer.length,
    triangleCount: triangles.length,
    boundingBoxModelUnits: maximum.map((value, axis) => value - minimum[axis])
  };
}

export async function preflightStl(inputPath) {
  return preflightStlBuffer(await readFile(inputPath));
}

/**
 * 与 preflightStl 完全相同的检查，只是直接吃字节。
 * Phase C 的标准化产物在内存里，没必要先落一个临时文件再读回来。
 */
export function preflightStlBuffer(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error("STL exceeds the 25 MB file limit");
  }
  const triangles = parseStl(buffer);
  if (triangles.length > MAX_TRIANGLES) {
    throw new Error(`STL exceeds the ${MAX_TRIANGLES} triangle limit`);
  }

  const vertexIds = new Map();
  const edges = new Map();
  const edgeDirections = new Map();
  const parents = [];
  const triangleVertexIds = [];
  let degenerateTriangles = 0;
  let nearDegenerateTriangles = 0;
  const idFor = (vertex) => {
    const key = vertexKey(vertex);
    if (!vertexIds.has(key)) {
      const id = vertexIds.size;
      vertexIds.set(key, id);
      parents.push(id);
    }
    return vertexIds.get(key);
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
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };
  for (const triangle of triangles) {
    const [a, b, c] = triangle;
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    const crossX = uy * vz - uz * vy;
    const crossY = uz * vx - ux * vz;
    const crossZ = ux * vy - uy * vx;
    const crossMagnitude = Math.hypot(crossX, crossY, crossZ);
    if (crossMagnitude === 0) {
      degenerateTriangles += 1;
    } else {
      const abSquared = ux * ux + uy * uy + uz * uz;
      const acSquared = vx * vx + vy * vy + vz * vz;
      const bcx = c[0] - b[0];
      const bcy = c[1] - b[1];
      const bcz = c[2] - b[2];
      const bcSquared = bcx * bcx + bcy * bcy + bcz * bcz;
      const quality = 2 * Math.sqrt(3) * crossMagnitude
        / (abSquared + acSquared + bcSquared);
      if (quality < MIN_TRIANGLE_QUALITY) nearDegenerateTriangles += 1;
    }
    const ids = triangle.map(idFor);
    triangleVertexIds.push(ids);
    union(ids[0], ids[1]);
    union(ids[1], ids[2]);
    for (const [left, right] of [[ids[0], ids[1]], [ids[1], ids[2]], [ids[2], ids[0]]]) {
      const key = left < right ? `${left}:${right}` : `${right}:${left}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
      edgeDirections.set(key, (edgeDirections.get(key) ?? 0) + (left < right ? 1 : -1));
    }
  }
  if (degenerateTriangles > 0) {
    throw new Error(`unsupported STL geometry: found ${counted(degenerateTriangles, "degenerate triangle")} with zero area`);
  }
  if (nearDegenerateTriangles > 0) {
    throw new Error(
      `unsupported STL geometry: found ${counted(nearDegenerateTriangles, "near-degenerate triangle")} below quality ${MIN_TRIANGLE_QUALITY}`
    );
  }
  const selfIntersection = findSelfIntersection(triangles, triangleVertexIds);
  if (selfIntersection) {
    throw new Error(
      `unsupported STL geometry: self-intersection between triangles ${selfIntersection[0]} and ${selfIntersection[1]}`
    );
  }
  const nonManifoldEdges = [...edges.values()].filter((count) => count > 2).length;
  if (nonManifoldEdges > 0) {
    throw new Error(`unsupported STL topology: found ${counted(nonManifoldEdges, "non-manifold edge")}; each edge must belong to exactly two faces`);
  }
  const openEdges = [...edges.values()].filter((count) => count === 1).length;
  if (openEdges > 0) {
    throw new Error(`unsupported STL topology: found ${counted(openEdges, "open edge")}; provide a closed watertight mesh`);
  }
  const inconsistentEdges = [...edgeDirections.values()].filter((balance) => balance !== 0).length;
  if (inconsistentEdges > 0) {
    throw new Error(`unsupported STL orientation: found inconsistent face winding across ${inconsistentEdges} edges`);
  }
  const componentCount = new Set(parents.map((_, id) => find(id))).size;
  if (componentCount !== 1) {
    throw new Error(`unsupported STL topology: found ${counted(componentCount, "connected component")}; provide one closed body`);
  }

  const eulerCharacteristic = vertexIds.size - edges.size + triangles.length;
  if (eulerCharacteristic !== 2) {
    throw new Error(`unsupported STL through-hole topology: Euler characteristic ${eulerCharacteristic}; expected 2 for a sphere-like body`);
  }

  return {
    triangleCount: triangles.length,
    vertexCount: vertexIds.size,
    componentCount,
    eulerCharacteristic,
    triangles
  };
}
