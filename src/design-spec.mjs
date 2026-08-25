function trimStrings(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(trimStrings);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trimStrings(item)]));
  }
  return value;
}

const TOP_LEVEL_FIELDS = new Set([
  "schemaVersion",
  "projectId",
  "revision",
  "name",
  "promptSummary",
  "targetDimensionsMm",
  "style",
  "pose",
  "difficulty",
  "palette",
  "parts",
  "accessories",
  "fieldSources",
  "status",
  "createdAt",
  "confirmedAt"
]);
const COLOR_FIELDS = new Set(["id", "label", "hex"]);
const PART_FIELDS = new Set([
  "id",
  "name",
  "quantity",
  "targetDimensionsMm",
  "mainAxis",
  "startSide",
  "paletteId",
  "construction"
]);
// purchasedBy / lengthMm 是后加的可选字段：老的设计修订没有它们，
// 强制必填会让一份早就确认过的规格突然变成非法的。没声明就是「没说」，
// 下游据此提示人工确认，而不是替用户猜一个。
const ACCESSORY_FIELDS = new Set([
  "id",
  "name",
  "quantity",
  "specification",
  "purchasedBy",
  "lengthMm"
]);
export const ACCESSORY_PURCHASE_UNITS = Object.freeze(["piece", "length"]);
const DIMENSION_FIELDS = new Set(["height", "width", "depth"]);
const PART_DIMENSION_FIELDS = new Set(["x", "y", "z"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

export function normalizeDesignSpec(input) {
  return trimStrings(structuredClone(input));
}

export function validateDesignSpec(input, { level = "draft" } = {}) {
  if (!["draft", "confirmation"].includes(level)) {
    throw new TypeError("level must be draft or confirmation");
  }
  const value = normalizeDesignSpec(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    addError("$", "INVALID_DESIGN_SPEC", "设计规格必须是结构化对象。");
    return { ok: false, value, errors };
  }
  const rejectUnknownFields = (object, allowed, basePath = "") => {
    if (!isPlainObject(object)) return;
    for (const key of Object.keys(object)) {
      if (!allowed.has(key)) {
        addError(basePath ? `${basePath}.${key}` : key, "UNKNOWN_FIELD", "设计规格包含不支持的字段。");
      }
    }
  };

  rejectUnknownFields(value, TOP_LEVEL_FIELDS);

  if (value.schemaVersion !== "2.0.0") {
    addError("schemaVersion", "UNSUPPORTED_SCHEMA_VERSION", "设计规格版本必须为 2.0.0。");
  }
  if (typeof value.projectId !== "string" || !uuidPattern.test(value.projectId)) {
    addError("projectId", "INVALID_PROJECT_ID", "项目 ID 必须是有效 UUID。");
  }
  if (!Number.isInteger(value.revision) || value.revision < 1) {
    addError("revision", "INVALID_REVISION", "修订号必须是从 1 开始的整数。");
  }
  if (typeof value.name !== "string" || value.name.length < 1 || value.name.length > 100) {
    addError("name", "INVALID_NAME", "项目名称必须为 1 至 100 个字符。");
  }
  if (typeof value.promptSummary !== "string" || value.promptSummary.length > 2000) {
    addError("promptSummary", "INVALID_PROMPT_SUMMARY", "创意摘要必须是不超过 2,000 个字符的文本。");
  }
  if (!isPlainObject(value.targetDimensionsMm)) {
    addError("targetDimensionsMm", "INVALID_DIMENSIONS", "目标尺寸必须是结构化对象。");
  } else {
    rejectUnknownFields(value.targetDimensionsMm, DIMENSION_FIELDS, "targetDimensionsMm");
    for (const axis of ["height", "width", "depth"]) {
      const dimension = value.targetDimensionsMm[axis];
      if (dimension !== null && (!Number.isFinite(dimension) || dimension < 10 || dimension > 2000)) {
        addError(
          `targetDimensionsMm.${axis}`,
          "INVALID_DIMENSION",
          "尺寸必须为空或 10 至 2,000 mm 的有限数值。"
        );
      }
    }
  }
  if (!Array.isArray(value.style)) {
    addError("style", "INVALID_STYLE", "风格必须是文本列表。");
  } else {
    if (value.style.length > 12) {
      addError("style", "TOO_MANY_STYLE_TAGS", "风格标签最多 12 项。");
    }
    value.style.forEach((style, index) => {
      if (typeof style !== "string" || style.length < 1 || style.length > 40) {
        addError(`style[${index}]`, "INVALID_STYLE_TAG", "每个风格标签必须为 1 至 40 个字符。");
      }
    });
  }
  if (typeof value.pose !== "string" || value.pose.length > 80) {
    addError("pose", "INVALID_POSE", "姿态必须是不超过 80 个字符的文本。");
  }
  if (!["unspecified", "beginner", "intermediate", "advanced"].includes(value.difficulty)) {
    addError("difficulty", "INVALID_DIFFICULTY", "难度必须是未指定、入门、中级或高级。");
  }
  const paletteIds = new Set();
  if (!Array.isArray(value.palette)) {
    addError("palette", "INVALID_PALETTE", "项目调色板必须是颜色列表。");
  } else {
    if (value.palette.length > 24) {
      addError("palette", "TOO_MANY_COLORS", "项目调色板最多包含 24 种颜色。");
    }
    value.palette.forEach((color, index) => {
      if (!color || typeof color !== "object" || Array.isArray(color)) {
        addError(`palette[${index}]`, "INVALID_COLOR", "颜色必须是结构化对象。");
        return;
      }
      rejectUnknownFields(color, COLOR_FIELDS, `palette[${index}]`);
      if (typeof color.id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(color.id)) {
        addError(`palette[${index}].id`, "INVALID_COLOR_ID", "颜色 ID 必须以小写字母开头，只包含小写字母、数字和连字符。");
      } else if (paletteIds.has(color.id)) {
        addError(`palette[${index}].id`, "DUPLICATE_COLOR_ID", "颜色 ID 不能重复。");
      } else {
        paletteIds.add(color.id);
      }
      if (typeof color.label !== "string" || color.label.length < 1 || color.label.length > 40) {
        addError(`palette[${index}].label`, "INVALID_COLOR_LABEL", "颜色名称必须为 1 至 40 个字符。");
      }
      if (typeof color.hex !== "string" || !/^#[0-9a-f]{6}$/i.test(color.hex)) {
        addError(`palette[${index}].hex`, "INVALID_COLOR_HEX", "颜色值必须使用 #RRGGBB 格式。");
      }
    });
  }
  if (!Array.isArray(value.parts)) {
    addError("parts", "INVALID_PARTS", "部件必须是结构化列表。");
  } else {
    if (value.parts.length > 24) {
      addError("parts", "TOO_MANY_PARTS", "项目最多包含 24 种部件。");
    }
    const partIds = new Set();
    const partNames = new Set();
    value.parts.forEach((part, index) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) {
        addError(`parts[${index}]`, "INVALID_PART", "部件必须是结构化对象。");
        return;
      }
      rejectUnknownFields(part, PART_FIELDS, `parts[${index}]`);
      if (typeof part.id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(part.id)) {
        addError(`parts[${index}].id`, "INVALID_PART_ID", "部件 ID 必须以小写字母开头，只包含小写字母、数字和连字符。");
      } else if (partIds.has(part.id)) {
        addError(`parts[${index}].id`, "DUPLICATE_PART_ID", "部件 ID 不能重复。");
      } else {
        partIds.add(part.id);
      }
      if (typeof part.name !== "string" || part.name.length < 1 || part.name.length > 80) {
        addError(`parts[${index}].name`, "INVALID_PART_NAME", "部件名称必须为 1 至 80 个字符。");
      } else if (partNames.has(part.name)) {
        addError(`parts[${index}].name`, "DUPLICATE_PART_NAME", "部件名称不能重复。");
      } else {
        partNames.add(part.name);
      }
      if (!Number.isInteger(part.quantity) || part.quantity < 1 || part.quantity > 20) {
        addError(`parts[${index}].quantity`, "INVALID_PART_QUANTITY", "部件数量必须为 1 至 20 的整数。");
      }
      if (!isPlainObject(part.targetDimensionsMm)) {
        addError(`parts[${index}].targetDimensionsMm`, "INVALID_PART_DIMENSIONS", "部件尺寸必须是结构化对象。");
      } else {
        rejectUnknownFields(part.targetDimensionsMm, PART_DIMENSION_FIELDS, `parts[${index}].targetDimensionsMm`);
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
      if (part.paletteId !== null && (typeof part.paletteId !== "string" || !paletteIds.has(part.paletteId))) {
        addError(`parts[${index}].paletteId`, "UNKNOWN_PALETTE_ID", "部件引用的项目颜色不存在。");
      }
      if (!["crochet", "accessory"].includes(part.construction)) {
        addError(`parts[${index}].construction`, "INVALID_CONSTRUCTION", "部件类型必须是钩织部件或非钩织辅料。");
      }
    });
  }
  if (!Array.isArray(value.accessories)) {
    addError("accessories", "INVALID_ACCESSORIES", "辅料必须是结构化列表。");
  } else {
    if (value.accessories.length > 50) {
      addError("accessories", "TOO_MANY_ACCESSORIES", "项目最多包含 50 种辅料。");
    }
    const accessoryIds = new Set();
    const accessoryNames = new Set();
    value.accessories.forEach((accessory, index) => {
      if (!isPlainObject(accessory)) {
        addError(`accessories[${index}]`, "INVALID_ACCESSORY", "辅料必须是结构化对象。");
        return;
      }
      rejectUnknownFields(accessory, ACCESSORY_FIELDS, `accessories[${index}]`);
      if (typeof accessory.id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(accessory.id)) {
        addError(`accessories[${index}].id`, "INVALID_ACCESSORY_ID", "辅料 ID 必须以小写字母开头，只包含小写字母、数字和连字符。");
      } else if (accessoryIds.has(accessory.id)) {
        addError(`accessories[${index}].id`, "DUPLICATE_ACCESSORY_ID", "辅料 ID 不能重复。");
      } else {
        accessoryIds.add(accessory.id);
      }
      if (typeof accessory.name !== "string" || accessory.name.length < 1 || accessory.name.length > 80) {
        addError(`accessories[${index}].name`, "INVALID_ACCESSORY_NAME", "辅料名称必须为 1 至 80 个字符。");
      } else if (accessoryNames.has(accessory.name)) {
        addError(`accessories[${index}].name`, "DUPLICATE_ACCESSORY_NAME", "辅料名称不能重复。");
      } else {
        accessoryNames.add(accessory.name);
      }
      if (!Number.isInteger(accessory.quantity) || accessory.quantity < 1 || accessory.quantity > 100) {
        addError(`accessories[${index}].quantity`, "INVALID_ACCESSORY_QUANTITY", "辅料数量必须为 1 至 100 的整数。");
      }
      if (accessory.purchasedBy !== undefined && accessory.purchasedBy !== null
        && !ACCESSORY_PURCHASE_UNITS.includes(accessory.purchasedBy)) {
        addError(
          `accessories[${index}].purchasedBy`,
          "INVALID_ACCESSORY_PURCHASE_UNIT",
          "购买方式必须是 piece（按个数）或 length（按长度），或者留空表示还没确认。"
        );
      }
      // 每件用多长。按长度买的辅料没有它就算不出用量——但这里只校验合法性，
      // 「缺了怎么办」是 BOM 那一层的事（它会把那一条标成缺依据，而不是猜一个）。
      if (accessory.lengthMm !== undefined && accessory.lengthMm !== null
        && (!Number.isFinite(accessory.lengthMm) || accessory.lengthMm <= 0
          || accessory.lengthMm > 100_000)) {
        addError(
          `accessories[${index}].lengthMm`,
          "INVALID_ACCESSORY_LENGTH",
          "每件长度必须是 0 至 100000 毫米之间的正数，或者留空表示还没量。"
        );
      }
      if (typeof accessory.specification !== "string" || accessory.specification.length > 200) {
        addError(`accessories[${index}].specification`, "INVALID_ACCESSORY_SPECIFICATION", "辅料规格必须是不超过 200 个字符的文本。");
      }
    });
  }
  if (!isPlainObject(value.fieldSources)) {
    addError("fieldSources", "INVALID_FIELD_SOURCES", "字段来源必须是结构化对象。");
  } else {
    for (const [field, source] of Object.entries(value.fieldSources)) {
      if (!["user-entered", "ai-suggested", "user-confirmed"].includes(source)) {
        addError(
          `fieldSources.${field}`,
          "INVALID_FIELD_SOURCE",
          "字段来源必须是用户输入、AI 建议或用户确认。"
        );
      }
    }
  }
  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_CREATED_AT", "设计修订必须记录有效的 UTC 创建时间。");
  }
  if (level === "confirmation") {
    if (typeof value.promptSummary !== "string" || value.promptSummary.length < 1 || value.promptSummary.length > 2000) {
      addError("promptSummary", "INCOMPLETE_PROMPT_SUMMARY", "确认前必须填写 1 至 2,000 个字符的创意摘要。");
    }
    for (const axis of ["height", "width", "depth"]) {
      if (value.targetDimensionsMm?.[axis] === null || value.targetDimensionsMm?.[axis] === undefined) {
        addError(`targetDimensionsMm.${axis}`, "INCOMPLETE_DIMENSION", "确认前必须填写完整的长、宽、高尺寸。");
      }
    }
    if (!Array.isArray(value.style) || value.style.length < 1) {
      addError("style", "INCOMPLETE_STYLE", "确认前至少需要一个风格标签。");
    }
    if (typeof value.pose !== "string" || value.pose.length < 1) {
      addError("pose", "INCOMPLETE_POSE", "确认前必须说明玩偶姿态。");
    }
    if (!Array.isArray(value.palette) || value.palette.length < 1) {
      addError("palette", "INCOMPLETE_PALETTE", "确认前至少需要一种项目颜色。");
    }
    if (!Array.isArray(value.parts) || value.parts.length < 1) {
      addError("parts", "INCOMPLETE_PARTS", "确认前至少需要一个部件。");
    }
    if (Array.isArray(value.parts)) {
      value.parts.forEach((part, index) => {
        if (!part || part.construction !== "crochet") return;
        for (const axis of ["x", "y", "z"]) {
          if (part.targetDimensionsMm?.[axis] === null || part.targetDimensionsMm?.[axis] === undefined) {
            addError(
              `parts[${index}].targetDimensionsMm.${axis}`,
              "INCOMPLETE_PART_DIMENSION",
              "确认前必须填写钩织部件的完整长、宽、高尺寸。"
            );
          }
        }
        if (part.mainAxis === null || part.mainAxis === undefined) {
          addError(`parts[${index}].mainAxis`, "INCOMPLETE_MAIN_AXIS", "确认前必须选择钩织部件的主轴。");
        }
        if (part.startSide === null || part.startSide === undefined) {
          addError(`parts[${index}].startSide`, "INCOMPLETE_START_SIDE", "确认前必须选择钩织部件的起针端。");
        }
        if (part.paletteId === null || part.paletteId === undefined) {
          addError(`parts[${index}].paletteId`, "INCOMPLETE_PALETTE_ID", "确认前必须给钩织部件指定项目颜色。");
        }
      });
    }
    if (value.status !== "confirmed") {
      addError("status", "INCOMPLETE_STATUS", "确认快照的状态必须是已确认。");
    }
    if (!isIsoTimestamp(value.confirmedAt)) {
      addError("confirmedAt", "INVALID_CONFIRMED_AT", "确认快照必须记录有效的确认时间。");
    }
  }
  if (!["draft", "confirmed"].includes(value.status)) {
    addError("status", "INVALID_STATUS", "设计状态必须是草稿或已确认。");
  } else if (value.status === "draft" && value.confirmedAt !== null) {
    addError("confirmedAt", "DRAFT_HAS_CONFIRMED_AT", "草稿不能包含确认时间。");
  } else if (value.status === "confirmed" && !isIsoTimestamp(value.confirmedAt) && level !== "confirmation") {
    addError("confirmedAt", "INVALID_CONFIRMED_AT", "已确认设计必须记录有效的确认时间。");
  }
  return {
    ok: errors.length === 0,
    value,
    errors
  };
}
