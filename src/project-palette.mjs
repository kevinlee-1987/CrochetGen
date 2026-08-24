// ProjectPalette v2：把「设计上想要的颜色」和「实际买得到的线材颜色」分成两列记录。
//
// 本阶段刻意不做自动绑定（计划 3.2）：设计色到线材色是人工决定，系统最多给候选提示。
// 所以 mappedBy 只有 user 一个取值，而且未映射的条目必须显式出现在 unmapped 里——
// 规矩与 ModelManifest.unmapped 一致：缺了这份清单，等于系统在宣称「全部映射成功」。

export const MAPPED_BY_VALUES = ["user"];

export const MAX_PALETTE_ENTRIES = 32;
export const MAX_COLOR_CODE_LENGTH = 60;
export const MAX_VENDOR_SKU_LENGTH = 80;

export const PALETTE_FIELDS = ["revision", "entries", "unmapped"];
export const PALETTE_ENTRY_FIELDS = [
  "designPaletteId",
  "designHex",
  "materialProfileId",
  "colorCode",
  "mappedBy",
  "mappedAt"
];
// MaterialProfile 的 Phase D 新增字段。既有 trial profile 的字段一个都不在这里，
// 也一个都不许改（计划 3.2）——这份清单只做加法。
export const MATERIAL_SPEC_FIELDS = [
  "colorCode",
  "skeinGrams",
  "skeinMetres",
  "suggestedWasteRate",
  "vendorSku"
];

const PALETTE_FIELD_SET = new Set(PALETTE_FIELDS);
const PALETTE_ENTRY_FIELD_SET = new Set(PALETTE_ENTRY_FIELDS);
const MATERIAL_SPEC_FIELD_SET = new Set(MATERIAL_SPEC_FIELDS);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WASTE_RATE_FIELDS = new Set(["value", "source"]);
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

import { isUsableSource } from "./bom.mjs";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function isPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function trimStrings(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(trimStrings);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trimStrings(item)]));
  }
  return value;
}

export function normalizeProjectPalette(input) {
  return trimStrings(structuredClone(input));
}

function validateEntryInto(entry, addError, at) {
  if (!isPlainObject(entry)) {
    addError(at, "INVALID_PALETTE_ENTRY", "调色板条目必须是结构化对象。");
    return;
  }
  for (const field of Object.keys(entry)) {
    if (!PALETTE_ENTRY_FIELD_SET.has(field)) {
      addError(`${at}.${field}`, "UNKNOWN_FIELD", "调色板条目包含不支持的字段。");
    }
  }

  if (typeof entry.designPaletteId !== "string" || !SLUG_PATTERN.test(entry.designPaletteId)) {
    addError(`${at}.designPaletteId`, "INVALID_PALETTE_ID", "设计色 id 必须是小写字母开头的短标识。");
  }
  if (typeof entry.designHex !== "string" || !HEX_COLOR_PATTERN.test(entry.designHex)) {
    addError(`${at}.designHex`, "INVALID_COLOR", "设计色必须是 #rrggbb。");
  }

  // 没有对应线材时就是 null。绝不拿一个「颜色最接近的」档案顶上。
  if (entry.materialProfileId !== null
    && (typeof entry.materialProfileId !== "string" || !UUID_PATTERN.test(entry.materialProfileId))) {
    addError(`${at}.materialProfileId`, "INVALID_UUID", "线材档案 id 必须是 UUID，未映射时必须是 null。");
  }
  if (entry.colorCode !== null
    && (typeof entry.colorCode !== "string" || entry.colorCode.length < 1
      || entry.colorCode.length > MAX_COLOR_CODE_LENGTH)) {
    addError(`${at}.colorCode`, "INVALID_COLOR_CODE", `线材色号必须是 1 至 ${MAX_COLOR_CODE_LENGTH} 个字符或 null。`);
  }

  if (!MAPPED_BY_VALUES.includes(entry.mappedBy)) {
    addError(`${at}.mappedBy`, "INVALID_MAPPED_BY", "颜色映射只能由用户做出，本阶段不接受任何自动绑定。");
  }

  const mapped = typeof entry.materialProfileId === "string";
  if (entry.mappedAt !== null && !isIsoTimestamp(entry.mappedAt)) {
    addError(`${at}.mappedAt`, "INVALID_TIMESTAMP", "映射时间必须是 ISO-8601 UTC 时间戳或 null。");
  } else if (mapped && entry.mappedAt === null) {
    // 谁在什么时候拍的板要留痕，否则这条映射无从复核。
    addError(`${at}.mappedAt`, "MISSING_MAPPED_AT", "已映射的条目必须记录映射时间。");
  } else if (!mapped && entry.mappedAt !== null) {
    addError(`${at}.mappedAt`, "UNEXPECTED_MAPPED_AT", "尚未映射的条目不该带着映射时间。");
  }
}

export function validateProjectPalette(input) {
  const value = normalizeProjectPalette(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_PROJECT_PALETTE", "项目调色板必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!PALETTE_FIELD_SET.has(field)) {
      addError(field, "UNKNOWN_FIELD", "项目调色板包含不支持的字段。");
    }
  }

  if (!Number.isInteger(value.revision) || value.revision < 1) {
    addError("revision", "INVALID_REVISION", "调色板修订号必须是不小于 1 的整数。");
  }

  const unmappedIds = [];
  if (!Array.isArray(value.entries)) {
    addError("entries", "INVALID_PALETTE_ENTRIES", "调色板条目必须是列表。");
  } else {
    if (value.entries.length > MAX_PALETTE_ENTRIES) {
      addError("entries", "TOO_MANY_PALETTE_ENTRIES", `一个项目最多 ${MAX_PALETTE_ENTRIES} 个设计色。`);
    }
    const seen = new Set();
    value.entries.forEach((entry, index) => {
      const at = `entries[${index}]`;
      validateEntryInto(entry, addError, at);
      const id = isPlainObject(entry) ? entry.designPaletteId : undefined;
      if (typeof id === "string" && SLUG_PATTERN.test(id)) {
        if (seen.has(id)) {
          addError(`${at}.designPaletteId`, "DUPLICATE_PALETTE_ID", "同一个设计色 id 不能出现两次。");
        }
        seen.add(id);
        if (entry.materialProfileId === null) unmappedIds.push(id);
      }
    });
  }

  // unmapped 是必需字段：允许为空，但不能缺。缺了就等于系统宣称全部映射成功。
  if (!Array.isArray(value.unmapped)
    || value.unmapped.some((item) => typeof item !== "string" || item.length < 1)) {
    addError("unmapped", "MISSING_UNMAPPED", "必须显式列出未映射的设计色，可以为空但必须存在。");
    return { ok: errors.length === 0, value, errors };
  }

  // 双向一致：条目里没线材的必须在 unmapped 里，unmapped 里的也必须真的没线材。
  // 任何一个方向对不上，「哪些颜色还没定」这个结论就不可信，BOM 也就不该按它算。
  const declared = new Set(value.unmapped);
  for (const id of unmappedIds) {
    if (!declared.has(id)) {
      addError("unmapped", "UNMAPPED_MISMATCH", `设计色 ${id} 没有映射到线材，必须列入未映射清单。`);
    }
  }
  const actual = new Set(unmappedIds);
  value.unmapped.forEach((id, index) => {
    if (!actual.has(id)) {
      addError(
        `unmapped[${index}]`,
        "UNMAPPED_MISMATCH",
        `未映射清单里的 ${id} 并不是一个未映射的设计色。`
      );
    }
  });

  return { ok: errors.length === 0, value, errors };
}

/**
 * MaterialProfile 的 Phase D 新增字段校验。只管这五个字段，
 * 既有 trial profile 的字段不在此处，也不因此变动。
 */
export function validateMaterialSpec(input) {
  const value = trimStrings(structuredClone(input));
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_MATERIAL_SPEC", "材料规格必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!MATERIAL_SPEC_FIELD_SET.has(field)) {
      addError(field, "UNKNOWN_FIELD", "材料规格包含不支持的字段。");
    }
  }

  if (value.colorCode !== null
    && (typeof value.colorCode !== "string" || value.colorCode.length < 1
      || value.colorCode.length > MAX_COLOR_CODE_LENGTH)) {
    addError("colorCode", "INVALID_COLOR_CODE", `线材色号必须是 1 至 ${MAX_COLOR_CODE_LENGTH} 个字符或 null。`);
  }
  // 厂商没标就是 null。包装规格靠猜，买回来的线只会不够。
  for (const field of ["skeinGrams", "skeinMetres"]) {
    if (value[field] !== null && !isPositiveNumber(value[field])) {
      addError(field, "INVALID_PACKAGING", `${field} 必须是正数或 null。`);
    }
  }
  // 损耗率是要被乘进公式的系数，不是一个从标签上抄下来的包装规格。
  // 同一个量在系数表里必须带来源，这里要是收一个裸数字，就等于开了一条
  // 绕过「无来源即降级」的旁路——而且是从一个看起来完全合法的字段绕过去。
  // 每团克数与米数则不同：那是印在线标上的事实，用户照抄即可，无需另行溯源。
  if (value.suggestedWasteRate !== null && value.suggestedWasteRate !== undefined) {
    const rate = value.suggestedWasteRate;
    if (!isPlainObject(rate)) {
      addError(
        "suggestedWasteRate",
        "INVALID_WASTE_RATE",
        "建议损耗率必须写成 { value, source } 并注明出处，未知时为 null。"
      );
    } else {
      for (const field of Object.keys(rate)) {
        if (!WASTE_RATE_FIELDS.has(field)) {
          addError(`suggestedWasteRate.${field}`, "UNKNOWN_FIELD", "建议损耗率包含不支持的字段。");
        }
      }
      if (typeof rate.value !== "number" || !Number.isFinite(rate.value)
        || rate.value < 0 || rate.value >= 1) {
        addError("suggestedWasteRate.value", "INVALID_WASTE_RATE", "建议损耗率必须是 [0, 1) 之间的数。");
      }
      if (!isUsableSource(rate.source)) {
        addError(
          "suggestedWasteRate.source",
          "WASTE_RATE_WITHOUT_SOURCE",
          "建议损耗率必须注明出处（实测样片、研究基线或厂商标称），否则不能参与计算。"
        );
      }
    }
  }
  if (value.vendorSku !== null
    && (typeof value.vendorSku !== "string" || value.vendorSku.length < 1
      || value.vendorSku.length > MAX_VENDOR_SKU_LENGTH)) {
    addError("vendorSku", "INVALID_VENDOR_SKU", `供应商 SKU 必须是 1 至 ${MAX_VENDOR_SKU_LENGTH} 个字符或 null。`);
  }

  return { ok: errors.length === 0, value, errors };
}

/**
 * 每团克数与每团米数缺任何一项，就换算不出「买几团」。
 * 下游据此把该材料的购买团数留空并降为置信等级 D，而不是用另一项估一个出来。
 */
export function hasCompletePackaging(spec) {
  if (!isPlainObject(spec)) return false;
  return isPositiveNumber(spec.skeinGrams) && isPositiveNumber(spec.skeinMetres);
}
