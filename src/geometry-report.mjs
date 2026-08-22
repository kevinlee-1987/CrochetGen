const MAX_SOURCE_SAMPLES = 1024;
const MAX_TARGET_TRIANGLES = 8192;
const AXIS_BIN_COUNT = 20;
const RESEARCH_WARNING_THRESHOLD_NORMALIZED = 0.05;

function subtract(left, right) {
  return [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
}

function dot(left, right) {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function pointTriangleDistanceSquared(point, [a, b, c]) {
  const ab = subtract(b, a);
  const ac = subtract(c, a);
  const ap = subtract(point, a);
  const d1 = dot(ab, ap);
  const d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return dot(ap, ap);

  const bp = subtract(point, b);
  const d3 = dot(ab, bp);
  const d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return dot(bp, bp);

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const projection = [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]];
    const delta = subtract(point, projection);
    return dot(delta, delta);
  }

  const cp = subtract(point, c);
  const d5 = dot(ab, cp);
  const d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return dot(cp, cp);

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const projection = [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]];
    const delta = subtract(point, projection);
    return dot(delta, delta);
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const edge = subtract(c, b);
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    const projection = [b[0] + w * edge[0], b[1] + w * edge[1], b[2] + w * edge[2]];
    const delta = subtract(point, projection);
    return dot(delta, delta);
  }

  const denominator = 1 / (va + vb + vc);
  const v = vb * denominator;
  const w = vc * denominator;
  const projection = [
    a[0] + ab[0] * v + ac[0] * w,
    a[1] + ab[1] * v + ac[1] * w,
    a[2] + ab[2] * v + ac[2] * w
  ];
  const delta = subtract(point, projection);
  return dot(delta, delta);
}

function deterministicCap(values, maximum) {
  if (values.length <= maximum) return values;
  return Array.from({ length: maximum }, (_, index) => (
    values[Math.floor(index * values.length / maximum)]
  ));
}

function surfaceSamples(triangles) {
  const unique = new Map();
  for (const triangle of triangles) {
    for (const vertex of triangle) unique.set(vertex.join(","), vertex);
  }
  const centroids = triangles.map(([a, b, c]) => [
    (a[0] + b[0] + c[0]) / 3,
    (a[1] + b[1] + c[1]) / 3,
    (a[2] + b[2] + c[2]) / 3
  ]);
  return deterministicCap([...unique.values(), ...centroids], MAX_SOURCE_SAMPLES);
}

function nearestDistances(samples, triangles) {
  return samples.map((point) => {
    let minimum = Infinity;
    for (const triangle of triangles) {
      minimum = Math.min(minimum, pointTriangleDistanceSquared(point, triangle));
    }
    return Math.sqrt(minimum);
  });
}

function quantile(sorted, fraction) {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
}

function summarize(distances, diagonal) {
  const normalized = distances
    .map((distance) => distance / diagonal)
    .map((value) => Math.abs(value) < 1e-12 ? 0 : value)
    .sort((a, b) => a - b);
  const meanNormalized = normalized.reduce((sum, value) => sum + value, 0) / normalized.length;
  const rmsNormalized = Math.sqrt(
    normalized.reduce((sum, value) => sum + value * value, 0) / normalized.length
  );
  return {
    sampleCount: normalized.length,
    meanNormalized,
    rmsNormalized,
    p95Normalized: quantile(normalized, 0.95),
    maxNormalized: normalized.at(-1)
  };
}

function inputDiagonal(triangles) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const triangle of triangles) {
    for (const vertex of triangle) {
      for (let axis = 0; axis < 3; axis += 1) {
        min[axis] = Math.min(min[axis], vertex[axis]);
        max[axis] = Math.max(max[axis], vertex[axis]);
      }
    }
  }
  return Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
}

function normalizedAxis(axis) {
  const candidate = Array.isArray(axis) && axis.length === 3 ? axis.map(Number) : [0, 0, 1];
  const length = Math.hypot(...candidate);
  return length > 0 && candidate.every(Number.isFinite)
    ? candidate.map((value) => value / length)
    : [0, 0, 1];
}

function buildAxisBins(samples, distances, diagonal, axis) {
  const projections = samples.map((point) => dot(point, axis));
  const minimum = Math.min(...projections);
  const maximum = Math.max(...projections);
  const span = maximum - minimum;
  const bins = Array.from({ length: AXIS_BIN_COUNT }, (_, index) => ({
    index,
    startNormalized: index / AXIS_BIN_COUNT,
    endNormalized: (index + 1) / AXIS_BIN_COUNT,
    distances: []
  }));
  for (let index = 0; index < samples.length; index += 1) {
    const position = span > 0 ? (projections[index] - minimum) / span : 0;
    const bin = Math.min(AXIS_BIN_COUNT - 1, Math.floor(position * AXIS_BIN_COUNT));
    bins[bin].distances.push(distances[index] / diagonal);
  }
  return bins.map((bin) => {
    const sorted = bin.distances.sort((left, right) => left - right);
    return {
      index: bin.index,
      startNormalized: bin.startNormalized,
      endNormalized: bin.endNormalized,
      sampleCount: sorted.length,
      p95Normalized: quantile(sorted, 0.95),
      warning: sorted.length > 0
        && quantile(sorted, 0.95) > RESEARCH_WARNING_THRESHOLD_NORMALIZED
    };
  });
}

function patchTriangles(pattern) {
  const vertices = pattern.patch_vertices;
  const faces = pattern.patch_faces;
  if (!Array.isArray(vertices) || !Array.isArray(faces) || vertices.length === 0 || faces.length === 0) {
    throw new Error("geometry measurement failed: Pattern JSON has no patch surface");
  }
  return faces.map((face) => {
    if (!Array.isArray(face) || face.length !== 3
      || face.some((index) => !Number.isInteger(index) || !vertices[index])) {
      throw new Error("geometry measurement failed: Pattern JSON contains an invalid patch face");
    }
    return face.map((index) => vertices[index].map(Number));
  });
}

export function buildGeometryReport(inputTriangles, pattern, seedAxis) {
  if (!Array.isArray(inputTriangles) || inputTriangles.length === 0) {
    throw new Error("geometry measurement failed: input STL has no triangles");
  }
  const generatedTrianglesAll = patchTriangles(pattern);
  const inputTargets = deterministicCap(inputTriangles, MAX_TARGET_TRIANGLES);
  const generatedTargets = deterministicCap(generatedTrianglesAll, MAX_TARGET_TRIANGLES);
  const inputSamples = surfaceSamples(inputTriangles);
  const generatedSamples = surfaceSamples(generatedTrianglesAll);
  const diagonal = inputDiagonal(inputTriangles);
  if (!(diagonal > 0)) throw new Error("geometry measurement failed: input bounding box is empty");

  const inputToGeneratedDistances = nearestDistances(inputSamples, generatedTargets);
  const generatedToInputDistances = nearestDistances(generatedSamples, inputTargets);
  const inputToGenerated = summarize(inputToGeneratedDistances, diagonal);
  const generatedToInput = summarize(generatedToInputDistances, diagonal);
  const symmetric = summarize(
    [...inputToGeneratedDistances, ...generatedToInputDistances],
    diagonal
  );
  const axis = normalizedAxis(seedAxis);
  const bins = buildAxisBins(inputSamples, inputToGeneratedDistances, diagonal, axis);
  const warningBins = bins.filter((bin) => bin.warning).map((bin) => bin.index);
  return {
    schemaVersion: "0.1.0",
    status: symmetric.p95Normalized > RESEARCH_WARNING_THRESHOLD_NORMALIZED ? "warning" : "pass",
    metric: "deterministic sampled symmetric point-to-triangle surface distance",
    normalization: {
      type: "inputBoundingBoxDiagonal",
      value: diagonal
    },
    sampling: {
      maxSourceSamplesPerDirection: MAX_SOURCE_SAMPLES,
      maxTargetTrianglesPerDirection: MAX_TARGET_TRIANGLES,
      inputTriangleCount: inputTriangles.length,
      generatedTriangleCount: generatedTrianglesAll.length
    },
    metrics: { inputToGenerated, generatedToInput, symmetric },
    axis: {
      vector: axis,
      binCount: AXIS_BIN_COUNT,
      researchWarningThresholdNormalized: RESEARCH_WARNING_THRESHOLD_NORMALIZED,
      warningBins,
      bins
    },
    disclaimer: "Sampled geometric approximation only; this does not model yarn elasticity, stuffing, gauge variation, or hand tension."
  };
}
