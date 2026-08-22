#!/usr/bin/env node

import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const ROOT = process.cwd();
const CLI = path.resolve("src", "cli.mjs");
const CONFIG = path.resolve("configs", "phase0-default.json");
const MODEL_DIR = path.resolve("benchmarks", "models");
const RESULT_DIR = path.resolve("benchmarks", "results");
const dataset = JSON.parse(await readFile(path.resolve("benchmarks", "dataset.json"), "utf8"));
const models = dataset.models.filter((model) => model.expectedSupport === "supported");
const REPEATS = Number.parseInt(process.env.CROCHETGEN_SUPPORTED_REPEATS ?? "1", 10);
const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-supported-benchmark-"));

if (!Number.isInteger(REPEATS) || REPEATS < 1 || REPEATS > 3) {
  throw new Error("CROCHETGEN_SUPPORTED_REPEATS must be an integer from 1 to 3");
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

const results = [];
try {
  for (const model of models) {
    for (let repeat = 1; repeat <= REPEATS; repeat += 1) {
      const inputPath = path.join(MODEL_DIR, `${model.id}.stl`);
      const outputPath = path.join(workDir, `${model.id}-${repeat}`);
      process.stdout.write(`${model.id} repeat ${repeat}: running\n`);
      const startedAt = performance.now();
      const result = spawnSync(
        process.execPath,
        [CLI, "generate", "--input", inputPath, "--config", CONFIG, "--output", outputPath],
        { cwd: ROOT, encoding: "utf8", timeout: 180_000, maxBuffer: 16 * 1024 * 1024 }
      );
      const outputPublished = await exists(outputPath);
      let manifest = null;
      let patternSha256 = null;
      let stitchReport = null;
      let geometryReport = null;
      if (outputPublished) {
        manifest = JSON.parse(await readFile(path.join(outputPath, "manifest.json"), "utf8"));
        const pattern = await readFile(path.join(outputPath, "pattern.json"));
        patternSha256 = createHash("sha256").update(pattern).digest("hex");
        stitchReport = JSON.parse(await readFile(path.join(outputPath, "stitch-report.json"), "utf8"));
        geometryReport = JSON.parse(await readFile(path.join(outputPath, "geometry-report.json"), "utf8"));
      }
      const passed = result.status === 0
        && manifest?.status === "candidate"
        && stitchReport?.status === "pass"
        && ["pass", "warning"].includes(geometryReport?.status);
      const reason = (result.stderr ?? "").trim().split(/\r?\n/)[0] || null;
      results.push({
        id: model.id,
        repeat,
        passed,
        exitCode: result.status,
        elapsedMs: Math.round(performance.now() - startedAt),
        selectedProfile: manifest?.selectedProfile ?? null,
        attempts: manifest?.attempts?.length ?? null,
        patternSha256,
        roundCount: stitchReport?.roundCount ?? null,
        minStitches: stitchReport ? Math.min(...stitchReport.rounds.map((round) => round.stitchCount)) : null,
        maxStitches: stitchReport ? Math.max(...stitchReport.rounds.map((round) => round.stitchCount)) : null,
        failedTransitions: stitchReport?.transitions?.filter((transition) => transition.status !== "pass").length ?? null,
        geometryStatus: geometryReport?.status ?? null,
        geometryP95Normalized: geometryReport?.metrics?.symmetric?.p95Normalized ?? null,
        geometryMaxNormalized: geometryReport?.metrics?.symmetric?.maxNormalized ?? null,
        geometryWarningBins: geometryReport?.axis?.warningBins?.length ?? null,
        reason
      });
      process.stdout.write(`${model.id} repeat ${repeat}: ${passed ? "PASS" : "FAIL"}${reason ? ` - ${reason}` : ""}\n`);
    }
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}

await mkdir(RESULT_DIR, { recursive: true });
const generatedAt = new Date().toISOString();
const grouped = Map.groupBy(results, (result) => result.id);
const passed = [...grouped.values()].filter((rows) => rows.every((row) => row.passed)).length;
const deterministic = REPEATS > 1
  ? [...grouped.values()].filter((rows) => {
    const hashes = new Set(rows.map((row) => row.patternSha256).filter(Boolean));
    return rows.length === REPEATS && rows.every((row) => row.patternSha256) && hashes.size === 1;
  }).length
  : null;
const geometryWarnings = [...grouped.values()].filter((rows) => (
  rows.some((row) => row.geometryStatus === "warning")
)).length;
const report = {
  schemaVersion: "0.1.0",
  generatedAt,
  repeats: REPEATS,
  passed,
  deterministic,
  geometryWarnings,
  total: models.length,
  results
};
await writeFile(
  path.join(RESULT_DIR, "supported-default-latest.json"),
  `${JSON.stringify(report, null, 2)}\n`,
  "utf8"
);
const lines = [
  "# CrochetGen Phase 0 支持模型默认策略结果",
  "",
  `生成时间：${generatedAt}`,
  "",
  `摘要：${passed}/${models.length} 个固定支持模型通过全部候选门槛；${REPEATS > 1 ? `${deterministic}/${models.length} 个模型输出哈希可复现` : "本次单跑未复测确定性"}；${geometryWarnings} 个模型超过 5% 研究警告线。`,
  "",
  "| 模型 | 次数 | 结果 | 圈数 | 针数范围 | 守恒失败 | 几何 P95 | 几何 Max | 警告轴段 | 耗时 ms | Profile | SHA-256 |",
  "|---|---:|---|---:|---|---:|---:|---:|---:|---:|---|---|",
  ...results.map((result) => `| ${result.id} | ${result.repeat} | ${result.passed ? "PASS" : "FAIL"} | ${result.roundCount ?? "-"} | ${result.minStitches ?? "-"}–${result.maxStitches ?? "-"} | ${result.failedTransitions ?? "-"} | ${result.geometryP95Normalized === null ? "-" : `${(result.geometryP95Normalized * 100).toFixed(3)}%`} | ${result.geometryMaxNormalized === null ? "-" : `${(result.geometryMaxNormalized * 100).toFixed(3)}%`} | ${result.geometryWarningBins ?? "-"} | ${result.elapsedMs} | ${result.selectedProfile ?? "-"} | ${result.patternSha256?.slice(0, 12) ?? "-"} |`),
  ""
];
await writeFile(path.join(RESULT_DIR, "supported-default-latest.md"), lines.join("\n"), "utf8");
if (passed / models.length < 0.9 || (REPEATS > 1 && deterministic !== models.length)) {
  process.exitCode = 1;
}
