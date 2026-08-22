import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);

function valueAfter(flag) {
  const index = args.indexOf(flag);
  if (index === -1 || index === args.length - 1) {
    throw new Error(`missing ${flag}`);
  }
  return args[index + 1];
}

const patternPath = valueAfter("--pattern-out");
const gltfPath = valueAfter("--gltf-out");

await mkdir(path.dirname(patternPath), { recursive: true });
await writeFile(
  patternPath,
  `${JSON.stringify({
    traversals: [{ traversal_id: 0 }],
    face_yarn: [0, 0],
    frontier_zip_edges: [],
    loops: [{ loop_id: 0, status: "closed" }],
    patch_vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]],
    patch_faces: [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]],
    crochetparade: "ch\nsc2inc\n"
  }, null, 2)}\n`,
  "utf8"
);
const positions = new Float32Array([
  0, 0, 0,
  1, 0, 0,
  0, 1, 0
]);
const indices = new Uint32Array([0, 1, 2]);
const binary = Buffer.concat([
  Buffer.from(positions.buffer),
  Buffer.from(indices.buffer)
]);
await writeFile(
  gltfPath,
  `${JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ uri: "patch.bin", byteLength: binary.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength, target: 34963 }
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5125, count: 3, type: "SCALAR" }
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0
  }, null, 2)}\n`,
  "utf8"
);
await writeFile(path.join(path.dirname(gltfPath), "patch.bin"), binary);
