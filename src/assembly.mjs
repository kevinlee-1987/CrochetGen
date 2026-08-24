// AssemblyVersion 数据契约（D-10）：把既有多部件装配说明版本化。
//
// 装配说明和 BOM 一样是「用户会照着动手」的产物，但它坏掉的方式不同：
// BOM 错了是买错线，装配错了是把耳朵缝在肚子上，而且是在已经钩完之后才发现。
// 所以这份契约守的是**结构完整**：每个非底座部件恰好被装一次、关系不成环、
// 缝合圈号落在目标部件真实存在的圈数内。
//
// 圈数上界之所以能在契约层就查出来，是因为 lockedInputs 把每份图解的圈数一起锁了。
// 「缝在第 18 圈」这句话离开它所指的那一版图解就没有意义——图解重算成 12 圈之后，
// 这句指令不是「差不多还行」，而是指向了一个不存在的位置。
//
// 没有草稿态。装配说明要么是一份完整的、照着能做出来的说明，要么就还不存在；
// 一份「装了一半」的说明摆在那里，读的人分不清是没写完还是本来就这样。
// 迭代的办法是写一版新的，旧的原样留着——和 BomRevision 同一条纪律。

export const ASSEMBLY_ORIENTATIONS = Object.freeze([
  "forward",
  "backward",
  "upward",
  "downward",
  "outward",
  "custom"
]);

// 只这三种。自由文本的缝合方式没法在导出时排版，也没法被下游理解，
// 真正特殊的做法写进 instructions，method 记 "other"。
export const ASSEMBLY_METHODS = Object.freeze(["sew", "crochet-together", "other"]);

export const MAX_ASSEMBLY_STEPS = 60;
export const MAX_POSITION_LENGTH = 120;
export const MAX_INSTRUCTIONS_LENGTH = 500;
export const MAX_FINISHING_NOTES_LENGTH = 1000;
export const MAX_TARGET_ROUND = 10000;

const ASSEMBLY_FIELDS = new Set([
  "schemaVersion",
  "id",
  "projectId",
  "revision",
  "lockedInputs",
  "basePartId",
  "steps",
  "finishingNotes",
  "createdAt"
]);
const LOCKED_INPUT_FIELDS = new Set(["partPlanRevision", "patterns"]);
const LOCKED_PATTERN_FIELDS = new Set(["partId", "jobId", "patternSha256", "roundCount"]);
const STEP_FIELDS = new Set([
  "id",
  "order",
  "partId",
  "targetPartId",
  "targetRound",
  "position",
  "orientation",
  "method",
  "instructions"
]);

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

function nonEmptyText(value, maximumLength) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximumLength;
}

/**
 * 校验锁定输入，并回传每个部件的圈数——步骤那一段要靠它判圈号上界。
 */
function validateLockedInputsInto(lockedInputs, addError) {
  const at = "lockedInputs";
  const roundsByPart = new Map();
  if (!isPlainObject(lockedInputs)) {
    addError(at, "INVALID_LOCKED_INPUTS", "锁定输入必须是结构化对象，否则这份装配说明无从复核。");
    return roundsByPart;
  }
  for (const field of Object.keys(lockedInputs)) {
    if (!LOCKED_INPUT_FIELDS.has(field)) {
      addError(`${at}.${field}`, "UNKNOWN_FIELD", "锁定输入包含不支持的字段。");
    }
  }
  if (!Number.isInteger(lockedInputs.partPlanRevision) || lockedInputs.partPlanRevision < 1) {
    addError(`${at}.partPlanRevision`, "INVALID_REVISION", "部件计划修订号必须是不小于 1 的整数。");
  }

  if (!Array.isArray(lockedInputs.patterns) || lockedInputs.patterns.length < 1) {
    addError(`${at}.patterns`, "MISSING_LOCKED_PATTERNS", "锁定输入必须至少包含一份图解。");
    return roundsByPart;
  }

  lockedInputs.patterns.forEach((pattern, index) => {
    const patternAt = `${at}.patterns[${index}]`;
    if (!isPlainObject(pattern)) {
      addError(patternAt, "INVALID_LOCKED_PATTERN", "锁定图解必须是结构化对象。");
      return;
    }
    for (const field of Object.keys(pattern)) {
      if (!LOCKED_PATTERN_FIELDS.has(field)) {
        addError(`${patternAt}.${field}`, "UNKNOWN_FIELD", "锁定图解包含不支持的字段。");
      }
    }
    if (typeof pattern.partId !== "string" || !SLUG_PATTERN.test(pattern.partId)) {
      addError(`${patternAt}.partId`, "INVALID_PART_ID", "部件 id 必须是合法 id。");
    }
    if (typeof pattern.jobId !== "string" || !UUID_PATTERN.test(pattern.jobId)) {
      addError(`${patternAt}.jobId`, "INVALID_UUID", "图解任务 id 必须是 UUID。");
    }
    // 和 BOM 同一条理由：jobId 只指向一次生成，锁的是内容，所以必须带哈希。
    if (typeof pattern.patternSha256 !== "string" || !SHA256_PATTERN.test(pattern.patternSha256)) {
      addError(`${patternAt}.patternSha256`, "INVALID_HASH", "图解哈希必须是 64 位十六进制 SHA-256。");
    }
    // 圈数是装配特有的一项：没有它，「缝在第几圈」就没有任何东西可以校验。
    if (!Number.isInteger(pattern.roundCount) || pattern.roundCount < 1) {
      addError(`${patternAt}.roundCount`, "INVALID_ROUND_COUNT", "锁定图解必须写明圈数。");
    } else if (typeof pattern.partId === "string") {
      roundsByPart.set(pattern.partId, pattern.roundCount);
    }
  });
  return roundsByPart;
}

function validateStepsInto(value, roundsByPart, addError) {
  if (!Array.isArray(value.steps)) {
    addError("steps", "INVALID_STEPS", "装配步骤必须是列表。");
    return;
  }
  if (value.steps.length > MAX_ASSEMBLY_STEPS) {
    addError("steps", "TOO_MANY_STEPS", `装配步骤最多 ${MAX_ASSEMBLY_STEPS} 条。`);
    return;
  }

  const seenIds = new Set();
  const attachedParts = new Set();
  const targetByPart = new Map();

  value.steps.forEach((step, index) => {
    const at = `steps[${index}]`;
    if (!isPlainObject(step)) {
      addError(at, "INVALID_STEP", "装配步骤必须是结构化对象。");
      return;
    }
    for (const field of Object.keys(step)) {
      if (!STEP_FIELDS.has(field)) {
        addError(`${at}.${field}`, "UNKNOWN_FIELD", "装配步骤包含不支持的字段。");
      }
    }

    if (typeof step.id !== "string" || !UUID_PATTERN.test(step.id)) {
      addError(`${at}.id`, "INVALID_UUID", "步骤 id 必须是 UUID。");
    } else if (seenIds.has(step.id)) {
      addError(`${at}.id`, "DUPLICATE_STEP_ID", "步骤 id 不能重复。");
    } else {
      seenIds.add(step.id);
    }

    // order 就是照着做的顺序，所以必须从 1 起连续；跳号会让人以为漏了一步。
    if (step.order !== index + 1) {
      addError(`${at}.order`, "INVALID_STEP_ORDER", `步骤序号必须是 ${index + 1}。`);
    }

    for (const field of ["partId", "targetPartId"]) {
      if (typeof step[field] !== "string" || !SLUG_PATTERN.test(step[field])) {
        addError(`${at}.${field}`, "INVALID_PART_ID", "部件 id 必须是合法 id。");
      } else if (!roundsByPart.has(step[field])) {
        addError(`${at}.${field}`, "UNKNOWN_PART", `部件「${step[field]}」不在这份装配锁定的图解里。`);
      }
    }

    if (step.partId === step.targetPartId) {
      addError(`${at}.targetPartId`, "SELF_ATTACHMENT", "部件不能装到自己身上。");
    } else if (typeof step.partId === "string") {
      if (attachedParts.has(step.partId)) {
        addError("steps", "DUPLICATE_ATTACHMENT", `部件「${step.partId}」被装了不止一次。`);
      }
      attachedParts.add(step.partId);
      if (typeof step.targetPartId === "string") targetByPart.set(step.partId, step.targetPartId);
    }

    if (!Number.isInteger(step.targetRound) || step.targetRound < 1 || step.targetRound > MAX_TARGET_ROUND) {
      addError(`${at}.targetRound`, "INVALID_TARGET_ROUND", "缝合圈号必须是正整数。");
    } else {
      const rounds = roundsByPart.get(step.targetPartId);
      // 圈号超出目标部件的实际圈数：照着做的人会翻遍图解也找不到那一圈。
      if (rounds !== undefined && step.targetRound > rounds) {
        addError(
          `${at}.targetRound`,
          "TARGET_ROUND_OUT_OF_RANGE",
          `部件「${step.targetPartId}」只有 ${rounds} 圈，缝合圈号 ${step.targetRound} 落在图解之外。`
        );
      }
    }

    if (!nonEmptyText(step.position, MAX_POSITION_LENGTH)) {
      addError(`${at}.position`, "INVALID_POSITION", `缝合位置必须为 1 至 ${MAX_POSITION_LENGTH} 个字符。`);
    }
    if (!nonEmptyText(step.instructions, MAX_INSTRUCTIONS_LENGTH)) {
      addError(`${at}.instructions`, "INVALID_INSTRUCTIONS", `做法说明必须为 1 至 ${MAX_INSTRUCTIONS_LENGTH} 个字符。`);
    }
    if (!ASSEMBLY_ORIENTATIONS.includes(step.orientation)) {
      addError(`${at}.orientation`, "UNSUPPORTED_ORIENTATION", "朝向不在支持的取值内。");
    }
    if (!ASSEMBLY_METHODS.includes(step.method)) {
      addError(`${at}.method`, "UNSUPPORTED_METHOD", "缝合方式不在支持的取值内。");
    }
  });

  // 环意味着没有一个能先做出来的底座：A 装在 B 上、B 又装在 A 上，谁都开不了工。
  for (const partId of targetByPart.keys()) {
    const visited = new Set();
    let current = partId;
    while (targetByPart.has(current)) {
      if (visited.has(current)) {
        addError("steps", "ATTACHMENT_CYCLE", "装配关系不能成环。");
        break;
      }
      visited.add(current);
      current = targetByPart.get(current);
    }
  }

  // 底座是那个唯一没有被装到别处去的部件。
  const unattached = [...roundsByPart.keys()].filter((partId) => !attachedParts.has(partId));
  if (typeof value.basePartId !== "string" || !SLUG_PATTERN.test(value.basePartId)) {
    addError("basePartId", "INVALID_PART_ID", "底座部件 id 必须是合法 id。");
  } else if (!roundsByPart.has(value.basePartId)) {
    addError("basePartId", "UNKNOWN_PART", "底座部件不在这份装配锁定的图解里。");
  } else if (!unattached.includes(value.basePartId)) {
    addError("basePartId", "INVALID_BASE_PART", "底座部件不能同时被装到别的部件上。");
  }

  // 剩下的没被装上的部件都是缺口。点名说，否则用户拿到一份说明也不知道少了什么。
  const orphans = unattached.filter((partId) => partId !== value.basePartId);
  if (orphans.length > 0) {
    addError(
      "steps",
      "UNATTACHED_PART",
      `这些部件还没有说明装在哪里：${orphans.sort().join("、")}。`
    );
  }
}

/**
 * 校验一份 AssemblyVersion。
 *
 * 和 BomRevision 一样返回 `{ ok, value, errors }`，落盘前必须过这一关：
 * 一份装不起来的说明落了盘，就会跟着项目包一起交到照着做的人手里。
 */
export function validateAssemblyVersion(input) {
  const value = input;
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_ASSEMBLY_VERSION", "装配版本必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!ASSEMBLY_FIELDS.has(field)) {
      addError(field, "UNKNOWN_FIELD", "装配版本包含不支持的字段。");
    }
  }

  if (value.schemaVersion !== "2.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "装配版本的契约版本必须是 2.0.0。");
  }
  for (const field of ["id", "projectId"]) {
    if (typeof value[field] !== "string" || !UUID_PATTERN.test(value[field])) {
      addError(field, "INVALID_UUID", `${field} 必须是 UUID。`);
    }
  }
  if (!Number.isInteger(value.revision) || value.revision < 1) {
    addError("revision", "INVALID_REVISION", "修订号必须是不小于 1 的整数。");
  }
  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_TIMESTAMP", "创建时间必须是 ISO-8601 UTC 时间戳。");
  }
  // 收尾说明可以没有，但「没有」是空字符串，不是 null——两种空值会让下游各判一次。
  if (typeof value.finishingNotes !== "string" || value.finishingNotes.length > MAX_FINISHING_NOTES_LENGTH) {
    addError(
      "finishingNotes",
      "INVALID_FINISHING_NOTES",
      `收尾说明必须是不超过 ${MAX_FINISHING_NOTES_LENGTH} 个字符的文本，没有就留空字符串。`
    );
  }

  const roundsByPart = validateLockedInputsInto(value.lockedInputs, addError);
  validateStepsInto(value, roundsByPart, addError);

  return { ok: errors.length === 0, value, errors };
}
