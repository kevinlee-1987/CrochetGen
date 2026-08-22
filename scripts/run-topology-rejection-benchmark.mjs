#!/usr/bin/env node

import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const ROOT = process.cwd();
const CLI = path.resolve("src", "cli.mjs");
const CONFIG = path.resolve("configs", "phase0-default.json");
const RESULT_DIR = path.resolve("benchmarks", "results");
const dataset = JSON.parse(await readFile(path.resolve("benchmarks", "dataset.json"), "utf8"));
const models = dataset.models.filter((model) => model.expectedSupport === "unsupported");
const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-topology-benchmark-"));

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
    const inputPath = path.resolve(model.path);
    const configPath = path.resolve(model.configPath ?? CONFIG);
    const outputPath = path.join(workDir, model.id);
    const startedAt = performance.now();
    const result = spawnSync(
      process.execPath,
      [CLI, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
      { cwd: ROOT, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 }
    );
    const outputPublished = await exists(outputPath);
    const reason = (result.stderr ?? "").trim().split(/\r?\n/)[0] || null;
    const reasonMatched = reason?.toLowerCase().includes(model.expectedReason.toLowerCase()) ?? false;
    const rejected = result.status !== 0 && !outputPublished && reasonMatched;
    results.push({
      id: model.id,
      expectedReason: model.expectedReason,
      rejected,
      exitCode: result.status,
      outputPublished,
      reasonMatched,
      elapsedMs: Math.round(performance.now() - startedAt),
      reason
    });
    process.stdout.write(`${model.id}: ${rejected ? "PASS" : "FAIL"} - ${reason ?? "no error"}\n`);
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}

await mkdir(RESULT_DIR, { recursive: true });
const generatedAt = new Date().toISOString();
const passed = results.filter((result) => result.rejected).length;
await writeFile(
  path.join(RESULT_DIR, "topology-rejections-latest.json"),
  `${JSON.stringify({ schemaVersion: "0.1.0", generatedAt, passed, total: results.length, results }, null, 2)}\n`,
  "utf8"
);
const lines = [
  "# CrochetGen Phase 0 不支持拓扑拒绝结果",
  "",
  `生成时间：${generatedAt}`,
  "",
  `摘要：${passed}/${results.length} 个固定不支持模型被拒绝，且未发布候选目录。`,
  "",
  "| 模型 | 预期原因 | 结果 | 耗时 ms | 实际诊断 |",
  "|---|---|---|---:|---|",
  ...results.map((result) => `| ${result.id} | ${result.expectedReason} | ${result.rejected ? "PASS" : "FAIL"} | ${result.elapsedMs} | ${result.reason ?? "-"} |`),
  ""
];
await writeFile(path.join(RESULT_DIR, "topology-rejections-latest.md"), lines.join("\n"), "utf8");
if (passed !== results.length) process.exitCode = 1;
