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

await mkdir(OUTPUT_DIR, { recursive: true });
const tetra = tetrahedron();
const cases = new Map([
  ["open-triangle.stl", asciiStl("open_triangle", [[[0, 0, 0], [1, 0, 0], [0, 1, 0]]])],
  ["open-box.stl", asciiStl("open_box", openBoxFaces())],
  ["two-components.stl", asciiStl("two_components", [...tetra, ...tetrahedron(3)])],
  ["torus.stl", asciiStl("torus", torusFaces())],
  ["degenerate-collinear.stl", asciiStl("degenerate_collinear", [[[0, 0, 0], [1, 0, 0], [2, 0, 0]]])],
  ["degenerate-repeated.stl", asciiStl("degenerate_repeated", [[[0, 0, 0], [0, 0, 0], [0, 1, 0]]])],
  ["non-manifold-edge.stl", asciiStl("non_manifold_edge", [
    ...tetra,
    [[0, 0, 0], [1, 0, 0], [0, -1, 0]]
  ])],
  ["inconsistent-winding.stl", asciiStl("inconsistent_winding", [
    ...tetra.slice(0, 3),
    [tetra[3][0], tetra[3][2], tetra[3][1]]
  ])],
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
