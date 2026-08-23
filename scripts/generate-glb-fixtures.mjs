#!/usr/bin/env node

// 把 scripts/glb-fixtures.mjs 里的确定性夹具写到磁盘上，
// 供手工在浏览器里走一遍上传流程，或者拿去别的建模软件里对照检查。
//
// 单元测试不读这些文件，它们在内存里构造同一批夹具——
// 所以这个脚本忘了跑不会让测试变绿，也不会让测试变红。

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { FIXTURES, renderFixture } from "./glb-fixtures.mjs";

const OUTPUT_DIR = path.resolve("benchmarks", "glb");

await mkdir(OUTPUT_DIR, { recursive: true });
for (const [name, fixture] of Object.entries(FIXTURES)) {
  const bytes = renderFixture(name);
  const outputPath = path.join(OUTPUT_DIR, `${name}.${fixture.extension}`);
  await writeFile(outputPath, bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");
  process.stdout.write(
    `${path.relative(process.cwd(), outputPath)}: ${bytes.length} bytes, sha256 ${digest.slice(0, 12)}\n`
  );
}
