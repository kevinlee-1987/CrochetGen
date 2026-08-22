#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

const ROOT = process.cwd();
const MODEL_DIR = path.resolve("benchmarks", "models");
const PROFILE_DIR = path.resolve("benchmarks", "profiles");
const RESULT_DIR = path.resolve("benchmarks", "results");
const TEMP_PARENT = path.resolve(".tmp");
const REMESHER = process.env.CROCHETGEN_REMESHER_BIN
  ?? path.resolve("vendor", "crochetparade-remesher", "target", "release", "crochet_remesh.exe");
const PARSE59 = path.resolve("vendor", "crochetparade-remesher", "ui", "src-tauri", "bin", "parse59.js");
const REPEATS = Number.parseInt(process.env.CROCHETGEN_BENCHMARK_REPEATS ?? "1", 10);
const FATAL_WARNING = /traversal did not finish cleanly|final cleanup failed/i;

if (!Number.isInteger(REPEATS) || REPEATS < 1 || REPEATS > 5) {
  throw new Error("CROCHETGEN_BENCHMARK_REPEATS must be an integer from 1 to 5");
}

async function listFiles(directory, extension) {
  return (await readdir(directory))
    .filter((name) => name.endsWith(extension))
    .sort()
    .map((name) => path.join(directory, name));
}

function execute(binary, args) {
  const startedAt = performance.now();
  const result = spawnSync(binary, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000
  });
  return {
    ...result,
    elapsedMs: Math.round(performance.now() - startedAt),
    log: `${result.stdout ?? ""}${result.stderr ?? ""}`
  };
}

async function runOne(modelPath, profilePath, repeat, tempRoot) {
  const model = path.basename(modelPath, ".stl");
  const profile = path.basename(profilePath, ".json");
  const runDir = path.join(tempRoot, `${model}__${profile}__${repeat}`);
  const validationDir = path.join(runDir, "validation");
  const patternPath = path.join(runDir, "pattern.json");
  const gltfPath = path.join(runDir, "patch.gltf");
  await mkdir(validationDir, { recursive: true });
  await writeFile(
    path.join(validationDir, "package.json"),
    `${JSON.stringify({ private: true, type: "commonjs" }, null, 2)}\n`,
    "utf8"
  );

  process.stdout.write(`[${model}/${profile}] repeat ${repeat}\n`);
  const remesh = execute(REMESHER, [
    "--input", modelPath,
    "--config", profilePath,
    "--pattern-out", patternPath,
    "--gltf-out", gltfPath
  ]);
  const row = {
    model,
    profile,
    repeat,
    elapsedMs: remesh.elapsedMs,
    remesherExit: remesh.status,
    fatalWarning: FATAL_WARNING.test(remesh.log),
    yarnCount: null,
    seamCount: null,
    loopCount: null,
    openLoopCount: null,
    faceCount: null,
    l: null,
    validatorPass: false,
    patternSha256: null,
    candidate: false,
    error: remesh.error?.message ?? null
  };

  await writeFile(path.join(runDir, "remesher.log"), remesh.log, "utf8");
  if (remesh.status !== 0) {
    return row;
  }

  let patternText;
  let pattern;
  try {
    patternText = await readFile(patternPath, "utf8");
    pattern = JSON.parse(patternText);
  } catch (error) {
    row.error = `pattern read failed: ${error.message}`;
    return row;
  }

  row.patternSha256 = createHash("sha256").update(patternText).digest("hex");
  row.yarnCount = new Set(Array.isArray(pattern.face_yarn) ? pattern.face_yarn : []).size;
  row.seamCount = Array.isArray(pattern.frontier_zip_edges) ? pattern.frontier_zip_edges.length : 0;
  row.loopCount = Array.isArray(pattern.loops) ? pattern.loops.length : 0;
  row.openLoopCount = Array.isArray(pattern.loops)
    ? pattern.loops.filter((loop) => loop?.status !== "closed").length
    : 0;
  row.faceCount = Array.isArray(pattern.patch_faces) ? pattern.patch_faces.length : 0;
  row.l = pattern.l ?? null;

  const validation = execute(REMESHER, [
    "cp-validate",
    "--pattern", patternPath,
    "--parse59", PARSE59,
    "--out-dir", validationDir
  ]);
  await writeFile(path.join(runDir, "validator.log"), validation.log, "utf8");
  row.validatorPass = validation.status === 0;
  if (validation.error && !row.error) {
    row.error = validation.error.message;
  }
  row.candidate = !row.fatalWarning
    && row.yarnCount === 1
    && row.seamCount === 0
    && row.loopCount > 0
    && row.openLoopCount === 0
    && row.validatorPass;
  return row;
}

function markdown(results, generatedAt) {
  const combinations = Map.groupBy(results, (row) => `${row.model}/${row.profile}`);
  const passingCombinations = [...combinations.values()]
    .filter((rows) => rows.every((row) => row.candidate)).length;
  const models = Map.groupBy(results, (row) => row.model);
  const supportedModels = [...models.values()]
    .filter((rows) => rows.some((row) => row.candidate)).length;
  const lines = [
    "# CrochetGen Phase 0 基准结果",
    "",
    `生成时间：${generatedAt}`,
    "",
    "通过条件：Remesher 无致命 warning、单线、零 sewing seam、所有 loop 闭合、CrochetPARADE validator 通过。",
    "",
    `摘要：${supportedModels}/${models.size} 个模型至少有一个可用 profile；${passingCombinations}/${combinations.size} 个模型/profile 组合通过全部门槛。`,
    "",
    "| 模型 | Profile | 次数 | 耗时 ms | L | 面数 | Yarn | Seam | Loop/未闭合 | Validator | 候选 | SHA-256 |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|"
  ];
  for (const row of results) {
    lines.push(`| ${row.model} | ${row.profile} | ${row.repeat} | ${row.elapsedMs} | ${row.l ?? "-"} | ${row.faceCount ?? "-"} | ${row.yarnCount ?? "-"} | ${row.seamCount ?? "-"} | ${row.loopCount ?? "-"}/${row.openLoopCount ?? "-"} | ${row.validatorPass ? "PASS" : "FAIL"} | ${row.candidate ? "PASS" : "FAIL"} | ${row.patternSha256?.slice(0, 12) ?? "-"} |`);
  }
  if (REPEATS > 1) {
    lines.push("", "## 确定性", "");
    for (const [name, rows] of combinations) {
      const hashes = new Set(rows.map((row) => row.patternSha256).filter(Boolean));
      lines.push(`- ${name}: ${hashes.size === 1 && rows.every((row) => row.patternSha256) ? "PASS" : "FAIL"}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

await mkdir(TEMP_PARENT, { recursive: true });
await mkdir(RESULT_DIR, { recursive: true });
const tempRoot = await mkdtemp(path.join(TEMP_PARENT, "phase0-benchmark-"));
try {
  const models = await listFiles(MODEL_DIR, ".stl");
  const profiles = await listFiles(PROFILE_DIR, ".json");
  const results = [];
  for (const model of models) {
    for (const profile of profiles) {
      for (let repeat = 1; repeat <= REPEATS; repeat += 1) {
        results.push(await runOne(model, profile, repeat, tempRoot));
      }
    }
  }
  const generatedAt = new Date().toISOString();
  const report = { schemaVersion: "0.1.0", generatedAt, repeats: REPEATS, results };
  await writeFile(path.join(RESULT_DIR, "latest.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(path.join(RESULT_DIR, "latest.md"), markdown(results, generatedAt), "utf8");
  process.stdout.write(`Wrote ${path.relative(ROOT, path.join(RESULT_DIR, "latest.md"))}\n`);
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
