// ModelAsset v2：一个上传模型标准化之后的结果。原文件和标准化产物由仓储层存储，
// 这里只描述它们：拆出了哪些部件、每个部件对应部件计划里的谁、门禁结论是什么。
//
// 两条贯穿全文的规则：
// 认不出的东西必须显式标为未映射，不猜；单位不确定时不套默认值，宁可拒绝进入图解。

// 模型从哪来。生成的模型走的是和上传**完全同一道门**（标准化 → 语义映射 → 门禁），
// 这个字段只回答「谁给的」，不改变它要过的那些检查。
export const MODEL_SOURCES = ["user-upload", "generated-shape"];
// FBX 不在列：Phase C 决定纯 JS 自研、不引 Blender，见 ADR-004。
export const MODEL_FORMATS = ["glb", "gltf", "obj", "stl"];
export const SOURCE_UNITS = ["meter", "centimeter", "millimeter", "unknown"];
// glTF 规定 +Y 向上，但导出工具常写 +Z。只接受这两种，其余一律当作不支持。
export const UP_AXES = ["y", "z"];
// V2-FR-07 的五档分类。只有 generatable 能进入图解。
export const GATE_OUTCOMES = [
  "generatable",
  "repair-and-recheck",
  "resplit",
  "regenerate",
  "unsupported"
];

// 与 PartPlan 的 MAX_PLAN_PARTS 对齐：一个模型拆出的部件不该多于计划能容纳的。
export const MAX_MODEL_PARTS = 24;
export const MAX_GATE_REASONS = 10;
export const MAX_GATE_REASON_LENGTH = 300;
export const MAX_OBJECT_NAME_LENGTH = 120;

const UNIT_SCALES = { meter: 1000, centimeter: 10, millimeter: 1, unknown: null };

const TOP_LEVEL_FIELDS = new Set([
  "schemaVersion",
  "id",
  "projectId",
  "revision",
  "partPlanRevision",
  "source",
  // 生成的模型是哪一版轮廓出来的。少了它，「这个网格凭什么长这样」就答不出来。
  "shapeRevision",
  "originalFormat",
  "originalName",
  "originalSha256",
  "byteLength",
  "normalizer",
  "manifest",
  "parts",
  "confirmedAt",
  "createdAt"
]);
const MANIFEST_FIELDS = new Set([
  "sourceUnit",
  "unitScaleToMm",
  "upAxis",
  "objects",
  "materials",
  "unmapped"
]);
const MANIFEST_OBJECT_FIELDS = new Set([
  "name",
  "meshIndex",
  "primitiveCount",
  "materialSlots",
  "triangleCount",
  "worldTransform"
]);
const MATERIAL_FIELDS = new Set(["name", "baseColorHex", "mappedPaletteId"]);
const UNMAPPED_FIELDS = new Set(["objects", "materials"]);
const PART_FIELDS = new Set([
  "objectName",
  "partId",
  "normalizedSha256",
  "triangleCount",
  "boundingBoxMm",
  "worldTransform",
  "gate"
]);
const GATE_FIELDS = new Set(["outcome", "reasons", "preflightVersion"]);
const NORMALIZER_FIELDS = new Set(["name", "version"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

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

/**
 * 源单位到毫米的换算系数。单位未知时返回 null——没有系数，而不是"默认按米算"。
 * 单位猜错会让整套目标尺寸和 gauge 一起失真，这是最不能"尽力而为"的一处。
 */
export function unitScaleToMm(sourceUnit) {
  return Object.hasOwn(UNIT_SCALES, sourceUnit) ? UNIT_SCALES[sourceUnit] : undefined;
}

export function normalizeModelAsset(input) {
  return trimStrings(structuredClone(input));
}

function isTransform(value) {
  return Array.isArray(value)
    && value.length === 16
    && value.every((entry) => typeof entry === "number" && Number.isFinite(entry));
}

function validateManifestInto(manifest, addError, prefix = "manifest") {
  if (!isPlainObject(manifest)) {
    addError(prefix, "INVALID_MANIFEST", "模型清单必须是结构化对象。");
    return;
  }
  for (const field of Object.keys(manifest)) {
    if (!MANIFEST_FIELDS.has(field)) {
      addError(`${prefix}.${field}`, "UNKNOWN_FIELD", "模型清单包含不支持的字段。");
    }
  }

  if (!SOURCE_UNITS.includes(manifest.sourceUnit)) {
    addError(`${prefix}.sourceUnit`, "INVALID_SOURCE_UNIT", "源单位必须是米、厘米、毫米或未知。");
  } else if (manifest.unitScaleToMm !== unitScaleToMm(manifest.sourceUnit)) {
    // 换算系数是从源单位算出来的，不是可以独立填写的字段。
    addError(
      `${prefix}.unitScaleToMm`,
      "UNIT_SCALE_MISMATCH",
      manifest.sourceUnit === "unknown"
        ? "源单位未知时不得填写换算系数，必须由用户显式指定单位。"
        : "换算系数必须与源单位一致。"
    );
  }
  if (!UP_AXES.includes(manifest.upAxis)) {
    addError(`${prefix}.upAxis`, "INVALID_UP_AXIS", "上方向轴只支持 y 或 z。");
  }

  if (!Array.isArray(manifest.objects) || manifest.objects.length < 1) {
    addError(`${prefix}.objects`, "INVALID_MANIFEST_OBJECTS", "模型清单至少要列出一个对象。");
  } else {
    manifest.objects.forEach((object, index) => {
      const at = `${prefix}.objects[${index}]`;
      if (!isPlainObject(object)) {
        addError(at, "INVALID_MANIFEST_OBJECT", "清单对象必须是结构化对象。");
        return;
      }
      for (const field of Object.keys(object)) {
        if (!MANIFEST_OBJECT_FIELDS.has(field)) {
          addError(`${at}.${field}`, "UNKNOWN_FIELD", "清单对象包含不支持的字段。");
        }
      }
      if (typeof object.name !== "string" || object.name.length < 1
        || object.name.length > MAX_OBJECT_NAME_LENGTH) {
        addError(`${at}.name`, "INVALID_OBJECT_NAME", `对象名必须是 1 至 ${MAX_OBJECT_NAME_LENGTH} 个字符。`);
      }
      for (const field of ["meshIndex", "primitiveCount", "triangleCount"]) {
        const minimum = field === "meshIndex" ? 0 : 1;
        if (!Number.isInteger(object[field]) || object[field] < minimum) {
          addError(`${at}.${field}`, "INVALID_OBJECT_COUNT", `${field} 必须是不小于 ${minimum} 的整数。`);
        }
      }
      if (!Array.isArray(object.materialSlots)
        || object.materialSlots.some((slot) => typeof slot !== "string" || slot.length < 1)) {
        addError(`${at}.materialSlots`, "INVALID_MATERIAL_SLOTS", "材质槽必须是文本列表，可以为空但必须存在。");
      }
      if (!isTransform(object.worldTransform)) {
        addError(`${at}.worldTransform`, "INVALID_TRANSFORM", "世界变换矩阵必须是 16 个有限数。");
      }
    });
  }

  if (!Array.isArray(manifest.materials)) {
    addError(`${prefix}.materials`, "INVALID_MATERIALS", "材质清单必须是列表，可以为空但必须存在。");
  } else {
    manifest.materials.forEach((material, index) => {
      const at = `${prefix}.materials[${index}]`;
      if (!isPlainObject(material)) {
        addError(at, "INVALID_MATERIAL", "材质必须是结构化对象。");
        return;
      }
      for (const field of Object.keys(material)) {
        if (!MATERIAL_FIELDS.has(field)) {
          addError(`${at}.${field}`, "UNKNOWN_FIELD", "材质包含不支持的字段。");
        }
      }
      if (typeof material.name !== "string" || material.name.length < 1) {
        addError(`${at}.name`, "INVALID_MATERIAL_NAME", "材质名必须是非空文本。");
      }
      // 取不到颜色就是 null；不能拿一个默认色顶上。
      if (material.baseColorHex !== null
        && (typeof material.baseColorHex !== "string" || !HEX_COLOR_PATTERN.test(material.baseColorHex))) {
        addError(`${at}.baseColorHex`, "INVALID_COLOR", "材质颜色必须是 #rrggbb 或 null。");
      }
      if (material.mappedPaletteId !== null
        && (typeof material.mappedPaletteId !== "string" || !SLUG_PATTERN.test(material.mappedPaletteId))) {
        addError(`${at}.mappedPaletteId`, "INVALID_PALETTE_ID", "映射到的调色板条目必须是合法 id 或 null。");
      }
    });
  }

  // 认不出的对象和材质必须显式列出。允许为空，但字段本身不能缺——
  // 缺了就等于系统在宣称"全部识别成功"，而它并不知道。
  if (!isPlainObject(manifest.unmapped)) {
    addError(`${prefix}.unmapped`, "MISSING_UNMAPPED", "必须显式列出未能映射的对象与材质，可以为空但必须存在。");
  } else {
    for (const field of Object.keys(manifest.unmapped)) {
      if (!UNMAPPED_FIELDS.has(field)) {
        addError(`${prefix}.unmapped.${field}`, "UNKNOWN_FIELD", "未映射清单包含不支持的字段。");
      }
    }
    for (const field of ["objects", "materials"]) {
      const entry = manifest.unmapped[field];
      if (!Array.isArray(entry) || entry.some((item) => typeof item !== "string" || item.length < 1)) {
        addError(`${prefix}.unmapped.${field}`, "MISSING_UNMAPPED", `未映射的 ${field} 必须是文本列表。`);
      }
    }
  }
}

export function validateModelManifest(input) {
  const value = trimStrings(structuredClone(input));
  const errors = [];
  validateManifestInto(value, (path, code, message) => errors.push({ path, code, message }), "$");
  return { ok: errors.length === 0, value, errors };
}

function validateGateInto(gate, addError, at) {
  if (!isPlainObject(gate)) {
    addError(at, "INVALID_GATE", "门禁结论必须是结构化对象。");
    return;
  }
  for (const field of Object.keys(gate)) {
    if (!GATE_FIELDS.has(field)) {
      addError(`${at}.${field}`, "UNKNOWN_FIELD", "门禁结论包含不支持的字段。");
    }
  }
  if (!GATE_OUTCOMES.includes(gate.outcome)) {
    addError(`${at}.outcome`, "INVALID_GATE_OUTCOME", "门禁结论不在五档分类之内。");
  }
  if (typeof gate.preflightVersion !== "string" || gate.preflightVersion.length < 1) {
    addError(`${at}.preflightVersion`, "INVALID_GATE_VERSION", "必须记录门禁版本，否则结论无法复现。");
  }

  if (!Array.isArray(gate.reasons)) {
    addError(`${at}.reasons`, "INVALID_GATE_REASONS", "门禁原因必须是文本列表。");
    return;
  }
  if (gate.reasons.length > MAX_GATE_REASONS) {
    addError(`${at}.reasons`, "TOO_MANY_GATE_REASONS", `门禁原因最多 ${MAX_GATE_REASONS} 条。`);
  }
  gate.reasons.forEach((reason, index) => {
    if (typeof reason !== "string" || reason.length < 1 || reason.length > MAX_GATE_REASON_LENGTH) {
      addError(
        `${at}.reasons[${index}]`,
        "INVALID_GATE_REASON",
        `每条门禁原因必须是 1 至 ${MAX_GATE_REASON_LENGTH} 个字符。`
      );
    }
  });
  // 不通过必须说清楚为什么。只说"不支持"等于把问题丢回给用户自己猜。
  if (gate.outcome !== "generatable" && gate.reasons.length === 0) {
    addError(`${at}.reasons`, "MISSING_GATE_REASON", "门禁没通过时必须给出具体原因。");
  }
  if (gate.outcome === "generatable" && gate.reasons.length > 0) {
    addError(`${at}.reasons`, "UNEXPECTED_GATE_REASON", "已通过门禁的部件不该带着失败原因。");
  }
}

export function validateModelAsset(input) {
  const value = normalizeModelAsset(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_MODEL_ASSET", "模型资产必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!TOP_LEVEL_FIELDS.has(field)) {
      addError(field, "UNKNOWN_FIELD", "模型资产包含不支持的字段。");
    }
  }

  if (value.schemaVersion !== "2.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "模型资产版本必须是 2.0.0。");
  }
  for (const field of ["id", "projectId"]) {
    if (typeof value[field] !== "string" || !UUID_PATTERN.test(value[field])) {
      addError(field, "INVALID_UUID", `${field} 必须是 UUID。`);
    }
  }
  for (const field of ["revision", "partPlanRevision"]) {
    if (!Number.isInteger(value[field]) || value[field] < 1) {
      addError(field, "INVALID_REVISION", `${field} 必须是不小于 1 的整数。`);
    }
  }
  // 两种 null 要分得开，和辅料长度那条同一个道理：
  // 上传的模型**没有**轮廓修订可言，生成的模型**必须**指得出是哪一版。
  if (value.source === "generated-shape") {
    if (!Number.isInteger(value.shapeRevision) || value.shapeRevision < 1) {
      addError(
        "shapeRevision",
        "MISSING_SHAPE_REVISION",
        "生成的模型必须指明它是哪一版轮廓出来的。"
      );
    }
  } else if (Object.hasOwn(value, "shapeRevision") && value.shapeRevision !== null) {
    addError(
      "shapeRevision",
      "SHAPE_REVISION_WITHOUT_SOURCE",
      "上传的模型没有轮廓修订可言，不该带这个字段。"
    );
  }

  if (!MODEL_SOURCES.includes(value.source)) {
    addError("source", "INVALID_MODEL_SOURCE", "本阶段模型来源只有用户上传。");
  }
  if (!MODEL_FORMATS.includes(value.originalFormat)) {
    addError("originalFormat", "INVALID_MODEL_FORMAT", `原始格式必须是 ${MODEL_FORMATS.join("、")} 之一。`);
  }
  if (typeof value.originalName !== "string" || value.originalName.length < 1
    || value.originalName.length > 200) {
    addError("originalName", "INVALID_ORIGINAL_NAME", "原始文件名必须是 1 至 200 个字符。");
  }
  if (typeof value.originalSha256 !== "string" || !SHA256_PATTERN.test(value.originalSha256)) {
    addError("originalSha256", "INVALID_HASH", "原文件哈希必须是 64 位十六进制 SHA-256。");
  }
  if (!Number.isInteger(value.byteLength) || value.byteLength < 1) {
    addError("byteLength", "INVALID_BYTE_LENGTH", "原文件字节数必须是正整数。");
  }

  // 标准化器名称与版本决定了产物能不能复现，缺一不可。
  if (!isPlainObject(value.normalizer)) {
    addError("normalizer", "INVALID_NORMALIZER", "必须记录标准化器名称与版本。");
  } else {
    for (const field of Object.keys(value.normalizer)) {
      if (!NORMALIZER_FIELDS.has(field)) {
        addError(`normalizer.${field}`, "UNKNOWN_FIELD", "标准化器信息包含不支持的字段。");
      }
    }
    for (const field of ["name", "version"]) {
      const entry = value.normalizer[field];
      if (typeof entry !== "string" || entry.length < 1 || entry.length > 60) {
        addError("normalizer", "INVALID_NORMALIZER", `标准化器 ${field} 必须是 1 至 60 个字符。`);
      }
    }
  }

  validateManifestInto(value.manifest, addError);

  const manifestNames = new Set(
    Array.isArray(value.manifest?.objects)
      ? value.manifest.objects.map((object) => object?.name).filter((name) => typeof name === "string")
      : []
  );

  if (!Array.isArray(value.parts)) {
    addError("parts", "INVALID_MODEL_PARTS", "部件清单必须是列表。");
  } else if (value.parts.length < 1) {
    // 一个部件都没拆出来是失败，不是"结果为空"。
    addError("parts", "EMPTY_MODEL", "标准化必须至少产出一个部件。");
  } else {
    if (value.parts.length > MAX_MODEL_PARTS) {
      addError("parts", "TOO_MANY_MODEL_PARTS", `一个模型最多拆出 ${MAX_MODEL_PARTS} 个部件。`);
    }
    const seen = new Set();
    value.parts.forEach((part, index) => {
      const at = `parts[${index}]`;
      if (!isPlainObject(part)) {
        addError(at, "INVALID_MODEL_PART", "部件必须是结构化对象。");
        return;
      }
      for (const field of Object.keys(part)) {
        if (!PART_FIELDS.has(field)) {
          addError(`${at}.${field}`, "UNKNOWN_FIELD", "部件包含不支持的字段。");
        }
      }

      if (typeof part.objectName !== "string" || part.objectName.length < 1
        || part.objectName.length > MAX_OBJECT_NAME_LENGTH) {
        addError(`${at}.objectName`, "INVALID_OBJECT_NAME", "部件必须记录它来自哪个源对象。");
      } else {
        if (seen.has(part.objectName)) {
          addError(`${at}.objectName`, "DUPLICATE_OBJECT_NAME", "同名对象不能出现两次。");
        }
        seen.add(part.objectName);
        if (manifestNames.size > 0 && !manifestNames.has(part.objectName)) {
          addError(`${at}.objectName`, "PART_NOT_IN_MANIFEST", "部件的源对象必须出现在模型清单里。");
        }
      }

      // 映射不出部件计划里的哪个部件时就是 null。绝不猜一个填上去。
      if (part.partId !== null && (typeof part.partId !== "string" || !SLUG_PATTERN.test(part.partId))) {
        addError(`${at}.partId`, "INVALID_PART_ID", "部件 id 必须是合法 id，映射不出时必须是 null。");
      }
      if (typeof part.normalizedSha256 !== "string" || !SHA256_PATTERN.test(part.normalizedSha256)) {
        addError(`${at}.normalizedSha256`, "INVALID_HASH", "标准化产物哈希必须是 64 位十六进制 SHA-256。");
      }
      if (!Number.isInteger(part.triangleCount) || part.triangleCount < 1) {
        addError(`${at}.triangleCount`, "INVALID_TRIANGLE_COUNT", "三角面数必须是正整数。");
      }
      if (!isPlainObject(part.boundingBoxMm)
        || ["x", "y", "z"].some((axis) => typeof part.boundingBoxMm[axis] !== "number"
          || !Number.isFinite(part.boundingBoxMm[axis])
          || part.boundingBoxMm[axis] <= 0)
        || Object.keys(part.boundingBoxMm).some((axis) => !["x", "y", "z"].includes(axis))) {
        addError(`${at}.boundingBoxMm`, "INVALID_BOUNDING_BOX", "包围盒必须是三个正数毫米值。");
      }
      if (!isTransform(part.worldTransform)) {
        addError(`${at}.worldTransform`, "INVALID_TRANSFORM", "世界变换矩阵必须是 16 个有限数。");
      }
      validateGateInto(part.gate, addError, `${at}.gate`);
    });
  }

  if (value.confirmedAt !== null && !isIsoTimestamp(value.confirmedAt)) {
    addError("confirmedAt", "INVALID_TIMESTAMP", "确认时间必须是 ISO-8601 UTC 时间戳或 null。");
  }
  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_TIMESTAMP", "创建时间必须是 ISO-8601 UTC 时间戳。");
  }

  return { ok: errors.length === 0, value, errors };
}

/**
 * 某个部件能不能进入图解。三个条件缺一不可：
 * 源单位已确定（否则尺寸全错）、资产已人工确认、该部件门禁通过。
 * 任何一条不满足都不得产出状态为「可试钩」的图解。
 */
export function isReadyForPattern(asset, objectName) {
  if (!isPlainObject(asset)) return false;
  if (asset.manifest?.sourceUnit === "unknown") return false;
  if (!isIsoTimestamp(asset.confirmedAt)) return false;
  const part = (asset.parts ?? []).find((entry) => entry?.objectName === objectName);
  return part?.gate?.outcome === "generatable";
}
