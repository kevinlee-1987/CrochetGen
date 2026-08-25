// ConceptProvider 契约，与 CreativeProvider 同构。
// Phase B 只提供确定性离线假实现，不接任何真实图片生成服务。

import { deflateSync } from "node:zlib";

import { CONCEPT_ROLES } from "./concept-asset.mjs";

const MAX_ROLES = 5;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 这些字段由服务端在落盘时决定；Provider 返回它们会被拒绝。
const SERVER_OWNED_IMAGE_FIELDS = [
  "id",
  "projectId",
  "revision",
  "status",
  "createdAt",
  "selectedAt",
  "sha256",
  "byteLength",
  "mediaType",
  "source",
  "provider"
];

export class ConceptProviderError extends Error {
  constructor(code, message, { statusCode = 502, fieldErrors = [] } = {}) {
    super(message);
    this.name = "ConceptProviderError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateConceptProviderRequest(input) {
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });
  if (!isPlainObject(input)) {
    addError("$", "INVALID_PROVIDER_REQUEST", "Provider 请求必须是 JSON 对象。");
    return { ok: false, value: input, errors };
  }
  if (!isPlainObject(input.project) || typeof input.project.id !== "string" || !UUID_PATTERN.test(input.project.id)) {
    addError("project.id", "INVALID_PROVIDER_PROJECT", "Provider 请求必须包含有效的项目 ID。");
  }
  // 概念图必须基于一份已确认的设计规格，否则它描述的是一个还会变的意图。
  if (!isPlainObject(input.design)) {
    addError("design", "INVALID_PROVIDER_DESIGN", "Provider 请求必须包含已确认的设计规格。");
  }
  if (!Array.isArray(input.roles) || input.roles.length < 1) {
    addError("roles", "INVALID_PROVIDER_ROLES", "至少需要请求一个视图角色。");
  } else if (input.roles.length > MAX_ROLES) {
    addError("roles", "TOO_MANY_PROVIDER_ROLES", `一次最多请求 ${MAX_ROLES} 个视图角色。`);
  } else {
    input.roles.forEach((role, index) => {
      if (!CONCEPT_ROLES.includes(role)) {
        addError(`roles[${index}]`, "INVALID_PROVIDER_ROLE", "视图角色不在支持范围内。");
      }
    });
    if (new Set(input.roles).size !== input.roles.length) {
      addError("roles", "DUPLICATE_PROVIDER_ROLE", "视图角色不能重复。");
    }
  }
  if (!Array.isArray(input.referenceImages)) {
    addError("referenceImages", "INVALID_REFERENCE_IMAGES", "参考图必须是哈希列表。");
  } else {
    input.referenceImages.forEach((hash, index) => {
      if (typeof hash !== "string" || !SHA256_PATTERN.test(hash)) {
        addError(`referenceImages[${index}]`, "INVALID_HASH", "参考图必须以 SHA-256 哈希引用。");
      }
    });
  }
  if (typeof input.locale !== "string" || input.locale.length < 2 || input.locale.length > 20) {
    addError("locale", "INVALID_PROVIDER_LOCALE", "语言标识必须是 2 至 20 个字符的文本。");
  }
  if (typeof input.requestId !== "string" || input.requestId.trim().length < 1 || input.requestId.length > 120) {
    addError("requestId", "INVALID_PROVIDER_REQUEST_ID", "请求 ID 必须是 1 至 120 个字符的文本。");
  }
  if (input.seed !== undefined && !Number.isInteger(input.seed)) {
    addError("seed", "INVALID_PROVIDER_SEED", "seed 必须是整数。");
  }
  if (input.signal !== undefined && (!input.signal || typeof input.signal.aborted !== "boolean"
    || typeof input.signal.addEventListener !== "function")) {
    addError("signal", "INVALID_PROVIDER_SIGNAL", "signal 必须是 AbortSignal。");
  }
  return { ok: errors.length === 0, value: input, errors };
}

export function validateConceptProviderResult(input) {
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });
  if (!isPlainObject(input)) {
    addError("$", "INVALID_PROVIDER_RESULT", "Provider 返回值必须是 JSON 对象。");
    return { ok: false, value: input, errors };
  }
  const resultFields = new Set(["provider", "model", "promptVersion", "images", "usage"]);
  for (const field of Object.keys(input)) {
    if (!resultFields.has(field)) {
      addError(field, "UNKNOWN_PROVIDER_RESULT_FIELD", "Provider 返回值包含不支持的字段。");
    }
  }
  for (const field of ["provider", "model", "promptVersion"]) {
    if (typeof input[field] !== "string" || input[field].trim().length < 1 || input[field].length > 100) {
      addError(field, "INVALID_PROVIDER_METADATA", `${field} 必须是 1 至 100 个字符的文本。`);
    }
  }
  if (!Array.isArray(input.images) || input.images.length < 1) {
    addError("images", "INVALID_PROVIDER_IMAGES", "Provider 必须至少返回一张概念图。");
  } else {
    input.images.forEach((image, index) => {
      if (!isPlainObject(image)) {
        addError(`images[${index}]`, "INVALID_PROVIDER_IMAGE", "概念图必须是 JSON 对象。");
        return;
      }
      for (const field of SERVER_OWNED_IMAGE_FIELDS) {
        if (Object.hasOwn(image, field)) {
          addError(`images[${index}].${field}`, "SERVER_OWNED_FIELD", "Provider 不能设置服务端拥有的字段。");
        }
      }
      if (!CONCEPT_ROLES.includes(image.role)) {
        addError(`images[${index}].role`, "INVALID_PROVIDER_ROLE", "视图角色不在支持范围内。");
      }
      if (!Buffer.isBuffer(image.binary) || image.binary.byteLength < 1) {
        addError(`images[${index}].binary`, "INVALID_PROVIDER_IMAGE_BINARY", "概念图必须包含非空的二进制内容。");
      }
      // null＝这家厂商不支持复现（谷歌的图像接口就没有 seed 参数）。
      // 编一个整数上去等于声称这张图能复现，而再点一次会得到完全不同的东西。
      if (image.seed !== null && !Number.isInteger(image.seed)) {
        addError(
          `images[${index}].seed`,
          "INVALID_PROVIDER_SEED",
          "seed 必须是整数（可复现），或为 null（这家厂商不支持复现）。"
        );
      }
      if (!Array.isArray(image.unclearRegions)) {
        addError(`images[${index}].unclearRegions`, "INVALID_UNCLEAR_REGIONS", "待确认区域必须是文本列表。");
      } else if (image.unclearRegions.some((region) => typeof region !== "string" || region.trim().length < 1)) {
        addError(`images[${index}].unclearRegions`, "INVALID_UNCLEAR_REGION", "待确认区域必须是非空文本。");
      }
    });
  }
  if (input.usage !== null && input.usage !== undefined && !isPlainObject(input.usage)) {
    addError("usage", "INVALID_PROVIDER_USAGE", "usage 必须为空或 JSON 对象。");
  }
  return { ok: errors.length === 0, value: input, errors };
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

// 最小 PNG 编码器：不引入任何依赖，产出仓储层能真正接受的位图。
function encodePng(width, height, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;   // bit depth
  header[9] = 2;   // colour type: truecolour
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter type none
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixels(x, y);
      const offset = rowStart + 1 + x * 3;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function hashToInt(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function parseHex(hex) {
  const value = String(hex ?? "").replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(value)) return [128, 128, 128];
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16));
}

function delay(durationMs, signal) {
  if (durationMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, durationMs);
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/**
 * 确定性离线假实现。它产出的是从设计调色板派生的占位色块，
 * **不是**对造型的真实渲染，因此每张图都会如实标注它无法展示什么。
 */
export function createFakeConceptProvider({ delayMs = 0, size = 64 } = {}) {
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new TypeError("delayMs must be a non-negative number");
  return {
    /**
     * 自报「我是假的」。
     *
     * 概念图的假实现比创意对话那个更容易骗人：它产出的是一张**真的图片文件**，
     * 看起来像功能在跑、只是画得不好。让它自己说出来，比让上层靠猜要准。
     */
    describe: () => ({ vendor: "fake", model: "fixture-v1", promptVersion: "concept-v1" }),

    async generateConcepts({ design, roles = ["primary"], seed = 0, signal } = {}) {
      await delay(delayMs, signal);
      const palette = (design?.palette ?? []).map((color) => parseHex(color.hex));
      const colors = palette.length ? palette : [[128, 128, 128]];
      const designKey = JSON.stringify([design?.name, design?.pose, design?.style, design?.palette]);

      return {
        provider: "fake",
        model: "fixture-v1",
        promptVersion: "concept-v1",
        images: roles.map((role) => {
          const imageSeed = (hashToInt(`${designKey}|${role}|${seed}`) % 2147483647) || 1;
          return {
            role,
            seed: imageSeed,
            binary: encodePng(size, size, (x, y) => {
              const band = Math.floor((x + y + (imageSeed % size)) / Math.max(1, Math.floor(size / colors.length)));
              return colors[band % colors.length];
            }),
            unclearRegions: [
              "本地研究模拟器只生成配色占位图，未表现真实造型。",
              "背面与遮挡结构未在图中体现，需要人工确认。"
            ]
          };
        }),
        usage: null
      };
    }
  };
}

export async function requestConceptImages({ provider, input, timeoutMs = 20_000 }) {
  if (!provider || typeof provider.generateConcepts !== "function") {
    throw new TypeError("provider.generateConcepts is required");
  }
  if (!isPlainObject(input)) throw new TypeError("input is required");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new TypeError("timeoutMs must be a positive number");

  const requestValidation = validateConceptProviderRequest(input);
  if (!requestValidation.ok) {
    throw new ConceptProviderError("CONCEPT_PROVIDER_INVALID_REQUEST", "概念图请求缺少必要的设计上下文。", {
      statusCode: 400,
      fieldErrors: requestValidation.errors
    });
  }

  const { signal: externalSignal, ...providerInput } = input;
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  let rejectControl;
  const control = new Promise((resolve, reject) => {
    rejectControl = reject;
  });
  const abortFromCaller = () => {
    externallyAborted = true;
    controller.abort();
    rejectControl(new DOMException("Aborted", "AbortError"));
  };
  if (externalSignal?.aborted) abortFromCaller();
  else externalSignal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectControl(new DOMException("Timed out", "TimeoutError"));
  }, timeoutMs);

  try {
    const result = await Promise.race([
      Promise.resolve().then(() => provider.generateConcepts({ ...providerInput, signal: controller.signal })),
      control
    ]);
    const validation = validateConceptProviderResult(result);
    if (!validation.ok) {
      // 只回传字段路径，不回传 Provider 的原始返回值，避免凭证或内部细节泄漏。
      throw new ConceptProviderError("CONCEPT_PROVIDER_INVALID_OUTPUT", "概念图服务返回了无效的结果。", {
        fieldErrors: validation.errors
      });
    }
    return validation.value;
  } catch (error) {
    if (error instanceof ConceptProviderError) throw error;
    if (timedOut) {
      throw new ConceptProviderError("CONCEPT_PROVIDER_TIMEOUT", "概念图服务响应超时，请稍后重试。", {
        statusCode: 504
      });
    }
    if (externallyAborted) {
      throw new ConceptProviderError("CONCEPT_PROVIDER_FAILED", "概念图请求已取消。", { statusCode: 502 });
    }
    throw new ConceptProviderError("CONCEPT_PROVIDER_FAILED", "概念图服务暂时不可用，请稍后重试。", {
      statusCode: 502
    });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", abortFromCaller);
  }
}
