#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const OUTPUT_DIR = path.resolve("benchmarks", "models");
const LONGITUDES = 24;
const LATITUDES = 16;

const SHAPES = {
  sphere(phi, theta) {
    const radius = Math.sin(phi);
    return [radius * Math.cos(theta), radius * Math.sin(theta), Math.cos(phi)];
  },
  egg(phi, theta) {
    const cosine = Math.cos(phi);
    const radius = Math.sin(phi) * (1 - 0.28 * cosine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.18 * cosine];
  },
  drop(phi, theta) {
    const cosine = Math.cos(phi);
    const radius = Math.sin(phi) * (1 - 0.5 * cosine);
    const z = 1.25 * cosine + 0.12 * cosine * cosine;
    return [radius * Math.cos(theta), radius * Math.sin(theta), z];
  },
  "ellipsoid-tall"(phi, theta) {
    return [0.72 * Math.sin(phi) * Math.cos(theta), 0.72 * Math.sin(phi) * Math.sin(theta), 1.35 * Math.cos(phi)];
  },
  "ellipsoid-wide"(phi, theta) {
    return [1.35 * Math.sin(phi) * Math.cos(theta), 1.35 * Math.sin(phi) * Math.sin(theta), 0.78 * Math.cos(phi)];
  },
  "ellipsoid-flat"(phi, theta) {
    return [1.45 * Math.sin(phi) * Math.cos(theta), 1.45 * Math.sin(phi) * Math.sin(theta), 0.55 * Math.cos(phi)];
  },
  pear(phi, theta) {
    const cosine = Math.cos(phi);
    const radius = Math.sin(phi) * (1 - 0.38 * cosine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.05 * cosine];
  },
  lemon(phi, theta) {
    const radius = Math.sin(phi) ** 0.82;
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.18 * Math.cos(phi)];
  },
  capsule(phi, theta) {
    const radius = Math.sin(phi) ** 0.68;
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.35 * Math.cos(phi)];
  },
  "rounded-cone"(phi, theta) {
    const cosine = Math.cos(phi);
    const radius = Math.sin(phi) * (0.72 - 0.28 * cosine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.15 * cosine];
  },
  acorn(phi, theta) {
    const cosine = Math.cos(phi);
    const radius = Math.sin(phi) * (1 + 0.28 * cosine - 0.08 * cosine * cosine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.1 * cosine];
  },
  onion(phi, theta) {
    const cosine = Math.cos(phi);
    const radius = Math.sin(phi) ** 0.78 * (1 - 0.18 * cosine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.05 * cosine];
  },
  plum(phi, theta) {
    const radius = Math.sin(phi) * (1 + 0.14 * Math.cos(2 * phi));
    return [radius * Math.cos(theta), radius * Math.sin(theta), Math.cos(phi)];
  },
  pumpkin(phi, theta) {
    const sine = Math.sin(phi);
    const radius = sine * (1 + 0.07 * Math.cos(8 * theta) * sine * sine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 0.82 * Math.cos(phi)];
  },
  "ribbed-ovoid"(phi, theta) {
    const sine = Math.sin(phi);
    const radius = sine * (1 + 0.05 * Math.cos(6 * theta)) * (1 - 0.12 * Math.cos(phi));
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.1 * Math.cos(phi)];
  },
  "waisted-gourd"(phi, theta) {
    const cosine = Math.cos(phi);
    const waist = 1 - 0.28 * Math.exp(-(cosine * cosine) / 0.055);
    const radius = Math.sin(phi) * waist;
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.25 * cosine];
  },
  snowman(phi, theta) {
    const cosine = Math.cos(phi);
    const neck = 1 - 0.42 * Math.exp(-(cosine * cosine) / 0.035);
    const radius = Math.sin(phi) * neck * (1 - 0.08 * cosine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.35 * cosine];
  },
  "tilted-ovoid"(phi, theta) {
    const sine = Math.sin(phi);
    const shift = 0.2 * sine * sine;
    return [sine * Math.cos(theta) + shift, sine * Math.sin(theta), 1.12 * Math.cos(phi)];
  },
  bean(phi, theta) {
    const sine = Math.sin(phi);
    const radius = sine * (1 + 0.12 * Math.cos(theta) * sine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.08 * Math.cos(phi)];
  },
  bell(phi, theta) {
    const cosine = Math.cos(phi);
    const sine = Math.sin(phi);
    const radius = sine * (1 - 0.32 * cosine) * (1 + 0.12 * sine);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 1.1 * cosine];
  }
};

function subtract(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function normal(a, b, c) {
  const u = subtract(b, a);
  const v = subtract(c, a);
  const cross = [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0]
  ];
  const length = Math.hypot(...cross);
  return cross.map((value) => value / length);
}

function buildMesh(shape) {
  const vertices = [shape(0, 0)];
  const rings = [];
  for (let latitude = 1; latitude < LATITUDES; latitude += 1) {
    const ring = [];
    const phi = Math.PI * latitude / LATITUDES;
    for (let longitude = 0; longitude < LONGITUDES; longitude += 1) {
      const theta = 2 * Math.PI * longitude / LONGITUDES;
      ring.push(vertices.push(shape(phi, theta)) - 1);
    }
    rings.push(ring);
  }
  const bottom = vertices.push(shape(Math.PI, 0)) - 1;
  const faces = [];

  for (let longitude = 0; longitude < LONGITUDES; longitude += 1) {
    const next = (longitude + 1) % LONGITUDES;
    faces.push([0, rings[0][longitude], rings[0][next]]);
  }
  for (let ringIndex = 0; ringIndex < rings.length - 1; ringIndex += 1) {
    const upper = rings[ringIndex];
    const lower = rings[ringIndex + 1];
    for (let longitude = 0; longitude < LONGITUDES; longitude += 1) {
      const next = (longitude + 1) % LONGITUDES;
      faces.push([upper[longitude], lower[longitude], lower[next]]);
      faces.push([upper[longitude], lower[next], upper[next]]);
    }
  }
  const lastRing = rings.at(-1);
  for (let longitude = 0; longitude < LONGITUDES; longitude += 1) {
    const next = (longitude + 1) % LONGITUDES;
    faces.push([bottom, lastRing[next], lastRing[longitude]]);
  }

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const vertex of vertices) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], vertex[axis]);
      max[axis] = Math.max(max[axis], vertex[axis]);
    }
  }
  const diagonal = Math.hypot(...max.map((value, axis) => value - min[axis]));
  const scale = 2 / diagonal;
  return {
    vertices: vertices.map((vertex) => vertex.map((value) => value * scale)),
    faces
  };
}

function toAsciiStl(name, mesh) {
  const lines = [`solid ${name}`];
  for (const face of mesh.faces) {
    const [a, b, c] = face.map((index) => mesh.vertices[index]);
    const n = normal(a, b, c);
    lines.push(`  facet normal ${n.map((value) => value.toFixed(8)).join(" ")}`);
    lines.push("    outer loop");
    for (const vertex of [a, b, c]) {
      lines.push(`      vertex ${vertex.map((value) => value.toFixed(8)).join(" ")}`);
    }
    lines.push("    endloop", "  endfacet");
  }
  lines.push(`endsolid ${name}`, "");
  return lines.join("\n");
}

await mkdir(OUTPUT_DIR, { recursive: true });
for (const [name, shape] of Object.entries(SHAPES)) {
  const mesh = buildMesh(shape);
  const outputPath = path.join(OUTPUT_DIR, `${name}.stl`);
  await writeFile(outputPath, toAsciiStl(name, mesh), "utf8");
  process.stdout.write(`${path.relative(process.cwd(), outputPath)}: ${mesh.vertices.length} vertices, ${mesh.faces.length} triangles\n`);
}
