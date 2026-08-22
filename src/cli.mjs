#!/usr/bin/env node

import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { preflightStl } from "./stl-preflight.mjs";
import { buildStitchReport } from "./stitch-report.mjs";
import { buildGeometryReport } from "./geometry-report.mjs";

const FATAL_UPSTREAM_WARNINGS = [
  /traversal did not finish cleanly/i,
  /final cleanup failed/i
];
let injectedRenameFailures = Number.parseInt(
  process.env.CROCHETGEN_FAULT_RENAME_EPERM_COUNT ?? "0",
  10
);

async function renameForPublication(source, target) {
  if (injectedRenameFailures > 0) {
    injectedRenameFailures -= 1;
    const error = new Error("injected transient publication lock");
    error.code = "EPERM";
    throw error;
  }
  await rename(source, target);
}

async function publishCandidate(source, target) {
  const maxRetries = 4;
  for (let retry = 0; ; retry += 1) {
    try {
      await renameForPublication(source, target);
      return;
    } catch (error) {
      const retryable = error?.code === "EPERM" || error?.code === "EBUSY";
      if (!retryable || retry >= maxRetries) throw error;
      const nextRetry = retry + 1;
      process.stderr.write(`publication retry ${nextRetry}/${maxRetries} after ${error.code}\n`);
      await delay(50 * (2 ** retry));
    }
  }
}

function requireOption(values, name) {
  const value = values[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`missing required option --${name}`);
  }
  return path.resolve(value);
}

function remesherCommand() {
  const bin = process.env.CROCHETGEN_REMESHER_BIN
    ?? path.resolve("vendor", "crochetparade-remesher", "target", "release", "crochet_remesh.exe");
  const prefixText = process.env.CROCHETGEN_REMESHER_PREFIX_ARGS ?? "[]";
  const prefixArgs = JSON.parse(prefixText);
  if (!Array.isArray(prefixArgs) || prefixArgs.some((value) => typeof value !== "string")) {
    throw new Error("CROCHETGEN_REMESHER_PREFIX_ARGS must be a JSON array of strings");
  }
  return { bin, prefixArgs };
}

function validatorCommand(remesher) {
  const bin = process.env.CROCHETGEN_VALIDATOR_BIN ?? remesher.bin;
  const prefixText = process.env.CROCHETGEN_VALIDATOR_PREFIX_ARGS ?? "[]";
  const prefixArgs = JSON.parse(prefixText);
  if (!Array.isArray(prefixArgs) || prefixArgs.some((value) => typeof value !== "string")) {
    throw new Error("CROCHETGEN_VALIDATOR_PREFIX_ARGS must be a JSON array of strings");
  }
  return { bin, prefixArgs };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function generationPlan(configPath) {
  const source = JSON.parse(await readFile(configPath, "utf8"));
  if (!isPlainObject(source)) {
    throw new Error("config JSON must contain an object");
  }
  const extension = source.crochetgen;
  const baseConfig = { ...source };
  delete baseConfig.crochetgen;
  const alternatives = extension?.candidate_profiles ?? [];
  if (!Array.isArray(alternatives)) {
    throw new Error("crochetgen.candidate_profiles must be an array");
  }
  if (alternatives.length > 7) {
    throw new Error("crochetgen.candidate_profiles supports at most 7 fallback profiles");
  }

  const seenIds = new Set(["baseline"]);
  const profiles = [{ id: "baseline", config: baseConfig }];
  for (const profile of alternatives) {
    if (!isPlainObject(profile) || typeof profile.id !== "string"
      || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile.id)) {
      throw new Error("each candidate profile needs a lowercase id using letters, numbers, _ or -");
    }
    if (seenIds.has(profile.id)) {
      throw new Error(`duplicate candidate profile id: ${profile.id}`);
    }
    if (!isPlainObject(profile.overrides)) {
      throw new Error(`candidate profile ${profile.id} must contain an overrides object`);
    }
    seenIds.add(profile.id);
    profiles.push({ id: profile.id, config: { ...baseConfig, ...profile.overrides } });
  }
  return profiles;
}

function rejected(id, reason, metrics = {}) {
  return { ok: false, summary: { id, status: "rejected", reason, ...metrics } };
}

async function runAttempt({ id, config }, attemptPath, inputPath, inputGeometry, remesher, validator) {
  await mkdir(attemptPath, { recursive: true });
  const effectiveConfigPath = path.join(attemptPath, "config.effective.json");
  const patternPath = path.join(attemptPath, "pattern.json");
  const gltfPath = path.join(attemptPath, "patch.gltf");
  await writeFile(effectiveConfigPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

  const result = spawnSync(
    remesher.bin,
    [
      ...remesher.prefixArgs,
      "--input", inputPath,
      "--config", effectiveConfigPath,
      "--pattern-out", patternPath,
      "--gltf-out", gltfPath
    ],
    { encoding: "utf8" }
  );
  if (result.error) {
    return rejected(id, `failed to start Remesher: ${result.error.message}`);
  }
  const log = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  await writeFile(path.join(attemptPath, "remesher.log"), log, "utf8");
  if (result.status !== 0) {
    return rejected(id, `Remesher exited with status ${result.status}`);
  }
  const fatalWarning = FATAL_UPSTREAM_WARNINGS.find((pattern) => pattern.test(log));
  if (fatalWarning) {
    const line = log.split(/\r?\n/).find((entry) => fatalWarning.test(entry));
    return rejected(id, line?.trim() || "Remesher reported an incomplete result");
  }

  let pattern;
  try {
    pattern = JSON.parse(await readFile(patternPath, "utf8"));
  } catch (error) {
    return rejected(id, `failed to read Pattern JSON: ${error.message}`);
  }
  const yarnIds = new Set(Array.isArray(pattern.face_yarn) ? pattern.face_yarn : []);
  const sewingEdges = Array.isArray(pattern.frontier_zip_edges) ? pattern.frontier_zip_edges : [];
  const loops = Array.isArray(pattern.loops) ? pattern.loops : [];
  const openLoops = loops.filter((loop) => loop?.status !== "closed");
  const metrics = {
    yarnCount: yarnIds.size,
    seamCount: sewingEdges.length,
    loopCount: loops.length,
    openLoopCount: openLoops.length
  };
  if (yarnIds.size !== 1) {
    return rejected(id, `candidate must use exactly one yarn (single yarn); found ${yarnIds.size}`, metrics);
  }
  if (sewingEdges.length > 0) {
    return rejected(id, `candidate must not require sewing seams; found ${sewingEdges.length}`, metrics);
  }
  if (loops.length === 0 || openLoops.length > 0) {
    return rejected(
      id,
      `candidate must contain only closed loops; found ${openLoops.length || "none recorded"}`,
      metrics
    );
  }

  const validatorOutputPath = path.join(attemptPath, "validation");
  await mkdir(validatorOutputPath, { recursive: true });
  await writeFile(
    path.join(validatorOutputPath, "package.json"),
    `${JSON.stringify({ private: true, type: "commonjs" }, null, 2)}\n`,
    "utf8"
  );
  const parse59Path = path.resolve(
    "vendor", "crochetparade-remesher", "ui", "src-tauri", "bin", "parse59.js"
  );
  const validation = spawnSync(
    validator.bin,
    [
      ...validator.prefixArgs,
      "cp-validate",
      "--pattern", patternPath,
      "--parse59", parse59Path,
      "--out-dir", validatorOutputPath
    ],
    { encoding: "utf8" }
  );
  if (validation.error) {
    return rejected(id, `failed to start CrochetPARADE validator: ${validation.error.message}`, metrics);
  }
  const validationLog = `${validation.stdout ?? ""}${validation.stderr ?? ""}`;
  await writeFile(path.join(attemptPath, "validator.log"), validationLog, "utf8");
  if (validation.status !== 0) {
    return rejected(id, `CrochetPARADE validator failed with status ${validation.status}`, metrics);
  }
  let stitchReport;
  try {
    stitchReport = await buildStitchReport(
      path.join(validatorOutputPath, "crochetparade_base.dot"),
      path.join(validatorOutputPath, "crochetparade_base.txt")
    );
  } catch (error) {
    return rejected(id, error instanceof Error ? error.message : String(error), metrics);
  }
  await writeFile(
    path.join(attemptPath, "stitch-report.json"),
    `${JSON.stringify(stitchReport, null, 2)}\n`,
    "utf8"
  );
  let geometryReport;
  try {
    geometryReport = buildGeometryReport(inputGeometry.triangles, pattern, config.seed_axis);
  } catch (error) {
    return rejected(id, error instanceof Error ? error.message : String(error), metrics);
  }
  await writeFile(
    path.join(attemptPath, "geometry-report.json"),
    `${JSON.stringify(geometryReport, null, 2)}\n`,
    "utf8"
  );
  return {
    ok: true,
    summary: {
      id,
      status: "selected",
      ...metrics,
      geometryStatus: geometryReport.status,
      geometryP95Normalized: geometryReport.metrics.symmetric.p95Normalized,
      geometryWarningThresholdNormalized: geometryReport.axis.researchWarningThresholdNormalized
    },
    attemptPath
  };
}

async function generate(args) {
  const { values } = parseArgs({
    args,
    options: {
      input: { type: "string" },
      config: { type: "string" },
      output: { type: "string" }
    },
    strict: true
  });

  const inputPath = requireOption(values, "input");
  const configPath = requireOption(values, "config");
  const outputPath = requireOption(values, "output");
  const inputGeometry = await preflightStl(inputPath);
  const outputParent = path.dirname(outputPath);
  await mkdir(outputParent, { recursive: true });
  const workPath = await mkdtemp(path.join(outputParent, ".crochetgen-staging-"));

  try {
    const profiles = await generationPlan(configPath);
    const remesher = remesherCommand();
    const validator = validatorCommand(remesher);
    const attempts = [];
    for (const [index, profile] of profiles.entries()) {
      const attemptPath = path.join(workPath, `attempt-${String(index).padStart(2, "0")}-${profile.id}`);
      const attempt = await runAttempt(
        profile,
        attemptPath,
        inputPath,
        inputGeometry,
        remesher,
        validator
      );
      attempts.push(attempt.summary);
      if (!attempt.ok) continue;

      const warnings = attempt.summary.geometryStatus === "warning"
        ? [{
          code: "GEOMETRY_P95_ABOVE_RESEARCH_THRESHOLD",
          report: "geometry-report.json",
          p95Normalized: attempt.summary.geometryP95Normalized,
          thresholdNormalized: attempt.summary.geometryWarningThresholdNormalized,
          message: "Sampled generated-surface error exceeds the Phase 0 research warning threshold."
        }]
        : [];

      await writeFile(
        path.join(attemptPath, "manifest.json"),
        `${JSON.stringify({
          schemaVersion: "0.1.0",
          status: "candidate",
          selectedProfile: profile.id,
          attempts,
          warnings,
          checks: {
            upstreamCompletion: "pass",
            singleYarn: "pass",
            noSewingSeams: "pass",
            closedLoops: "pass",
            validator: "pass",
            stitchConservation: "pass",
            geometryMeasurement: "pass"
          }
        }, null, 2)}\n`,
        "utf8"
      );
      await publishCandidate(attemptPath, outputPath);
      process.stdout.write(`${outputPath}\n`);
      return;
    }
    throw new Error([
      "no candidate profile passed all gates",
      ...attempts.map((attempt) => `- ${attempt.id}: ${attempt.reason}`)
    ].join("\n"));
  } finally {
    await rm(workPath, { recursive: true, force: true });
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "generate") {
    throw new Error("usage: crochetgen generate --input <model.stl> --config <config.json> --output <dir>");
  }
  await generate(args);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
