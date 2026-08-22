const MAX_TRIANGLES = 50_000;
const MAX_VERTICES = MAX_TRIANGLES * 3;

function objError(message) {
  throw new Error(`invalid OBJ: ${message}`);
}

function parseVertex(parts, lineNumber) {
  if (parts.length < 4) objError(`vertex on line ${lineNumber} needs x, y, and z coordinates`);
  const vertex = parts.slice(1, 4).map(Number);
  if (vertex.some((value) => !Number.isFinite(value))) {
    objError(`vertex on line ${lineNumber} has an invalid coordinate`);
  }
  return vertex;
}

function parseFaceVertex(token, vertexCount, lineNumber) {
  const indexText = token.split("/", 1)[0];
  const index = Number(indexText);
  if (!Number.isInteger(index) || index === 0) {
    objError(`face on line ${lineNumber} has an invalid vertex index`);
  }
  const resolved = index > 0 ? index - 1 : vertexCount + index;
  if (resolved < 0 || resolved >= vertexCount) {
    objError(`face on line ${lineNumber} references a missing vertex`);
  }
  return resolved;
}

function stlNumber(value) {
  return Object.is(value, -0) ? "0" : String(value);
}

function trianglesToAsciiStl(triangles) {
  const lines = ["solid crochetgen_obj"];
  for (const triangle of triangles) {
    lines.push("  facet normal 0 0 0", "    outer loop");
    for (const vertex of triangle) {
      lines.push(`      vertex ${vertex.map(stlNumber).join(" ")}`);
    }
    lines.push("    endloop", "  endfacet");
  }
  lines.push("endsolid crochetgen_obj", "");
  return Buffer.from(lines.join("\n"), "utf8");
}

export function normalizeObjBuffer(input) {
  const source = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const vertices = [];
  const faceIndices = [];
  const lines = source.toString("utf8").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].split("#", 1)[0].trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === "v") {
      vertices.push(parseVertex(parts, index + 1));
      if (vertices.length > MAX_VERTICES) {
        throw new Error(`OBJ exceeds the ${MAX_VERTICES} vertex limit`);
      }
    } else if (parts[0] === "f") {
      if (parts.length !== 4) objError(`face on line ${index + 1} must contain exactly three vertices`);
      faceIndices.push(parts.slice(1).map((token) => parseFaceVertex(token, vertices.length, index + 1)));
      if (faceIndices.length > MAX_TRIANGLES) {
        throw new Error(`OBJ exceeds the ${MAX_TRIANGLES} triangle limit`);
      }
    }
  }
  if (vertices.length === 0) objError("no vertices found");
  if (faceIndices.length === 0) objError("no triangular faces found");

  const triangles = faceIndices.map((face) => face.map((vertexIndex) => vertices[vertexIndex]));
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
    stlBytes: trianglesToAsciiStl(triangles),
    summary: {
      format: "obj",
      fileSizeBytes: source.length,
      triangleCount: triangles.length,
      boundingBoxModelUnits: maximum.map((value, axis) => value - minimum[axis])
    }
  };
}
