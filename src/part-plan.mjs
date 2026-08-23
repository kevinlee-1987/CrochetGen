// PartPlan v2：从已确认 DesignSpec 推导、之后独立演进的可编辑部件树。

export const PART_SEMANTIC_TYPES = ["head", "body", "limb", "ear", "tail", "accessory", "other"];
export const PART_CONSTRUCTIONS = ["crochet", "accessory", "manual-import"];
export const PART_SYMMETRY_LABELS = ["left-right", "radial"];

export const MAX_PLAN_PARTS = 24;

const TOP_LEVEL_FIELDS = new Set([
  "schemaVersion",
  "projectId",
  "revision",
  "designRevision",
  "conceptAssetId",
  "status",
  "parts",
  "createdAt",
  "confirmedAt"
]);
const PART_FIELDS = new Set([
  "id",
  "name",
  "semanticType",
  "quantity",
  "targetDimensionsMm",
  "mainAxis",
  "startSide",
  "paletteId",
  "construction",
  "symmetryLabel",
  "parentPartId",
  "gaugeWarning"
]);
const PART_DIMENSION_FIELDS = new Set(["x", "y", "z"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

// 语义类型只从明确的关键词推断；认不出来就是 other，绝不猜。
const SEMANTIC_HINTS = [
  { type: "head", hints: ["head", "头"] },
  { type: "body", hints: ["body", "torso", "身"] },
  { type: "ear", hints: ["ear", "耳"] },
  { type: "tail", hints: ["tail", "尾"] },
  { type: "limb", hints: ["arm", "leg", "hand", "foot", "paw", "手", "臂", "腿", "脚", "爪"] }
];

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

export function normalizePartPlan(input) {
  return trimStrings(structuredClone(input));
}

export function inferSemanticType(part) {
  if (part?.construction === "accessory") return "accessory";
  const haystack = `${part?.id ?? ""} ${part?.name ?? ""}`.toLowerCase();
  for (const { type, hints } of SEMANTIC_HINTS) {
    if (hints.some((hint) => haystack.includes(hint))) return type;
  }
  return "other";
}

export function derivePartPlan(designSpec, { revision, createdAt, conceptAssetId = null } = {}) {
  return {
    schemaVersion: "2.0.0",
    projectId: designSpec.projectId,
    revision,
    designRevision: designSpec.revision,
    conceptAssetId,
    status: "draft",
    parts: (designSpec.parts ?? []).map((part) => ({
      id: part.id,
      name: part.name,
      semanticType: inferSemanticType(part),
      quantity: part.quantity,
      targetDimensionsMm: { ...part.targetDimensionsMm },
      mainAxis: part.mainAxis,
      startSide: part.startSide,
      paletteId: part.paletteId,
      construction: part.construction,
      // 数量大于 1 表示这是一组重复件；具体是左右对称还是环形由用户改，默认取最常见的一种。
      symmetryLabel: part.quantity > 1 ? "left-right" : null,
      // 父装配关系是用户的设计决定，推导时一律留空，不猜。
      parentPartId: null,
      gaugeWarning: null
    })),
    createdAt,
    confirmedAt: null
  };
}

function detectParentCycles(parts, addError) {
  const byId = new Map(parts.map((part) => [part.id, part]));
  parts.forEach((part, index) => {
    if (!part.parentPartId) return;
    const seen = new Set([part.id]);
    let cursor = part.parentPartId;
    while (cursor) {
      if (seen.has(cursor)) {
        addError(`parts[${index}].parentPartId`, "PART_PARENT_CYCLE", "部件的父装配关系不能成环。");
        return;
      }
      seen.add(cursor);
      const next = byId.get(cursor);
      if (!next) return;
      cursor = next.parentPartId;
    }
  });
}

export function validatePartPlan(input) {
  const value = normalizePartPlan(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_PART_PLAN", "部件计划必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!TOP_LEVEL_FIELDS.has(field)) {
      addError(field, "UNKNOWN_FIELD", "部件计划包含不支持的字段。");
    }
  }

  if (value.schemaVersion !== "2.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "部件计划版本必须是 2.0.0。");
  }
  if (typeof value.projectId !== "string" || !UUID_PATTERN.test(value.projectId)) {
    addError("projectId", "INVALID_UUID", "projectId 必须是 UUID。");
  }
  for (const field of ["revision", "designRevision"]) {
    if (!Number.isInteger(value[field]) || value[field] < 1) {
      addError(field, "INVALID_REVISION", `${field} 必须是不小于 1 的整数。`);
    }
  }
  if (value.conceptAssetId !== null
    && (typeof value.conceptAssetId !== "string" || !UUID_PATTERN.test(value.conceptAssetId))) {
    addError("conceptAssetId", "INVALID_UUID", "conceptAssetId 必须为空或 UUID。");
  }
  if (!["draft", "confirmed"].includes(value.status)) {
    addError("status", "INVALID_PART_PLAN_STATUS", "部件计划状态必须是草稿或已确认。");
  }
  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_TIMESTAMP", "创建时间必须是 ISO-8601 UTC 时间戳。");
  }
  if (value.status === "confirmed") {
    if (!isIsoTimestamp(value.confirmedAt)) {
      addError("confirmedAt", "INVALID_TIMESTAMP", "已确认的部件计划必须记录确认时间。");
    }
  } else if (value.confirmedAt !== null) {
    addError("confirmedAt", "UNEXPECTED_TIMESTAMP", "草稿部件计划不能有确认时间。");
  }

  if (!Array.isArray(value.parts)) {
    addError("parts", "INVALID_PARTS", "部件必须是结构化列表。");
    return { ok: false, value, errors };
  }
  if (value.parts.length > MAX_PLAN_PARTS) {
    addError("parts", "TOO_MANY_PARTS", `部件计划最多包含 ${MAX_PLAN_PARTS} 种部件。`);
  }

  const ids = new Set();
  const names = new Set();
  value.parts.forEach((part, index) => {
    if (!isPlainObject(part)) {
      addError(`parts[${index}]`, "INVALID_PART", "部件必须是结构化对象。");
      return;
    }
    for (const field of Object.keys(part)) {
      if (!PART_FIELDS.has(field)) {
        addError(`parts[${index}].${field}`, "UNKNOWN_FIELD", "部件包含不支持的字段。");
      }
    }
    if (typeof part.id !== "string" || !SLUG_PATTERN.test(part.id)) {
      addError(`parts[${index}].id`, "INVALID_PART_ID", "部件 ID 必须以小写字母开头，只包含小写字母、数字和连字符。");
    } else if (ids.has(part.id)) {
      addError(`parts[${index}].id`, "DUPLICATE_PART_ID", "部件 ID 不能重复。");
    } else {
      ids.add(part.id);
    }
    if (typeof part.name !== "string" || part.name.length < 1 || part.name.length > 80) {
      addError(`parts[${index}].name`, "INVALID_PART_NAME", "部件名称必须为 1 至 80 个字符。");
    } else if (names.has(part.name)) {
      addError(`parts[${index}].name`, "DUPLICATE_PART_NAME", "部件名称不能重复。");
    } else {
      names.add(part.name);
    }
    if (!PART_SEMANTIC_TYPES.includes(part.semanticType)) {
      addError(`parts[${index}].semanticType`, "INVALID_SEMANTIC_TYPE", "部件语义类型不在支持范围内。");
    }
    if (!Number.isInteger(part.quantity) || part.quantity < 1 || part.quantity > 20) {
      addError(`parts[${index}].quantity`, "INVALID_PART_QUANTITY", "部件数量必须为 1 至 20 的整数。");
    }
    if (!isPlainObject(part.targetDimensionsMm)) {
      addError(`parts[${index}].targetDimensionsMm`, "INVALID_PART_DIMENSIONS", "部件尺寸必须是结构化对象。");
    } else {
      for (const field of Object.keys(part.targetDimensionsMm)) {
        if (!PART_DIMENSION_FIELDS.has(field)) {
          addError(`parts[${index}].targetDimensionsMm.${field}`, "UNKNOWN_FIELD", "部件尺寸包含不支持的字段。");
        }
      }
      for (const axis of ["x", "y", "z"]) {
        const dimension = part.targetDimensionsMm[axis];
        if (dimension !== null && (!Number.isFinite(dimension) || dimension < 10 || dimension > 2000)) {
          addError(
            `parts[${index}].targetDimensionsMm.${axis}`,
            "INVALID_PART_DIMENSION",
            "部件尺寸必须为空或 10 至 2,000 mm 的有限数值。"
          );
        }
      }
    }
    if (part.mainAxis !== null && !["x", "y", "z"].includes(part.mainAxis)) {
      addError(`parts[${index}].mainAxis`, "INVALID_MAIN_AXIS", "部件主轴必须是 X、Y 或 Z。");
    }
    if (part.startSide !== null && !["positive", "negative"].includes(part.startSide)) {
      addError(`parts[${index}].startSide`, "INVALID_START_SIDE", "起针端必须是正向端或负向端。");
    }
    if (part.paletteId !== null && (typeof part.paletteId !== "string" || !SLUG_PATTERN.test(part.paletteId))) {
      addError(`parts[${index}].paletteId`, "INVALID_PALETTE_ID", "部件主色必须为空或合法的颜色 ID。");
    }
    if (!PART_CONSTRUCTIONS.includes(part.construction)) {
      addError(
        `parts[${index}].construction`,
        "INVALID_CONSTRUCTION",
        "部件类型必须是钩织部件、非钩织辅料或手工导入模型。"
      );
    }
    if (part.symmetryLabel !== null && !PART_SYMMETRY_LABELS.includes(part.symmetryLabel)) {
      addError(`parts[${index}].symmetryLabel`, "INVALID_SYMMETRY_LABEL", "对称标签必须是左右对称或环形对称。");
    }
    if (part.gaugeWarning !== null
      && (typeof part.gaugeWarning !== "string" || part.gaugeWarning.length > 200)) {
      addError(`parts[${index}].gaugeWarning`, "INVALID_GAUGE_WARNING", "gauge 警告必须为空或不超过 200 个字符。");
    }
    if (part.parentPartId !== null
      && (typeof part.parentPartId !== "string" || !SLUG_PATTERN.test(part.parentPartId))) {
      addError(`parts[${index}].parentPartId`, "INVALID_PARENT_PART_ID", "父装配部件必须为空或合法的部件 ID。");
    }
  });

  value.parts.forEach((part, index) => {
    if (!isPlainObject(part) || part.parentPartId === null || typeof part.parentPartId !== "string") return;
    if (part.parentPartId === part.id) {
      addError(`parts[${index}].parentPartId`, "PART_PARENT_CYCLE", "部件不能把自己作为父装配部件。");
      return;
    }
    if (!ids.has(part.parentPartId)) {
      addError(`parts[${index}].parentPartId`, "UNKNOWN_PARENT_PART", "父装配部件必须是同一计划内的部件。");
    }
  });
  detectParentCycles(value.parts.filter(isPlainObject), addError);

  return { ok: errors.length === 0, value, errors };
}
