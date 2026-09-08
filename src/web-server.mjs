#!/usr/bin/env node

import { createServer } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectStlBuffer } from "./stl-preflight.mjs";
import { normalizeObjBuffer } from "./obj-import.mjs";
import {
  CREATIVE_PROJECT_NOT_FOUND_MESSAGE,
  createCreativeProjectStore
} from "./creative-project-store.mjs";
import { createCreativeProjectService } from "./creative-project-service.mjs";
import { createFakeCreativeProvider } from "./creative-provider.mjs";
import { creativeProviderFromEnv, shapeProviderFromEnv, buildShapeProvider } from "./llm-provider.mjs";
import { buildCreativeProvider } from "./llm-provider.mjs";
import { ModelConfigError, assertUsable, createModelConfigStore, validateModelConfig } from "./model-config.mjs";
import { LLM_VENDORS, resolveLlmConfig } from "./llm-providers.mjs";
import { createConceptAssetStore } from "./concept-asset-store.mjs";
import {
  CONCEPT_ASSET_PUBLIC_MESSAGES,
  createConceptAssetService,
  parseUnclearRegions
} from "./concept-asset-service.mjs";
import { createFakeConceptProvider } from "./concept-provider.mjs";
import { ProductFeedbackError, createProductFeedbackService } from "./product-feedback.mjs";
import { conceptProviderFromEnv } from "./google-image-provider.mjs";
import { createPartPlanService } from "./part-plan-service.mjs";
import { createPartTaskService } from "./part-task-service.mjs";
import { createModelAssetStore } from "./model-asset-store.mjs";
import { MODEL_ASSET_PUBLIC_MESSAGES, createModelAssetService } from "./model-asset-service.mjs";
import { createProjectOverviewService } from "./project-overview-service.mjs";
import { hasCompletePackaging, validateMaterialSpec } from "./project-palette.mjs";
import { createProjectPaletteService } from "./project-palette-service.mjs";
import { createAssemblyService } from "./assembly-service.mjs";
import { createBomService } from "./bom-service.mjs";
import { createProjectPackageService } from "./project-package-service.mjs";
import { createPartShapeService } from "./part-shape-service.mjs";
import { createFakeShapeProvider } from "./shape-provider.mjs";
import { createTrialWeighingService } from "./trial-weighing-service.mjs";
import { compareWeighing } from "./weighing-comparison.mjs";
import { buildTrialReport } from "./trial-report.mjs";
import { loadCoefficientTable } from "./bom-coefficients.mjs";
import {
  LOCAL_OWNER_ID,
  OwnershipError,
  resolveOwnershipMode
} from "./ownership.mjs";
import { createLegacyStore } from "./legacy-store.mjs";
import {
  buildLogoutCookie,
  buildSessionCookie,
  createAuth,
  sessionIdFromRequest
} from "./auth.mjs";
import { absentTo } from "./absence.mjs";
import {
  USAGE_NOT_APPLICABLE,
  createUsageQuota,
  describeQuotaConfig,
  loadQuotaConfig,
  assertQuotaConfigured
} from "./usage-quota.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const indexPath = path.join(projectRoot, "web", "index.html");
const capabilitiesPagePath = path.join(projectRoot, "web", "capabilities.html");
const stylePath = path.join(projectRoot, "web", "app.css");
const scriptPath = path.join(projectRoot, "web", "app.js");
const previewScriptPath = path.join(projectRoot, "web", "preview.js");
const pdfExportScriptPath = path.join(projectRoot, "web", "pdf-export.js");
const parametersScriptPath = path.join(projectRoot, "web", "parameters.js");
const creativeWorkspaceScriptPath = path.join(projectRoot, "web", "creative-workspace.js");
const sessionPanelScriptPath = path.join(projectRoot, "web", "session-panel.js");
const modelStatusScriptPath = path.join(projectRoot, "web", "model-status.js");
const proportionPreviewScriptPath = path.join(projectRoot, "web", "proportion-preview.js");
const feedbackScriptPath = path.join(projectRoot, "web", "feedback.js");
// 布局是纯函数，浏览器与 Node 测试共用**同一份**：
// 各写一份的话，测试守住的就不是页面上真正在跑的那个算法。
const proportionCoreScriptPath = path.join(projectRoot, "src", "proportion-preview.mjs");
const loginPagePath = path.join(projectRoot, "web", "login.html");
const loginScriptPath = path.join(projectRoot, "web", "login.js");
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

/**
 * 「这次请求是谁」的唯一来源。
 *
 * 用 AsyncLocalStorage 而不是逐个函数多加一个参数，是因为所有服务都在启动时
 * 一次性装配、闭包捕获 dataDir：lookupJob / readMaterialProfile / readPatternJob
 * 这些注入点物理上拿不到请求参数。靠透传就必然会有漏掉的一处，
 * 而漏掉的那一处就是跨租户泄漏口。挂在这里，resolveJob 和 readProject
 * 这两个收口点自己就能问出「是谁」，调用方一处都不用改。
 */
const requestOwner = new AsyncLocalStorage();

function currentRequestOwner() {
  const context = requestOwner.getStore();
  if (!context) {
    // 宁可 500 也不放行：没有请求上下文就说明有人在请求之外读数据，
    // 那时「是谁」是不知道的——不知道时不许猜一个出来。
    throw new OwnershipError(
      "OWNER_ID_REQUIRED",
      "当前没有请求上下文，无法判断这次访问属于谁。"
    );
  }
  return context;
}

const currentOwnerId = () => currentRequestOwner().ownerId;
const currentOwnershipMode = () => currentRequestOwner().mode;
/** 这次请求是不是管理员发的。缺这个字段一律当作**不是**——猜错的方向永远是放行。 */
const currentIsAdmin = () => currentRequestOwner().isAdmin === true;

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

/**
 * 取一条错误自己的文案。
 *
 * 这个出口同时收两种东西：服务层抛出的 Error，和路由里就地构造的
 * `{ code, message, statusCode }` 普通对象。原来写的是
 * `error instanceof Error ? error.message : String(error)`，普通对象走 String()
 * 就变成 "[object Object]"，写好的中文文案被整句丢掉。
 *
 * 现在只问一件事：**它身上有没有一句能给人看的话**，不管装在什么壳里。
 * 一句都没有时返回 null＝「不知道这条错误该怎么讲」，由调用方回落到固定文案——
 * 绝不把 "undefined"、"[object Object]" 这种字符串当成一句话交给用户。
 */
export function describeErrorMessage(error) {
  if (typeof error === "string") return error.length > 0 ? error : null;
  const message = error?.message;
  return typeof message === "string" && message.length > 0 ? message : null;
}

/**
 * 路由里就地构造的对外错误，一律走这里。
 *
 * 统一成真的 Error，是因为「同一个函数既收 Error 又收普通对象」正是
 * "[object Object]" 那个 bug 的根：两条形态里只要有一条没人测到，
 * 它就会安静地把文案换成一句没有意义的话。
 */
function httpError(code, message, statusCode, extra = {}) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return Object.assign(error, extra);
}

/**
 * 仓库自己拥有的错误码：**说出它自己那句话，不被固定文案抹掉**。
 *
 * 500 的响应改成一句固定文案，理由是底层错误的 message 里就带着 dataDir 绝对路径，
 * 门槛 6 优先于门槛 7。但那条规则声明的是「500 响应**形状**」，被一并换掉的却是
 * **内容**：下面这些 code 是这个仓库自己抛的，逐条看过——只有记录种类、
 * 账本日期行号和模型部件名，没有路径、没有别人的 id，也不会把厂商原文透出来。
 *
 * 「你的项目文件坏了」和「服务器出问题了」是两件事：前者用户拿着 code 就知道
 * 该去修哪一份数据，后者他只能干等。混成一句，等于把一条可行动的答复删掉。
 *
 * 值的两种写法，差别是**这句话由谁说**：
 *
 * - `null`：说错误自己那句 message。只有当这个 code 在全仓的**每一处**抛出点
 *   都写着一句路径无关的中文时才能这么写。
 * - 字符串：不管谁抛的，一律说这一句。给那些「服务层有中文文案、仓储层却抛英文诊断」
 *   的 code 用。仓储的错误并不总经过服务层：已知的一条是
 *   part-task-service.submitPatternBatch 直接调 modelAssetStore.listAssets，
 *   它抛的 MODEL_ASSET_CORRUPTED 带着英文诊断一路走到这个出口。
 *   概念图那几个今天只经服务层出去（listAssets 把坑掉的那几条收进了 diagnostics），
 *   同样写成固定文案：这份名单不该建立在「今天没有别的调用方」这件事上。
 *   这几句从各自服务的对外文案表里取，不在这里另抄一份。
 *
 * 这份名单只能手工加，加之前必须逐条确认那个 code 的**每一处**抛出点：
 * 把「自己抛的就放行」写成一条通则，迟早会放行一条带路径的。
 *
 * **刻意没有收进来的**：SYMLINK_NOT_ALLOWED / PATH_OUTSIDE_STORE /
 * INVALID_STORE_DIRECTORY。它们说的是「这台机器上的存储目录被布置坏了」——
 * 那正是「服务器出问题了」本身，用户拿着它一件事也做不了；而且同一组 code
 * 在 auth-store 里说的是另一个子系统的目录，放行等于替四个 store 一起发言。
 */
const SELF_OWNED_FAILURES = new Map([
  // creative-project-store 的各类「这份 JSON 坏了」。收进 null 这一档的依据是
  // **每一处抛出点都写着一句路径无关的中文**，不是「只有一处抛」——
  // 这几个码有多处抛出点（CREATIVE_PROJECT_CORRUPT 三处、CONVERSATION_CORRUPT 两处），
  // 其中两处说的是「…指派归属之前要先把它修好。」而不是「…不是有效的 JSON。」。
  // 逐处核对过：全是中文、全不带路径。写成「只有一处抛」是一句没核对过的依据，
  // 而依据本身错了，这一档的合法性就无从谈起。
  ["CREATIVE_PROJECT_CORRUPT", null],
  ["DESIGN_REVISION_CORRUPT", null],
  ["CONVERSATION_CORRUPT", null],
  ["PART_PLAN_CORRUPT", null],
  ["PART_TASK_CORRUPT", null],
  ["PART_SHAPE_CORRUPT", null],
  ["ASSEMBLY_CORRUPT", null],
  ["TRIAL_WEIGHING_CORRUPT", null],
  ["BOM_CORRUPT", null],
  ["PALETTE_CORRUPT", null],
  // usage-quota 的账本坏了。message 里只有 `<日期>.jsonl` 与行号，
  // 运维照着就能找到那一行；对用户则说明「不是你这次操作有问题」。
  ["USAGE_LOG_CORRUPT", null],
  // 「图出了、钱花了、盘上没存下」。只在 concept-asset-service 里构造一处，
  // 文案是我们自己写的中文。这一条到不了调用方，那个修复对外就等于没做。
  ["CONCEPT_ASSET_PERSIST_FAILED", null],
  // 下面四个的仓储层抛的是英文诊断，一律固定说服务层那句中文。
  ["CONCEPT_ASSET_CORRUPTED", CONCEPT_ASSET_PUBLIC_MESSAGES.CONCEPT_ASSET_CORRUPTED],
  ["MODEL_ASSET_CORRUPTED", MODEL_ASSET_PUBLIC_MESSAGES.MODEL_ASSET_CORRUPTED],
  ["MISSING_PART_BINARY", MODEL_ASSET_PUBLIC_MESSAGES.MISSING_PART_BINARY],
  ["INVALID_MODEL_ASSET", MODEL_ASSET_PUBLIC_MESSAGES.INVALID_MODEL_ASSET]
]);

/**
 * 「去哪儿指派归属」这句话只写一处。
 *
 * 启动日志、运行时日志、界面上那句通知都指向同一个命令；
 * 三处各写各的，迟早有一处写的是一个早就改了名的脚本。
 */
export const OWNERSHIP_ASSIGN_HINT =
  "指派归属：在服务器上运行 `node scripts/assign-owner.mjs list` 看待指派清单，"
  + "再用 `node scripts/assign-owner.mjs assign --owner <用户名> ...` 指派（加 --yes 才真的落盘）。";

/**
 * 读不出来的记录的下一步，和上面那句**不是同一件事**。
 *
 * assign-owner 工具自己就拒绝指派这一类（「指派救不了它们，得先去修数据」），
 * 给它们附一句指派提示等于给运维一条跑不通的下一步；单用户模式下更糟——
 * 那台机器上没有「归属」这回事，照着跑 assign 反而会给记录盖上一个不可逆的真 ownerId。
 */
export const OWNERSHIP_REPAIR_HINT =
  "这几条读不出来，指派归属救不了它们：先去看那几份记录本身（JSON 是不是写坏了、"
  + "文件在不在），修好之后它们会自己回到列表里。";

export const isSelfOwnedFailure = (error) => (
  typeof error?.code === "string" && SELF_OWNED_FAILURES.has(error.code)
);

/**
 * 这条自己拥有的错误对外说哪一句：名单里写死了就说那一句，写的是 null 就说它自己那句。
 * 两种都说不出来时返回 null＝「不知道这条该怎么讲」，由调用方回落到固定文案。
 */
export const selfOwnedMessage = (error) => (
  SELF_OWNED_FAILURES.get(error.code) ?? describeErrorMessage(error)
);

/**
 * Phase 0 那批老接口（试钩档案、多部件项目、生成任务）的错误出口。
 *
 * 响应体形状 `{ error: "..." }` 是 Phase 0 就定下的，这里一个字不改。
 * 改的是**哪一句话能被说出去**：只有我们自己判出来的那些（显式带 statusCode 的
 * 校验错误）才回原文；落到 500 的一律换成固定文案。
 * 底层 fs 错误的 message 里就带着 dataDir 绝对路径
 * （`EEXIST: file already exists, mkdir 'C:\Users\...'`），原样吐出去
 * 等于把部署路径告诉每一个调用方——门槛 6 说的正是这个。
 */
function sendLegacyError(response, error, fallbackStatus = 500) {
  const status = error?.statusCode ?? fallbackStatus;
  // 落到 5xx 的那一条必须在服务端留下痕迹（见 sendCreativeProjectError 里的同一段）。
  // Phase 0 这批路由的响应体里没有 requestId，所以这里只能靠时间与栈对起来——
  // 不完美，但比一条都不写强：不写的话那句固定文案就是这条错误存在过的全部痕迹。
  if (status >= 500) emitServerFailure(null, error);
  // 自己拥有的那几个 code 即使落在 5xx 也照原样说：见 SELF_OWNED_FAILURES。
  const message = isSelfOwnedFailure(error)
    ? selfOwnedMessage(error)
    : (status < 500 ? describeErrorMessage(error) : null);
  sendJson(response, status, { error: message ?? "服务器暂时无法处理此请求。" });
}

/**
 * 服务端那一份痕迹。
 *
 * 对外的 500 已经被换成固定文案（底层错误的 message 带着 dataDir 绝对路径），
 * 而那条取舍能成立的前提是「运维还能从日志里查到」。以前只有最外层那个
 * catch-all 写，而绝大多数创意路由都被自己的 try/catch 接住、根本走不到那里——
 * 于是响应体里那个 requestId 对不上任何东西，前提对最常走的那条路径不成立。
 *
 * 只写 5xx：4xx 是调用方写错了，每条都写会把真正的事故盖在噪声里。
 */
function emitServerFailure(requestId, error) {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.emitWarning(requestId === null ? detail : `[${requestId}] ${detail}`);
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
  const status = error?.statusCode ?? storeStatusCodes[code] ?? 500;
  // 落到 500 又不是我们认识的 code，就说明这条错误不是我们写的：
  // 它的 message 可能带 dataDir 绝对路径、别人的 id（路径里就是 id），
  // 将来还会带模型厂商的错误原文。这一类一律换成固定文案。
  // 白名单里那几个是例外：仓库自己抛的、确认不含路径，说的也是另一件事。
  const unexpected = status === 500
    && !Object.hasOwn(standardMessages, code)
    && !isSelfOwnedFailure(error);
  if (status >= 500) emitServerFailure(requestId, error);
  sendJson(response, status, {
    code: unexpected ? "INTERNAL_ERROR" : code,
    message: unexpected
      ? standardMessages.INTERNAL_ERROR
      : (standardMessages[code]
        ?? (isSelfOwnedFailure(error) ? selfOwnedMessage(error) : describeErrorMessage(error))
        ?? standardMessages.INTERNAL_ERROR),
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

// 试钩档案的读写、路径与归属过滤全部收进 legacy-store：
// 散在这里的路径字面量意味着「每处都要记得带 ownerId」，那是纪律不是结构。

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

async function createMultiPartProject(legacyStore, jobs, input) {
  const fields = projectInputFields(input);
  const resolvedParts = await Promise.all(fields.parts.map(async (part) => {
    // resolveJob 已经按当前请求的归属过滤：别人的结果和不存在的结果在这里
    // 走同一条 409，错误文案也一样，不给出「这个 id 存在」这条信息。
    const job = await resolveJob(jobs, legacyStore, part.jobId);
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
  return legacyStore.writeMultiPartProject(project, currentOwnerId());
}

// 多部件项目的读取与列表同样收进 legacy-store，理由同上。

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

async function updateAssemblyPlan(legacyStore, jobs, id, input) {
  // 归属先于一切：下面 assemblyPlanFields 与圈数校验的错误文案会带上部件名和圈数，
  // 那两样都是别人项目的内容，必须在确认这个项目是自己的之后才允许算到。
  const project = await legacyStore.readMultiPartProject(id, currentOwnerId());
  if (!project) return null;
  const fields = assemblyPlanFields(project, input);
  const partsById = new Map(project.parts.map((part) => [part.id, part]));
  await Promise.all(fields.steps.map(async (step, index) => {
    const targetPart = partsById.get(step.targetPartId);
    const targetJob = await resolveJob(jobs, legacyStore, targetPart.jobId);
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
  return legacyStore.writeMultiPartProject(updated, currentOwnerId());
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

async function saveFeedback(legacyStore, job, input) {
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
  await persistJob(legacyStore, job);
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

/**
 * 任务落盘的**唯一**出口，必须经 legacyStore。
 *
 * 这里以前是一句 writeFile，于是 ownerStampFor（legacy-store 里那条
 * 「单用户模式绝不抹掉盘上已有归属」的规则）对任务这一类根本没被调用过：
 * 全仓 writeJobRecord 一个调用方都没有。规则写在 store 里、写盘却绕过 store，
 * 那条规则就只是一段注释。
 *
 * 落盘写的就是 publicJob 那张白名单，**不**再拼一份带归属戳的副本。
 * 以前这里多一层 storedJob，把「盘上那份记录写没写 ownerId」带回去，
 * 注释声称它拦着一次不可逆的数据损坏。那句话是假的：writeJobRecord
 * 在写之前会**现读盘上那份**并明写「不采信调用方带来的那一份」，
 * 于是：job.json 已存在时那个戳永远被忽略，job.json 还不存在时它恒为空。
 * 同一件事两处注释互相矛盾，而真正的保护只在 store 那一处。
 */
async function persistJob(legacyStore, job) {
  await legacyStore.writeJobRecord(job.id, publicJob(job), job.ownerId);
}

async function ensureJobProvenance(legacyStore, job) {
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
    await persistJob(legacyStore, job);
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

/**
 * 生成子进程能拿到的环境变量白名单。
 *
 * 子进程（src/cli.mjs）跑的是纯本机几何计算，**一个模型厂商的凭证都不需要**。
 * 而它的 stderr 会被原样写进 `<jobDir>/generation.stderr.log`，再经 diagnostic
 * 出口对外提供——把整个 process.env 交给它，等于把 OPENAI_API_KEY 这类东西的
 * 爆炸半径白白扩大一个进程。这里改成只给它真正要用的那几个。
 *
 * 白名单而不是黑名单：黑名单要求我们提前知道**所有**该挡的名字，
 * 而下一个厂商的变量名今天还不知道；白名单只要求知道生成器自己要读什么，
 * 那是我们说得出口的。漏了会让生成失败（吵闹、修得掉），
 * 而黑名单漏了是静默泄漏（看不见、修不掉）。
 */
const GENERATION_ENV_ALLOWLIST = [
  // 生成器自己读的（src/cli.mjs）。
  "CROCHETGEN_REMESHER_BIN",
  "CROCHETGEN_REMESHER_PREFIX_ARGS",
  "CROCHETGEN_VALIDATOR_BIN",
  "CROCHETGEN_VALIDATOR_PREFIX_ARGS",
  "CROCHETGEN_FAULT_RENAME_EPERM_COUNT",
  // Node 与操作系统起一个进程要用的。少了这些子进程根本跑不起来。
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "LANG",
  "LC_ALL",
  "TZ"
];

/**
 * 按白名单挑一份子进程用的环境。
 *
 * Windows 上环境变量名不区分大小写，所以匹配也不区分——否则 `Path` 会被
 * `PATH` 这一条漏掉，而漏掉 PATH 的后果是子进程起不来。
 */
function buildGenerationEnv(sourceEnv) {
  const wanted = new Map(GENERATION_ENV_ALLOWLIST.map((name) => [name.toLowerCase(), name]));
  const picked = {};
  for (const [name, value] of Object.entries(sourceEnv ?? {})) {
    if (value === undefined) continue;
    if (!wanted.has(name.toLowerCase())) continue;
    picked[name] = value;
  }
  return picked;
}

// 生成器没有自己的超时（Phase 0 既有行为）。某些参数组合会长时间不返回，
// 于是任务永远停在 running：轮询的人永远等不到结果，子进程一直占着 CPU。
//
// 这是**资源上限**，不是领域阈值——它回答的是「等多久算卡住了」，
// 不是「多少误差算对上了」。所以给一个代码默认值是合适的，同时留环境变量可调。
// 默认取 10 分钟：比已知最慢的合法生成宽出一大截，又不至于让人等一整天。
const DEFAULT_GENERATION_TIMEOUT_MS = 600_000;

function runGeneration(legacyStore, job, generationEnv, {
  timeoutMs = DEFAULT_GENERATION_TIMEOUT_MS,
  spawnGeneration = spawn
} = {}) {
  job.status = "running";
  job.updatedAt = new Date().toISOString();
  void persistJob(legacyStore, job);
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
    await persistJob(legacyStore, completed);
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
    await persistJob(legacyStore, completed);
    Object.assign(job, completed);
  });
}

async function createJob({ legacyStore, jobs, generationEnv, upload, generationOptions = {} }) {
  const { ownerId, mode: ownershipMode } = currentRequestOwner();
  let trialProfile = null;
  if (upload.trialProfileId) {
    // 别人的档案在这里读出来就是 null，与「档案不存在」走同一条 400——
    // 否则下面那段逐字段比对就成了一个「这个档案的密度是多少」的猜测通道。
    const selected = await legacyStore.readTrialProfile(upload.trialProfileId, ownerId);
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
  const { jobDir, inputPath, sourcePath, configPath, resultPath, recordPath } =
    legacyStore.jobPaths(id, { format: upload.format });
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
    // 归属只活在内存里；job.json 上那一份由 legacyStore.writeJobRecord 自己拿主意，
    // 它在写之前现读盘，不采信这里传下去的任何归属戳。
    ownerId,
    ownershipMode,
    jobDir,
    inputPath,
    sourcePath,
    configPath,
    resultPath,
    recordPath
  };
  jobs.set(id, job);
  await persistJob(legacyStore, job);
  setImmediate(() => runGeneration(legacyStore, job, generationEnv, generationOptions));
  return job;
}

/**
 * 按 id 取任务。**归属校验就在这里**——八个任务路由、多部件项目、装配计划、
 * readPatternJob、部件任务的 lookupJob 全都经过它，
 * 所以「某一处忘了校验归属」在结构上不再可能发生。
 *
 * 不是自己的任务返回 null，与「没有这个任务」完全一致：
 * 上层已有的 `if (!job) 404` 一句都不用改，也就不会冒出一个泄漏存在性的 403。
 */
async function resolveJob(jobs, legacyStore, id) {
  const { ownerId, mode } = currentRequestOwner();
  // 归属规则只有一份，就在 legacyStore.owns 里。这里以前自己调 sameOwner，
  // 于是单用户模式下「跳过归属判断」这条规则在 store 里成立、在这里不成立：
  // 多租户时期写下的任务被 store 放行、又被这一层滤掉，列表里表现为
  // JOB_RESOLVE_FAILED，按 id 读则是 404。同一条规则写两遍，迟早有一遍写得不一样。
  const active = jobs.get(id);
  if (active) return (await legacyStore.owns(active, ownerId)) ? active : null;
  const stored = await legacyStore.readJobRecord(id);
  if (!stored) return null;
  if (!(await legacyStore.owns(stored, ownerId))) return null;
  const job = {
    ...stored,
    ownerId,
    ownershipMode: mode,
    ...legacyStore.jobPaths(id, { format: stored.modelSummary?.format })
  };
  if (job.status === "queued" || job.status === "running") {
    job.status = "failed";
    job.error = "本地服务在任务完成前重新启动；请重新提交模型。";
    job.updatedAt = new Date().toISOString();
    await persistJob(legacyStore, job);
  }
  await ensureJobProvenance(legacyStore, job);
  jobs.set(id, job);
  return job;
}

// 任务列表收进 legacy-store：它要求必传 ownerId，「列全部」这个调用方式已经不存在。

/**
 * 启动时决定用哪一份模型配置。
 *
 * 两个来源、一个优先级：**管理员保存的那份优先，环境变量兜底**。
 * 优先级必须只写在这一处——写两处，早晚有一天启动和热重装选出不同的东西，
 * 而那时界面显示的是一份，实际在跑的是另一份。
 *
 * 保存下来的那份坏了**不静默退回环境变量**：那会让管理员以为自己配的还在生效，
 * 而服务其实在用另一套。宁可起不来，也不要起来了却在骗人。
 */
export async function startupCreativeProvider({ dataDir, env }) {
  const stored = await createModelConfigStore({ dataDir }).read();
  if (stored === null) return creativeProviderFromEnv({ env });
  const { schemaVersion, updatedAt, updatedBy, ...config } = stored;
  return buildCreativeProvider(resolveLlmConfig(config, env));
}

/**
 * 轮廓建议 provider 的启动装配（F-09）。
 *
 * 和创意那一份共用同一套厂商配置与同一个优先级——管理员保存的那份优先，
 * 环境变量兜底。**两条路必须一起换**：一条接着真模型、另一条还在用假数据，
 * 是最难查的那种半接通状态，而两边的产出看起来都很正常。
 */
export async function startupShapeProvider({ dataDir, env }) {
  const stored = await createModelConfigStore({ dataDir }).read();
  if (stored === null) return shapeProviderFromEnv({ env });
  const { schemaVersion, updatedAt, updatedBy, ...config } = stored;
  return buildShapeProvider(resolveLlmConfig(config, env));
}

export function createCrochetGenServer({
  dataDir,
  generationEnv = process.env,
  creativeProvider = createFakeCreativeProvider(),
  creativeProviderTimeoutMs = 10_000,
  shapeProvider = createFakeShapeProvider(),
  shapeProviderTimeoutMs = 30_000,
  conceptProvider = createFakeConceptProvider(),
  conceptProviderTimeoutMs = 20_000,
  // 生成超时：环境变量优先，其次代码默认值。测试用它注入一个很短的值。
  generationTimeoutMs = Number.parseInt(
    generationEnv?.CROCHETGEN_GENERATION_TIMEOUT_MS ?? "",
    10
  ) || DEFAULT_GENERATION_TIMEOUT_MS,
  spawnGeneration = spawn,
  // 租户模式。默认由环境变量决定，而 resolveOwnershipMode 在没设变量时返回 "single"，
  // 所以**不设任何租户变量的部署与改造前完全一致**：不要求登录、不做归属判断。
  // 认不出的变量值会在这里直接抛，不会悄悄退回单用户把隔离整个关掉。
  tenancyMode = resolveOwnershipMode(generationEnv),
  // 成本上限（门槛 5）。同样是配置不是代码常量：没配就是不限。
  quotaConfig = null,
  // 认证的调参口子（哈希并发上限、排队上限、会话时长）。默认全走 auth.mjs 自己的默认值。
  // **这里没有「节流阈值」**：应用层的登录限速被明确移除了（见 src/auth.mjs 头部）。
  // 从前这句写着「节流阈值」，而 createAuth 根本不收这个键、多余属性也不报错——
  // 照着传一个的人会以为自己开了限速，其实一点保护都没有。
  // 部署时调大了 UV_THREADPOOL_SIZE 就该从这里把 maxConcurrentHashes 一起调大。
  authOptions = null,
  /**
   * 服务端日志的出口。
   *
   * 「哪条老记录卡住了等人指派」只能从这里出去：那份清单带着记录 id，
   * 而 id 不能进任何一个按会话过滤的响应体。默认写 stderr，测试注入自己的收集器。
   */
  log = (line) => process.stderr.write(`${line}\n`)
}) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new Error("dataDir is required");
  }
  if (tenancyMode !== "single" && tenancyMode !== "multi") {
    throw new Error('tenancyMode must be "single" or "multi"');
  }
  const multiTenant = tenancyMode === "multi";
  // 单用户模式压根不构造认证：没有 auth 就没有会话、没有 401、没有登录页，
  // 「不设租户环境变量时行为完全一致」不靠一堆 if，靠这一行。
  /**
   * 认证失败的原因：**只进服务端日志，绝不进响应体**。
   *
   * 进了响应体，登录页立刻又变成一个「这个用户名存不存在」的查询接口——
   * 整个仓库把越权判 404 不判 403，图的就是不确认这一点。
   * 但知道了不说也不行：一次 schemaVersion 变更、一次会话目录损坏，
   * 会让所有人被静默登出，而运维手上一行线索都没有。
   *
   * stage:"session" 的 NO_SESSION 是每个匿名请求的常态（首页、静态页、未登录轮询），
   * 按 error 记会把日志刷满，反而把真正的事故盖住，所以单独跳过它。
   * 事件本身只有 {stage, reason, at}：会话 id 与用户名都不在里面——
   * 会话 id 是凭证本身，写进日志等于把它复制一份出去。
   */
  const logAuthFailure = ({ stage, reason, at }) => {
    if (stage === "session" && reason === "NO_SESSION") return;
    log(`[auth] ${at} ${stage} 认证失败：${reason}`);
  };
  const auth = multiTenant
    ? createAuth({ dataDir, onAuthFailure: logAuthFailure, ...authOptions })
    : null;
  const usageQuota = quotaConfig
    ? createUsageQuota({ dataDir, config: quotaConfig })
    : null;
  const jobs = new Map();
  // 子进程拿到的是白名单挑过的那一份，不是整个 process.env。
  // generationEnv 本身仍然照旧用来读租户模式与生成超时——那是本进程的事。
  const generationChildEnv = buildGenerationEnv(generationEnv);
  const generationOptions = { timeoutMs: generationTimeoutMs, spawnGeneration };
  const legacyStore = createLegacyStore({ dataDir, mode: tenancyMode });
  const creativeProjectStore = createCreativeProjectStore({
    dataDir,
    mode: tenancyMode,
    currentOwnerId
  });
  // provider 要能**当场换掉**（管理员在界面上改了厂商或型号）。
  // 服务层拿到的是这层固定的转发壳，换的是壳里那一个引用——
  // 否则要么重建整条服务链（牵连太广），要么让每个调用方自己去查最新的那一个
  // （早晚有一个忘了查，而它会一直用着旧配置且看起来完全正常）。
  //
  // 正在进行的请求用的是它开始时拿到的那一个，不中途切：
  // 一次调用横跨两份配置，账记在谁头上都说不清。
  let activeShapeProvider = shapeProvider;
  const shapeProviderProxy = {
    suggestDesignShapes: (...args) => activeShapeProvider.suggestDesignShapes(...args),
    describe: () => (typeof activeShapeProvider?.describe === "function" ? activeShapeProvider.describe() : null)
  };
  let activeCreativeProvider = creativeProvider;
  const creativeProviderProxy = {
    suggestDesign: (...args) => activeCreativeProvider.suggestDesign(...args),
    describe: () => activeCreativeProvider.describe?.() ?? null
  };
  const conceptAssetStore = createConceptAssetStore({ dataDir });
  /**
   * 读一张参考图交给模型（F-10）。
   *
   * 参考图**就是**概念图资产（`user-upload` 那一支），不另开一套存储：
   * 多一份契约、一份仓储、一处归属过滤，就多一处泄漏面。
   * 代价是它挂在设计修订上，所以读图这条路的前提是项目里已经有一版设计。
   *
   * 归属判定由调用它的服务在 `readProject` 那一步做完；这里只负责把字节取出来。
   */
  const readReferenceImage = async (projectId, assetId) => {
    const asset = await conceptAssetStore.readAsset(projectId, assetId);
    const binary = await conceptAssetStore.readAssetBinary(projectId, assetId);
    return {
      id: asset.id,
      mediaType: asset.mediaType,
      byteLength: asset.byteLength,
      sha256: asset.sha256,
      base64: Buffer.from(binary).toString("base64")
    };
  };
  const creativeProjectService = createCreativeProjectService({
    store: creativeProjectStore,
    provider: creativeProviderProxy,
    providerTimeoutMs: creativeProviderTimeoutMs,
    readReferenceImage,
    log
  });
  const modelConfigStore = createModelConfigStore({ dataDir });
  const productFeedbackService = createProductFeedbackService({ store: creativeProjectStore });
  const partPlanService = createPartPlanService({
    store: creativeProjectStore,
    conceptStore: conceptAssetStore
  });
  const modelAssetStore = createModelAssetStore({ dataDir });
  const partTaskService = createPartTaskService({
    store: creativeProjectStore,
    partPlanService,
    lookupJob: (jobId) => resolveJob(jobs, legacyStore, jobId),
    modelAssetStore,
    // 走的是和手工上传完全相同的 createJob，不另开一条更宽松的通道。
    submitPatternJob: ({ stl, fileName, parameters }) => createJob({
      legacyStore,
      jobs,
      generationEnv: generationChildEnv,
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
    modelAssetService,
    // 和创意那一份同一个理由走代理：管理员改完配置当场重装，
    // 服务对象拿在手里的必须是**当前生效**的那一个。
    shapeProvider: shapeProviderProxy,
    shapeProviderTimeoutMs,
    readReferenceImage
  });
  const projectPaletteService = createProjectPaletteService({
    store: creativeProjectStore,
    // 候选线材列表也是一个「列全部」入口：即使堵了 /api/trial-profiles，
    // 只要有一个自己的项目 id 就能从这里拿到全站档案。ownerId 必须传进去。
    // 这也是一处「列全部」：判不出归属、读不出来的档案在这里同样会被跳过。
    // 这里**不**写日志：跳过了几条会随着 listCandidates 的返回值走到路由，
    // 由那一处的统一出口一次性既写日志又（单用户模式下）指名告诉使用者。
    // 两处都写就是同一条卡住的记录刷两遍日志。
    listMaterialProfiles: () => legacyStore.listTrialProfiles({ ownerId: currentOwnerId() }),
    readMaterialProfile: async (id) => {
      const profile = await legacyStore.readTrialProfile(id, currentOwnerId());
      return profile ? decorateTrialProfile(profile) : null;
    }
  });
  // 图解按内容哈希锁定，不按 job id：同一份几何重跑一次产出相同图解，
  // 那时报「过期」只会让用户白重算一遍。BOM 与装配读的是同一份东西，所以只写一处。
  const readPatternJob = async (jobId) => {
    const job = await resolveJob(jobs, legacyStore, jobId);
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
      const profile = await legacyStore.readTrialProfile(id, currentOwnerId());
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
      // 「还没有称重」是空清单；「有一条读不出来」是故障，必须让它抛出去。
      // 同一份坏数据在 GET /trial-weighings 上是 500，这里咽下去就等于
      // 两条路对同一件事给了两种答案，而其中一种是编出来的。
      const revisions = await creativeProjectStore.listTrialWeighings(projectId)
        .catch(absentTo([]));
      const verifications = [];
      for (const revision of revisions) {
        const weighing = await creativeProjectStore.readTrialWeighing(projectId, revision)
          .catch(absentTo(null));
        if (weighing?.status !== "accepted") continue;
        // 直接拿原始修订算比较。**不要**回头去调称重服务：那条路会再去读 BOM 报告，
        // 而 BOM 报告又要读所有已采信的称重——两边互相调用，一个请求就挂死进程。
        const comparedBom = await creativeProjectStore
          .readBomRevision(projectId, weighing.lockedInputs?.bomRevision)
          .catch(absentTo(null));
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
        const profile = await legacyStore.readTrialProfile(id, currentOwnerId());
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
      const revisions = await creativeProjectStore.listTrialWeighings(projectId)
        .catch(absentTo([]));
      const entries = [];
      for (const revision of revisions) {
        // 与上一处同一条规矩：读不出来是故障，不是「没做过试钩」。
        // 咽下去的后果在这条链路上最重——用户正拿着这份包照着钩。
        const weighing = await creativeProjectStore.readTrialWeighing(projectId, revision)
          .catch(absentTo(null));
        if (weighing?.status !== "accepted") continue;
        const comparedBom = await creativeProjectStore
          .readBomRevision(projectId, weighing.lockedInputs?.bomRevision)
          .catch(absentTo(null));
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
    // 这条汇总不需要任何资源 id，是全仓单次请求泄漏面最大的入口：
    // 项目全表 + 任意 job 的试钩反馈。ownerId 必须一路传下去。
    //
    // 这里以前挂着一句 `.catch(() => ({ items: [] }))`：任何一次读失败
    // （目录权限、磁盘错误——ENOENT 由 store 自己回空清单）都会被填成「0 个项目」，
    // 报告于是斩钉截铁地回 projectCount:0、shortfall:10。
    // 那不是空答案，是**编出来的**答案：读不出来时唯一诚实的回答是让这次请求失败。
    const listed = await creativeProjectStore.listProjects({ ownerId: currentOwnerId() });
    const cohort = [];
    // 「这个项目算不出来」与「这个项目还没开始试钩」必须分开。
    //
    // 下面每一处读都可能失败（称重坏了、BOM 坏了、任务列表读不出来、反馈文件读不出来）。
    // 以前它们各挂一句 `.catch(() => 空)`，于是坏掉的那个项目安静地退成「一条记录都没有」，
    // 被 `continue` 掉，报告照旧回一个斩钉截铁的 projectCount 与 shortfall，
    // 而 excluded 是空数组——一个信号都没有。整份报告失败也不对：另外九个项目是好的。
    // 所以按项目为粒度接住：坏的那个整个不算进首批，并**指名**进 excluded / 服务端日志。
    const readFailures = [];
    for (const project of listed.items ?? []) {
      try {
        const revisions = await creativeProjectStore.listTrialWeighings(project.id);
        const weighings = [];
        for (const revision of revisions) {
          const weighing = await creativeProjectStore.readTrialWeighing(project.id, revision);
          // 只收已采信的：保存不等于采信（V2-FR-10）。
          if (weighing?.status !== "accepted") continue;
          const bomRevision = weighing.lockedInputs?.bomRevision;
          // 这一条称重根本没锁 BOM 修订＝**不适用**（没有可比的 BOM），不是「读不出来」。
          // 两者都给 null，但只有后者是故障，得说出口。
          const comparedBom = bomRevision === undefined || bomRevision === null
            ? null
            : await creativeProjectStore.readBomRevision(project.id, bomRevision);
          weighings.push({ weighing, comparison: compareWeighing({ weighing, bom: comparedBom }) });
        }

        // Phase 0 的试钩反馈挂在生成任务上，通过部件任务的 patternJobId 找回来。
        const tasks = await partTaskService.listTasks(project.id);
        const feedbacks = [];
        for (const task of tasks.items ?? []) {
          if (!task.patternJobId) continue;
          const job = await resolveJob(jobs, legacyStore, task.patternJobId);
          if (!job) continue;
          const feedback = await readFeedback(job);
          if (feedback) feedbacks.push({ ...feedback, jobId: task.patternJobId });
        }

        // 一条记录都没有的项目不算进首批：它还没开始试钩。
        if (weighings.length === 0 && feedbacks.length === 0) continue;
        cohort.push({ projectId: project.id, name: project.name, weighings, feedbacks });
      } catch (error) {
        readFailures.push({
          projectId: project.id,
          code: error?.code ?? "TRIAL_COHORT_READ_FAILED",
          message: "这个项目的试钩记录读不出来，没有算进首批统计。"
        });
      }
    }
    // 「没算进来的那几条」必须跟着一起交出去。
    // 报告的每个数都是拿 projects 算的，而 listProjects 会把归属未知、读不出来的
    // 记录挡在外面——不说的话，一份「projectCount: 0，还差 10 套」的报告
    // 看起来和「盘上真的一套都没有」一模一样。上面那几条读失败同理。
    return { projects: cohort, listing: listed, readFailures };
  };

  // 登录页与静态资源必须在认证之前放行，否则登录页取不到自己的样式和脚本，
  // 用户看到的会是一张没有样式、也提交不了的表单。
  const publicAssets = new Map([
    ["/app.css", { file: stylePath, contentType: "text/css" }],
    ["/app.js", { file: scriptPath, contentType: "text/javascript" }],
    ["/preview.js", { file: previewScriptPath, contentType: "text/javascript" }],
    ["/pdf-export.js", { file: pdfExportScriptPath, contentType: "text/javascript" }],
    ["/parameters.js", { file: parametersScriptPath, contentType: "text/javascript" }],
    ["/creative-workspace.js", { file: creativeWorkspaceScriptPath, contentType: "text/javascript" }],
    ["/session-panel.js", { file: sessionPanelScriptPath, contentType: "text/javascript" }],
    ["/model-status.js", { file: modelStatusScriptPath, contentType: "text/javascript" }],
    ["/proportion-preview.js", { file: proportionPreviewScriptPath, contentType: "text/javascript" }],
    ["/feedback.js", { file: feedbackScriptPath, contentType: "text/javascript" }],
    ["/proportion-preview-core.js", { file: proportionCoreScriptPath, contentType: "text/javascript" }],
    // 登录页只在多租户模式下存在：单用户本机应用没有登录这件事。
    ...(multiTenant
      ? [
        ["/login", { file: loginPagePath, contentType: "text/html" }],
        ["/login.js", { file: loginScriptPath, contentType: "text/javascript" }]
      ]
      : [])
  ]);

  // https 与否不猜：Secure cookie 加在 http://127.0.0.1 上会静默失效，
  // 不加又等于把会话交给中间人。按实际协议说明，说不出来就让它抛。
  const isSecureRequest = (request) => (
    request.headers["x-forwarded-proto"] === "https" || Boolean(request.socket?.encrypted)
  );

  /** 登录、登出。两条都排在认证之前，否则没登录的人永远登不上来。 */
  const handleSessionRoute = async (request, response, requestId) => {
    if (request.method === "POST") {
      let input;
      try {
        input = await parseJsonBody(request, { label: "session", maximumBytes: MAX_PROFILE_BYTES });
      } catch (error) {
        sendJson(response, error.statusCode ?? 400, {
          code: "INVALID_JSON",
          message: "请求内容不是有效的 JSON。",
          fieldErrors: [],
          requestId
        });
        return;
      }
      try {
        // 不传请求来源：应用层的登录限速已经被明确移除，没有任何按来源计数的东西。
        // 传一个没人用的参数只会让下一个人以为这一层还有一份按来源的账。
        const session = await auth.login({
          username: input?.username,
          password: input?.password
        });
        response.setHeader("set-cookie", buildSessionCookie({
          sessionId: session.sessionId,
          maxAgeSeconds: session.maxAgeSeconds,
          secure: isSecureRequest(request)
        }));
        // 只回用户名与过期时间：sessionId 已经在 HttpOnly cookie 里，
        // 再放进响应体等于让页面上任何一段脚本都能读到它。
        sendJson(response, 200, {
          username: session.user.username,
          expiresAt: session.expiresAt,
          requestId
        });
      } catch (error) {
        // 这里没有「登录被限速」那一支。应用层的登录限速被明确移除了——
        // 做过两版，两版都出了能锁住别人的洞（见 src/auth.mjs 头部）。
        // 失败一律同一句 401，不带 Retry-After：限速交给反向代理。
        //
        // 哈希排不上队是服务端忙，不是这次口令不对。**不发 Retry-After**：
        // 前面那些哈希什么时候跑完，这个时刻是不知道的，编一个等于让人照假数字排期。
        if (error?.code === "HASH_QUEUE_FULL") {
          // 这一条以前是全仓唯一一条**一个字痕迹都不留**的 5xx：用户看到「登录服务繁忙」，
          // 运维手上一行都没有。而「500 换成固定文案」这条取舍成立的前提，
          // 正是「运维还能从日志里查到」——留一条例外，那个前提就不成立。
          log(`[auth] 口令哈希排不上队，登录被拒：requestId=${requestId}`);
          sendJson(response, 503, {
            code: "HASH_QUEUE_FULL",
            message: "登录服务繁忙，请稍后再试。",
            fieldErrors: [],
            requestId
          });
          return;
        }
        // 会话落不了盘是**服务端的事**，不是「口令不正确」——口令明明是对的。
        // 掉进下面那句 401，用户会反复重输一个没错的口令，而真正该去看盘的人一无所知。
        // 跟 HASH_QUEUE_FULL 同类：503、**不发 Retry-After**——是目录被文件顶了还是
        // 备份工具占着，这里不知道，编一个时刻等于让人照假数字排期。
        // 运维手上得有线索：reason 与 errno 都不带路径，可以安全落日志
        // （errno 要顺着 cause 链挖，见 errnoOf——包装层自己的 code 不是 errno）；
        // 响应体里一个都不放。
        if (error?.code === "SESSION_PERSIST_FAILED") {
          log(`[auth] 会话写不进去，本次登录未完成：reason=${
            error.reason ?? "?"} errno=${errnoOf(error) ?? "?"}`);
          sendJson(response, 503, {
            code: "SESSION_PERSIST_FAILED",
            message: "服务器无法保存登录状态，本次登录未完成。",
            fieldErrors: [],
            requestId
          });
          return;
        }
        // 「用户不存在」和「口令错」是同一句话：分开说，登录页就成了用户名查询接口。
        sendJson(response, 401, {
          code: "INVALID_CREDENTIALS",
          message: "用户名或口令不正确。",
          fieldErrors: [],
          requestId
        });
      }
      return;
    }
    if (request.method === "GET") {
      // 界面靠这条判断「现在是多租户模式，而且登录的是谁」。
      // `tenancy` 字段是给前端的**唯一**判据：用状态码当模式探测手段
      // （单用户回 404）会让首页控制台恒挂一条红色报错，也让把 4xx 计数
      // 当健康指标的监控多一条噪声。单用户那一支在 establishIdentity 里。
      const who = await auth.authenticate(request);
      if (!who.authenticated) {
        sendJson(response, 401, {
          code: "UNAUTHENTICATED",
          message: "请先登录。",
          fieldErrors: [],
          requestId
        });
        return;
      }
      // 只说用户名和过期时刻：sessionId 在 HttpOnly cookie 里，
      // 放进响应体等于让页面上任何一段脚本都能读到它。
      sendJson(response, 200, {
        tenancy: "multi",
        username: who.user.username,
        expiresAt: who.session.expiresAt
      });
      return;
    }
    if (request.method === "DELETE") {
      // 服务端那份会话记录必须真的删掉：只发一个过期 cookie 拦不住重放。
      await auth.logout(sessionIdFromRequest(request));
      response.setHeader("set-cookie", buildLogoutCookie({ secure: isSecureRequest(request) }));
      // 204 不该带响应体：这里只是把 cookie 作废掉的那个头发出去。
      send(response, 204, "", "application/json");
      return;
    }
    sendJson(response, 405, {
      code: "METHOD_NOT_ALLOWED",
      message: "不支持的请求方法。",
      fieldErrors: [],
      requestId
    });
  };

  /**
   * 老记录没被列出来的原因，指名写进服务端日志。
   *
   * store 那一层已经算出了「哪一条、为什么」，但这份东西只能从这个出口走：
   * 记录 id 一旦进了按会话过滤的响应体，任何一个新登录的陌生人都能拿这份列表
   * 把全站既有记录的 id 成批枚举走——而整个仓库把越权一律判 404 不判 403，
   * 图的正是不确认「这个 id 存在」。
   */
  const logOwnershipDiagnostics = (scope, diagnostics) => {
    const items = diagnostics ?? [];
    let waitingForAssignment = 0;
    let broken = 0;
    for (const item of items) {
      log(`[ownership] ${scope} 记录 ${item.id ?? item.projectId} 未列出：${item.code}${
        item.message ? ` ${item.message}` : ""
      }`);
      // 「等人工指派」和「读不出来」是两种待办，下一步不同。
      // 判据只能是这条记录自己的 code：拿模式当判据会把多租户下
      // 那几条真坏掉的记录一并说成「去指派吧」。顺带的结果是单用户模式下
      // 永远不会出现指派提示：那一侧的 store 不会产出 OWNER_MISSING。
      if (item.code === "OWNER_MISSING") waitingForAssignment += 1;
      else broken += 1;
    }
    // 指名报出来还不够：看日志的人得知道下一步去哪儿做。
    if (waitingForAssignment > 0) log(`[ownership] ${OWNERSHIP_ASSIGN_HINT}`);
    if (broken > 0) log(`[ownership] ${OWNERSHIP_REPAIR_HINT}`);
  };

  /**
   * 按当前配置重装 creative provider。
   *
   * 顺序是**先装出来、再换上去**：装不出来就抛，壳里那一个原样不动。
   * 反过来（先清空再装）会有一段时间服务处在「没有 provider」的状态，
   * 而那段时间里进来的请求会看到一个跟他做的事毫无关系的错。
   */
  const reloadCreativeProvider = async () => {
    const stored = await modelConfigStore.read();
    if (stored === null) {
      // 退回环境变量那一份。环境变量也没配，就退回内置假数据——
      // 并且状态页会明说是假数据，不会让人以为还接着。
      // **两条路一起换**：轮廓还留在旧 provider 上，就成了一半接通一半假数据，
      // 而两边的产出看起来都很正常，出事时查不出是哪一半。
      const fromEnv = await creativeProviderFromEnv({ env: generationEnv });
      const shapeFromEnv = await shapeProviderFromEnv({ env: generationEnv });
      activeCreativeProvider = fromEnv ?? createFakeCreativeProvider();
      activeShapeProvider = shapeFromEnv ?? createFakeShapeProvider();
      return;
    }
    const { schemaVersion, updatedAt, updatedBy, ...config } = stored;
    // 先各自装出来、再一起换上去：装不出来就抛，壳里那两个原样不动。
    const resolved = resolveLlmConfig(config, generationEnv);
    const nextCreative = await buildCreativeProvider(resolved);
    const nextShape = await buildShapeProvider(resolved);
    activeCreativeProvider = nextCreative;
    activeShapeProvider = nextShape;
  };

  /**
   * 模型接入状态（只读）。
   *
   * 存在的理由是一个具体的洞：「接的是谁」原本只写在启动日志那一行，
   * 而远程访问的人看不到 stdout。**「以为接通了其实没有」是这一层最贵的错误**——
   * 假数据的产出看起来完全正常，人会照着它一路做下去。
   *
   * 三种状态必须分得清，任意两种混起来都会误导人：
   *
   * - `connected: false` —— 在用内置假数据。假 provider 自己会自报家门。
   * - `connected: true` —— 真接了，说得出是哪一家、哪个型号、哪一版提示词。
   * - `connected: null` —— 注入了一个**说不出是谁**的 provider（测试里常见）。
   *   这是「不知道」，不是「没接」。把它说成没接，会让一个真在花钱的部署
   *   看起来像在用假数据。
   *
   * **凭证一个字符都不出现在这里**，连尾部几位也不给：这一页根本不需要展示它。
   * `apiKeyEnv` 是环境变量**名**，不是秘密，而且它正是缺凭证时人要去设的那个。
   */
  const modelStatus = async () => {
    // 读的必须是**当前生效**的那一个，不是构造时传进来的那一个。
    // 这里原来写的是 creativeProvider（构造参数），于是管理员改完之后
    // 保存成功、服务也真的换了，而状态页还在显示旧的——
    // 「界面显示的是一份，实际在跑的是另一份」正是这块界面要防的东西。
    const described = typeof activeCreativeProvider?.describe === "function"
      ? activeCreativeProvider.describe()
      : null;

    let connected = null;
    let message = "创意对话接了一个自定义 provider，它说不出自己是谁——这里也就说不出。";
    let provider = null;
    if (described === null) {
      // 保持 connected = null：说不出就是说不出。
    } else if (described.vendor === "fake") {
      connected = false;
      message = "创意对话使用内置假数据：未设置 CROCHETGEN_LLM_VENDOR，不会调用任何模型。";
    } else {
      connected = true;
      message = null;
      provider = {
        vendor: described.vendor,
        model: described.model,
        baseUrl: described.baseUrl ?? null,
        apiKeyEnv: described.apiKeyEnv ?? null,
        structuredOutput: described.structuredOutput ?? null,
        promptVersion: described.promptVersion ?? null,
        promptSha256: described.promptSha256 ?? null
      };
    }

    // 没配上限时 `today` 是 **null＝不适用**，不是「今天用了 0 次」：
    // 根本没有在统计，给一个 0 等于说「统计过了，结果是零」。
    const quota = {
      configured: Boolean(quotaConfig?.configured),
      description: describeQuotaConfig(quotaConfig),
      today: usageQuota ? await usageQuota.summary({ ownerId: currentOwnerId() }) : null
    };

    // 同一件事有两个来源（保存下来的那份 / 环境变量），**必须说得出现在用的是哪一个**。
    // 不说的话，「我明明改了环境变量怎么没生效」就成了一个查不出来的谜。
    let stored = null;
    let storedProblem = null;
    try {
      stored = await modelConfigStore.read();
    } catch (error) {
      // 保存下来的配置坏了不能当成「没保存过」：那会让服务安静地退回环境变量，
      // 而管理员以为自己配的那份还在生效。
      if (!(error instanceof ModelConfigError)) throw error;
      storedProblem = { code: error.code, message: error.message };
    }

    // 概念图那条链路单独说一句。它的假实现**比创意对话的更容易被误认成「接通了」**：
    // 出来的是一张真的图片文件（一块配色色块），看起来像功能在跑，只是画得不好。
    const conceptDescribed = typeof conceptProvider?.describe === "function"
      ? conceptProvider.describe()
      : null;
    const conceptConnected = conceptDescribed === null
      ? null
      : conceptDescribed.vendor !== "fake";

    return {
      connected,
      message,
      // **厂商、型号、端点只给管理员。**
      //
      // 它们不是秘密（apiKeyEnv 是变量名，baseUrl 是公开端点），
      // 但那是这个部署的成本结构，内测用户没有理由知道。
      // 「接没接通」他要知道——那句提示就是给他看的，免得他照着假数据白做一遍；
      // 「接的是哪一家」跟他无关。
      provider: currentIsAdmin() ? provider : null,
      concept: {
        connected: conceptConnected,
        message: conceptConnected === true
          ? null
          : conceptConnected === false
            ? "概念图使用内置占位图：出来的只是配色色块，不是真的概念图。"
              + "设置 CROCHETGEN_IMAGE_MODEL 与 GOOGLE_API_KEY 后重启即可接入。"
            : "概念图接了一个自定义 provider，它说不出自己是谁——这里也就说不出。",
        // 同一条规矩：概念图接的是哪一家，也只给管理员。
        provider: conceptConnected === true && currentIsAdmin()
          ? {
            vendor: conceptDescribed.vendor,
            model: conceptDescribed.model,
            promptVersion: conceptDescribed.promptVersion ?? null
          }
          : null
      },
      quota,
      // 谁能改：多租户下只有管理员；单用户模式下这台机器只有一个人。
      canEdit: currentIsAdmin(),
      // 配置来源、可选厂商清单、谁改的——都是管理视图，普通用户不给。
      config: currentIsAdmin() ? {
        source: stored === null ? "env" : "stored",
        storedProblem,
        updatedAt: stored?.updatedAt ?? null,
        updatedBy: stored?.updatedBy ?? null,
        // 内置四家的名字给出去，界面上才好做个下拉；这不是秘密。
        vendors: Object.entries(LLM_VENDORS).map(([id, entry]) => ({ id, label: entry.label })),
        // **凭证不在这里，也不能在这里改。** 说清楚它该去哪就够了。
        credentialHint: "凭证只从环境变量读，界面上填不了也改不了。"
      } : null
    };
  };

  /**
   * **五处「列全部」的唯一出口**（门槛 3 + 门槛 7）。
   *
   * 五处：创意项目、试钩档案、生成任务、多部件项目，以及候选线材。
   * 五处都必须经过这一个函数。历史上出过两次「靠两份实现碰巧对上」的口径统一——
   * 先是创意列表把 store 的 listing 原样发出去，后是候选线材只写服务端日志、
   * 响应体里一个字不说。两次的后果一样：改这里的口径不会作用到没走它的那一处，
   * 而「口径统一」这句话看起来仍然成立。数出口的时候照这里的数，别照别处的注释。
   *
   * 口径只有一条，按模式分两半：
   *
   * - **单用户模式**：坏记录**指名**报出来。这台机器只有一个使用者，
   *   说出 id 不存在「泄漏给谁」这回事，而不说等于让一条记录悄悄从列表里消失——
   *   改造前它是一个吵闹的 500，现在成了 200 加安静地少一条，那是错误答案不是故障。
   * - **多租户模式**：`items` 之外**一个字都不多说**。归属未知的记录按定义不属于
   *   任何人，也就没法按 owner 过滤；把「全站还有几条」发给每一个登录者，
   *   等于 alice 那边多卡一条、bob 的响应体就跟着变——一条谁都能读的跨租户信道。
   *   指名的那份走服务端日志，人工指派靠 `node scripts/assign-owner.mjs list`。
   *
   * diagnostics 的条目形状按 store 原样透传（创意侧是 {projectId, code}，
   * 老数据侧是 {scope, id, code, message}）：那是各自 store 的既有对外形状，
   * 在这里改写它只会让「与改造前一致」这条又多一处偏离。
   */
  const withOwnershipDiagnostics = (scope, listing) => {
    logOwnershipDiagnostics(scope, listing.diagnostics);
    const body = { items: listing.items, total: listing.total };
    if (!multiTenant) body.diagnostics = listing.diagnostics ?? [];
    return body;
  };

  /**
   * 创意项目的指名清单——**只补多租户那一半**。
   *
   * 多租户下 store 的 listProjects 只回一个计数（它必须只回计数：答案取决于谁在问，
   * 而归属未知的记录不属于任何人），指名的那份得另外扫一遍，来自
   * listUnattributedProjects()——它不收 ownerId、答案跟谁在问无关，所以只能进服务端日志。
   * 单用户模式下 listProjects 本来就带着指名的 diagnostics，`unattributed` 这个键
   * 压根不存在，于是这一整段直接跳过，不会去扫第二遍。
   * 多租户下也只有真有东西卡住时才扫——正常情况下这一段一次都不会跑。
   */
  // 上一次真的扫过并报出来的那份计数。null＝这个进程还没报过。
  //
  // 不加这道闸门的话：只要盘上还有一条没指派的老记录，任何登录者的**每一次**
  // 刷新都会在 listProjects 已经扫过一遍之后再扫一遍全站目录，直到有人把它指派掉。
  //
  // 代价说清楚：判据是**计数**，所以「指派掉一条、同时又坏掉一条」这种数目不变的
  // 变动不会重扫，日志里那份指名清单会停在上一次。指名清单的权威来源是启动清点
  // 与 `node scripts/assign-owner.mjs list`，这一处只是运行期间的提醒。
  let lastUnattributedFingerprint = null;

  const logCreativeUnattributed = async (listing) => {
    const summary = listing?.unattributed;
    if (!summary || (summary.ownerMissing === 0 && summary.unreadable === 0)) return;
    const fingerprint = `${summary.ownerMissing}/${summary.unreadable}`;
    if (fingerprint === lastUnattributedFingerprint) return;
    lastUnattributedFingerprint = fingerprint;
    const named = await creativeProjectStore.listUnattributedProjects();
    logOwnershipDiagnostics("creative-projects", [
      ...named.ownerMissing.map((projectId) => ({
        projectId,
        code: "OWNER_MISSING",
        message: "早于多租户的创意项目，需要人工指派归属。"
      })),
      ...named.unreadable
    ]);
  };

  /**
   * 调模型之前**占住**额度（门槛 5）。
   *
   * 这里不是「问一句还能不能调」：查询与落盘之间隔着整个业务流程，
   * 并发的每一个请求都会在第一笔落盘之前看到同一个「还没用」，
   * 超出量于是等于并发度，而与上限值本身无关。真正的入口是 reserve——
   * 读、判断、写占位三步在 usage-quota 的 owner 锁里一次做完。
   *
   * `count` 是这次请求**会产出几份要付钱的东西**：一次批量提交 N 条图解就是 N，
   * 一版轮廓有 N 个部件就是 N，一次概念图请求要 N 张就是 N。
   * 按请求计一次的话，一次提交二十条只占一笔额度，上限也就形同虚设。
   *
   * 返回 null＝**已经答复过 429 了**，路由必须立刻 return。
   * 返回值里的 reservation 可能是 null，那表示**没配上限**（不限就是不限，
   * 不是「占了 0 笔」）；settle / release 遇到它就是空操作。
   */
  const reserveQuota = async (response, requestId, { kind, count = 1, upperBoundNote = null }) => {
    if (!usageQuota) return { reservation: null };
    let decision;
    try {
      decision = await usageQuota.reserve({ ownerId: currentOwnerId(), kind, count });
    } catch (error) {
      // 账本坏了要让运维知道是**哪个 owner、哪一天、哪一行**：
      // 对外那份答复（503 + USAGE_LOG_CORRUPT）里只有日期与行号，没有归属。
      if (error?.code === "USAGE_LOG_CORRUPT") {
        log(`[usage] owner=${currentOwnerId()} 的用量账本读不下去：`
          + `${error.details?.day ?? "?"}.jsonl 第 ${error.details?.line ?? "?"} 行`);
      }
      throw error;
    }
    if (decision.allowed) return decision;
    // 「何时恢复」只有一个来源：decision 里算好的日界。不写「稍后再试」——
    // 那等于让用户去轮询一个我们其实算得出来的时刻。
    const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(decision.resetsAt) - Date.now()) / 1000));
    response.setHeader("retry-after", String(retryAfterSeconds));
    sendJson(response, 429, {
      code: decision.code,
      // 占的那几笔是**上界**时必须在这句话里说明白：否则一个还剩 5 笔额度的人
      // 看到「本次请求需要 24 次」而那一批实际只会提交 1 条，只会以为额度算错了。
      // 只往「次数不够」那一条上接：token 那两条拒绝与占几笔无关，接上去只会把人带偏。
      message: upperBoundNote !== null && decision.code === "USAGE_CALL_LIMIT_REACHED"
        ? `${decision.message}${upperBoundNote}`
        : decision.message,
      resetsAt: decision.resetsAt,
      fieldErrors: [],
      requestId
    });
    return null;
  };

  /**
   * 业务做完了，把占位结成实际发生的那几笔。
   *
   * `usage` 只有厂商真的报了才填。没报就是 **null＝不知道**，不是 0——
   * 补一个 0 会让账面永远比真实便宜，而这个便宜从账上看不出来。
   * 占多了的那几笔在 settle 的那一刻自动还回去，不用另外 release。
   */
  const settleQuota = async (decision, options) => {
    if (!decision?.reservation) return;
    // 一律用 calls 逐条给：这样每一笔都带得上 requestId（出事时要能把账上的一行
    // 和当时那次请求对起来）。厂商一次调用出 N 份产物、只报一份总用量时，
    // 写成**一条 count=N 的条目**：那是把「这 N 份共用这一份用量」说明白。
    // 把一份用量复制到 N 笔上、或者除以 N 摊到每笔上，都是编数字，这里从来不那么拼。
    await usageQuota.settle(decision.reservation, options);
  };

  /** 一次都没发生（业务在打到厂商之前就失败了）：整笔还回去，不占到超时。 */
  const releaseQuota = async (decision, reason) => {
    if (!decision?.reservation) return;
    await usageQuota.release(decision.reservation, { reason });
  };

  /**
   * 失败路径上的收尾：**打到过厂商就记账，没打到就还回去**。
   *
   * 服务层会在真发出去的那种失败上挂 providerCall；参数校验、状态冲突、
   * 重放一条已失败的记录，都不带这个字段，也就不该算成一次生成。
   *
   * 这里一律不再往外抛：记账本身再出错，也不能把用户真正遇到的那个错误顶掉，
   * 换成一句跟他的操作毫无关系的记账失败。记不上账是运维的事，写日志。
   */
  /** 这个错误是不是「结算自己失败了」——那种情况下占位绝不能退回去。 */
  const isSettlementFailure = (error) => error?.name === "UsageQuotaError"
    || (typeof error?.code === "string" && error.code.startsWith("USAGE_"));

  /**
   * 从一串包了好几层的错误里挖出真正的 errno。
   *
   * 踩过的洞：这里原来写的是 `error.cause?.code`，而因果链是
   * fs 错误 → AuthStoreError("AUTH_RECORD_UNWRITABLE", { cause: fsError })
   *          → AuthError("SESSION_PERSIST_FAILED", { cause: authStoreError })，
   * 所以 `error.cause.code` 恒等于字符串 AUTH_RECORD_UNWRITABLE——
   * 日志打出来的 `errno=AUTH_RECORD_UNWRITABLE` 跟 reason 说的是同一件事，
   * 一点新信息都没有，而注释和部署文档都在承诺这里有 errno。
   *
   * 这条线索本身是有用的：EEXIST（目录被同名文件顶了，永远不会好）
   * 与 EBUSY（备份工具占着，一会儿就好）的处置完全不同。
   * 所以顺着 cause 链一直找到那个真正像 errno 的码。
   */
  const ERRNO_PATTERN = /^E[A-Z0-9]+$/;
  const errnoOf = (error) => {
    for (let current = error, depth = 0; current && depth < 8; current = current.cause, depth += 1) {
      if (typeof current.code === "string" && ERRNO_PATTERN.test(current.code)) return current.code;
    }
    return null;
  };

  const closeQuotaAfterFailure = async (decision, error, requestId = null) => {
    try {
      // 结算本身失败时**绝不能退回占位**。
      //
      // 踩过的洞：settleQuota 写在路由的 try 里，它一抛就落到这里，而那个错误身上
      // 没有 providerCall，于是被判成「没打到厂商」→ release。结果是厂商真调用了、
      // 图真落盘了、用户拿到 500，账上却是 reserve + release、折算 0 笔——
      // 「图出了、钱花了、账上一片空白」换了一扇门又回来了。
      //
      // 钱这一侧只能 fail-closed：判不出来就按占位数记账，宁可多记也不能不记。
      // 漏掉的那几笔在账上**永远看不见**，多记的至少还看得见、还能对。
      if (isSettlementFailure(error)) {
        // 按占位数整笔记账，用量一律 null＝**不知道**（不是 0）：
        // 结算都失败了，这一批到底各自用了多少更无从谈起。
        await settleQuota(decision, { count: decision.reservation.count });
      } else if (error?.providerCall?.calledProvider) {
        await settleQuota(decision, {
          calls: [{ requestId, usage: error.providerCall.usage ?? null }]
        });
      } else {
        await releaseQuota(decision, "调用在打到厂商之前就失败了");
      }
    } catch (settleError) {
      log(`[usage] 结算失败，这笔占位要等超时才会回收：`
        + `${describeErrorMessage(settleError) ?? String(settleError)}`);
    }
  };

  /**
   * 认证与租户上下文的**唯一**入口。
   *
   * 放在第一个路由之前而不是逐路由加：一百多个分支里漏掉一个就是一个洞，
   * 而漏掉哪一个不会有任何报警。返回 null 表示这次请求已经答复过了。
   */
  const establishIdentity = async (request, response, url, requestId) => {
    // 单用户本机模式：没有「谁」这个维度，也就没有登录、没有 401。
    if (!auth) {
      // 但「没有这个维度」不能用 404 说出口。前端每次打开首页都要问一次
      // 「现在是不是多租户」，拿 404 当探测手段的后果是：控制台恒挂一条红色报错
      // （改造前是零条），任何把 4xx 计数当健康指标的监控也跟着多一条噪声。
      // 所以这里明确答一句「本部署未启用租户」，让探测有一个正常的出口。
      if (url.pathname === "/api/session") {
        if (request.method === "GET") {
          // 不带 username / expiresAt：这台机器上它们**不适用**，
          // 给一个 null 会被读成「有这么个人、只是还不知道是谁」。
          sendJson(response, 200, {
            tenancy: "single",
            message: "本部署未启用租户：这台机器只有一个使用者，没有登录、登出与归属指派。"
          });
          return null;
        }
        sendJson(response, 405, {
          code: "TENANCY_NOT_ENABLED",
          message: "本部署未启用租户，没有登录与登出这件事。",
          fieldErrors: [],
          requestId
        });
        return null;
      }
      // 单用户模式下这台机器只有一个使用者，「管理员」这个维度对他不构成限制。
      return { ownerId: LOCAL_OWNER_ID, mode: tenancyMode, isAdmin: true };
    }

    if (url.pathname === "/api/session") {
      await handleSessionRoute(request, response, requestId);
      return null;
    }

    const who = await auth.authenticate(request);
    if (who.authenticated) {
      return { ownerId: who.ownerId, mode: tenancyMode, user: who.user, isAdmin: who.user?.isAdmin === true };
    }

    if (url.pathname.startsWith("/api/")) {
      // 401 必须是 JSON。/api/* 的调用方一律按 JSON 解析响应，
      // 回一张 HTML 登录页会让它们报一个跟认证毫无关系的错。
      // 也不把 who.reason 吐出去：「没带会话」和「会话过期」的差别
      // 对攻击者有用，只对服务端日志有意义。
      sendJson(response, 401, {
        code: "UNAUTHENTICATED",
        message: "请先登录。",
        fieldErrors: [],
        requestId
      });
      return null;
    }
    response.writeHead(302, { location: "/login", "cache-control": "no-store" });
    response.end();
    return null;
  };

  return createServer(async (request, response) => {
    const requestId = randomUUID();
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const publicAsset = request.method === "GET" ? publicAssets.get(url.pathname) : undefined;
      if (publicAsset) {
        send(response, 200, await readFile(publicAsset.file, "utf8"), publicAsset.contentType);
        return;
      }
      const identity = await establishIdentity(request, response, url, requestId);
      // null＝已经回过 401 或跳转了；下面的路由一句都不该再跑。
      if (identity === null) return;
      await requestOwner.run(identity, async () => {
        if (request.method === "GET" && url.pathname === "/") {
          send(response, 200, await readFile(indexPath, "utf8"), "text/html");
          return;
        }
        // 「能做什么、做不到什么」（新手引导）。
        //
        // **排在认证之后**，和首页一样。它不含任何用户数据，但也没有理由
        // 在登录之前放出去：这一页是给已经在用这个工具的人看的，
        // 而多租户部署下未登录的访客本来就只该看见登录页。
        if (request.method === "GET" && url.pathname === "/capabilities") {
          send(response, 200, await readFile(capabilitiesPagePath, "utf8"), "text/html");
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/trial-profiles") {
          sendJson(response, 200, withOwnershipDiagnostics(
            "trial-profiles",
            await legacyStore.listTrialProfiles({ ownerId: currentOwnerId() })
          ));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/trial-profiles") {
          try {
            const input = await parseJsonBody(request, {
              label: "trial profile",
              maximumBytes: MAX_PROFILE_BYTES
            });
            sendJson(response, 201, await legacyStore.createTrialProfile({
              fields: trialProfileFields(input),
              ownerId: currentOwnerId()
            }));
          } catch (error) {
            sendLegacyError(response, error);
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
            // 存在性先问，字段校验后跑。反过来的话，「这条记录根本不存在」
            // 这个事实再没机会被说出口：任何一处字段不合法都会抢先答成 400，
            // 而 400 是在说「你的请求写错了」，不是「你要改的东西不在」。
            // 跨 owner 与不存在在这里同样是 null，仍旧只回 404，不泄漏存在性。
            const existing = await legacyStore.readTrialProfile(trialProfileMatch[1], currentOwnerId());
            if (!existing) {
              sendJson(response, 404, { error: "线材档案不存在。" });
              return;
            }
            const profile = await legacyStore.updateTrialProfile({
              id: trialProfileMatch[1],
              fields: trialProfileFields(input),
              ownerId: currentOwnerId()
            });
            if (!profile) {
              // 读到与写回之间被删掉了。这是竞态，不是「一开始就不在」。
              sendJson(response, 404, { error: "线材档案不存在。" });
              return;
            }
            sendJson(response, 200, profile);
          } catch (error) {
            sendLegacyError(response, error);
          }
          return;
        }
        if (url.pathname === "/api/model-config") {
          if (request.method !== "PUT" && request.method !== "DELETE") {
            sendJson(response, 405, {
              code: "METHOD_NOT_ALLOWED",
              message: "模型配置只支持 PUT（保存）与 DELETE（退回环境变量）。",
              fieldErrors: [],
              requestId
            });
            return;
          }
          // 这里用 403 而不是跨 owner 那条 404 规矩：
          // 这条路由**不属于任何人**，它的存在本身不是秘密，
          // 藏起来只会让一个非管理员以为「这个功能不存在」而去别处折腾。
          if (!currentIsAdmin()) {
            sendJson(response, 403, {
              code: "ADMIN_REQUIRED",
              message: "只有管理员能改模型配置。授予管理员：node scripts/admin.mjs grant <用户名> --yes",
              fieldErrors: [],
              requestId
            });
            return;
          }
          try {
            if (request.method === "DELETE") {
              await modelConfigStore.clear();
              await reloadCreativeProvider();
              sendJson(response, 200, await modelStatus());
              return;
            }
            const input = await parseJsonBody(request, {
              label: "model config",
              maximumBytes: MAX_PROJECT_BYTES
            });
            const validation = validateModelConfig(input);
            if (!validation.ok) {
              throw new ModelConfigError("MODEL_CONFIG_INVALID", "模型配置不合法。", {
                fieldErrors: validation.errors
              });
            }
            // **装不出来就不保存。** 顺序反过来的话，一次手滑能把服务改成一个坏配置，
            // 而那时界面已经答「保存成功」了。凭证缺失也在这一步被挡下，
            // 报出来的正是该去设的那个环境变量名。
            assertUsable(validation.value, generationEnv);
            await modelConfigStore.write(validation.value, {
              updatedBy: currentRequestOwner().user?.username ?? null
            });
            await reloadCreativeProvider();
            sendJson(response, 200, await modelStatus());
          } catch (error) {
            if (error instanceof ModelConfigError) {
              sendJson(response, error.statusCode, {
                code: error.code,
                message: error.message,
                fieldErrors: error.fieldErrors ?? [],
                requestId
              });
              return;
            }
            throw error;
          }
          return;
        }

        if (url.pathname === "/api/feedback") {
          if (request.method === "POST") {
            try {
              const input = await parseJsonBody(request, {
                label: "product feedback",
                maximumBytes: MAX_PROJECT_BYTES
              });
              const saved = await productFeedbackService.submit(input, {
                // 单用户模式下没有「谁」这个维度，记 null 而不是编一个 id。
                ownerId: currentOwnershipMode() === "multi" ? currentOwnerId() : null
              });
              sendJson(response, 201, { ...saved, requestId });
            } catch (error) {
              if (error instanceof ProductFeedbackError) {
                sendJson(response, error.statusCode, {
                  code: error.code,
                  message: error.message,
                  fieldErrors: error.fieldErrors ?? [],
                  requestId
                });
                return;
              }
              throw error;
            }
            return;
          }
          if (request.method === "GET") {
            // 意见里有别人写的话，还可能有联系方式——**只给管理员**。
            // 这不是按登录者过滤的列表：意见是提给产品的，不是提给某个租户的。
            if (!currentIsAdmin()) {
              sendJson(response, 403, {
                code: "ADMIN_REQUIRED",
                message: "只有管理员能看全部反馈。",
                fieldErrors: [],
                requestId
              });
              return;
            }
            sendJson(response, 200, await productFeedbackService.list());
            return;
          }
          sendJson(response, 405, {
            code: "METHOD_NOT_ALLOWED",
            message: "反馈只支持 POST（提交）与 GET（管理员查看）。",
            fieldErrors: [],
            requestId
          });
          return;
        }

        if (url.pathname === "/api/model-status") {
          if (request.method !== "GET") {
            // 这一页是**只读**的。凭证仍然只从环境变量来，界面上填不了也改不了——
            // 一个能填 API Key 的界面会正面动「凭证绝不进仓库、日志、响应」那条规矩，
            // 那是一次要单独决定的降级，不该顺手做掉。
            sendJson(response, 405, {
              code: "MODEL_STATUS_READ_ONLY",
              message: "模型接入状态只能读，配置改在环境变量里。",
              fieldErrors: [],
              requestId
            });
            return;
          }
          sendJson(response, 200, await modelStatus());
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/jobs") {
          sendJson(response, 200, withOwnershipDiagnostics("jobs", await legacyStore.listJobs({
            ownerId: currentOwnerId(),
            resolveJob: (id) => resolveJob(jobs, legacyStore, id),
            present: publicJob
          })));
          return;
        }
        if (url.pathname === "/api/creative-projects" && ["GET", "POST"].includes(request.method ?? "")) {
          try {
            if (request.method === "GET") {
              const listing = await creativeProjectService.listProjects({
                ownerId: currentOwnerId()
              });
              // 多租户下 store 只回一个计数，指名的那份要另外扫一遍才有；
              // 两份都只进服务端日志，响应体一个字都不多说。
              await logCreativeUnattributed(listing);
              sendJson(response, 200, withOwnershipDiagnostics("creative-projects", listing));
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
        const creativeDeletionMatch = url.pathname.match(
          /^\/api\/creative-projects\/([0-9a-f-]{36})\/deletion-preview$/
        );
        if (request.method === "GET" && creativeDeletionMatch) {
          try {
            sendJson(response, 200, await creativeProjectService.previewDeletion(creativeDeletionMatch[1]));
          } catch (error) {
            sendCreativeProjectError(response, error, requestId);
          }
          return;
        }

        const creativeDeleteMatch = url.pathname.match(/^\/api\/creative-projects\/([0-9a-f-]{36})$/);
        if (request.method === "DELETE" && creativeDeleteMatch) {
          try {
            const input = await parseJsonBody(request, {
              label: "project deletion",
              maximumBytes: MAX_PROJECT_BYTES
            });
            sendJson(response, 200, await creativeProjectService.deleteProject(creativeDeleteMatch[1], input));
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
              // 一次对话就是一次厂商调用，占一笔。
              const decision = await reserveQuota(response, requestId, {
                kind: "creative-suggestion",
                count: 1
              });
              if (!decision) return;
              try {
                const suggestion = await creativeProjectService.suggestDesign(creativeMessagesMatch[1], input);
                const { providerCall, ...body } = suggestion;
                if (providerCall.calledProvider) {
                  await settleQuota(decision, { calls: [{ requestId, usage: providerCall.usage }] });
                } else {
                  // 重放一条已有的建议：没有新的厂商调用，占位当场还回去。
                  await releaseQuota(decision, "重放已有结果，没有打到厂商");
                }
                // providerCall 是给成本上限看的账目，不是这条 API 的对外形状：
                // 剥掉它，响应与接上限之前逐字节一致。
                sendJson(response, 201, body);
              } catch (error) {
                await closeQuotaAfterFailure(decision, error, requestId);
                throw error;
              }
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
            // 第五处「列全部」：候选线材是拿全站试钩档案算出来的，跳过的那几条
            // 走和另外四处同一个出口（scope 也是 trial-profiles，因为跳掉的就是档案）。
            // 以前这里只写服务端日志：痕迹留给了运维，没留给那个正在挑线的人。
            const candidates = await projectPaletteService.listCandidates(paletteCandidatesMatch[1]);
            sendJson(response, 200, withOwnershipDiagnostics("trial-profiles", candidates));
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
            const { projects, listing, readFailures } = await collectTrialCohort();
            const report = buildTrialReport({
              projects,
              generatedAt: new Date().toISOString()
            });
            // 被挡在报告之外的记录与五处列表同一个口径：单用户指名，多租户只进日志
            // （见 withOwnershipDiagnostics）。多租户下这个键整个不出现——
            // 「有几条卡住」是一条谁都能读的跨租户信道，不该挂在报告上。
            //
            // 进不了响应体的那一半也不能就此消失：readFailures 无论哪种模式都先写日志。
            await logCreativeUnattributed(listing);
            logOwnershipDiagnostics("trial-report", readFailures);
            const named = withOwnershipDiagnostics("trial-report", listing).diagnostics;
            const excluded = named === undefined ? undefined : [...named, ...readFailures];
            sendJson(response, 200, excluded === undefined
              ? report
              : { ...report, cohort: { ...report.cohort, excluded } });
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
        if (["GET", "POST"].includes(request.method ?? "") && shapeSuggestionMatch) {
          try {
            if (request.method === "GET") {
              // 待填的骨架，不调任何模型：尺寸从部件计划带过来，轮廓一律留空。
              sendJson(response, 200, await partShapeService.getSuggestion(shapeSuggestionMatch[1]));
              return;
            }
            const input = await parseJsonBody(request, {
              label: "shape suggestion",
              maximumBytes: MAX_CREATIVE_PROJECT_BYTES
            });
            // 一次建议就是一次厂商调用，占一笔。产出几条轮廓不影响这一点：
            // 厂商是按这一次调用计费的，不是按里面有几个部件。
            const decision = await reserveQuota(response, requestId, {
              kind: "shape-suggestion",
              count: 1
            });
            if (!decision) return;
            try {
              const suggested = await partShapeService.suggestShapes(shapeSuggestionMatch[1], input);
              const { providerCall, ...body } = suggested;
              await settleQuota(decision, { calls: [{ requestId, usage: providerCall.usage }] });
              sendJson(response, 201, body);
            } catch (error) {
              // 参数校验那几种失败身上没有 providerCall，也就不会被记账；
              // 厂商返回之后的失败（轮廓不合法、落盘失败）带着它，
              // 那一笔钱确实花了，账上不能是空的。
              await closeQuotaAfterFailure(decision, error, requestId);
              throw error;
            }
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
            // 一版轮廓有几个部件，这一次就会建出几份部件网格（上限 24）。
            // 落盘的是**一份** GLB 模型资产，里面装着这 N 个部件——不是 N 份资产，
            // 但要建的网格确实是 N 份，计量的就是它们。
            // 本机 CPU 没有厂商账单，但「一次请求 N 份产物」的口径不该有两种写法。
            //
            // 读不出这一版轮廓时，产物数是**不知道**——不猜一个数，
            // 而是占最小的一笔：那种情况下 generateModel 必然也会失败、一份产物都不会有，
            // 占这一笔只为让「今天的配额已经用完」仍然排在详细报错之前，随后立刻还回去。
            const revisionNumber = Number(shapeGenerateMatch[2]);
            const shapeCount = await partShapeService
              .getRevision(shapeGenerateMatch[1], revisionNumber)
              .then((revision) => revision.shapes?.length ?? null)
              .catch(() => null);
            const decision = await reserveQuota(response, requestId, {
              kind: "part-shape-model",
              count: Math.max(1, shapeCount ?? 1)
            });
            if (!decision) return;
            try {
              const generated = await partShapeService.generateModel(
                shapeGenerateMatch[1],
                revisionNumber
              );
              // 建模跑在本机、没有厂商，这条链路上「token 用量」这件事**不适用**，
              // 而不是「厂商没报、不知道」。账本现在有 USAGE_NOT_APPLICABLE 这个第三种答案，
              // 这几笔就不再被当成「不知道」：onUnknownUsage=deny 的部署里，
              // 本机建模不会再把当天的 token 判断压成下界。
              await settleQuota(decision, {
                calls: [{
                  requestId,
                  count: Math.max(1, shapeCount ?? 1),
                  usage: USAGE_NOT_APPLICABLE
                }]
              });
              sendJson(response, 201, generated);
            } catch (error) {
              await closeQuotaAfterFailure(decision, error, requestId);
              throw error;
            }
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
            // 占位按**上界**：还没有图解的部件任务，最多就提交这么多条。
            // 其余的跳过条件（已绑本机结果、状态不对、没有唯一的已确认模型）
            // 都只会让实际条数更少，而真提交了几条在 settle 那一步才结算，
            // 多占的当场还回去。上界估在这里而不是照抄 submitPatternBatch 的
            // 筛选逻辑，是因为那份逻辑一旦在这里复制一份，迟早有一份写得不一样。
            // 这一句读不出来就让它抛：submitPatternBatch 第一件事也是读这个项目，
            // 读不到的话它同样会失败。在这里吞成空清单，只会让占位数变成一个编出来的 0。
            const beforeTasks = (await partTaskService.listTasks(partTaskBatchMatch[1])).items ?? [];
            const pendingBefore = new Set(
              beforeTasks.filter((task) => !task.patternJobId).map((task) => task.id)
            );
            const decision = await reserveQuota(response, requestId, {
              kind: "part-pattern",
              count: Math.max(1, pendingBefore.size),
              // 这一笔是按上界占的，被拒时必须说出口：一个还剩 5 笔额度的人
              // 看到「本次请求需要 24 次」而那一批实际只会提交 1 条，会以为额度算错了。
              upperBoundNote: "这个次数是上界：它数的是还没有图解的部件任务，"
                + "实际提交出去的可能更少（已绑本机结果、状态不对、没有唯一已确认模型的都会被跳过）。"
                + "先按上界占是为了不让一批提交冲出上限，多占的会在提交完成后当场还回。"
                + "想少占几笔，就先把那几个不想提交的部件处理掉，或者等额度恢复。"
            });
            if (!decision) return;
            let batch;
            try {
              batch = await partTaskService.submitPatternBatch(
                partTaskBatchMatch[1],
                input ?? {}
              );
            } catch (error) {
              // 批量中途抛出时，已经起来的那几个生成子进程是真花掉的。
              // 这里不猜也不整笔丢：回头数一遍**盘上真的多出了几个 patternJobId**，
              // 那就是实际提交出去的条数。数不出来（连列表都读不了）时才按占位的
              // 上界结算——宁可多记也不要漏记，漏掉的那几笔在账上永远看不见。
              const submitted = await partTaskService.listTasks(partTaskBatchMatch[1])
                .then((listed) => (listed.items ?? [])
                  .filter((task) => task.patternJobId && pendingBefore.has(task.id)).length)
                .catch(() => null);
              try {
                await settleQuota(decision, {
                  calls: Array.from(
                    { length: submitted ?? Math.max(1, pendingBefore.size) },
                    () => ({ requestId, usage: null })
                  )
                });
              } catch (settleError) {
                log(`[usage] 批量图解结算失败，占位要等超时才回收：`
                  + `${describeErrorMessage(settleError) ?? String(settleError)}`);
              }
              throw error;
            }
            // **按条数计**：这一批真提交出去几条就记几笔。重放的那些用的是
            // 已有结果，没有新的生成，所以不进账。
            await settleQuota(decision, {
              calls: Array.from({ length: batch.submitted }, () => ({ requestId, usage: null }))
            });
            sendJson(response, 202, batch);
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
            // 一条部件任务就是一份产物，占一笔。
            const decision = await reserveQuota(response, requestId, {
              kind: "part-pattern",
              count: 1
            });
            if (!decision) return;
            let submission;
            try {
              submission = await partTaskService.submitPattern(
                partTaskPatternMatch[1],
                partTaskPatternMatch[2],
                input ?? {}
              );
            } catch (error) {
              await closeQuotaAfterFailure(decision, error, requestId);
              throw error;
            }
            const { task, created } = submission;
            // 202 表示"已排队"，200 表示"重放了已有的那一个"。重放没有新的生成，不进账。
            if (created) await settleQuota(decision, { calls: [{ requestId, usage: null }] });
            else await releaseQuota(decision, "重放已有的图解任务，没有新的生成");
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
            // 这是 modelJobId 的第二个入口：它直接透传进状态机，不走 bindModel 那条
            // 有校验的路径。多租户下补一次归属校验，否则别人的 job 能被钉进自己的任务里。
            // 单用户模式一句都不多做——那里没有「别人」。
            if (multiTenant
              && typeof input?.modelJobId === "string"
              && !(await resolveJob(jobs, legacyStore, input.modelJobId))) {
              sendCreativeProjectError(
                response,
                httpError("MODEL_JOB_NOT_FOUND", "找不到该本机生成结果。", 404),
                requestId
              );
              return;
            }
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
            // 概念图是这几个计费点里最贵的一个，占得比谁都早。
            // 要几张就占几笔：一次请求可以要到 CONCEPT_ROLES 那么多个角色，
            // 按请求占一笔的话，上限会被整整放大到角色数那么多倍。
            const requestedRoles = Array.isArray(input?.roles) ? input.roles : ["primary"];
            const decision = await reserveQuota(response, requestId, {
              kind: "concept-image",
              count: Math.max(1, requestedRoles.length)
            });
            if (!decision) return;
            try {
              const generated = await conceptAssetService.generateAssets(conceptGenerationMatch[1], {
                requestId: input?.requestId,
                roles: input?.roles ?? ["primary"],
                seed: input?.seed,
                referenceHashes: input?.referenceHashes ?? []
              });
              const { providerCall, ...body } = generated;
              if (providerCall.calledProvider) {
                // 真出了几张就结几笔，多占的当场还回去。
                //
                // 用量只有一份：厂商是一次调用出这一批图，只报了一个总数。
                // 所以这几张记成**一条 count=settled 的条目**：这 settled 份产物共用
                // 厂商报的这一份用量。计次仍然是 settled 笔，总量是准的，
                // 而且这几笔的用量是**已知**——不再把当天退成「下界」，
                // deny 部署里一次多图生成也就不会挡住同一个 owner 的后续调用。
                const produced = Math.max(1, body.images.length);
                const reserved = decision.reservation?.count ?? produced;
                if (produced > reserved) {
                  // 厂商出的张数比要的还多。账本不许结算超过占位的笔数，
                  // 所以这里只能记到占位那么多——差额是真花掉却记不下的钱，得吵出来。
                  log(`[usage] 概念图出了 ${produced} 张、只占了 ${reserved} 笔，差额没有进账。`);
                }
                const settled = Math.min(produced, reserved);
                await settleQuota(decision, {
                  calls: [{ requestId, count: settled, usage: providerCall.usage }]
                });
              } else {
                await releaseQuota(decision, "重放已有结果，没有打到厂商");
              }
              sendJson(response, 201, body);
            } catch (error) {
              await closeQuotaAfterFailure(decision, error, requestId);
              throw error;
            }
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
            // 引用 store 那份常量，不再各写各的字面量：这句话必须和 store 抛出来的
            // 那一句**逐字相同**，否则「路由没接上」和「记录不存在」就被文案区分开了。
            message: CREATIVE_PROJECT_NOT_FOUND_MESSAGE,
            fieldErrors: [],
            requestId
          });
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/projects") {
          sendJson(response, 200, withOwnershipDiagnostics(
            "projects",
            await legacyStore.listMultiPartProjects({ ownerId: currentOwnerId() })
          ));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/projects") {
          try {
            const input = await parseJsonBody(request, {
              label: "project",
              maximumBytes: MAX_PROJECT_BYTES
            });
            sendJson(response, 201, await createMultiPartProject(legacyStore, jobs, input));
          } catch (error) {
            sendLegacyError(response, error);
          }
          return;
        }
        const multiPartProjectMatch = url.pathname.match(/^\/api\/projects\/([0-9a-f-]{36})$/);
        if (request.method === "GET" && multiPartProjectMatch) {
          const project = await legacyStore.readMultiPartProject(
            multiPartProjectMatch[1],
            currentOwnerId()
          );
          if (!project) {
            sendJson(response, 404, { error: "多部件项目不存在。" });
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
            const project = await updateAssemblyPlan(legacyStore, jobs, assemblyPlanMatch[1], input);
            if (!project) {
              sendJson(response, 404, { error: "多部件项目不存在。" });
              return;
            }
            sendJson(response, 200, project);
          } catch (error) {
            sendLegacyError(response, error);
          }
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/jobs") {
          // 在读上传体之前就占：拒绝之后还去解析并落盘一个 25 MB 模型，
          // 正是上限要省下的那笔开销。但要把请求体排掉——不排的话连接会被直接掐断，
          // 客户端看到的是一个网络错误，而不是我们刚写好的那句「今天用完了」。
          //
          // 一次上传就是一次生成，占一笔。
          let uploadDecision;
          try {
            uploadDecision = await reserveQuota(response, requestId, {
              kind: "pattern-job",
              count: 1
            });
          } catch (error) {
            request.resume();
            sendLegacyError(response, error);
            return;
          }
          if (!uploadDecision) {
            request.resume();
            return;
          }
          let upload;
          try {
            upload = await parseUpload(request);
          } catch (error) {
            // 上传解析失败的默认答案是 400（客户端发错了），不是 500。
            // 一次生成都没发生，占位当场还回去，不占到超时。
            await closeQuotaAfterFailure(uploadDecision, error, requestId);
            sendLegacyError(response, error, 400);
            return;
          }
          try {
            const job = await createJob({
              legacyStore,
              jobs,
              generationEnv: generationChildEnv,
              upload,
              generationOptions
            });
            await settleQuota(uploadDecision, { calls: [{ requestId, usage: null }] });
            sendJson(response, 202, publicJob(job));
          } catch (error) {
            await closeQuotaAfterFailure(uploadDecision, error, requestId);
            sendLegacyError(response, error);
          }
          return;
        }
        const projectExportMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/export\/project\.json$/);
        if (request.method === "GET" && projectExportMatch) {
          const job = await resolveJob(jobs, legacyStore, projectExportMatch[1]);
          if (!job || job.status !== "succeeded") {
            sendJson(response, 404, { error: "项目导出文件不存在。" });
            return;
          }
          sendJson(response, 200, await projectExport(job));
          return;
        }
        const validationMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/validation$/);
        if (request.method === "GET" && validationMatch) {
          const job = await resolveJob(jobs, legacyStore, validationMatch[1]);
          if (!job || job.status !== "succeeded") {
            sendJson(response, 404, { error: "校验报告不存在。" });
            return;
          }
          sendJson(response, 200, await validationReport(job));
          return;
        }
        const diagnosticMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/diagnostic\.json$/);
        if (request.method === "GET" && diagnosticMatch) {
          const job = await resolveJob(jobs, legacyStore, diagnosticMatch[1]);
          if (!job || job.status !== "failed") {
            sendJson(response, 404, { error: "诊断报告不存在。" });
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
              sendJson(response, 404, { error: "诊断报告不存在。" });
              return;
            }
            throw error;
          }
          return;
        }
        const feedbackMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/feedback$/);
        if ((request.method === "GET" || request.method === "PUT") && feedbackMatch) {
          const job = await resolveJob(jobs, legacyStore, feedbackMatch[1]);
          if (!job) {
            sendJson(response, 404, { error: "生成任务不存在。" });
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
            const feedback = await saveFeedback(legacyStore, job, await parseJsonBody(request));
            sendJson(response, feedback.revision === 1 ? 201 : 200, feedback);
          } catch (error) {
            sendLegacyError(response, error);
          }
          return;
        }
        const previewMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/preview$/);
        if (request.method === "GET" && previewMatch) {
          const job = await resolveJob(jobs, legacyStore, previewMatch[1]);
          if (!job || job.status !== "succeeded") {
            sendJson(response, 404, { error: "预览不存在。" });
            return;
          }
          sendJson(response, 200, await previewDescriptor(job));
          return;
        }
        const previewAssetMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/preview\/([^/]+)$/);
        if (request.method === "GET" && previewAssetMatch) {
          const job = await resolveJob(jobs, legacyStore, previewAssetMatch[1]);
          const asset = PREVIEW_ASSETS.get(previewAssetMatch[2]);
          if (!job || job.status !== "succeeded" || !asset) {
            sendJson(response, 404, { error: "预览资源不存在。" });
            return;
          }
          try {
            send(response, 200, await readFile(asset.location(job)), asset.contentType);
          } catch (error) {
            if (error?.code === "ENOENT") {
              sendJson(response, 404, { error: "预览资源不存在。" });
              return;
            }
            throw error;
          }
          return;
        }
        const jobMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/);
        if (request.method === "GET" && jobMatch) {
          const job = await resolveJob(jobs, legacyStore, jobMatch[1]);
          if (!job) {
            sendJson(response, 404, { error: "生成任务不存在。" });
            return;
          }
          sendJson(response, 200, publicJob(job));
          return;
        }
        const fileMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/files\/([^/]+)$/);
        if (request.method === "GET" && fileMatch) {
          const job = await resolveJob(jobs, legacyStore, fileMatch[1]);
          const fileName = fileMatch[2];
          if (!job || job.status !== "succeeded" || !DOWNLOADS.has(fileName)) {
            sendJson(response, 404, { error: "结果文件不存在。" });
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
      });
    } catch (error) {
      // 原始异常消息会带上 dataDir 的绝对路径、别人的 id（路径里就是 id），
      // 将来还会带上模型厂商的错误原文。对外只给一个固定文案加 requestId，
      // 真正的原因写进服务端日志——出事时靠 requestId 对起来。
      process.emitWarning(`[${requestId}] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      // 白名单里那几个 code 是我们自己抛的、确认不含路径，落到这里也照原样说：
      // 见 SELF_OWNED_FAILURES。其余一律固定文案。
      if (isSelfOwnedFailure(error)) {
        sendJson(response, error.statusCode ?? 500, {
          code: error.code,
          message: selfOwnedMessage(error) ?? "服务器暂时无法处理此请求。",
          fieldErrors: [],
          requestId
        });
        return;
      }
      sendJson(response, 500, {
        code: "INTERNAL_ERROR",
        message: "服务器暂时无法处理此请求。",
        fieldErrors: [],
        requestId
      });
    }
  });
}

/**
 * 启动时把「等人工指派」的记录指名清点一次——**四类都点，不是只点创意项目**。
 *
 * 门槛 3 承诺的是「老数据不会丢，等人工指派」。只点创意项目的话，一台只有 Phase 0
 * 老数据（生成任务、多部件项目、试钩档案）的部署切到多租户后，启动时一个字都不说，
 * 而那些记录此刻对每一个登录者都不可见——「等人工指派」这半句操作者根本收不到，
 * 要等有人碰巧访问 /api/jobs 才有日志。legacy-store 的 listUnattributed()
 * 就是为这件事准备的，它一次给出另外三类。
 *
 * 两个 listUnattributed* 都不收 ownerId：它们回答的是「哪些记录卡住了要人处理」，
 * 跟谁在问无关。正因为不收，它们绝不能挂到普通会话的路由上——只走服务端日志。
 */
export async function reportUnattributedAtStartup({ dataDir, stderr = process.stderr } = {}) {
  const store = createCreativeProjectStore({
    dataDir,
    mode: "multi",
    // 这个调用不属于任何一次请求，也不问「是谁」；真有人在这条路径上问了，
    // currentOwnerId 会照常抛，而不是替他猜一个出来。
    currentOwnerId
  });
  const legacyStore = createLegacyStore({ dataDir, mode: "multi" });
  const creative = await store.listUnattributedProjects();
  const legacy = await legacyStore.listUnattributed();

  // 两个 store 的条目形状不同（创意侧只给 projectId，老数据侧自带 scope），
  // 在这里归一成同一条日志格式。scope 用的是各自 store 说了算的那个词，
  // 与 assign-owner 的 `<类型>:<id>` 是同一套词，照着抄就能指派。
  const waitingForAssignment = [
    ...creative.ownerMissing.map((projectId) => ({ scope: "creative-project", id: projectId })),
    ...legacy.ownerMissing
  ];
  const broken = [
    ...creative.unreadable.map(({ projectId, code }) => ({ scope: "creative-project", id: projectId, code })),
    ...legacy.unreadable
  ];

  for (const { scope, id } of waitingForAssignment) {
    stderr.write(
      `[ownership] ${scope} 记录 ${id} 未列出：OWNER_MISSING 早于多租户的记录，需要人工指派归属。\n`
    );
  }
  for (const { scope, id, code } of broken) {
    stderr.write(`[ownership] ${scope} 记录 ${id} 未列出：${code}\n`);
  }
  // 只说「需要人工指派」而不说去哪儿指派，等于给了一句无法行动的通知。
  // 「读不出来」那一类的下一步不是指派——assign-owner 对它们明说指派救不了，也拒绝指派。
  if (waitingForAssignment.length > 0) stderr.write(`[ownership] ${OWNERSHIP_ASSIGN_HINT}\n`);
  if (broken.length > 0) stderr.write(`[ownership] ${OWNERSHIP_REPAIR_HINT}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number.parseInt(process.env.CROCHETGEN_PORT ?? "4173", 10);
  const host = process.env.CROCHETGEN_HOST ?? "127.0.0.1";
  const dataDir = path.resolve(process.env.CROCHETGEN_DATA_DIR ?? ".tmp/web-data");
  // 真 provider 的装配是异步的（要读提示词文件），且**必须在 listen 之前完成**：
  // 一个跑起来了、要到用户点下按钮才发现没配好的服务，比起不来更糟。
  // 两个来源：管理员在界面上保存的那份（优先），以及环境变量（兜底）。
  // 保存下来的那份如果不优先，管理员改完一重启就丢了，而界面上还显示着他改的值。
  const llmProvider = await startupCreativeProvider({ dataDir, env: process.env });
  // 概念图同样必须在 listen 之前装好：配了型号却缺凭证时，
  // 服务起不来好过起来了、要到用户点「生成概念图」才发现。
  const imageProvider = await conceptProviderFromEnv({ env: process.env });
  // 轮廓建议走同一套厂商配置。**必须和创意一起装**：一条起得来一条起不来，
  // 或者一条接了真模型另一条还在用假数据，都是「以为接通了其实没有」的变种。
  const shapeLlmProvider = await startupShapeProvider({ dataDir, env: process.env });
  // 环境变量到模式的翻译只发生在这一处。认不出的值在这里就抛，
  // 服务起不来好过起来了却没有隔离。
  const tenancyMode = resolveOwnershipMode(process.env);
  // 上限配置读不出来也在这里抛：一个「以为限了其实没限」的服务比拒绝启动贵得多。
  const quotaConfig = await loadQuotaConfig({ env: process.env });
  // 多租户就是「给别人用」，那时账单是你的。没配上限直接不让启动。
  assertQuotaConfigured(quotaConfig, tenancyMode);
  // 口令读完就从环境里抹掉，**两种模式都抹**。以前这行只在多租户分支里跑，
  // 于是单用户模式下有人设了它，它就一直躺在 process.env 里，被每一个
  // 子进程原样继承。单用户模式用不到它，那更没有理由留着它。
  const seedUser = process.env.CROCHETGEN_SEED_USER;
  const seedPassword = process.env.CROCHETGEN_SEED_PASSWORD;
  delete process.env.CROCHETGEN_SEED_PASSWORD;
  if (tenancyMode === "multi") {
    // 邀请制：没有注册路由，第一位用户只能从这里播种。
    if (seedUser && seedPassword) {
      try {
        // **播种出来的第一位就是管理员，并且明说。**
        // 那一刻它是唯一的账号，而能跑播种的人本来就有服务器访问权——
        // 再要求他去跑一次 CLI 才能改配置，是纯摩擦、换不来任何安全。
        // 但这件事绝不能是个惊喜：日志里说出来，没有人会「不知道自己是管理员」。
        await createAuth({ dataDir }).createUser({
          username: seedUser,
          password: seedPassword,
          role: "admin"
        });
        process.stdout.write(`已创建用户 ${seedUser}，并授予**管理员**（可在界面上改模型配置）。\n`);
        process.stdout.write("授予或撤销管理员：node scripts/admin.mjs grant|revoke <用户名> --yes\n");
      } catch (error) {
        // 已经存在不是错误：重启一次不该失败。其它情况要说出来，但**不带口令**。
        if (error?.code !== "USER_EXISTS") throw error;
      }
    }
  }
  const server = createCrochetGenServer({
    dataDir,
    tenancyMode,
    // 一个 CROCHETGEN_USAGE_* 都没设时**不装**用量模块：默认的本机单用户部署
    // 不会因为这次改造多写出一个 usage 目录来（门槛 7 要求那时行为不变）。
    ...(quotaConfig.source === "none" ? {} : { quotaConfig }),
    ...(llmProvider ? { creativeProvider: llmProvider } : {}),
    ...(shapeLlmProvider ? { shapeProvider: shapeLlmProvider } : {}),
    ...(imageProvider ? { conceptProvider: imageProvider } : {})
  });
  server.listen(port, host, () => {
    process.stdout.write(`CrochetGen local web app: http://${host}:${port}\n`);
    // 现在是不是多租户、有没有上限，都必须说出口：
    // 静默的「没限」和静默的「限了」一样危险，出事时没人知道当时是哪种。
    process.stdout.write(tenancyMode === "multi"
      ? "租户隔离：已启用（CROCHETGEN_TENANCY=multi），未登录的 /api/* 一律 401。\n"
      : "租户隔离：未启用（单用户本机模式），不要求登录。\n");
    process.stdout.write(`${describeQuotaConfig(quotaConfig)}\n`);
    // 多租户模式下把「哪些老记录等人工指派」在启动时指名说一次，四类一起说。
    // 这份清单跟谁在问无关，所以它只能从这里（服务端日志）出去，
    // 不能挂到任何一条按会话过滤的路由上。
    if (tenancyMode === "multi") {
      void reportUnattributedAtStartup({ dataDir }).catch((error) => {
        process.stderr.write(`[ownership] 待指派记录清点失败：${describeErrorMessage(error) ?? "原因不明"}\n`);
      });
    }
    // 明确说出现在在跟谁说话。看起来接通了其实没有，是这一层最贵的错误。
    if (llmProvider) {
      const { vendor, model, promptVersion } = llmProvider.describe();
      process.stdout.write(`创意对话已接入 ${vendor} / ${model}（提示词 ${promptVersion}）\n`);
    } else {
      process.stdout.write("创意对话使用内置假数据：未设置 CROCHETGEN_LLM_VENDOR，不会调用任何模型。\n");
    }
    if (imageProvider) {
      const image = imageProvider.describe();
      process.stdout.write(`概念图已接入 ${image.vendor} / ${image.model}（提示词 ${image.promptVersion}）\n`);
    } else {
      // 这一句要说出**后果**：假图是一块配色色块，不是「画得不像」而是根本没画。
      process.stdout.write(
        "概念图使用内置占位图：未设置 CROCHETGEN_IMAGE_MODEL，出来的只是配色色块，不是真的概念图。\n"
      );
    }
  });
}
