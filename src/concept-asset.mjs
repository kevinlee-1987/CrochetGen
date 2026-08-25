// ConceptAsset v2：概念图或多视图的元数据。二进制本体由仓储层存储，这里只描述它。

export const CONCEPT_ROLES = ["primary", "front", "side", "back", "other"];
export const CONCEPT_SOURCES = ["user-upload", "provider"];
export const CONCEPT_STATUSES = ["candidate", "selected", "rejected"];
// SVG 可以携带脚本，GIF 会带来动画帧与解码歧义，两者都不作为概念图接受。
export const CONCEPT_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp"];

export const MAX_UNCLEAR_REGIONS = 10;
export const MAX_UNCLEAR_REGION_LENGTH = 200;
export const MAX_REFERENCE_HASHES = 8;

const TOP_LEVEL_FIELDS = new Set([
  "schemaVersion",
  "id",
  "projectId",
  "revision",
  "designRevision",
  "role",
  "source",
  "status",
  "mediaType",
  "byteLength",
  "sha256",
  "unclearRegions",
  "provider",
  "referenceHashes",
  "createdAt",
  "selectedAt"
]);
const PROVIDER_FIELDS = new Set(["name", "model", "promptVersion", "seed"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function trimStrings(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(trimStrings);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trimStrings(item)]));
  }
  return value;
}

export function normalizeConceptAsset(input) {
  return trimStrings(structuredClone(input));
}

export function validateConceptAsset(input) {
  const value = normalizeConceptAsset(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_CONCEPT_ASSET", "概念图资产必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!TOP_LEVEL_FIELDS.has(field)) {
      addError(field, "UNKNOWN_FIELD", "概念图资产包含不支持的字段。");
    }
  }

  if (value.schemaVersion !== "2.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "概念图资产版本必须是 2.0.0。");
  }
  for (const field of ["id", "projectId"]) {
    if (typeof value[field] !== "string" || !UUID_PATTERN.test(value[field])) {
      addError(field, "INVALID_UUID", `${field} 必须是 UUID。`);
    }
  }
  for (const field of ["revision", "designRevision"]) {
    if (!Number.isInteger(value[field]) || value[field] < 1) {
      addError(field, "INVALID_REVISION", `${field} 必须是不小于 1 的整数。`);
    }
  }
  if (!CONCEPT_ROLES.includes(value.role)) {
    addError("role", "INVALID_CONCEPT_ROLE", "视图角色必须是主参考图、正面、侧面、背面或其他。");
  }
  if (!CONCEPT_SOURCES.includes(value.source)) {
    addError("source", "INVALID_CONCEPT_SOURCE", "概念图来源必须是用户上传或提供商生成。");
  }
  if (!CONCEPT_STATUSES.includes(value.status)) {
    addError("status", "INVALID_CONCEPT_STATUS", "概念图状态必须是候选、已选择或已拒绝。");
  }
  if (!CONCEPT_MEDIA_TYPES.includes(value.mediaType)) {
    addError("mediaType", "INVALID_MEDIA_TYPE", "概念图必须是 PNG、JPEG 或 WebP。");
  }
  if (!Number.isInteger(value.byteLength) || value.byteLength < 1) {
    addError("byteLength", "INVALID_BYTE_LENGTH", "概念图字节数必须是正整数。");
  }
  if (typeof value.sha256 !== "string" || !SHA256_PATTERN.test(value.sha256)) {
    addError("sha256", "INVALID_HASH", "概念图哈希必须是 64 位十六进制 SHA-256。");
  }

  // 概念图里看不清的结构必须显式列出，系统不得假装确定。
  if (!Array.isArray(value.unclearRegions)) {
    addError("unclearRegions", "INVALID_UNCLEAR_REGIONS", "待确认区域必须是文本列表，可以为空但必须存在。");
  } else {
    if (value.unclearRegions.length > MAX_UNCLEAR_REGIONS) {
      addError("unclearRegions", "TOO_MANY_UNCLEAR_REGIONS", `待确认区域最多 ${MAX_UNCLEAR_REGIONS} 条。`);
    }
    value.unclearRegions.forEach((region, index) => {
      if (typeof region !== "string" || region.length < 1 || region.length > MAX_UNCLEAR_REGION_LENGTH) {
        addError(
          `unclearRegions[${index}]`,
          "INVALID_UNCLEAR_REGION",
          `每条待确认区域必须是 1 至 ${MAX_UNCLEAR_REGION_LENGTH} 个字符。`
        );
      }
    });
  }

  if (value.source === "user-upload") {
    if (value.provider !== null) {
      addError("provider", "UNEXPECTED_PROVIDER", "用户上传的概念图不能声称由提供商生成。");
    }
  } else if (value.source === "provider") {
    if (!isPlainObject(value.provider)) {
      addError("provider", "MISSING_PROVIDER", "提供商生成的概念图必须记录提供商信息。");
    } else {
      for (const field of Object.keys(value.provider)) {
        if (!PROVIDER_FIELDS.has(field)) {
          addError(`provider.${field}`, "UNKNOWN_FIELD", "提供商信息包含不支持的字段。");
        }
      }
      for (const field of ["name", "model", "promptVersion"]) {
        const entry = value.provider[field];
        if (typeof entry !== "string" || entry.length < 1 || entry.length > 120) {
          addError(`provider.${field}`, "INVALID_PROVIDER_FIELD", `提供商 ${field} 必须是 1 至 120 个字符。`);
        }
      }
      // seed 允许为 null，含义是**这家厂商不支持复现**，不是「忘了记」。
      //
      // 谷歌的图像接口没有 seed 参数（2026-08 核实），而这条契约当初是照着
      // 「厂商都给 seed」写的。硬记一个整数上去，等于对着用户声称这张图能复现，
      // 而实际上再点一次会得到完全不同的东西——那比不记更糟。
      // 整数＝这个种子能复现这一张；null＝这条链路上复现这件事**不适用**。
      if (value.provider.seed !== null && !Number.isInteger(value.provider.seed)) {
        addError(
          "provider.seed",
          "INVALID_PROVIDER_SEED",
          "随机种子必须是整数（便于复现同一张概念图），或为 null 表示这家厂商不支持复现。"
        );
      }
    }
  }

  if (!Array.isArray(value.referenceHashes)) {
    addError("referenceHashes", "INVALID_REFERENCE_HASHES", "参考图哈希必须是列表。");
  } else {
    if (value.referenceHashes.length > MAX_REFERENCE_HASHES) {
      addError("referenceHashes", "TOO_MANY_REFERENCE_HASHES", `参考图最多 ${MAX_REFERENCE_HASHES} 张。`);
    }
    value.referenceHashes.forEach((hash, index) => {
      if (typeof hash !== "string" || !SHA256_PATTERN.test(hash)) {
        addError(`referenceHashes[${index}]`, "INVALID_HASH", "参考图哈希必须是 64 位十六进制 SHA-256。");
      }
    });
  }

  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_TIMESTAMP", "创建时间必须是 ISO-8601 UTC 时间戳。");
  }
  if (value.status === "selected") {
    if (!isIsoTimestamp(value.selectedAt)) {
      addError("selectedAt", "INVALID_TIMESTAMP", "已选择的概念图必须记录选择时间。");
    }
  } else if (value.selectedAt !== null) {
    addError("selectedAt", "UNEXPECTED_TIMESTAMP", "未被选择的概念图不能有选择时间。");
  }

  return { ok: errors.length === 0, value, errors };
}
