// TrialWeighing 数据契约（E-01）：一次实物称重的记录。
//
// 这是全项目第一份**从实物来**的数据。前面每一层守的都是「算出来的数对不对」，
// 这一层守的是「记下来的数可不可信」——两者的失败方式完全不同：
// 算错了会在别处露出破绽，记错了不会，它长得和记对了一模一样。
//
// 所以这份契约只做三件事（ADR-006）：
//
// 1. **口径由记录者显式声明**。缝合用线算不算、返工扣不扣，都没有默认值。
//    给 includesSeaming 默认 false 看着合理，实则替记录者声明了一件他没说过的事；
//    两种口径的样本混进同一次汇总，产出的系数不属于其中任何一种口径。
//
// 2. **消耗克数由人填，系统只校验对得上**。自动相减省一次输入，代价是
//    一次抄错的剩余重量会变成一个看起来完全正常的消耗量，而且再没有东西能发现它。
//    让人填两次、系统比一次，是这份记录里唯一的冗余，也是唯一能发现抄错的地方。
//
// 3. **不做「这个数看起来不对」的判断**。容许误差是 PRD 24.1 第 5 条，
//    领域顾问还没给。现在在代码里写一个阈值，等于替他做决定，
//    而那个数字半年后会被当成既成事实。如实记录，标为待复核。

// 只有 accepted 能进入任何汇总。V2-FR-10：不完整或异常记录可以保存，
// 但不得进入自动系数汇总——这条锁在契约层，不靠汇总那一端记得过滤。
export const TRIAL_WEIGHING_STATUSES = Object.freeze(["pending-review", "accepted", "rejected"]);

export const TRIAL_OUTCOMES = Object.freeze(["completed", "blocked"]);

export const STUFFING_LEVELS = Object.freeze(["light", "standard", "firm"]);

export const MAX_COLORS = 24;
export const MAX_GRAMS = 100_000;
export const MAX_METRES = 100_000;
export const MAX_NOTES_LENGTH = 2000;
export const MAX_TESTER_LENGTH = 80;
export const MAX_SCALE_MODEL_LENGTH = 80;

// 起止两次称重各自带一次精度误差，所以容差是两倍精度。
// 这个 2 是「称了两次」这件事，不是一个可调的阈值。
const WEIGHINGS_PER_COLOR = 2;

const WEIGHING_FIELDS = new Set([
  "schemaVersion",
  "id",
  "projectId",
  "revision",
  "lockedInputs",
  "testerName",
  "weighedAt",
  "scale",
  "colors",
  "stuffing",
  "outcome",
  "status",
  "notes",
  "createdAt"
]);
const LOCKED_INPUT_FIELDS = new Set([
  "bomRevision",
  "partPlanRevision",
  "paletteRevision",
  "patterns",
  "materialProfiles"
]);
const LOCKED_PATTERN_FIELDS = new Set(["partId", "jobId", "patternSha256"]);
const LOCKED_PROFILE_FIELDS = new Set(["id", "revision"]);
const SCALE_FIELDS = new Set(["precisionGrams", "model"]);
const COLOR_FIELDS = new Set([
  "paletteId",
  "materialProfileId",
  "startGrams",
  "remainingGrams",
  "consumedGrams",
  "consumedMetres",
  "includesSeaming",
  "reworkGrams"
]);
const STUFFING_FIELDS = new Set(["consumedGrams", "stuffingLevel"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

function isGrams(value) {
  return Number.isFinite(value) && value >= 0 && value <= MAX_GRAMS;
}

function rejectUnknownFields(value, allowed, at, addError) {
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) {
      addError(at ? `${at}.${field}` : field, "UNKNOWN_FIELD", "包含不支持的字段。");
    }
  }
}

/** 锁定输入与 BOM 同构，另加 bomRevision：这次称重是照着哪一版 BOM 做的。 */
function validateLockedInputsInto(lockedInputs, addError) {
  const at = "lockedInputs";
  if (!isPlainObject(lockedInputs)) {
    addError(at, "INVALID_LOCKED_INPUTS", "锁定输入必须是结构化对象，否则这次称重无从复核。");
    return;
  }
  rejectUnknownFields(lockedInputs, LOCKED_INPUT_FIELDS, at, addError);

  for (const field of ["bomRevision", "partPlanRevision", "paletteRevision"]) {
    if (!Number.isInteger(lockedInputs[field]) || lockedInputs[field] < 1) {
      addError(`${at}.${field}`, "INVALID_REVISION", `${field} 必须是不小于 1 的整数。`);
    }
  }

  if (!Array.isArray(lockedInputs.patterns) || lockedInputs.patterns.length < 1) {
    addError(`${at}.patterns`, "MISSING_LOCKED_PATTERNS", "锁定输入必须至少包含一份图解。");
  } else {
    lockedInputs.patterns.forEach((pattern, index) => {
      const patternAt = `${at}.patterns[${index}]`;
      if (!isPlainObject(pattern)) {
        addError(patternAt, "INVALID_LOCKED_PATTERN", "锁定图解必须是结构化对象。");
        return;
      }
      rejectUnknownFields(pattern, LOCKED_PATTERN_FIELDS, patternAt, addError);
      if (typeof pattern.partId !== "string" || !SLUG_PATTERN.test(pattern.partId)) {
        addError(`${patternAt}.partId`, "INVALID_PART_ID", "部件 id 必须是合法 id。");
      }
      if (typeof pattern.jobId !== "string" || !UUID_PATTERN.test(pattern.jobId)) {
        addError(`${patternAt}.jobId`, "INVALID_UUID", "图解任务 id 必须是 UUID。");
      }
      // 和 BOM、装配同一条理由：锁的是内容，所以必须带哈希。
      if (typeof pattern.patternSha256 !== "string" || !SHA256_PATTERN.test(pattern.patternSha256)) {
        addError(`${patternAt}.patternSha256`, "INVALID_HASH", "图解哈希必须是 64 位十六进制 SHA-256。");
      }
    });
  }

  if (!Array.isArray(lockedInputs.materialProfiles) || lockedInputs.materialProfiles.length < 1) {
    addError(
      `${at}.materialProfiles`,
      "MISSING_LOCKED_PROFILES",
      "锁定输入必须至少包含一份材料档案——不知道称的是哪团线，这条记录没有用。"
    );
    return;
  }
  lockedInputs.materialProfiles.forEach((profile, index) => {
    const profileAt = `${at}.materialProfiles[${index}]`;
    if (!isPlainObject(profile)) {
      addError(profileAt, "INVALID_LOCKED_PROFILE", "锁定材料档案必须是结构化对象。");
      return;
    }
    rejectUnknownFields(profile, LOCKED_PROFILE_FIELDS, profileAt, addError);
    if (typeof profile.id !== "string" || !UUID_PATTERN.test(profile.id)) {
      addError(`${profileAt}.id`, "INVALID_UUID", "材料档案 id 必须是 UUID。");
    }
    if (!Number.isInteger(profile.revision) || profile.revision < 1) {
      addError(`${profileAt}.revision`, "INVALID_REVISION", "材料档案修订号必须是不小于 1 的整数。");
    }
  });
}

/**
 * 校验称的精度，并回传容差。
 *
 * 没有精度就无法判断「差 0.3 克」是误差还是事实：一台 1 克精度的秤
 * 和一台 0.1 克精度的秤，记出来的同一个数含义不同。
 */
function validateScale(scale, addError) {
  if (!isPlainObject(scale)) {
    addError("scale", "INVALID_SCALE", "必须记录称重工具。");
    return null;
  }
  rejectUnknownFields(scale, SCALE_FIELDS, "scale", addError);
  if (scale.model !== undefined && scale.model !== null
    && (typeof scale.model !== "string" || scale.model.length > MAX_SCALE_MODEL_LENGTH)) {
    addError("scale.model", "INVALID_SCALE_MODEL", `称重工具型号必须是不超过 ${MAX_SCALE_MODEL_LENGTH} 个字符的文本。`);
  }
  if (!Number.isFinite(scale.precisionGrams) || scale.precisionGrams <= 0) {
    addError("scale.precisionGrams", "INVALID_PRECISION", "必须写明称的精度，否则无法判断差额是误差还是事实。");
    return null;
  }
  return scale.precisionGrams * WEIGHINGS_PER_COLOR;
}

function validateColorsInto(value, tolerance, addError) {
  if (!Array.isArray(value.colors)) {
    addError("colors", "INVALID_COLORS", "颜色记录必须是列表。");
    return;
  }
  if (value.colors.length < 1) {
    addError("colors", "EMPTY_COLORS", "一条颜色记录都没有，这不是一次有效称重。");
    return;
  }
  if (value.colors.length > MAX_COLORS) {
    addError("colors", "TOO_MANY_COLORS", `颜色记录最多 ${MAX_COLORS} 条。`);
    return;
  }

  const seen = new Set();
  value.colors.forEach((entry, index) => {
    const at = `colors[${index}]`;
    if (!isPlainObject(entry)) {
      addError(at, "INVALID_COLOR", "颜色记录必须是结构化对象。");
      return;
    }
    rejectUnknownFields(entry, COLOR_FIELDS, at, addError);

    if (typeof entry.paletteId !== "string" || !SLUG_PATTERN.test(entry.paletteId)) {
      addError(`${at}.paletteId`, "INVALID_PALETTE_ID", "设计色 id 必须是合法 id。");
    } else if (seen.has(entry.paletteId)) {
      addError(`${at}.paletteId`, "DUPLICATE_COLOR", "同一个设计色不能记两次。");
    } else {
      seen.add(entry.paletteId);
    }

    if (typeof entry.materialProfileId !== "string" || !UUID_PATTERN.test(entry.materialProfileId)) {
      addError(`${at}.materialProfileId`, "INVALID_UUID", "必须指明称的是哪一份材料档案。");
    }

    // 口径必须是显式的布尔。undefined 和 null 都不算「记录者说了不含」。
    if (typeof entry.includesSeaming !== "boolean") {
      addError(
        `${at}.includesSeaming`,
        "MISSING_SEAMING_SCOPE",
        "必须显式声明这次消耗里含不含缝合与藏线用掉的线——两种口径的样本不能混着汇总。"
      );
    }
    if (entry.reworkGrams === undefined || entry.reworkGrams === null) {
      addError(
        `${at}.reworkGrams`,
        "MISSING_REWORK_GRAMS",
        "必须显式给出返工额外用掉多少克，没有返工就填 0。"
      );
    } else if (!isGrams(entry.reworkGrams)) {
      addError(`${at}.reworkGrams`, "INVALID_GRAMS", "返工克数必须是不小于 0 的数值。");
    }

    const valid = {};
    for (const field of ["startGrams", "remainingGrams", "consumedGrams"]) {
      valid[field] = isGrams(entry[field]);
      if (!valid[field]) {
        addError(`${at}.${field}`, "INVALID_GRAMS", `${field} 必须是不小于 0 的数值。`);
      }
    }

    if (entry.consumedMetres !== undefined && entry.consumedMetres !== null
      && (!Number.isFinite(entry.consumedMetres) || entry.consumedMetres <= 0
        || entry.consumedMetres > MAX_METRES)) {
      addError(`${at}.consumedMetres`, "INVALID_METRES", "实际米数可以为空，填了就必须是正数。");
    }

    // 起止两个数的关系和消耗量无关，所以各报各的：填表的人一次看到所有真的问题，
    // 而不是改一处、再撞一处。
    if (valid.startGrams && valid.remainingGrams && entry.remainingGrams > entry.startGrams) {
      addError(
        `${at}.remainingGrams`,
        "REMAINING_EXCEEDS_START",
        `剩余重量 ${entry.remainingGrams} 克大于开始重量 ${entry.startGrams} 克。`
      );
      return;
    }
    if (!valid.startGrams || !valid.remainingGrams || !valid.consumedGrams) return;

    // ADR-006 第 2 条：系统不替记录者相减，只比对。返工的线是额外用掉的，
    // 不参与这道差额校验——把它算进去等于把「这次钩错了」变成「这个针法就是费线」。
    if (tolerance === null) return;
    const difference = Math.abs(entry.startGrams - entry.remainingGrams - entry.consumedGrams);
    if (difference > tolerance) {
      addError(
        `${at}.consumedGrams`,
        "WEIGHT_MISMATCH",
        `开始 ${entry.startGrams} 克减去剩余 ${entry.remainingGrams} 克得 `
        + `${Math.round((entry.startGrams - entry.remainingGrams) * 1000) / 1000} 克，`
        + `与填写的消耗 ${entry.consumedGrams} 克相差 ${Math.round(difference * 1000) / 1000} 克，`
        + `超出称的精度容许的 ${Math.round(tolerance * 1000) / 1000} 克。请核对这三个数。`
      );
    }
  });
}

function validateStuffingInto(stuffing, addError) {
  if (stuffing === null || stuffing === undefined) return;
  if (!isPlainObject(stuffing)) {
    addError("stuffing", "INVALID_STUFFING", "填充记录必须是结构化对象或留空。");
    return;
  }
  rejectUnknownFields(stuffing, STUFFING_FIELDS, "stuffing", addError);
  if (!isGrams(stuffing.consumedGrams)) {
    addError("stuffing.consumedGrams", "INVALID_GRAMS", "填充棉消耗克数必须是不小于 0 的数值。");
  }
  // 填充程度是这条记录的解读条件，和 gauge 之于耗线系数是同一回事。
  if (!STUFFING_LEVELS.includes(stuffing.stuffingLevel)) {
    addError("stuffing.stuffingLevel", "INVALID_STUFFING_LEVEL", "填充记录必须写明填充程度。");
  }
}

/**
 * 校验一份 TrialWeighing。返回 `{ ok, value, errors }`，与 BomRevision 同一套约定。
 *
 * 这里**不判断数字是否合理**：一份 100 克线钩掉 99.9 克的记录只要内部自洽就收下，
 * 标为 pending-review 交给人复核。「多少算离谱」是 PRD 24.1 第 5 条，
 * 领域顾问还没给出规范。
 */
export function validateTrialWeighing(input) {
  const value = input;
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_TRIAL_WEIGHING", "称重记录必须是结构化对象。");
    return { ok: false, value, errors };
  }
  rejectUnknownFields(value, WEIGHING_FIELDS, "", addError);

  if (value.schemaVersion !== "1.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "称重记录的契约版本必须是 1.0.0。");
  }
  for (const field of ["id", "projectId"]) {
    if (typeof value[field] !== "string" || !UUID_PATTERN.test(value[field])) {
      addError(field, "INVALID_UUID", `${field} 必须是 UUID。`);
    }
  }
  if (!Number.isInteger(value.revision) || value.revision < 1) {
    addError("revision", "INVALID_REVISION", "修订号必须是不小于 1 的整数。");
  }
  for (const field of ["weighedAt", "createdAt"]) {
    if (!isIsoTimestamp(value[field])) {
      addError(field, "INVALID_TIMESTAMP", `${field} 必须是 ISO-8601 UTC 时间戳。`);
    }
  }
  // 这次称重是谁做的，是可追溯性的一部分：不同人的手法差异本身就是要研究的变量。
  if (typeof value.testerName !== "string"
    || value.testerName.trim().length === 0
    || value.testerName.length > MAX_TESTER_LENGTH) {
    addError("testerName", "INVALID_TESTER", `测试者必须为 1 至 ${MAX_TESTER_LENGTH} 个字符。`);
  }
  if (typeof value.notes !== "string" || value.notes.length > MAX_NOTES_LENGTH) {
    addError("notes", "INVALID_NOTES", `备注必须是不超过 ${MAX_NOTES_LENGTH} 个字符的文本，没有就留空字符串。`);
  }
  if (!TRIAL_OUTCOMES.includes(value.outcome)) {
    addError("outcome", "INVALID_OUTCOME", "试钩结果必须是 completed 或 blocked。");
  }
  if (!TRIAL_WEIGHING_STATUSES.includes(value.status)) {
    addError("status", "INVALID_STATUS", "状态必须是 pending-review、accepted 或 rejected。");
  }

  validateLockedInputsInto(value.lockedInputs, addError);
  const tolerance = validateScale(value.scale, addError);
  validateColorsInto(value, tolerance, addError);
  validateStuffingInto(value.stuffing, addError);

  return { ok: errors.length === 0, value, errors };
}
