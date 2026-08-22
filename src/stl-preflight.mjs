import { readFile } from "node:fs/promises";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TRIANGLES = 50_000;

function counted(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function vertexKey(vertex) {
  return vertex.map((value) => Object.is(value, -0) ? "0" : value.toPrecision(17)).join(",");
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

export async function preflightStl(inputPath) {
  const buffer = await readFile(inputPath);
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
  let degenerateTriangles = 0;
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
    if (crossX * crossX + crossY * crossY + crossZ * crossZ === 0) {
      degenerateTriangles += 1;
    }
    const ids = triangle.map(idFor);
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
