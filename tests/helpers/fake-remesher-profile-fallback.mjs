import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);

function valueAfter(flag) {
  const index = args.indexOf(flag);
  if (index === -1 || index === args.length - 1) throw new Error(`missing ${flag}`);
  return args[index + 1];
}

const patternPath = valueAfter("--pattern-out");
const gltfPath = valueAfter("--gltf-out");
const config = JSON.parse(await readFile(valueAfter("--config"), "utf8"));
await mkdir(path.dirname(patternPath), { recursive: true });
await writeFile(
  patternPath,
  `${JSON.stringify({
    traversals: [{ traversal_id: 0 }],
    face_yarn: [0, 0],
    frontier_zip_edges: config.dir === "cw" ? [] : [[1, 9]],
    loops: [{ loop_id: 0, status: "closed" }],
    patch_vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]],
    patch_faces: [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]],
    crochetparade: "MR, 6sc"
  }, null, 2)}\n`,
  "utf8"
);
await writeFile(gltfPath, "{}\n", "utf8");
