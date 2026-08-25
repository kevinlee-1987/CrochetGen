#!/usr/bin/env node

import { createServer } from "node:http";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectStlBuffer } from "./stl-preflight.mjs";
import { normalizeObjBuffer } from "./obj-import.mjs";
import { createCreativeProjectStore } from "./creative-project-store.mjs";
import { createCreativeProjectService } from "./creative-project-service.mjs";
import { createFakeCreativeProvider } from "./creative-provider.mjs";
import { creativeProviderFromEnv } from "./llm-provider.mjs";
import { createConceptAssetStore } from "./concept-asset-store.mjs";
import { createConceptAssetService, parseUnclearRegions } from "./concept-asset-service.mjs";
import { createFakeConceptProvider } from "./concept-provider.mjs";
import { createPartPlanService } from "./part-plan-service.mjs";
import { createPartTaskService } from "./part-task-service.mjs";
import { createModelAssetStore } from "./model-asset-store.mjs";
import { createModelAssetService } from "./model-asset-service.mjs";
import { createProjectOverviewService } from "./project-overview-service.mjs";
import { hasCompletePackaging, validateMaterialSpec } from "./project-palette.mjs";
import { createProjectPaletteService } from "./project-palette-service.mjs";
import { createAssemblyService } from "./assembly-service.mjs";
import { createBomService } from "./bom-service.mjs";
import { createProjectPackageService } from "./project-package-service.mjs";
import { createPartShapeService } from "./part-shape-service.mjs";
import { createTrialWeighingService } from "./trial-weighing-service.mjs";
import { compareWeighing } from "./weighing-comparison.mjs";
import { buildTrialReport } from "./trial-report.mjs";
import { loadCoefficientTable } from "./bom-coefficients.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const indexPath = path.join(projectRoot, "web", "index.html");
const stylePath = path.join(projectRoot, "web", "app.css");
const scriptPath = path.join(projectRoot, "web", "app.js");
const previewScriptPath = path.join(projectRoot, "web", "preview.js");
const pdfExportScriptPath = path.join(projectRoot, "web", "pdf-export.js");
const parametersScriptPath = path.join(projectRoot, "web", "parameters.js");
const creativeWorkspaceScriptPath = path.join(projectRoot, "web", "creative-workspace.js");
const cliPath = path.join(projectRoot, "src", "cli.mjs");
const configTemplatePath = path.join(projectRoot, "configs", "trial-sphere-50mm.json");
const packageMetadata = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
const MAX_MODEL_BYTES = 25 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_MODEL_BYTES + (64 * 1024);
const MAX_FEEDBACK_BYTES = 16 * 1024;
const MAX_PROFILE_BYTES = 16 * 1024;
const MAX_PROJECT_BYTES = 64 * 1024;
const MAX_CONCEPT_UPLOAD_BYTES = (8 * 1024 * 1024) + (64 * 1024);
const MAX_CREATIVE_PROJECT_BYTES = 64 * 1024;
const GENERATOR_VERSION = packageMetadata.version;
const JOB_ID_PATTERN = /^[0-9a-f-]{36}$/;
const ASSEMBLY_ORIENTATIONS = new Set(["forward", "backward", "upward", "downward", "outward", "custom"]);
const ASSEMBLY_METHODS = new Set(["sew", "crochet-together", "other"]);
const DOWNLOADS = new Map([
  ["crochetgen-pattern.json", "application/json"],
  ["manifest.json", "application/json"],
  ["pattern-validation.json", "application/json"],
  ["pattern-zh.md", "text/markdown"]
]);
const PREVIEW_ASSETS = new Map([
  ["input.stl", { contentType: "model/stl", location: (job) => job.inputPath }],
  ["patch.gltf", { contentType: "model/gltf+json", location: (job) => path.join(job.resultPath, "patch.gltf") }],
  ["patch.bin", { contentType: "application/octet-stream", location: (job) => path.join(job.resultPath, "patch.bin") }]
]);

// charset 只对文本类型有意义。给 PNG、STL 这类二进制挂 charset 是错的，
// 严格的客户端会据此尝试按文本解码。
const TEXT_CONTENT_TYPE = /^text\/|^application\/(json|javascript|xml)$|\+json$|\+xml$/;

function send(response, status, body, contentType) {
  response.writeHead(status, {
    "content-type": TEXT_CONTENT_TYPE.test(contentType) ? `${contentType}; charset=utf-8` : contentType,
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY"
  });
  response.end(body);
}

function sendJson(response, status, value) {
  send(response, status, `${JSON.stringify(value)}\n`, "application/json");
}

function sendCreativeProjectError(response, error, requestId) {
  const storeStatusCodes = {
    CREATIVE_PROJECT_NOT_FOUND: 404,
    CONVERSATION_NOT_FOUND: 404,
    DESIGN_REVISION_NOT_FOUND: 404,
    INVALID_PROJECT_ID: 400
  };
  const code = error?.code
    ?? (error?.statusCode === 413 ? "REQUEST_TOO_LARGE" : null)
    ?? (error?.statusCode === 400 ? "INVALID_JSON" : "INTERNAL_ERROR");
  const standardMessages = {
    INVALID_JSON: "请求内容不是有效的 JSON。",
    REQUEST_TOO_LARGE: "请求内容超过允许的大小。",
    INTERNAL_ERROR: "服务器暂时无法处理此请求。"
  };
  sendJson(response, error?.statusCode ?? storeStatusCodes[code] ?? 500, {
    code,
    message: standardMessages[code] ?? (error instanceof Error ? error.message : String(error)),
    fieldErrors: error?.fieldErrors ?? [],
    requestId,
    ...(error?.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {})
  });
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    fileName: job.fileName,
    parameters: job.parameters,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    error: job.error,
    modelSummary: job.modelSummary ?? null,
    trialProfile: job.trialProfile ?? null,
    provenance: job.provenance ?? null,
    physicalStatus: job.status === "succeeded"
      ? (job.physicalStatus ?? "awaiting-trial")
      : "not-ready",
    preview: job.status === "succeeded"
      ? { url: `/api/jobs/${job.id}/preview` }
      : null,
    validation: job.status === "succeeded"
      ? { url: `/api/jobs/${job.id}/validation` }
      : null,
    diagnostics: job.status === "failed"
      ? {
        json: {
          name: "crochetgen-diagnostic.json",
          url: `/api/jobs/${job.id}/diagnostic.json`
        }
      }
      : null,
    exports: job.status === "succeeded"
      ? {
        projectJson: {
          name: "crochetgen-project.json",
          url: `/api/jobs/${job.id}/export/project.json`
        }
      }
      : null,
    files: job.status === "succeeded"
      ? [...DOWNLOADS.keys()].map((name) => ({
        name,
        url: `/api/jobs/${job.id}/files/${name}`
      }))
      : []
  };
}

function normalizedPercent(value) {
  return Math.round((value * 100) * 100) / 100;
}

async function previewDescriptor(job) {
  const report = JSON.parse(await readFile(
    path.join(job.resultPath, "geometry-report.json"),
    "utf8"
  ));
  const baseUrl = `/api/jobs/${job.id}/preview`;
  const symmetric = report.metrics.symmetric;
  const orderedAxisBins = [...report.axis.bins].reverse();
  return {
    kind: "approximate-geometric-preview",
    disclaimer: report.disclaimer,
    assets: {
      original: `${baseUrl}/input.stl`,
      generated: `${baseUrl}/patch.gltf`,
      buffer: `${baseUrl}/patch.bin`
    },
    geometry: {
      status: report.status,
      metric: report.metric,
      symmetric: {
        meanPercent: normalizedPercent(symmetric.meanNormalized),
        rmsPercent: normalizedPercent(symmetric.rmsNormalized),
        p95Percent: normalizedPercent(symmetric.p95Normalized),
        maxPercent: normalizedPercent(symmetric.maxNormalized)
      },
      axis: {
        vector: report.axis.vector,
        order: "start-to-finish",
        binCount: report.axis.binCount,
        warningThresholdPercent: normalizedPercent(report.axis.researchWarningThresholdNormalized),
        warningBins: orderedAxisBins
          .map((bin, index) => ({ bin, index }))
          .filter(({ bin }) => bin.warning)
          .map(({ index }) => index),
        bins: orderedAxisBins.map((bin, index) => ({
          index,
          startPercent: normalizedPercent(index / report.axis.binCount),
          endPercent: normalizedPercent((index + 1) / report.axis.binCount),
          p95Percent: normalizedPercent(bin.p95Normalized),
          warning: bin.warning
        }))
      }
    }
  };
}

async function projectExport(job) {
  const [pattern, validation, preview] = await Promise.all([
    readFile(path.join(job.resultPath, "crochetgen-pattern.json"), "utf8").then(JSON.parse),
    readFile(path.join(job.resultPath, "pattern-validation.json"), "utf8").then(JSON.parse),
    previewDescriptor(job)
  ]);
  return {
    schemaVersion: "1.0.0",
    projectId: job.id,
    resultVersion: job.id,
    createdAt: job.createdAt,
    generatorVersion: job.provenance?.generatorVersion ?? GENERATOR_VERSION,
    input: {
      fileName: job.fileName,
    format: job.modelSummary?.format === "obj" ? "obj" : "stl",
      sha256: job.provenance?.inputSha256 ?? null
    },
    parameters: {
      ...job.parameters,
      mainAxisVector: preview.geometry.axis.vector
    },
    trialProfile: job.trialProfile ?? null,
    pattern,
    rounds: pattern.rounds.map((round, index) => ({
      ...round,
      spatialIndex: {
        axis: "main",
        normalizedAxisPercent: Math.round((((index + 0.5) / pattern.rounds.length) * 100) * 100) / 100
      }
    })),
    validation,
    warnings: pattern.warnings ?? [],
    geometry: preview.geometry
  };
}

function validationIssue(severity, issue, source) {
  return {
    ...Object.fromEntries(Object.entries(issue).filter(([key]) => !["code", "message", "severity", "source"].includes(key))),
    severity,
    code: issue.code,
    message: issue.message,
    source
  };
}

async function validationReport(job) {
  const [manifest, stitchReport, patternValidation, pattern, geometry] = await Promise.all([
    readFile(path.join(job.resultPath, "manifest.json"), "utf8").then(JSON.parse),
    readFile(path.join(job.resultPath, "stitch-report.json"), "utf8").then(JSON.parse),
    readFile(path.join(job.resultPath, "pattern-validation.json"), "utf8").then(JSON.parse),
    readFile(path.join(job.resultPath, "crochetgen-pattern.json"), "utf8").then(JSON.parse),
    readFile(path.join(job.resultPath, "geometry-report.json"), "utf8").then(JSON.parse)
  ]);
  const errors = (patternValidation.errors ?? []).map((issue) => (
    validationIssue("error", issue, "pattern-validation.json")
  ));
  const warnings = [
    ...(pattern.warnings ?? []).map((issue) => (
      validationIssue("warning", issue, "crochetgen-pattern.json")
    )),
    ...(manifest.warnings ?? []).map((issue) => (
      validationIssue("warning", issue, "manifest.json")
    ))
  ];
  const infos = [
    {
      severity: "info",
      code: "MODEL_PREFLIGHT_PASSED",
      message: `The uploaded ${job.modelSummary?.format === "obj" ? "OBJ" : "STL"} was parsed within the configured file and triangle limits.`,
      source: "upload-preflight",
      triangleCount: job.modelSummary?.triangleCount ?? null
    },
    {
      severity: "info",
      code: "UPSTREAM_VALIDATION_PASSED",
      message: "CrochetPARADE generation and validator checks completed successfully.",
      source: "manifest.json",
      selectedProfile: manifest.selectedProfile ?? null
    }
  ];
  const sections = [
    {
      id: "model",
      label: "Model preflight",
      status: "pass",
      checks: {
        parsedStl: "pass",
        fileSizeLimit: "pass",
        triangleLimit: "pass",
        unitConfirmed: job.modelSummary?.unitStatus === "user-confirmed" ? "pass" : "warning"
      },
      summary: job.modelSummary
    },
    {
      id: "crochet-structure",
      label: "Crochet structure",
      status: stitchReport.status === "pass" ? "pass" : "fail",
      checks: {
        upstreamCompletion: manifest.checks?.upstreamCompletion,
        singleYarn: manifest.checks?.singleYarn,
        noSewingSeams: manifest.checks?.noSewingSeams,
        closedLoops: manifest.checks?.closedLoops,
        validator: manifest.checks?.validator,
        stitchConservation: manifest.checks?.stitchConservation,
        ...stitchReport.checks
      },
      metrics: {
        yarnCount: manifest.attempts?.find(({ status }) => status === "selected")?.yarnCount ?? null,
        seamCount: manifest.attempts?.find(({ status }) => status === "selected")?.seamCount ?? null,
        roundCount: stitchReport.roundCount ?? null
      }
    },
    {
      id: "human-pattern",
      label: "Human-readable pattern",
      status: patternValidation.status === "pass" ? "pass" : "fail",
      checks: patternValidation.checks
    },
    {
      id: "geometry",
      label: "Geometric approximation",
      status: geometry.status === "pass" ? "pass" : "warning",
      checks: {
        geometryMeasurement: manifest.checks?.geometryMeasurement,
        physicalScale: manifest.checks?.physicalScale
      },
      metrics: {
        p95Percent: normalizedPercent(geometry.metrics.symmetric.p95Normalized),
        warningThresholdPercent: normalizedPercent(geometry.axis.researchWarningThresholdNormalized),
        warningBinCount: geometry.axis.warningBins.length,
        binCount: geometry.axis.binCount
      },
      disclaimer: geometry.disclaimer
    }
  ];
  return {
    schemaVersion: "1.0.0",
    jobId: job.id,
    resultVersion: job.id,
    status: errors.length > 0 ? "fail" : warnings.length > 0 ? "warning" : "pass",
    counts: {
      errors: errors.length,
      warnings: warnings.length,
      infos: infos.length
    },
    sections,
    errors,
    warnings,
    infos,
    parameters: job.parameters,
    provenance: job.provenance,
    generatedAt: job.updatedAt
  };
}

async function parseJsonBody(request, { label = "feedback", maximumBytes = MAX_FEEDBACK_BYTES } = {}) {
  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (contentLength > maximumBytes) {
    request.resume();
    const error = new Error(`${label} must not exceed ${Math.floor(maximumBytes / 1024)} KB`);
    error.statusCode = 413;
    throw error;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maximumBytes) {
      const error = new Error(`${label} must not exceed ${Math.floor(maximumBytes / 1024)} KB`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error(`${label} must be valid JSON`);
    error.statusCode = 400;
    throw error;
  }
}

function profileText(input, name, { required = false, maximumLength = 120 } = {}) {
  const raw = input[name];
  if (raw === undefined || raw === null || raw === "") {
    if (!required) return null;
    const error = new Error(`${name} is required`);
    error.statusCode = 400;
    throw error;
  }
  if (typeof raw !== "string" || raw.trim().length === 0 || raw.trim().length > maximumLength) {
    const error = new Error(`${name} must be a non-empty string of at most ${maximumLength} characters`);
    error.statusCode = 400;
    throw error;
  }
  return raw.trim();
}

function profileNumber(input, name, { minimum, maximum }) {
  const value = input[name];
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    const error = new Error(`${name} must be a number between ${minimum} and ${maximum}`);
    error.statusCode = 400;
    throw error;
  }
  return value;
}

function trialProfileFields(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    const error = new Error("trial profile must be a JSON object");
    error.statusCode = 400;
    throw error;
  }
  const stuffingLevel = profileText(input, "stuffingLevel", { required: true, maximumLength: 20 });
  if (!["light", "standard", "firm"].includes(stuffingLevel)) {
    const error = new Error("stuffingLevel must be light, standard, or firm");
    error.statusCode = 400;
    throw error;
  }
  return {
    name: profileText(input, "name", { required: true, maximumLength: 80 }),
    testerName: profileText(input, "testerName", { required: true, maximumLength: 80 }),
    yarnBrand: profileText(input, "yarnBrand"),
    yarnName: profileText(input, "yarnName", { required: true }),
    yarnWeight: profileText(input, "yarnWeight", { maximumLength: 40 }),
    fiber: profileText(input, "fiber"),
    yarnSpecification: profileText(input, "yarnSpecification"),
    yarnLot: profileText(input, "yarnLot", { maximumLength: 80 }),
    hookBrand: profileText(input, "hookBrand"),
    hookSizeMm: profileNumber(input, "hookSizeMm", { minimum: 0.1, maximum: 30 }),
    stitchesPer10cm: profileNumber(input, "stitchesPer10cm", { minimum: 1, maximum: 1000 }),
    roundsPer10cm: profileNumber(input, "roundsPer10cm", { minimum: 1, maximum: 1000 }),
    stuffingLevel,
    // Phase D 的扩展字段独立成一块，不往顶层散：顶层那些是 Phase 0 就锁定的，
    // 生成任务照着它们做快照，多一个字段都可能波及已经跑通的流程。
    materialSpec: materialSpecField(input)
  };
}

/**
 * Phase D 新增的材料规格。没填不是错误，是「还没填」——
 * 缺包装规格时下游据此拒绝给出购买团数，而不是在这里把整份档案判死。
 * 但填了就必须合法，尤其建议损耗率必须带来源（ADR-005）。
 */
function materialSpecField(input) {
  const spec = input?.materialSpec;
  if (spec === undefined || spec === null) return null;
  const validation = validateMaterialSpec(spec);
  if (!validation.ok) {
    const error = new Error(
      `materialSpec 不合法：${validation.errors.map(({ path, message }) => `${path} ${message}`).join("；")}`
    );
    error.statusCode = 400;
    throw error;
  }
  return validation.value;
}

/** 包装是否齐全是推导出来的展示字段，和 readyForPattern 同一类：不落盘也不会漂移。 */
function decorateTrialProfile(profile) {
  return {
    ...profile,
    packagingComplete: hasCompletePackaging(profile?.materialSpec)
  };
}

async function listTrialProfiles(dataDir) {
  const profileDir = path.join(path.resolve(dataDir), "trial-profiles");
  let entries;
  try {
    entries = await readdir(profileDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { items: [], total: 0 };
    throw error;
  }
  const items = await Promise.all(entries
    .filter((entry) => entry.isFile() && /^[0-9a-f-]{36}\.json$/.test(entry.name))
    .map((entry) => readFile(path.join(profileDir, entry.name), "utf8").then(JSON.parse)));
  items.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  return { items: items.map(decorateTrialProfile), total: items.length };
}

async function createTrialProfile(dataDir, input) {
  const now = new Date().toISOString();
  const profile = {
    schemaVersion: "1.0.0",
    id: randomUUID(),
    revision: 1,
    ...trialProfileFields(input),
    createdAt: now,
    updatedAt: now
  };
  const profileDir = path.join(path.resolve(dataDir), "trial-profiles");
  await mkdir(profileDir, { recursive: true });
  await writeFile(
    path.join(profileDir, `${profile.id}.json`),
    `${JSON.stringify(profile, null, 2)}\n`,
    "utf8"
  );
  return decorateTrialProfile(profile);
}

async function readTrialProfile(dataDir, id) {
  try {
    return JSON.parse(await readFile(
      path.join(path.resolve(dataDir), "trial-profiles", `${id}.json`),
      "utf8"
    ));
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function updateTrialProfile(dataDir, id, input) {
  const current = await readTrialProfile(dataDir, id);
  if (!current) return null;
  const updated = {
    schemaVersion: "1.0.0",
    id,
    revision: current.revision + 1,
    ...trialProfileFields(input),
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString()
  };
  await writeFile(
    path.join(path.resolve(dataDir), "trial-profiles", `${id}.json`),
    `${JSON.stringify(updated, null, 2)}\n`,
    "utf8"
  );
  return decorateTrialProfile(updated);
}

function projectInputFields(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    const error = new Error("project must be a JSON object");
    error.statusCode = 400;
    throw error;
  }
  if (!Array.isArray(input.parts) || input.parts.length < 2 || input.parts.length > 24) {
    const error = new Error("parts must contain between 2 and 24 result versions");
    error.statusCode = 400;
    throw error;
  }
  const parts = input.parts.map((part, index) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) {
      const error = new Error(`parts[${index}] must be an object`);
      error.statusCode = 400;
      throw error;
    }
    const jobId = profileText(part, "jobId", { required: true, maximumLength: 36 });
    if (!JOB_ID_PATTERN.test(jobId)) {
      const error = new Error(`parts[${index}].jobId must be a valid result ID`);
      error.statusCode = 400;
      throw error;
    }
    if (!Number.isInteger(part.quantity) || part.quantity < 1 || part.quantity > 20) {
      const error = new Error(`parts[${index}].quantity must be an integer from 1 to 20`);
      error.statusCode = 400;
      throw error;
    }
    return {
      jobId,
      name: profileText(part, "name", { required: true, maximumLength: 80 }),
      quantity: part.quantity
    };
  });
  if (new Set(parts.map(({ jobId }) => jobId)).size !== parts.length) {
    const error = new Error("parts must reference unique result versions; use quantity for repeats");
    error.statusCode = 400;
    throw error;
  }
  return {
    name: profileText(input, "name", { required: true, maximumLength: 100 }),
    parts
  };
}

async function createMultiPartProject(dataDir, jobs, input) {
  const fields = projectInputFields(input);
  const resolvedParts = await Promise.all(fields.parts.map(async (part) => {
    const job = await resolveJob(jobs, dataDir, part.jobId);
    if (!job || job.status !== "succeeded") {
      const error = new Error(`result version ${part.jobId} is not available as a successful part`);
      error.statusCode = 409;
      throw error;
    }
    const pattern = JSON.parse(await readFile(
      path.join(job.resultPath, "crochetgen-pattern.json"),
      "utf8"
    ));
    return {
      id: randomUUID(),
      name: part.name,
      quantity: part.quantity,
      jobId: job.id,
      resultVersion: job.id,
      fileName: job.fileName,
      roundCount: pattern.rounds.length,
      parameters: job.parameters,
      trialProfile: job.trialProfile ?? null,
      provenance: job.provenance ?? null,
      physicalStatus: job.physicalStatus ?? "awaiting-trial",
      artifacts: {
        patternJson: `/api/jobs/${job.id}/files/crochetgen-pattern.json`,
        projectJson: `/api/jobs/${job.id}/export/project.json`,
        preview: `/api/jobs/${job.id}/preview`
      }
    };
  }));
  const now = new Date().toISOString();
  const project = {
    schemaVersion: "1.0.0",
    id: randomUUID(),
    revision: 1,
    name: fields.name,
    status: "parts-ready",
    assemblyStatus: "not-planned",
    totalPieces: resolvedParts.reduce((total, part) => total + part.quantity, 0),
    parts: resolvedParts,
    createdAt: now,
    updatedAt: now
  };
  const projectDir = path.join(path.resolve(dataDir), "projects");
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    path.join(projectDir, `${project.id}.json`),
    `${JSON.stringify(project, null, 2)}\n`,
    "utf8"
  );
  return project;
}

async function readMultiPartProject(dataDir, id) {
  try {
    return JSON.parse(await readFile(
      path.join(path.resolve(dataDir), "projects", `${id}.json`),
      "utf8"
    ));
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function listMultiPartProjects(dataDir) {
  const projectDir = path.join(path.resolve(dataDir), "projects");
  let entries;
  try {
    entries = await readdir(projectDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { items: [], total: 0 };
    throw error;
  }
  const items = await Promise.all(entries
    .filter((entry) => entry.isFile() && /^[0-9a-f-]{36}\.json$/.test(entry.name))
    .map((entry) => readFile(path.join(projectDir, entry.name), "utf8").then(JSON.parse)));
  items.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  return { items, total: items.length };
}

function assemblyPlanFields(project, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    const error = new Error("assembly plan must be a JSON object");
    error.statusCode = 400;
    throw error;
  }
  const expectedStepCount = project.parts.length - 1;
  if (!Array.isArray(input.steps) || input.steps.length !== expectedStepCount) {
    const error = new Error(`steps must contain exactly ${expectedStepCount} attachment instruction${expectedStepCount === 1 ? "" : "s"}`);
    error.statusCode = 400;
    throw error;
  }
  const partIds = new Set(project.parts.map((part) => part.id));
  const steps = input.steps.map((step, index) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      const error = new Error(`steps[${index}] must be an object`);
      error.statusCode = 400;
      throw error;
    }
    const partId = profileText(step, "partId", { required: true, maximumLength: 36 });
    const targetPartId = profileText(step, "targetPartId", { required: true, maximumLength: 36 });
    if (!partIds.has(partId) || !partIds.has(targetPartId)) {
      const error = new Error(`steps[${index}] must reference parts in this project`);
      error.statusCode = 400;
      throw error;
    }
    if (partId === targetPartId) {
      const error = new Error(`steps[${index}] cannot attach a part to itself`);
      error.statusCode = 400;
      throw error;
    }
    if (!Number.isInteger(step.targetRound) || step.targetRound < 1 || step.targetRound > 10000) {
      const error = new Error(`steps[${index}].targetRound must be an integer from 1 to 10000`);
      error.statusCode = 400;
      throw error;
    }
    const orientation = profileText(step, "orientation", { required: true, maximumLength: 20 });
    if (!ASSEMBLY_ORIENTATIONS.has(orientation)) {
      const error = new Error(`steps[${index}].orientation is not supported`);
      error.statusCode = 400;
      throw error;
    }
    const method = profileText(step, "method", { required: true, maximumLength: 30 });
    if (!ASSEMBLY_METHODS.has(method)) {
      const error = new Error(`steps[${index}].method is not supported`);
      error.statusCode = 400;
      throw error;
    }
    return {
      partId,
      targetPartId,
      targetRound: step.targetRound,
      position: profileText(step, "position", { required: true, maximumLength: 120 }),
      orientation,
      method,
      instructions: profileText(step, "instructions", { required: true, maximumLength: 500 })
    };
  });
  const attachedPartIds = new Set(steps.map((step) => step.partId));
  if (attachedPartIds.size !== steps.length) {
    const error = new Error("each non-base part must have exactly one attachment instruction");
    error.statusCode = 400;
    throw error;
  }
  const baseParts = project.parts.filter((part) => !attachedPartIds.has(part.id));
  if (baseParts.length !== 1) {
    const error = new Error("assembly plan must leave exactly one base part");
    error.statusCode = 400;
    throw error;
  }
  const targetByPart = new Map(steps.map((step) => [step.partId, step.targetPartId]));
  for (const part of project.parts) {
    const visited = new Set();
    let current = part.id;
    while (targetByPart.has(current)) {
      if (visited.has(current)) {
        const error = new Error("assembly plan cannot contain an attachment cycle");
        error.statusCode = 400;
        throw error;
      }
      visited.add(current);
      current = targetByPart.get(current);
    }
  }
  return {
    finishingNotes: profileText(input, "finishingNotes", { maximumLength: 1000 }),
    steps
  };
}

async function updateAssemblyPlan(dataDir, jobs, id, input) {
  const project = await readMultiPartProject(dataDir, id);
  if (!project) return null;
  const fields = assemblyPlanFields(project, input);
  const partsById = new Map(project.parts.map((part) => [part.id, part]));
  await Promise.all(fields.steps.map(async (step, index) => {
    const targetPart = partsById.get(step.targetPartId);
    const targetJob = await resolveJob(jobs, dataDir, targetPart.jobId);
    if (!targetJob || targetJob.status !== "succeeded") {
      const error = new Error(`steps[${index}] target result is no longer available`);
      error.statusCode = 409;
      throw error;
    }
    const pattern = JSON.parse(await readFile(
      path.join(targetJob.resultPath, "crochetgen-pattern.json"),
      "utf8"
    ));
    if (step.targetRound > pattern.rounds.length) {
      const error = new Error(`steps[${index}].targetRound exceeds ${targetPart.name}'s ${pattern.rounds.length} rounds`);
      error.statusCode = 400;
      throw error;
    }
  }));
  const now = new Date().toISOString();
  const updated = {
    ...project,
    revision: project.revision + 1,
    status: "assembly-ready",
    assemblyStatus: "planned",
    assemblyPlan: {
      revision: (project.assemblyPlan?.revision ?? 0) + 1,
      finishingNotes: fields.finishingNotes,
      steps: fields.steps.map((step, index) => ({
        id: randomUUID(),
        order: index + 1,
        ...step
      })),
      updatedAt: now
    },
    updatedAt: now
  };
  await writeFile(
    path.join(path.resolve(dataDir), "projects", `${id}.json`),
    `${JSON.stringify(updated, null, 2)}\n`,
    "utf8"
  );
  return updated;
}

function requireFeedbackMeasurement(value, name, required) {
  if ((value === null || value === undefined || value === "") && !required) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 2000) {
    const error = new Error(`${name} must be a number between 0 and 2000 mm`);
    error.statusCode = 400;
    throw error;
  }
  return value;
}

function percentError(actual, target) {
  if (actual === null) return null;
  return Math.round((((actual - target) / target) * 100) * 100) / 100;
}

async function readFeedback(job) {
  try {
    return JSON.parse(await readFile(path.join(job.jobDir, "feedback.json"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function saveFeedback(job, input) {
  if (job.status !== "succeeded") {
    const error = new Error("feedback is only accepted for a completed pattern job");
    error.statusCode = 409;
    throw error;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    const error = new Error("feedback must be a JSON object");
    error.statusCode = 400;
    throw error;
  }
  if (!["completed", "blocked"].includes(input.outcome)) {
    const error = new Error("outcome must be completed or blocked");
    error.statusCode = 400;
    throw error;
  }
  const completed = input.outcome === "completed";
  const actualWidthMm = requireFeedbackMeasurement(input.actualWidthMm, "actualWidthMm", completed);
  const actualHeightMm = requireFeedbackMeasurement(input.actualHeightMm, "actualHeightMm", completed);
  const testerName = profileText(input, "testerName", { required: true, maximumLength: 80 });
  const stuffingLevel = profileText(input, "stuffingLevel", { required: true, maximumLength: 20 });
  if (!["light", "standard", "firm"].includes(stuffingLevel)) {
    const error = new Error("stuffingLevel must be light, standard, or firm");
    error.statusCode = 400;
    throw error;
  }
  if (
    typeof input.durationMinutes !== "number"
    || !Number.isInteger(input.durationMinutes)
    || input.durationMinutes < 1
    || input.durationMinutes > 1440
  ) {
    const error = new Error("durationMinutes must be an integer from 1 to 1440");
    error.statusCode = 400;
    throw error;
  }
  if (typeof input.patternModified !== "boolean") {
    const error = new Error("patternModified must be a boolean");
    error.statusCode = 400;
    throw error;
  }
  const notes = input.notes === undefined ? "" : input.notes;
  if (typeof notes !== "string" || notes.length > 2000) {
    const error = new Error("notes must be a string of at most 2000 characters");
    error.statusCode = 400;
    throw error;
  }

  const [patternBytes, dimensionsReport] = await Promise.all([
    readFile(path.join(job.resultPath, "crochetgen-pattern.json")),
    readFile(path.join(job.resultPath, "dimensions-report.json"), "utf8").then(JSON.parse)
  ]);
  const pattern = JSON.parse(patternBytes.toString("utf8"));
  const problematicRounds = input.problematicRounds ?? [];
  const lastRound = pattern.rounds.length;
  if (
    !Array.isArray(problematicRounds)
    || problematicRounds.length > lastRound
    || problematicRounds.some((round) => !Number.isInteger(round) || round < 1 || round > lastRound)
    || new Set(problematicRounds).size !== problematicRounds.length
  ) {
    const error = new Error(`problematicRounds must contain unique round numbers from 1 to ${lastRound}`);
    error.statusCode = 400;
    throw error;
  }
  const modifications = input.modifications ?? [];
  if (!Array.isArray(modifications) || modifications.length > lastRound) {
    const error = new Error(`modifications must be an array with at most ${lastRound} entries`);
    error.statusCode = 400;
    throw error;
  }
  const normalizedModifications = modifications.map((modification) => {
    if (!modification || typeof modification !== "object" || Array.isArray(modification)) {
      const error = new Error("each modifications entry must contain a round and note");
      error.statusCode = 400;
      throw error;
    }
    const round = modification.round;
    const note = typeof modification.note === "string" ? modification.note.trim() : "";
    if (!Number.isInteger(round) || round < 1 || round > lastRound || !note || note.length > 500) {
      const error = new Error(`each modifications entry must have a round from 1 to ${lastRound} and a note of at most 500 characters`);
      error.statusCode = 400;
      throw error;
    }
    return { round, note };
  });
  if (new Set(normalizedModifications.map(({ round }) => round)).size !== normalizedModifications.length) {
    const error = new Error("modifications must not repeat a round");
    error.statusCode = 400;
    throw error;
  }
  if (input.patternModified !== (normalizedModifications.length > 0)) {
    const error = new Error("modifications must be provided exactly when patternModified is true");
    error.statusCode = 400;
    throw error;
  }

  const boundingBox = dimensionsReport.target?.boundingBoxMm;
  const targetWidthMm = Math.max(boundingBox?.[0] ?? 0, boundingBox?.[1] ?? 0);
  const targetHeightMm = dimensionsReport.target?.axisLengthMm;
  if (!(targetWidthMm > 0) || !(targetHeightMm > 0)) {
    throw new Error("generation result is missing target dimensions");
  }
  const widthError = percentError(actualWidthMm, targetWidthMm);
  const heightError = percentError(actualHeightMm, targetHeightMm);
  const availableErrors = [widthError, heightError].filter((value) => value !== null);
  const meanAbsolute = availableErrors.length === 0
    ? null
    : Math.round((availableErrors.reduce((total, value) => total + Math.abs(value), 0) / availableErrors.length) * 100) / 100;
  const previous = await readFeedback(job);
  const revision = (previous?.revision ?? 0) + 1;
  const feedback = {
    schemaVersion: "1.0.0",
    jobId: job.id,
    resultFingerprint: createHash("sha256").update(patternBytes).digest("hex"),
    revision,
    submittedAt: new Date().toISOString(),
    physicalStatus: completed ? "physically-verified" : "trial-failed",
    outcome: input.outcome,
    target: { widthMm: targetWidthMm, heightMm: targetHeightMm },
    actual: { widthMm: actualWidthMm, heightMm: actualHeightMm },
    errorPercent: { width: widthError, height: heightError, meanAbsolute },
    testerName,
    stuffingLevel,
    durationMinutes: input.durationMinutes,
    patternModified: input.patternModified,
    modifications: normalizedModifications.sort((left, right) => left.round - right.round),
    problematicRounds: [...problematicRounds].sort((left, right) => left - right),
    notes: notes.trim(),
    trialProfile: job.trialProfile ?? null
  };
  const revisionDir = path.join(job.jobDir, "feedback-revisions");
  await mkdir(revisionDir, { recursive: true });
  const serialized = `${JSON.stringify(feedback, null, 2)}\n`;
  await writeFile(path.join(revisionDir, `${String(revision).padStart(4, "0")}.json`), serialized, "utf8");
  await writeFile(path.join(job.jobDir, "feedback.json"), serialized, "utf8");
  job.physicalStatus = feedback.physicalStatus;
  job.updatedAt = feedback.submittedAt;
  await persistJob(job);
  return feedback;
}

function requireNumber(form, name, { minimum, maximum }) {
  const value = Number(form.get(name));
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function requireChoice(form, name, choices) {
  const value = String(form.get(name) ?? "");
  if (!choices.includes(value)) {
    throw new Error(`${name} must be one of: ${choices.join(", ")}`);
  }
  return value;
}

function optionalText(form, name, maximumLength = 120) {
  const value = String(form.get(name) ?? "").trim();
  if (value.length > maximumLength) {
    throw new Error(`${name} must not exceed ${maximumLength} characters`);
  }
  return value || null;
}

function optionalNumber(form, name, { minimum, maximum }) {
  const raw = String(form.get(name) ?? "").trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function selectedAxis(parameters) {
  const axis = {
    x: [1, 0, 0],
    y: [0, 1, 0],
    z: [0, 0, 1]
  }[parameters.mainAxis];
  return parameters.startSide === "negative" ? axis.map((value) => -value) : axis;
}

// 概念图上传只信任请求体的字节内容：文件名和客户端声明的 MIME 都不参与任何决策。
async function parseConceptUpload(request) {
  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (contentLength > MAX_CONCEPT_UPLOAD_BYTES) {
    const error = new Error("concept image must not exceed 8 MB");
    error.statusCode = 413;
    error.code = "REQUEST_TOO_LARGE";
    throw error;
  }
  const webRequest = new Request("http://localhost/api/creative-projects/concept-assets", {
    method: "POST",
    headers: request.headers,
    body: Readable.toWeb(request),
    duplex: "half"
  });
  let form;
  try {
    form = await webRequest.formData();
  } catch (cause) {
    const error = new Error("concept upload must be multipart/form-data");
    error.statusCode = 422;
    error.code = "INVALID_PROJECT_INPUT";
    error.fieldErrors = [{ path: "image", message: "上传内容必须是 multipart/form-data。" }];
    throw error;
  }
  const image = form.get("image");
  if (!(image instanceof Blob) || image.size === 0) {
    const error = new Error("concept image is required");
    error.statusCode = 422;
    error.code = "INVALID_PROJECT_INPUT";
    error.fieldErrors = [{ path: "image", message: "请选择一张概念图。" }];
    throw error;
  }
  if (image.size > MAX_CONCEPT_UPLOAD_BYTES) {
    const error = new Error("concept image must not exceed 8 MB");
    error.statusCode = 413;
    error.code = "REQUEST_TOO_LARGE";
    throw error;
  }
  return {
    role: String(form.get("role") ?? "primary").trim(),
    unclearRegions: parseUnclearRegions(form.get("unclearRegions")),
    binary: Buffer.from(await image.arrayBuffer())
  };
}

const MAX_MODEL_UPLOAD_BYTES = 25 * 1024 * 1024;

async function parseModelUpload(request) {
  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (contentLength > MAX_MODEL_UPLOAD_BYTES + (64 * 1024)) {
    const error = new Error("model must not exceed 25 MB");
    error.statusCode = 413;
    error.code = "REQUEST_TOO_LARGE";
    throw error;
  }
  const webRequest = new Request("http://localhost/api/creative-projects/model-assets", {
    method: "POST",
    headers: request.headers,
    body: Readable.toWeb(request),
    duplex: "half"
  });
  let form;
  try {
    form = await webRequest.formData();
  } catch {
    const error = new Error("model upload must be multipart/form-data");
    error.statusCode = 422;
    error.code = "INVALID_PROJECT_INPUT";
    error.fieldErrors = [{ path: "model", message: "上传内容必须是 multipart/form-data。" }];
    throw error;
  }
  const model = form.get("model");
  if (!(model instanceof Blob) || model.size === 0) {
    const error = new Error("model file is required");
    error.statusCode = 422;
    error.code = "INVALID_PROJECT_INPUT";
    error.fieldErrors = [{ path: "model", message: "请选择一个模型文件。" }];
    throw error;
  }
  if (model.size > MAX_MODEL_UPLOAD_BYTES) {
    const error = new Error("model must not exceed 25 MB");
    error.statusCode = 413;
    error.code = "REQUEST_TOO_LARGE";
    throw error;
  }
  // 文件名只用于展示和记录，不参与格式判断，也不进任何路径。
  const rawName = typeof model.name === "string" && model.name.length ? model.name : "model";
  return {
    originalName: rawName.slice(0, 200),
    sourceUnit: form.get("sourceUnit") === null ? null : String(form.get("sourceUnit")).trim(),
    upAxis: form.get("upAxis") === null ? "y" : String(form.get("upAxis")).trim(),
    binary: Buffer.from(await model.arrayBuffer())
  };
}

async function parseUpload(request) {
  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (contentLength > MAX_MULTIPART_BYTES) {
    const error = new Error("model file must not exceed 25 MB");
    error.statusCode = 413;
    throw error;
  }
  const webRequest = new Request("http://localhost/api/jobs", {
    method: "POST",
    headers: request.headers,
    body: Readable.toWeb(request),
    duplex: "half"
  });
  const form = await webRequest.formData();
  const model = form.get("model");
  if (!(model instanceof Blob) || typeof model.name !== "string") {
    throw new Error("model OBJ or STL file is required");
  }
  const extension = path.extname(model.name).toLowerCase();
  if (![".stl", ".obj"].includes(extension)) {
    throw new Error("only STL and OBJ files are supported by the current local MVP");
  }
  if (model.size === 0 || model.size > MAX_MODEL_BYTES) {
    const error = new Error("model file must be between 1 byte and 25 MB");
    error.statusCode = model.size > MAX_MODEL_BYTES ? 413 : 400;
    throw error;
  }
  const trialProfileId = String(form.get("trialProfileId") ?? "").trim();
  if (trialProfileId && !JOB_ID_PATTERN.test(trialProfileId)) {
    throw new Error("trialProfileId must be a valid profile ID");
  }
  return {
    model,
    format: extension.slice(1),
    trialProfileId: trialProfileId || null,
    parameters: {
      targetLongestMm: requireNumber(form, "targetLongestMm", { minimum: 50, maximum: 500 }),
      stitchesPer10cm: requireNumber(form, "stitchesPer10cm", { minimum: 1, maximum: 1000 }),
      roundsPer10cm: requireNumber(form, "roundsPer10cm", { minimum: 1, maximum: 1000 }),
      mainAxis: requireChoice(form, "mainAxis", ["x", "y", "z"]),
      startSide: requireChoice(form, "startSide", ["positive", "negative"]),
      sourceUnit: requireChoice(form, "sourceUnit", ["mm", "cm", "m", "in"]),
      yarnName: optionalText(form, "yarnName"),
      yarnWeight: optionalText(form, "yarnWeight", 40),
      fiber: optionalText(form, "fiber"),
      hookSizeMm: optionalNumber(form, "hookSizeMm", { minimum: 0.1, maximum: 30 })
    }
  };
}

async function persistJob(job) {
  await writeFile(
    path.join(job.jobDir, "job.json"),
    `${JSON.stringify(publicJob(job), null, 2)}\n`,
    "utf8"
  );
}

async function ensureJobProvenance(job) {
  const provenance = {
    inputSha256: job.provenance?.inputSha256 ?? null,
    generatorVersion: job.provenance?.generatorVersion ?? GENERATOR_VERSION,
    patternSchemaVersion: job.provenance?.patternSchemaVersion ?? null
  };
  let changed = JSON.stringify(job.provenance ?? null) !== JSON.stringify(provenance);
  if (!provenance.inputSha256) {
    provenance.inputSha256 = createHash("sha256").update(await readFile(job.sourcePath ?? job.inputPath)).digest("hex");
    changed = true;
  }
  if (job.status === "succeeded" && !provenance.patternSchemaVersion) {
    const pattern = JSON.parse(await readFile(
      path.join(job.resultPath, "crochetgen-pattern.json"),
      "utf8"
    ));
    provenance.patternSchemaVersion = pattern.schemaVersion ?? null;
    changed = true;
  }
  if (changed) {
    job.provenance = provenance;
    await persistJob(job);
  }
  return job;
}

function humanizeGenerationError(rawError) {
  const raw = String(rawError ?? "").trim();
  const rules = [
    {
      pattern: /invalid (?:ASCII|binary) STL|expected three vertices per facet/i,
      message: "模型文件不是有效的 STL：无法读取完整三角面。请在建模软件中重新导出为 ASCII 或二进制 STL 后再上传。"
    },
    {
      pattern: /open edges/i,
      message: "模型不是封闭网格：存在开放边，连续螺旋钩会留下无法处理的开口。请先执行封孔或实体化后重新上传。"
    },
    {
      pattern: /connected components/i,
      message: "模型包含多个彼此分离的主体，当前版本只能生成一个连续主体。请合并模型，或只保留需要生成的主体。"
    },
    {
      pattern: /through-hole|Euler characteristic/i,
      message: "模型包含孔洞或非球面拓扑，无法用当前的连续螺旋短针结构表达。请封闭孔洞后重新上传。"
    },
    {
      pattern: /multiple contours/i,
      message: "模型在同一高度出现多个轮廓，通常意味着分叉或相互分离的截面。请简化为每层只有一个封闭轮廓的主体。"
    },
    {
      pattern: /thin structure|thin physical target/i,
      message: "模型局部过薄，按当前尺寸和 gauge 不足以容纳最低针数。请增大目标尺寸、使用更细的 gauge，或加粗该部位。"
    },
    {
      pattern: /self-intersection|intersecting triangle/i,
      message: "模型表面存在自相交，无法可靠建立钩织圈层。请在建模软件中修复相交面后重新上传。"
    },
    {
      pattern: /no candidate profile passed|human pattern export failed/i,
      message: "模型通过了基础检查，但没有候选结果能同时满足连续单线、无接缝和可执行图纸规则。请简化造型或调整目标尺寸后重试。"
    }
  ];
  return rules.find(({ pattern }) => pattern.test(raw))?.message
    ?? `生成失败：${raw.slice(0, 1000) || "生成器没有返回详细原因，请检查本地日志。"}`;
}

function generationFailure(rawError) {
  const raw = String(rawError ?? "").trim();
  const categories = [
    {
      pattern: /invalid (?:ASCII|binary) STL|expected three vertices per facet/i,
      code: "INVALID_STL",
      stage: "model-preflight",
      nextAction: "请在建模软件中重新导出完整的 ASCII 或二进制 STL 后再上传。"
    },
    {
      pattern: /open edges/i,
      code: "MODEL_OPEN_EDGES",
      stage: "model-preflight",
      nextAction: "请先封孔或实体化模型，确认网格封闭后重新上传。"
    },
    {
      pattern: /connected components/i,
      code: "MULTIPLE_COMPONENTS",
      stage: "model-preflight",
      nextAction: "请合并模型，或只保留需要生成图纸的单一主体。"
    },
    {
      pattern: /through-hole|Euler characteristic/i,
      code: "UNSUPPORTED_TOPOLOGY",
      stage: "model-preflight",
      nextAction: "请封闭孔洞，并将模型调整为无分叉、球面拓扑的单一主体。"
    },
    {
      pattern: /multiple contours/i,
      code: "MULTIPLE_CONTOURS",
      stage: "remeshing",
      nextAction: "请简化造型，使沿生成主轴的每层只有一个封闭轮廓。"
    },
    {
      pattern: /thin structure|thin physical target/i,
      code: "THIN_TARGET",
      stage: "physical-scaling",
      nextAction: "请增大目标尺寸、使用更细的 gauge，或加粗过薄部位。"
    },
    {
      pattern: /self-intersection|intersecting triangle/i,
      code: "SELF_INTERSECTION",
      stage: "model-preflight",
      nextAction: "请在建模软件中修复相交面后重新上传。"
    },
    {
      pattern: /no candidate profile passed|human pattern export failed/i,
      code: "NO_VALID_CANDIDATE",
      stage: "pattern-validation",
      nextAction: "请简化造型或调整目标尺寸后重试。"
    }
  ];
  const matchedCategory = categories.find(({ pattern }) => pattern.test(raw));
  const category = matchedCategory ?? {
    code: "GENERATION_FAILED",
    stage: "generation",
    nextAction: "请检查模型和参数后重试；如持续失败，请查看本机任务日志。"
  };
  return {
    code: category.code,
    stage: category.stage,
    message: matchedCategory
      ? humanizeGenerationError(raw)
      : "生成失败，但公开诊断中没有包含原始日志。请在本机检查任务日志后重试。",
    nextAction: category.nextAction
  };
}

async function persistDiagnostic(job, failure) {
  const diagnostic = {
    schemaVersion: "1.0.0",
    jobId: job.id,
    resultVersion: job.id,
    status: "failed",
    input: {
      fileName: job.fileName,
      format: job.modelSummary?.format ?? "stl",
      sha256: job.provenance?.inputSha256 ?? null,
      modelSummary: job.modelSummary ?? null
    },
    parameters: job.parameters,
    error: failure,
    provenance: job.provenance,
    generatedAt: job.updatedAt
  };
  await writeFile(
    path.join(job.jobDir, "crochetgen-diagnostic.json"),
    `${JSON.stringify(diagnostic, null, 2)}\n`,
    "utf8"
  );
}

// 生成器没有自己的超时（Phase 0 既有行为）。某些参数组合会长时间不返回，
// 于是任务永远停在 running：轮询的人永远等不到结果，子进程一直占着 CPU。
//
// 这是**资源上限**，不是领域阈值——它回答的是「等多久算卡住了」，
// 不是「多少误差算对上了」。所以给一个代码默认值是合适的，同时留环境变量可调。
// 默认取 10 分钟：比已知最慢的合法生成宽出一大截，又不至于让人等一整天。
const DEFAULT_GENERATION_TIMEOUT_MS = 600_000;

function runGeneration(job, generationEnv, {
  timeoutMs = DEFAULT_GENERATION_TIMEOUT_MS,
  spawnGeneration = spawn
} = {}) {
  job.status = "running";
  job.updatedAt = new Date().toISOString();
  void persistJob(job);
  const child = spawnGeneration(
    process.execPath,
    [
      cliPath,
      "generate",
      "--input", job.inputPath,
      "--config", job.configPath,
      "--output", job.resultPath
    ],
    {
      cwd: projectRoot,
      env: generationEnv,
      windowsHide: true
    }
  );
  const stderr = [];
  let completionStarted = false;
  let timedOut = false;

  // 卡住时把子进程杀掉并把任务判失败。不杀的话它会一直占着 CPU，
  // 而任务永远停在 running——比失败更糟：失败至少是个结论。
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      if (completionStarted) return;
      timedOut = true;
      try {
        child.kill();
      } catch {
        // 子进程可能已经自己退了，这里没有别的可做。
      }
    }, timeoutMs)
    : null;
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
  };
  // 别让这个定时器把进程吊着不退。
  timer?.unref?.();

  child.stdout.resume();
  child.stderr.on("data", (chunk) => {
    stderr.push(chunk);
    if (stderr.reduce((total, value) => total + value.length, 0) > 64 * 1024) stderr.shift();
  });
  child.once("error", async (error) => {
    if (completionStarted) return;
    completionStarted = true;
    clearTimer();
    const failure = {
      code: "GENERATOR_START_FAILED",
      stage: "generation-start",
      message: "无法启动生成器。公开诊断中没有包含本机路径或底层错误详情。",
      nextAction: "请检查本机 Node.js、生成器文件和执行权限后重试。"
    };
    const completed = {
      ...job,
      status: "failed",
      error: failure.message,
      updatedAt: new Date().toISOString()
    };
    await persistDiagnostic(completed, failure);
    await persistJob(completed);
    Object.assign(job, completed);
  });
  child.once("exit", async (code) => {
    if (completionStarted) return;
    completionStarted = true;
    clearTimer();
    const rawError = Buffer.concat(stderr).toString("utf8").trim();
    if (rawError) {
      await writeFile(path.join(job.jobDir, "generation.stderr.log"), `${rawError}\n`, "utf8");
    }
    let provenance = job.provenance;
    if (code === 0) {
      try {
        const pattern = JSON.parse(await readFile(
          path.join(job.resultPath, "crochetgen-pattern.json"),
          "utf8"
        ));
        provenance = {
          ...provenance,
          patternSchemaVersion: pattern.schemaVersion ?? null
        };
      } catch {
        provenance = { ...provenance, patternSchemaVersion: null };
      }
    }
    const failure = code === 0
      ? null
      : timedOut
        // 超时和「生成器报错」是两回事：报错时用户能照着诊断改模型，
        // 超时说明这组参数根本没跑完，改模型不一定有用。说清楚区别。
        ? {
          code: "GENERATOR_TIMEOUT",
          stage: "generation",
          message: `生成超过 ${Math.round(timeoutMs / 1000)} 秒仍未完成，已经停止。`,
          nextAction: "这组参数下生成器没有收敛。请换一个目标尺寸或主轴再试；"
            + "如果同一组参数反复超时，请记录下来——那是引擎需要修的地方。"
        }
        : generationFailure(rawError || `生成器退出码 ${code}`);
    const completed = {
      ...job,
      status: code === 0 ? "succeeded" : "failed",
      physicalStatus: code === 0 ? "awaiting-trial" : "not-ready",
      provenance,
      error: failure?.message ?? null,
      updatedAt: new Date().toISOString()
    };
    if (failure) await persistDiagnostic(completed, failure);
    await persistJob(completed);
    Object.assign(job, completed);
  });
}

async function createJob({ dataDir, jobs, generationEnv, upload, generationOptions = {} }) {
  let trialProfile = null;
  if (upload.trialProfileId) {
    const selected = await readTrialProfile(dataDir, upload.trialProfileId);
    if (!selected) {
      const error = new Error("selected trial profile was not found");
      error.statusCode = 400;
      throw error;
    }
    const profileParameters = {
      yarnName: selected.yarnName,
      yarnWeight: selected.yarnWeight,
      fiber: selected.fiber,
      hookSizeMm: selected.hookSizeMm,
      stitchesPer10cm: selected.stitchesPer10cm,
      roundsPer10cm: selected.roundsPer10cm
    };
    if (Object.entries(profileParameters).some(([name, value]) => upload.parameters[name] !== value)) {
      const error = new Error("selected trial profile parameters changed; reselect or update the profile before generation");
      error.statusCode = 409;
      throw error;
    }
    trialProfile = {
      profileId: selected.id,
      profileRevision: selected.revision,
      name: selected.name,
      testerName: selected.testerName,
      yarnBrand: selected.yarnBrand,
      yarnName: selected.yarnName,
      yarnWeight: selected.yarnWeight,
      fiber: selected.fiber,
      yarnSpecification: selected.yarnSpecification,
      yarnLot: selected.yarnLot,
      hookBrand: selected.hookBrand,
      hookSizeMm: selected.hookSizeMm,
      stitchesPer10cm: selected.stitchesPer10cm,
      roundsPer10cm: selected.roundsPer10cm,
      stuffingLevel: selected.stuffingLevel
    };
  }
  const sourceBytes = Buffer.from(await upload.model.arrayBuffer());
  let modelBytes = sourceBytes;
  let modelSummary;
  try {
    const normalized = upload.format === "obj" ? normalizeObjBuffer(sourceBytes) : null;
    if (normalized) modelBytes = normalized.stlBytes;
    modelSummary = {
      ...(normalized?.summary ?? inspectStlBuffer(modelBytes)),
      sourceUnit: upload.parameters.sourceUnit,
      unitStatus: "user-confirmed"
    };
  } catch (error) {
    error.statusCode = 400;
    throw error;
  }
  const id = randomUUID();
  const jobDir = path.join(path.resolve(dataDir), "jobs", id);
  const inputPath = path.join(jobDir, "input.stl");
  const sourcePath = upload.format === "obj" ? path.join(jobDir, "source.obj") : inputPath;
  const configPath = path.join(jobDir, "config.json");
  const resultPath = path.join(jobDir, "result");
  await mkdir(jobDir, { recursive: true });
  const config = JSON.parse(await readFile(configTemplatePath, "utf8"));
  const seedAxis = selectedAxis(upload.parameters);
  config.seed_axis = seedAxis;
  const oppositePole = config.crochetgen.candidate_profiles?.find(({ id }) => id === "opposite-pole");
  if (oppositePole) oppositePole.overrides.seed_axis = seedAxis.map((value) => -value);
  config.crochetgen.physical = {
    target_longest_mm: upload.parameters.targetLongestMm,
    stitches_per_10cm: upload.parameters.stitchesPer10cm,
    rounds_per_10cm: upload.parameters.roundsPer10cm
  };
  await Promise.all([
    writeFile(inputPath, modelBytes),
    ...(upload.format === "obj" ? [writeFile(sourcePath, sourceBytes)] : []),
    writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8")
  ]);
  const now = new Date().toISOString();
  const job = {
    id,
    status: "queued",
    fileName: upload.model.name,
    parameters: upload.parameters,
    modelSummary,
    trialProfile,
    createdAt: now,
    updatedAt: now,
    error: null,
    physicalStatus: "not-ready",
    provenance: {
      inputSha256: createHash("sha256").update(sourceBytes).digest("hex"),
      generatorVersion: GENERATOR_VERSION,
      patternSchemaVersion: null
    },
    jobDir,
    inputPath,
    sourcePath,
    configPath,
    resultPath
  };
  jobs.set(id, job);
  await persistJob(job);
  setImmediate(() => runGeneration(job, generationEnv, generationOptions));
  return job;
}

async function resolveJob(jobs, dataDir, id) {
  const active = jobs.get(id);
  if (active) return active;
  const jobDir = path.join(path.resolve(dataDir), "jobs", id);
  let stored;
  try {
    stored = JSON.parse(await readFile(path.join(jobDir, "job.json"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
    const job = {
    ...stored,
    jobDir,
    inputPath: path.join(jobDir, "input.stl"),
    sourcePath: stored.modelSummary?.format === "obj"
      ? path.join(jobDir, "source.obj")
      : path.join(jobDir, "input.stl"),
    configPath: path.join(jobDir, "config.json"),
    resultPath: path.join(jobDir, "result")
  };
  if (job.status === "queued" || job.status === "running") {
    job.status = "failed";
    job.error = "本地服务在任务完成前重新启动；请重新提交模型。";
    job.updatedAt = new Date().toISOString();
    await persistJob(job);
  }
  await ensureJobProvenance(job);
  jobs.set(id, job);
  return job;
}

async function listJobs(jobs, dataDir) {
  const jobsRoot = path.join(path.resolve(dataDir), "jobs");
  let entries;
  try {
    entries = await readdir(jobsRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { items: [], total: 0 };
    throw error;
  }
  const resolved = await Promise.all(entries
    .filter((entry) => entry.isDirectory() && JOB_ID_PATTERN.test(entry.name))
    .map(async (entry) => {
      try {
        return await resolveJob(jobs, dataDir, entry.name);
      } catch {
        return null;
      }
    }));
  const ordered = resolved
    .filter(Boolean)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  return {
    items: ordered.slice(0, 50).map(publicJob),
    total: ordered.length
  };
}

export function createCrochetGenServer({
  dataDir,
  generationEnv = process.env,
  creativeProvider = createFakeCreativeProvider(),
  creativeProviderTimeoutMs = 10_000,
  conceptProvider = createFakeConceptProvider(),
  conceptProviderTimeoutMs = 20_000,
  // 生成超时：环境变量优先，其次代码默认值。测试用它注入一个很短的值。
  generationTimeoutMs = Number.parseInt(
    generationEnv?.CROCHETGEN_GENERATION_TIMEOUT_MS ?? "",
    10
  ) || DEFAULT_GENERATION_TIMEOUT_MS,
  spawnGeneration = spawn
}) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new Error("dataDir is required");
  }
  const jobs = new Map();
  const generationOptions = { timeoutMs: generationTimeoutMs, spawnGeneration };
  const creativeProjectStore = createCreativeProjectStore({ dataDir });
  const creativeProjectService = createCreativeProjectService({
    store: creativeProjectStore,
    provider: creativeProvider,
    providerTimeoutMs: creativeProviderTimeoutMs
  });
  const conceptAssetStore = createConceptAssetStore({ dataDir });
  const partPlanService = createPartPlanService({
    store: creativeProjectStore,
    conceptStore: conceptAssetStore
  });
  const modelAssetStore = createModelAssetStore({ dataDir });
  const partTaskService = createPartTaskService({
    store: creativeProjectStore,
    partPlanService,
    lookupJob: (jobId) => resolveJob(jobs, dataDir, jobId),
    modelAssetStore,
    // 走的是和手工上传完全相同的 createJob，不另开一条更宽松的通道。
    submitPatternJob: ({ stl, fileName, parameters }) => createJob({
      dataDir,
      jobs,
      generationEnv,
      upload: {
        model: new Blob([stl], { type: "model/stl" }),
        format: "stl",
        trialProfileId: null,
        parameters
      },
      generationOptions
    })
  });
  const modelAssetService = createModelAssetService({
    store: modelAssetStore,
    projectStore: creativeProjectStore,
    partPlanService
  });
  const partShapeService = createPartShapeService({
    store: creativeProjectStore,
    partPlanService,
    modelAssetService
  });
  const projectPaletteService = createProjectPaletteService({
    store: creativeProjectStore,
    listMaterialProfiles: () => listTrialProfiles(dataDir),
    readMaterialProfile: async (id) => {
      const profile = await readTrialProfile(dataDir, id);
      return profile ? decorateTrialProfile(profile) : null;
    }
  });
  // 图解按内容哈希锁定，不按 job id：同一份几何重跑一次产出相同图解，
  // 那时报「过期」只会让用户白重算一遍。BOM 与装配读的是同一份东西，所以只写一处。
  const readPatternJob = async (jobId) => {
    const job = await resolveJob(jobs, dataDir, jobId);
    if (!job || job.status !== "succeeded") return null;
    const bytes = await readFile(path.join(job.resultPath, "crochetgen-pattern.json"));
    return {
      pattern: JSON.parse(bytes.toString("utf8")),
      patternSha256: createHash("sha256").update(bytes).digest("hex"),
      parameters: job.parameters ?? {}
    };
  };
  const assemblyService = createAssemblyService({
    store: creativeProjectStore,
    partPlanService,
    partTaskService,
    readPatternJob
  });
  const bomService = createBomService({
    store: creativeProjectStore,
    partPlanService,
    partTaskService,
    paletteService: projectPaletteService,
    readDesignRevision: (projectId, revision) => creativeProjectStore.readDesignRevision(projectId, revision),
    readMaterialProfile: async (id) => {
      const profile = await readTrialProfile(dataDir, id);
      return profile ? decorateTrialProfile(profile) : null;
    },
    readPatternJob,
    readPartStl: async (projectId, task) => (
      task.modelAssetId && task.modelPartObjectName
        ? modelAssetStore.readPartStl(projectId, task.modelAssetId, task.modelPartObjectName)
        : null
    ),
    loadTable: () => loadCoefficientTable(),
    // 只把已采信的称重连同它的三列比较交出去。置信 A 是「这一版对上了」，
    // 只有把 BOM 和称重放在一起才答得出来。
    listVerifications: async (projectId) => {
      const revisions = await creativeProjectStore.listTrialWeighings(projectId).catch(() => []);
      const verifications = [];
      for (const revision of revisions) {
        const weighing = await creativeProjectStore.readTrialWeighing(projectId, revision)
          .catch(() => null);
        if (weighing?.status !== "accepted") continue;
        // 直接拿原始修订算比较。**不要**回头去调称重服务：那条路会再去读 BOM 报告，
        // 而 BOM 报告又要读所有已采信的称重——两边互相调用，一个请求就挂死进程。
        const comparedBom = await creativeProjectStore
          .readBomRevision(projectId, weighing.lockedInputs?.bomRevision)
          .catch(() => null);
        verifications.push({ weighing, comparison: compareWeighing({ weighing, bom: comparedBom }) });
      }
      return verifications;
    }
  });
  const trialWeighingService = createTrialWeighingService({
    store: {
      readProject: (id) => creativeProjectStore.readProject(id),
      readTrialWeighing: (id, revision) => creativeProjectStore.readTrialWeighing(id, revision),
      writeTrialWeighing: (id, weighing) => creativeProjectStore.writeTrialWeighing(id, weighing),
      listTrialWeighings: (id) => creativeProjectStore.listTrialWeighings(id),
      readMaterialProfile: async (id) => {
        const profile = await readTrialProfile(dataDir, id);
        return profile ? decorateTrialProfile(profile) : null;
      }
    },
    partPlanService,
    partTaskService,
    paletteService: projectPaletteService,
    bomService,
    readBomRevision: (id, revision) => creativeProjectStore.readBomRevision(id, revision),
    readPatternJob
  });
  const projectPackageService = createProjectPackageService({
    store: creativeProjectStore,
    partPlanService,
    partTaskService,
    paletteService: projectPaletteService,
    assemblyService,
    bomService,
    // 只收已采信的：保存不等于采信（V2-FR-10）。比较直接拿原始 BOM 修订算，
    // 不走会去推导置信 A 的那条路——那条路会绕回来读称重，两边互相调用。
    listTrialWeighings: async (projectId) => {
      const revisions = await creativeProjectStore.listTrialWeighings(projectId).catch(() => []);
      const entries = [];
      for (const revision of revisions) {
        const weighing = await creativeProjectStore.readTrialWeighing(projectId, revision)
          .catch(() => null);
        if (weighing?.status !== "accepted") continue;
        const comparedBom = await creativeProjectStore
          .readBomRevision(projectId, weighing.lockedInputs?.bomRevision)
          .catch(() => null);
        entries.push({ weighing, comparison: compareWeighing({ weighing, bom: comparedBom }) });
      }
      return entries;
    },
    readCalibrationSuggestion: (projectId) => trialWeighingService.getSuggestion(projectId),
    readPatternJob
  });
  const projectOverviewService = createProjectOverviewService({
    projectStore: creativeProjectStore,
    conceptStore: conceptAssetStore,
    partPlanService,
    modelAssetService,
    partTaskService,
    bomService,
    assemblyService
  });
  const conceptAssetService = createConceptAssetService({
    store: conceptAssetStore,
    projectStore: creativeProjectStore,
    conceptProvider,
    conceptProviderTimeoutMs
  });
  /**
   * 跨项目汇总首批记录（E-08）。
   *
   * 把两类记录**放在一起看**，但不并成一条：Phase E 的称重绑项目、记耗线；
   * Phase 0 的试钩反馈绑单个生成任务、记尺寸与图解修改。
   * 计划 §3 明确写了两者不合并——合并会让一份老记录突然多出几个空字段。
   */
  const collectTrialCohort = async () => {
    const listed = await creativeProjectStore.listProjects().catch(() => ({ items: [] }));
    const cohort = [];
    for (const project of listed.items ?? []) {
      const revisions = await creativeProjectStore.listTrialWeighings(project.id).catch(() => []);
      const weighings = [];
      for (const revision of revisions) {
        const weighing = await creativeProjectStore.readTrialWeighing(project.id, revision)
          .catch(() => null);
        // 只收已采信的：保存不等于采信（V2-FR-10）。
        if (weighing?.status !== "accepted") continue;
        const comparedBom = await creativeProjectStore
          .readBomRevision(project.id, weighing.lockedInputs?.bomRevision)
          .catch(() => null);
        weighings.push({ weighing, comparison: compareWeighing({ weighing, bom: comparedBom }) });
      }

      // Phase 0 的试钩反馈挂在生成任务上，通过部件任务的 patternJobId 找回来。
      const tasks = await partTaskService.listTasks(project.id).catch(() => ({ items: [] }));
      const feedbacks = [];
      for (const task of tasks.items ?? []) {
        if (!task.patternJobId) continue;
        const job = await resolveJob(jobs, dataDir, task.patternJobId);
        if (!job) continue;
        const feedback = await readFeedback(job).catch(() => null);
        if (feedback) feedbacks.push({ ...feedback, jobId: task.patternJobId });
      }

      // 一条记录都没有的项目不算进首批：它还没开始试钩。
      if (weighings.length === 0 && feedbacks.length === 0) continue;
      cohort.push({ projectId: project.id, name: project.name, weighings, feedbacks });
    }
    return cohort;
  };

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const requestId = randomUUID();
      if (request.method === "GET" && url.pathname === "/") {
        send(response, 200, await readFile(indexPath, "utf8"), "text/html");
        return;
      }
      if (request.method === "GET" && url.pathname === "/app.css") {
        send(response, 200, await readFile(stylePath, "utf8"), "text/css");
        return;
      }
      if (request.method === "GET" && url.pathname === "/app.js") {
        send(response, 200, await readFile(scriptPath, "utf8"), "text/javascript");
        return;
      }
      if (request.method === "GET" && url.pathname === "/preview.js") {
        send(response, 200, await readFile(previewScriptPath, "utf8"), "text/javascript");
        return;
      }
      if (request.method === "GET" && url.pathname === "/pdf-export.js") {
        send(response, 200, await readFile(pdfExportScriptPath, "utf8"), "text/javascript");
        return;
      }
      if (request.method === "GET" && url.pathname === "/parameters.js") {
        send(response, 200, await readFile(parametersScriptPath, "utf8"), "text/javascript");
        return;
      }
      if (request.method === "GET" && url.pathname === "/creative-workspace.js") {
        send(response, 200, await readFile(creativeWorkspaceScriptPath, "utf8"), "text/javascript");
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/trial-profiles") {
        sendJson(response, 200, await listTrialProfiles(dataDir));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/trial-profiles") {
        try {
          const input = await parseJsonBody(request, {
            label: "trial profile",
            maximumBytes: MAX_PROFILE_BYTES
          });
          sendJson(response, 201, await createTrialProfile(dataDir, input));
        } catch (error) {
          sendJson(response, error.statusCode ?? 500, {
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      const trialProfileMatch = url.pathname.match(/^\/api\/trial-profiles\/([0-9a-f-]{36})$/);
      if (request.method === "PUT" && trialProfileMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "trial profile",
            maximumBytes: MAX_PROFILE_BYTES
          });
          const profile = await updateTrialProfile(dataDir, trialProfileMatch[1], input);
          if (!profile) {
            sendJson(response, 404, { error: "trial profile not found" });
            return;
          }
          sendJson(response, 200, profile);
        } catch (error) {
          sendJson(response, error.statusCode ?? 500, {
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/jobs") {
        sendJson(response, 200, await listJobs(jobs, dataDir));
        return;
      }
      if (url.pathname === "/api/creative-projects" && ["GET", "POST"].includes(request.method ?? "")) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await creativeProjectService.listProjects());
          } else {
            const input = await parseJsonBody(request, {
              label: "creative project",
              maximumBytes: MAX_CREATIVE_PROJECT_BYTES
            });
            sendJson(response, 201, await creativeProjectService.createProject(input));
          }
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      const creativeArchiveMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})\/archive$/);
      if (request.method === "POST" && creativeArchiveMatch) {
        try {
          sendJson(response, 200, await creativeProjectService.archiveProject(creativeArchiveMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      const creativeDesignSpecMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})\/design-spec$/);
      if (request.method === "PUT" && creativeDesignSpecMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "design spec",
            maximumBytes: MAX_CREATIVE_PROJECT_BYTES
          });
          sendJson(response, 201, await creativeProjectService.saveDesignSpec(creativeDesignSpecMatch[1], input));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      const creativeConfirmMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/design-revisions\/([1-9][0-9]{0,5})\/confirm$/
      );
      if (request.method === "POST" && creativeConfirmMatch) {
        try {
          sendJson(
            response,
            200,
            await creativeProjectService.confirmDesignRevision(creativeConfirmMatch[1], Number(creativeConfirmMatch[2]))
          );
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      const creativeRevisionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/design-revisions\/([1-9][0-9]{0,5})$/
      );
      if (request.method === "GET" && creativeRevisionMatch) {
        try {
          sendJson(
            response,
            200,
            await creativeProjectService.getDesignRevision(creativeRevisionMatch[1], Number(creativeRevisionMatch[2]))
          );
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      const creativeRevisionsMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/design-revisions$/
      );
      if (request.method === "GET" && creativeRevisionsMatch) {
        try {
          sendJson(response, 200, await creativeProjectService.listDesignRevisions(creativeRevisionsMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      const creativeMessagesMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})\/messages$/);
      if (["GET", "POST"].includes(request.method ?? "") && creativeMessagesMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await creativeProjectService.getMessages(creativeMessagesMatch[1]));
          } else {
            const input = await parseJsonBody(request, {
              label: "creative message",
              maximumBytes: MAX_CREATIVE_PROJECT_BYTES
            });
            sendJson(response, 201, await creativeProjectService.suggestDesign(creativeMessagesMatch[1], input));
          }
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      const paletteCandidatesMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/palette\/candidates$/
      );
      if (request.method === "GET" && paletteCandidatesMatch) {
        try {
          sendJson(response, 200, await projectPaletteService.listCandidates(paletteCandidatesMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const paletteMappingMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/palette\/mappings$/
      );
      if (request.method === "POST" && paletteMappingMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "palette mapping",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 200, await projectPaletteService.mapColor(paletteMappingMatch[1], {
            designPaletteId: input?.designPaletteId,
            materialProfileId: input?.materialProfileId ?? null
          }));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const paletteRevisionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/palette\/revisions\/([1-9][0-9]{0,5})$/
      );
      if (request.method === "GET" && paletteRevisionMatch) {
        try {
          sendJson(response, 200, await projectPaletteService.getRevision(
            paletteRevisionMatch[1],
            Number(paletteRevisionMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const paletteMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})\/palette$/);
      if (["GET", "POST"].includes(request.method ?? "") && paletteMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await projectPaletteService.getPalette(paletteMatch[1]));
            return;
          }
          sendJson(response, 201, await projectPaletteService.derivePalette(paletteMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const weighingContextMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/trial-weighings\/context$/
      );
      if (request.method === "GET" && weighingContextMatch) {
        try {
          sendJson(response, 200, await trialWeighingService.getContext(weighingContextMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const calibrationMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/calibration-suggestion$/
      );
      if (request.method === "GET" && calibrationMatch) {
        try {
          sendJson(response, 200, await trialWeighingService.getSuggestion(calibrationMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const weighingReviewMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/trial-weighings\/([1-9][0-9]{0,5})\/review$/
      );
      if (request.method === "POST" && weighingReviewMatch) {
        try {
          const body = await parseJsonBody(request, {
            label: "trial weighing review",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await trialWeighingService.reviewWeighing(
            weighingReviewMatch[1],
            Number(weighingReviewMatch[2]),
            { status: body?.status, notes: body?.notes }
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const weighingRevisionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/trial-weighings\/([1-9][0-9]{0,5})$/
      );
      if (request.method === "GET" && weighingRevisionMatch) {
        try {
          sendJson(response, 200, await trialWeighingService.getRevision(
            weighingRevisionMatch[1],
            Number(weighingRevisionMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const weighingsMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/trial-weighings$/
      );
      if (["GET", "POST"].includes(request.method ?? "") && weighingsMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await trialWeighingService.listWeighings(weighingsMatch[1]));
            return;
          }
          const body = await parseJsonBody(request, {
            label: "trial weighing",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await trialWeighingService.recordWeighing(weighingsMatch[1], body));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/trial-report") {
        try {
          sendJson(response, 200, buildTrialReport({
            projects: await collectTrialCohort(),
            generatedAt: new Date().toISOString()
          }));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const packageJsonMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/package\.json$/
      );
      if (request.method === "GET" && packageJsonMatch) {
        try {
          sendJson(response, 200, await projectPackageService.getPackage(packageJsonMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const packageZipMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/package\.zip$/
      );
      if (request.method === "GET" && packageZipMatch) {
        try {
          const { bytes, fileName } = await projectPackageService.getZip(packageZipMatch[1]);
          response.writeHead(200, {
            "content-type": "application/zip",
            "content-length": String(bytes.length),
            // 项目包是要保存下来的东西，不该在浏览器里就地打开。
            "content-disposition": `attachment; filename="${fileName}"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff"
          });
          response.end(Buffer.from(bytes));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const shapeSuggestionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-shapes\/suggestion$/
      );
      if (request.method === "GET" && shapeSuggestionMatch) {
        try {
          sendJson(response, 200, await partShapeService.getSuggestion(shapeSuggestionMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const shapeGenerateMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-shapes\/([1-9][0-9]{0,5})\/model$/
      );
      if (request.method === "POST" && shapeGenerateMatch) {
        try {
          sendJson(response, 201, await partShapeService.generateModel(
            shapeGenerateMatch[1],
            Number(shapeGenerateMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const shapeRevisionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-shapes\/([1-9][0-9]{0,5})$/
      );
      if (request.method === "GET" && shapeRevisionMatch) {
        try {
          sendJson(response, 200, await partShapeService.getRevision(
            shapeRevisionMatch[1],
            Number(shapeRevisionMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const shapesMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-shapes$/
      );
      if (["GET", "POST"].includes(request.method ?? "") && shapesMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await partShapeService.getLatest(shapesMatch[1]));
            return;
          }
          const body = await parseJsonBody(request, {
            label: "part shapes",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await partShapeService.saveShapes(shapesMatch[1], body));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const assemblySuggestionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/assembly\/suggestion$/
      );
      if (request.method === "GET" && assemblySuggestionMatch) {
        try {
          sendJson(response, 200, await assemblyService.getSuggestion(assemblySuggestionMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const assemblyRevisionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/assembly\/revisions\/([1-9][0-9]{0,5})$/
      );
      if (request.method === "GET" && assemblyRevisionMatch) {
        try {
          sendJson(response, 200, await assemblyService.getRevision(
            assemblyRevisionMatch[1],
            Number(assemblyRevisionMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const creativeAssemblyMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/assembly$/
      );
      if (["GET", "POST"].includes(request.method ?? "") && creativeAssemblyMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await assemblyService.getLatest(creativeAssemblyMatch[1]));
            return;
          }
          const input = await parseJsonBody(request, {
            label: "assembly version",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await assemblyService.saveAssembly(creativeAssemblyMatch[1], input));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const bomRevisionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/bom\/revisions\/([1-9][0-9]{0,5})$/
      );
      if (request.method === "GET" && bomRevisionMatch) {
        try {
          sendJson(response, 200, await bomService.getRevision(
            bomRevisionMatch[1],
            Number(bomRevisionMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const bomMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})\/bom$/);
      if (["GET", "POST"].includes(request.method ?? "") && bomMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await bomService.getLatest(bomMatch[1]));
            return;
          }
          sendJson(response, 201, await bomService.computeBom(bomMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const overviewMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/overview$/
      );
      if (request.method === "GET" && overviewMatch) {
        try {
          sendJson(response, 200, await projectOverviewService.getOverview(overviewMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const modelComparisonMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/model-assets\/([0-9a-f-]{36})\/comparison$/
      );
      if (request.method === "GET" && modelComparisonMatch) {
        try {
          sendJson(response, 200, await modelAssetService.getComparison(
            modelComparisonMatch[1],
            modelComparisonMatch[2]
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const modelOriginalMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/model-assets\/([0-9a-f-]{36})\/original$/
      );
      if (request.method === "GET" && modelOriginalMatch) {
        try {
          const { mediaType, binary } = await modelAssetService.getOriginal(
            modelOriginalMatch[1],
            modelOriginalMatch[2]
          );
          send(response, 200, binary, mediaType);
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const modelPartMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/model-assets\/([0-9a-f-]{36})\/part$/
      );
      if (request.method === "GET" && modelPartMatch) {
        try {
          // 对象名走查询参数而不是路径段：它是建模软件里的任意文本，
          // 放进路径会引出一整类转义问题，而仓储层本来就按哈希存。
          const { binary } = await modelAssetService.getPartStl(
            modelPartMatch[1],
            modelPartMatch[2],
            url.searchParams.get("object") ?? ""
          );
          send(response, 200, binary, "model/stl");
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const modelAssignmentsMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/model-assets\/([0-9a-f-]{36})\/assignments$/
      );
      if (request.method === "POST" && modelAssignmentsMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "model assignment",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 200, await modelAssetService.assignPart(
            modelAssignmentsMatch[1],
            modelAssignmentsMatch[2],
            { objectName: input?.objectName, partId: input?.partId ?? null }
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const modelConfirmMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/model-assets\/([0-9a-f-]{36})\/confirm$/
      );
      if (request.method === "POST" && modelConfirmMatch) {
        try {
          sendJson(response, 200, await modelAssetService.confirmAsset(
            modelConfirmMatch[1],
            modelConfirmMatch[2]
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const modelAssetMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/model-assets\/([0-9a-f-]{36})$/
      );
      if (request.method === "GET" && modelAssetMatch) {
        try {
          sendJson(response, 200, await modelAssetService.getAsset(modelAssetMatch[1], modelAssetMatch[2]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const modelAssetsMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/model-assets$/
      );
      if (["GET", "POST"].includes(request.method ?? "") && modelAssetsMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await modelAssetService.listAssets(modelAssetsMatch[1]));
            return;
          }
          const upload = await parseModelUpload(request);
          sendJson(response, 201, await modelAssetService.uploadModel(modelAssetsMatch[1], upload));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const conceptImageMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/concept-assets\/([0-9a-f-]{36})\/image$/
      );
      if (request.method === "GET" && conceptImageMatch) {
        try {
          const { asset, binary } = await conceptAssetService.getAssetBinary(
            conceptImageMatch[1],
            conceptImageMatch[2]
          );
          // 内容类型来自服务端嗅探结果；nosniff 阻止浏览器再做二次猜测。
          send(response, 200, binary, asset.mediaType);
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const conceptSelectionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/concept-assets\/([0-9a-f-]{36})\/selection$/
      );
      if (request.method === "POST" && conceptSelectionMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "concept selection",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 200, await conceptAssetService.updateSelection(
            conceptSelectionMatch[1],
            conceptSelectionMatch[2],
            input?.status
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const conceptAssetMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/concept-assets\/([0-9a-f-]{36})$/
      );
      if (request.method === "GET" && conceptAssetMatch) {
        try {
          sendJson(response, 200, await conceptAssetService.getAsset(conceptAssetMatch[1], conceptAssetMatch[2]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTaskBatchSyncMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks\/patterns\/sync$/
      );
      if (request.method === "POST" && partTaskBatchSyncMatch) {
        try {
          sendJson(response, 200, await partTaskService.syncPatternBatch(partTaskBatchSyncMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTaskBatchMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks\/patterns$/
      );
      if (request.method === "POST" && partTaskBatchMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "pattern batch",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 202, await partTaskService.submitPatternBatch(
            partTaskBatchMatch[1],
            input ?? {}
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTaskPatternSyncMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks\/([0-9a-f-]{36})\/pattern\/sync$/
      );
      if (request.method === "POST" && partTaskPatternSyncMatch) {
        try {
          sendJson(response, 200, await partTaskService.syncPattern(
            partTaskPatternSyncMatch[1],
            partTaskPatternSyncMatch[2]
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTaskPatternMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks\/([0-9a-f-]{36})\/pattern$/
      );
      if (request.method === "POST" && partTaskPatternMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "pattern submission",
            maximumBytes: MAX_PROJECT_BYTES
          });
          const { task, created } = await partTaskService.submitPattern(
            partTaskPatternMatch[1],
            partTaskPatternMatch[2],
            input ?? {}
          );
          // 202 表示"已排队"，200 表示"重放了已有的那一个"。
          sendJson(response, created ? 202 : 200, task);
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTaskModelMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks\/([0-9a-f-]{36})\/model$/
      );
      if (request.method === "POST" && partTaskModelMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "part task model",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 200, await partTaskService.bindModel(
            partTaskModelMatch[1],
            partTaskModelMatch[2],
            { modelJobId: input?.modelJobId }
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTaskStatusMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks\/([0-9a-f-]{36})\/status$/
      );
      if (request.method === "POST" && partTaskStatusMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "part task status",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 200, await partTaskService.transition(
            partTaskStatusMatch[1],
            partTaskStatusMatch[2],
            {
              status: input?.status,
              error: input?.error ?? null,
              ...(Object.hasOwn(input ?? {}, "modelJobId") ? { modelJobId: input.modelJobId } : {})
            }
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTaskMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks\/([0-9a-f-]{36})$/
      );
      if (request.method === "GET" && partTaskMatch) {
        try {
          sendJson(response, 200, await partTaskService.getTask(partTaskMatch[1], partTaskMatch[2]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partTasksMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})\/part-tasks$/);
      if (["GET", "POST"].includes(request.method ?? "") && partTasksMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await partTaskService.listTasks(partTasksMatch[1]));
            return;
          }
          const input = await parseJsonBody(request, {
            label: "part tasks",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await partTaskService.createBatch(partTasksMatch[1], {
            provider: input?.provider ?? "manual-upload"
          }));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partPlanConfirmMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-plan\/revisions\/([1-9][0-9]{0,5})\/confirm$/
      );
      if (request.method === "POST" && partPlanConfirmMatch) {
        try {
          sendJson(response, 200, await partPlanService.confirmPlan(
            partPlanConfirmMatch[1],
            Number(partPlanConfirmMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partPlanRevisionMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-plan\/revisions\/([1-9][0-9]{0,5})$/
      );
      if (request.method === "GET" && partPlanRevisionMatch) {
        try {
          sendJson(response, 200, await partPlanService.getRevision(
            partPlanRevisionMatch[1],
            Number(partPlanRevisionMatch[2])
          ));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partPlanRevisionsMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/part-plan\/revisions$/
      );
      if (request.method === "GET" && partPlanRevisionsMatch) {
        try {
          sendJson(response, 200, await partPlanService.listRevisions(partPlanRevisionsMatch[1]));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const partPlanMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})\/part-plan$/);
      if (["GET", "POST", "PUT"].includes(request.method ?? "") && partPlanMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await partPlanService.getLatest(partPlanMatch[1]));
            return;
          }
          if (request.method === "POST") {
            sendJson(response, 201, await partPlanService.deriveFromDesign(partPlanMatch[1]));
            return;
          }
          const input = await parseJsonBody(request, {
            label: "part plan",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await partPlanService.savePlan(partPlanMatch[1], input));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const conceptGenerationMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/concept-assets\/generate$/
      );
      if (request.method === "POST" && conceptGenerationMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "concept generation",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await conceptAssetService.generateAssets(conceptGenerationMatch[1], {
            requestId: input?.requestId,
            roles: input?.roles ?? ["primary"],
            seed: input?.seed,
            referenceHashes: input?.referenceHashes ?? []
          }));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const conceptAssetsMatch = url.pathname.match(
        /^\/api\/creative-projects\/([0-9a-f-]{36})\/concept-assets$/
      );
      if (["GET", "POST"].includes(request.method ?? "") && conceptAssetsMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await conceptAssetService.listAssets(conceptAssetsMatch[1]));
            return;
          }
          const upload = await parseConceptUpload(request);
          sendJson(response, 201, await conceptAssetService.uploadAsset(conceptAssetsMatch[1], upload));
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }

      const creativeProjectMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})$/);
      if (["GET", "PATCH"].includes(request.method ?? "") && creativeProjectMatch) {
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await creativeProjectService.getProject(creativeProjectMatch[1]));
          } else {
            const input = await parseJsonBody(request, {
              label: "creative project update",
              maximumBytes: MAX_CREATIVE_PROJECT_BYTES
            });
            sendJson(response, 200, await creativeProjectService.updateProject(creativeProjectMatch[1], input));
          }
        } catch (error) {
          sendCreativeProjectError(response, error, requestId);
        }
        return;
      }
      if (url.pathname.startsWith("/api/creative-projects/")) {
        sendJson(response, 404, {
          code: "CREATIVE_PROJECT_NOT_FOUND",
          message: "创意项目或请求的项目资源不存在。",
          fieldErrors: [],
          requestId
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/projects") {
        sendJson(response, 200, await listMultiPartProjects(dataDir));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/projects") {
        try {
          const input = await parseJsonBody(request, {
            label: "project",
            maximumBytes: MAX_PROJECT_BYTES
          });
          sendJson(response, 201, await createMultiPartProject(dataDir, jobs, input));
        } catch (error) {
          sendJson(response, error.statusCode ?? 500, {
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      const multiPartProjectMatch = url.pathname.match(/^\/api\/projects\/([0-9a-f-]{36})$/);
      if (request.method === "GET" && multiPartProjectMatch) {
        const project = await readMultiPartProject(dataDir, multiPartProjectMatch[1]);
        if (!project) {
          sendJson(response, 404, { error: "multi-part project not found" });
          return;
        }
        sendJson(response, 200, project);
        return;
      }
      const assemblyPlanMatch = url.pathname.match(/^\/api\/projects\/([0-9a-f-]{36})\/assembly$/);
      if (request.method === "PUT" && assemblyPlanMatch) {
        try {
          const input = await parseJsonBody(request, {
            label: "assembly plan",
            maximumBytes: MAX_PROJECT_BYTES
          });
          const project = await updateAssemblyPlan(dataDir, jobs, assemblyPlanMatch[1], input);
          if (!project) {
            sendJson(response, 404, { error: "multi-part project not found" });
            return;
          }
          sendJson(response, 200, project);
        } catch (error) {
          sendJson(response, error.statusCode ?? 500, {
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/jobs") {
        let upload;
        try {
          upload = await parseUpload(request);
        } catch (error) {
          sendJson(response, error.statusCode ?? 400, {
            error: error instanceof Error ? error.message : String(error)
          });
          return;
        }
        try {
          const job = await createJob({ dataDir, jobs, generationEnv, upload, generationOptions });
          sendJson(response, 202, publicJob(job));
        } catch (error) {
          sendJson(response, error.statusCode ?? 500, {
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      const projectExportMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/export\/project\.json$/);
      if (request.method === "GET" && projectExportMatch) {
        const job = await resolveJob(jobs, dataDir, projectExportMatch[1]);
        if (!job || job.status !== "succeeded") {
          sendJson(response, 404, { error: "project export not found" });
          return;
        }
        sendJson(response, 200, await projectExport(job));
        return;
      }
      const validationMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/validation$/);
      if (request.method === "GET" && validationMatch) {
        const job = await resolveJob(jobs, dataDir, validationMatch[1]);
        if (!job || job.status !== "succeeded") {
          sendJson(response, 404, { error: "validation report not found" });
          return;
        }
        sendJson(response, 200, await validationReport(job));
        return;
      }
      const diagnosticMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/diagnostic\.json$/);
      if (request.method === "GET" && diagnosticMatch) {
        const job = await resolveJob(jobs, dataDir, diagnosticMatch[1]);
        if (!job || job.status !== "failed") {
          sendJson(response, 404, { error: "diagnostic report not found" });
          return;
        }
        try {
          send(
            response,
            200,
            await readFile(path.join(job.jobDir, "crochetgen-diagnostic.json")),
            "application/json"
          );
        } catch (error) {
          if (error?.code === "ENOENT") {
            sendJson(response, 404, { error: "diagnostic report not found" });
            return;
          }
          throw error;
        }
        return;
      }
      const feedbackMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/feedback$/);
      if ((request.method === "GET" || request.method === "PUT") && feedbackMatch) {
        const job = await resolveJob(jobs, dataDir, feedbackMatch[1]);
        if (!job) {
          sendJson(response, 404, { error: "generation job not found" });
          return;
        }
        if (request.method === "GET") {
          const feedback = await readFeedback(job);
          if (!feedback) {
            send(response, 204, "", "application/json");
            return;
          }
          sendJson(response, 200, feedback);
          return;
        }
        try {
          const feedback = await saveFeedback(job, await parseJsonBody(request));
          sendJson(response, feedback.revision === 1 ? 201 : 200, feedback);
        } catch (error) {
          sendJson(response, error.statusCode ?? 500, {
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      const previewMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/preview$/);
      if (request.method === "GET" && previewMatch) {
        const job = await resolveJob(jobs, dataDir, previewMatch[1]);
        if (!job || job.status !== "succeeded") {
          sendJson(response, 404, { error: "preview not found" });
          return;
        }
        sendJson(response, 200, await previewDescriptor(job));
        return;
      }
      const previewAssetMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/preview\/([^/]+)$/);
      if (request.method === "GET" && previewAssetMatch) {
        const job = await resolveJob(jobs, dataDir, previewAssetMatch[1]);
        const asset = PREVIEW_ASSETS.get(previewAssetMatch[2]);
        if (!job || job.status !== "succeeded" || !asset) {
          sendJson(response, 404, { error: "preview asset not found" });
          return;
        }
        try {
          send(response, 200, await readFile(asset.location(job)), asset.contentType);
        } catch (error) {
          if (error?.code === "ENOENT") {
            sendJson(response, 404, { error: "preview asset not found" });
            return;
          }
          throw error;
        }
        return;
      }
      const jobMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/);
      if (request.method === "GET" && jobMatch) {
        const job = await resolveJob(jobs, dataDir, jobMatch[1]);
        if (!job) {
          sendJson(response, 404, { error: "generation job not found" });
          return;
        }
        sendJson(response, 200, publicJob(job));
        return;
      }
      const fileMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/files\/([^/]+)$/);
      if (request.method === "GET" && fileMatch) {
        const job = await resolveJob(jobs, dataDir, fileMatch[1]);
        const fileName = fileMatch[2];
        if (!job || job.status !== "succeeded" || !DOWNLOADS.has(fileName)) {
          sendJson(response, 404, { error: "result file not found" });
          return;
        }
        send(
          response,
          200,
          await readFile(path.join(job.resultPath, fileName)),
          DOWNLOADS.get(fileName)
        );
        return;
      }
      send(response, 404, "Not found\n", "text/plain");
    } catch (error) {
      send(response, 500, `${error instanceof Error ? error.message : String(error)}\n`, "text/plain");
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number.parseInt(process.env.CROCHETGEN_PORT ?? "4173", 10);
  const host = process.env.CROCHETGEN_HOST ?? "127.0.0.1";
  const dataDir = path.resolve(process.env.CROCHETGEN_DATA_DIR ?? ".tmp/web-data");
  // 真 provider 的装配是异步的（要读提示词文件），且**必须在 listen 之前完成**：
  // 一个跑起来了、要到用户点下按钮才发现没配好的服务，比起不来更糟。
  const llmProvider = await creativeProviderFromEnv({ env: process.env });
  const server = createCrochetGenServer({
    dataDir,
    ...(llmProvider ? { creativeProvider: llmProvider } : {})
  });
  server.listen(port, host, () => {
    process.stdout.write(`CrochetGen local web app: http://${host}:${port}\n`);
    // 明确说出现在在跟谁说话。看起来接通了其实没有，是这一层最贵的错误。
    if (llmProvider) {
      const { vendor, model, promptVersion } = llmProvider.describe();
      process.stdout.write(`创意对话已接入 ${vendor} / ${model}（提示词 ${promptVersion}）\n`);
    } else {
      process.stdout.write("创意对话使用内置假数据：未设置 CROCHETGEN_LLM_VENDOR，不会调用任何模型。\n");
    }
  });
}
