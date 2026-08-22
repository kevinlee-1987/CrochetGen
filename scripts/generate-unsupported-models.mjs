#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const OUTPUT_DIR = path.resolve("benchmarks", "unsupported");

function tetrahedron(offsetX = 0) {
  const a = [offsetX, 0, 0];
  const b = [offsetX + 1, 0, 0];
  const c = [offsetX, 1, 0];
  const d = [offsetX, 0, 1];
  return [[a, c, b], [a, b, d], [a, d, c], [b, c, d]];
}

function asciiStl(name, faces) {
  const lines = [`solid ${name}`];
  for (const face of faces) {
    lines.push("  facet normal 0 0 0", "    outer loop");
    for (const vertex of face) lines.push(`      vertex ${vertex.join(" ")}`);
    lines.push("    endloop", "  endfacet");
  }
  lines.push(`endsolid ${name}`, "");
  return lines.join("\n");
}

function openBoxFaces() {
  const v = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
    [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]
  ];
  return [
    [v[0], v[2], v[1]], [v[0], v[3], v[2]],
    [v[0], v[1], v[5]], [v[0], v[5], v[4]],
    [v[1], v[2], v[6]], [v[1], v[6], v[5]],
    [v[2], v[3], v[7]], [v[2], v[7], v[6]],
    [v[3], v[0], v[4]], [v[3], v[4], v[7]]
  ];
}

function torusFaces(majorSegments = 8, minorSegments = 6) {
  const point = (major, minor) => {
    const theta = 2 * Math.PI * (major % majorSegments) / majorSegments;
    const phi = 2 * Math.PI * (minor % minorSegments) / minorSegments;
    const radius = 2 + 0.6 * Math.cos(phi);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 0.6 * Math.sin(phi)]
      .map((value) => Number(value.toFixed(8)));
  };
  const faces = [];
  for (let major = 0; major < majorSegments; major += 1) {
    for (let minor = 0; minor < minorSegments; minor += 1) {
      const a = point(major, minor);
      const b = point(major + 1, minor);
      const c = point(major + 1, minor + 1);
      const d = point(major, minor + 1);
      faces.push([a, b, c], [a, c, d]);
    }
  }
  return faces;
}

function voxelFaces(cells) {
  const occupied = new Set(cells.map(([x, y, z]) => `${x},${y},${z}`));
  const directions = [
    { offset: [-1, 0, 0], quad: ([x, y, z]) => [[x, y, z], [x, y, z + 1], [x, y + 1, z + 1], [x, y + 1, z]] },
    { offset: [1, 0, 0], quad: ([x, y, z]) => [[x + 1, y, z], [x + 1, y + 1, z], [x + 1, y + 1, z + 1], [x + 1, y, z + 1]] },
    { offset: [0, -1, 0], quad: ([x, y, z]) => [[x, y, z], [x + 1, y, z], [x + 1, y, z + 1], [x, y, z + 1]] },
    { offset: [0, 1, 0], quad: ([x, y, z]) => [[x, y + 1, z], [x, y + 1, z + 1], [x + 1, y + 1, z + 1], [x + 1, y + 1, z]] },
    { offset: [0, 0, -1], quad: ([x, y, z]) => [[x, y, z], [x, y + 1, z], [x + 1, y + 1, z], [x + 1, y, z]] },
    { offset: [0, 0, 1], quad: ([x, y, z]) => [[x, y, z + 1], [x + 1, y, z + 1], [x + 1, y + 1, z + 1], [x, y + 1, z + 1]] }
  ];
  const faces = [];
  for (const cell of cells) {
    for (const { offset, quad } of directions) {
      const neighbor = cell.map((value, axis) => value + offset[axis]);
      if (occupied.has(neighbor.join(","))) continue;
      const [a, b, c, d] = quad(cell);
      faces.push([a, b, c], [a, c, d]);
    }
  }
  return faces;
}

await mkdir(OUTPUT_DIR, { recursive: true });
const tetra = tetrahedron();
const nearDegenerateTetra = [
  [[0, 0, 0], [1e-10, 1e-12, 0], [1, 0, 0]],
  [[0, 0, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 0], [0, 0, 1], [1e-10, 1e-12, 0]],
  [[1, 0, 0], [1e-10, 1e-12, 0], [0, 0, 1]]
];
const intersectingFaces = [
  ...tetrahedron().map((face) => face.map((vertex) => vertex.map((value) => value * 2))),
  ...(() => {
    const [a, b, c, d] = [
      [0.5, 0.5, -0.5], [1.5, 0.5, 0.5], [0.5, 1.5, 0.5], [0.5, 0.5, 1.5]
    ];
    return [[a, c, b], [a, b, d], [a, d, c], [b, c, d]];
  })()
];
const uShapeCells = [
  [0, 0, 0], [1, 0, 0], [2, 0, 0],
  [0, 1, 0], [2, 1, 0],
  [0, 2, 0], [2, 2, 0]
];
const thinColumnCells = Array.from({ length: 5 }, (_, y) => [0, y, 0]);
const cases = new Map([
  ["open-triangle.stl", asciiStl("open_triangle", [[[0, 0, 0], [1, 0, 0], [0, 1, 0]]])],
  ["open-box.stl", asciiStl("open_box", openBoxFaces())],
  ["two-components.stl", asciiStl("two_components", [...tetra, ...tetrahedron(3)])],
  ["torus.stl", asciiStl("torus", torusFaces())],
  ["degenerate-collinear.stl", asciiStl("degenerate_collinear", [[[0, 0, 0], [1, 0, 0], [2, 0, 0]]])],
  ["degenerate-repeated.stl", asciiStl("degenerate_repeated", [[[0, 0, 0], [0, 0, 0], [0, 1, 0]]])],
  ["near-degenerate.stl", asciiStl("near_degenerate", nearDegenerateTetra)],
  ["self-intersection.stl", asciiStl("self_intersection", intersectingFaces)],
  ["non-manifold-edge.stl", asciiStl("non_manifold_edge", [
    ...tetra,
    [[0, 0, 0], [1, 0, 0], [0, -1, 0]]
  ])],
  ["inconsistent-winding.stl", asciiStl("inconsistent_winding", [
    ...tetra.slice(0, 3),
    [tetra[3][0], tetra[3][2], tetra[3][1]]
  ])],
  ["multiple-axis-contours.stl", asciiStl("multiple_axis_contours", voxelFaces(uShapeCells))],
  ["thin-target.stl", asciiStl("thin_target", voxelFaces(thinColumnCells))],
  ["empty.stl", "solid empty\nendsolid empty\n"]
]);

for (const [name, contents] of cases) {
  await writeFile(path.join(OUTPUT_DIR, name), contents, "utf8");
  process.stdout.write(`${path.join("benchmarks", "unsupported", name)}\n`);
}

const overLimitCount = 50_001;
const binary = Buffer.alloc(84 + overLimitCount * 50);
binary.write("CrochetGen deterministic triangle-limit fixture", 0, "ascii");
binary.writeUInt32LE(overLimitCount, 80);
const overLimitPath = path.join(OUTPUT_DIR, "triangle-limit.stl");
await writeFile(overLimitPath, binary);
process.stdout.write(`${path.relative(process.cwd(), overLimitPath)}\n`);
