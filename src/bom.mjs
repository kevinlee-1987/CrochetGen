// BOM v2 数据契约。整份文件只服务一条规则（见 docs/phase-d-development-plan.md 第 2 节）：
// 系数没有来源，就不许有数字。系数表和 BomRevision 分开校验，但两边都按这条规则收口。
//
// 之所以把它做成数据契约而不是引擎里的一个判断：领域顾问补上实测数据的那天
// 必须是一次数据变更，而不是一次代码变更——否则总有人会顺手塞一个「差不多的」默认值。

// 由弱到强排列。顺序本身是有意义的：整体置信等级取所有条目里最弱的一档。
export const CONFIDENCE_LEVELS = ["D", "C", "B", "A"];

// 与 CONFIDENCE_LEVELS 一一对应的展示状态，索引相同。
export const BOM_STATUSES = [
  "spec-incomplete",
  "uncalibrated",
  "profile-calibrated",
  "physically-verified"
];

// 三种来源的可信度完全不同，必须显式区分：厂商标称和研究基线都没碰过这团线，
// 只有实测样片是拿当前材料、钩针和 gauge 称出来的。
export const SOURCE_KINDS = ["measured-swatch", "research-baseline", "vendor-spec"];

export const COEFFICIENT_KEYS = [
  "mr",
  "sc",
  "inc",
  "dec",
  "seamAllowanceMetres",
  "wasteRate",
  "stuffingDensityGramsPerCm3"
];

// 缺失项报告要指名道姓，用户才知道还差什么；只说「数据不足」等于让他自己猜。
const COEFFICIENT_LABELS = {
  mr: "魔术环",
  sc: "短针",
  inc: "加针",
  dec: "减针",
  seamAllowanceMetres: "缝合留线",
  wasteRate: "损耗率",
  stuffingDensityGramsPerCm3: "填充棉密度"
};

export const BOM_ITEM_KINDS = ["yarn", "stuffing", "notion"];

// 一个样本称出来的结果是一次观测，不是一个系数。
// 契约层的下限，不是统计意义上的门槛：一次观测不是一个结论。
// 真正的样本量要求得等领域顾问给出采集规范（PRD 24.1），那时应当从数据里读，而不是这里。
export const MIN_MEASURED_SAMPLE_COUNT = 2;
export const MAX_REFERENCE_LENGTH = 200;
export const MAX_MISSING_REASONS = 20;
export const MAX_MISSING_REASON_LENGTH = 200;
export const MAX_BOM_ITEMS = 200;

const VERIFICATION_TOLERANCE_FIELDS = new Set(["maxMeanAbsoluteErrorPercent", "source"]);

const COEFFICIENT_TABLE_FIELDS = new Set([
  // $comment 是数据文件里唯一能让读到原始 JSON 的人明白
  // 「全部为空不是遗漏、而是当前事实」的地方，所以显式允许。
  "$comment",
  "schemaVersion",
  "bomFormulaVersion",
  "createdAt",
  "coefficients",
  "referenceConditions",
  "stuffingReference",
  // 「误差多少算对上了」是 PRD 24.1 第 5 条。它是数据不是代码，
  // 所以位置留在表里；没有它就判不了置信 A（见 src/verified-confidence.mjs）。
  "verificationTolerance"
]);
const COEFFICIENT_FIELDS = new Set(["value", "unit", "source"]);
// 来源里刻意没有 confidence：置信等级是从来源推出来的结论，不是可以另行填写的字段。
// 允许它被写死，就等于允许一份研究基线自称 B 级。
// measured-swatch 必须说清是拿哪一团线量的，否则「同材料」这句话就没有依据。
const SOURCE_FIELDS = new Set(["kind", "reference", "sampleCount", "materialProfileId"]);

const BOM_FIELDS = new Set([
  "schemaVersion",
  "id",
  "projectId",
  "revision",
  "bomFormulaVersion",
  "lockedInputs",
  "items",
  "confidence",
  "status",
  "createdAt"
]);
const LOCKED_INPUT_FIELDS = new Set([
  "partPlanRevision",
  "patterns",
  "materialProfiles",
  "paletteRevision",
  // 采纳一条校准建议是「填数据」而不是「改公式版本」，所以公式版本号看不见它。
  // 锁下系数表的内容指纹，「这份 BOM 是拿哪一套系数算的」才真的答得出来。
  "coefficientsSha256"
]);
const LOCKED_PATTERN_FIELDS = new Set(["partId", "jobId", "patternSha256"]);
const LOCKED_PROFILE_FIELDS = new Set(["id", "revision"]);
// 三类条目携带的字段本来就不一样：辅料没有米数，填充棉没有购买团数
// （填充棉的袋重属于材料档案，本阶段还没建模，不替它假设一个）。
// 用一套通用字段去套三类条目，会逼出「为了通过校验而填的 null」——
// 那种 null 和「算不出来」看起来一模一样。
const BOM_ITEM_BASE_FIELDS = ["kind", "confidence", "missing"];

const BOM_ITEM_FIELDS_BY_KIND = {
  yarn: new Set([
    ...BOM_ITEM_BASE_FIELDS,
    "materialProfileId",
    "colorCode",
    // 下面两项是可追溯性附加信息：哪几个部件、对应哪个设计色。
    "paletteId",
    "partIds",
    "baseMetres",
    "seamAllowanceMetres",
    "wasteMetres",
    "totalMetres",
    "estimatedGrams",
    "purchaseUnits"
  ]),
  stuffing: new Set([...BOM_ITEM_BASE_FIELDS, "partIds", "volumeCm3", "estimatedGrams"]),
  notion: new Set([
    ...BOM_ITEM_BASE_FIELDS,
    "accessoryId",
    "name",
    "quantity",
    "specification",
    // 购买方式必须落进条目里，契约才分得清两种 null：
    // 按个数买的辅料没有长度可言（**不适用**），按长度买却没量的是**不知道**。
    // 两者对用户意味着完全不同的下一步，混成同一个 null 就都说不清了。
    "purchasedBy",
    "totalLengthMm"
  ])
};

// 「算出来的量」：任何一项为空都必须有缺失说明，任何一项有值都不许再声称缺东西。
// 辅料的 quantity 不在其中——它是从已确认设计里数出来的个数，不是估算量。
const ITEM_QUANTITY_FIELDS_BY_KIND = {
  yarn: [
    "baseMetres",
    "seamAllowanceMetres",
    "wasteMetres",
    "totalMetres",
    "estimatedGrams",
    "purchaseUnits"
  ],
  stuffing: ["volumeCm3", "estimatedGrams"],
  // quantity 是数出来的事实不是估算量，所以不在这里。
  // totalLengthMm 也不在这里：它只对按长度买的辅料适用，
  // 那一条单独在 validateNotionPurchaseInto 里判。
  notion: []
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function isNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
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
 * 深拷贝并去掉首尾空白。遇到函数等不可克隆的值时返回 null，
 * 由调用方转成一条普通的校验错误——校验器的职责是给出可读的错误列表，
 * 而不是把一个 DOMException 扔给调用方自己猜。
 */
function normalize(input) {
  try {
    return trimStrings(structuredClone(input));
  } catch {
    return null;
  }
}

function labelOf(key) {
  return COEFFICIENT_LABELS[key] ? `${key}（${COEFFICIENT_LABELS[key]}）` : key;
}

/**
 * 来源本身是否成立。不成立与「没有来源」在下游是同一件事：都不能出数字。
 * 导出是为了让材料档案里的建议损耗率复用同一套判定——同一个量不该有两套规矩。
 */
export function isUsableSource(source) {
  if (!isPlainObject(source)) return false;
  if (!SOURCE_KINDS.includes(source.kind)) return false;
  if (typeof source.reference !== "string" || source.reference.trim().length < 1) return false;
  if (source.kind === "measured-swatch") {
    return Number.isInteger(source.sampleCount) && source.sampleCount >= MIN_MEASURED_SAMPLE_COUNT;
  }
  return true;
}

function validateSourceInto(source, addError, at) {
  for (const field of Object.keys(source)) {
    if (!SOURCE_FIELDS.has(field)) {
      addError(`${at}.${field}`, "UNKNOWN_FIELD", "系数来源包含不支持的字段。");
    }
  }
  if (!SOURCE_KINDS.includes(source.kind)) {
    addError(`${at}.kind`, "INVALID_SOURCE_KIND", "来源类别必须是实测样片、研究基线或厂商标称之一。");
  }
  // 只写类别不写出处，这个系数将来无法被复核，等同于没有来源。
  if (typeof source.reference !== "string" || source.reference.length < 1
    || source.reference.length > MAX_REFERENCE_LENGTH) {
    addError(
      `${at}.reference`,
      "INVALID_SOURCE_REFERENCE",
      `来源出处必须是 1 至 ${MAX_REFERENCE_LENGTH} 个字符，且能据此追回原始记录。`
    );
  }
  if (source.kind === "measured-swatch") {
    if (Object.hasOwn(source, "materialProfileId")
    && source.materialProfileId !== null
    && (typeof source.materialProfileId !== "string" || !UUID_PATTERN.test(source.materialProfileId))) {
    addError(`${at}.materialProfileId`, "INVALID_UUID", "材料档案 id 必须是 UUID 或 null。");
  }

  if (!Number.isInteger(source.sampleCount) || source.sampleCount < MIN_MEASURED_SAMPLE_COUNT) {
      addError(
        `${at}.sampleCount`,
        "INVALID_SAMPLE_COUNT",
        `实测来源必须记录样本数量，且不少于 ${MIN_MEASURED_SAMPLE_COUNT} 个——单个样本是一次观测，不是结论。`
      );
    }
  } else if (!Object.hasOwn(source, "sampleCount")) {
    // 与数量字段同一条规矩：缺席和为空不是一回事，已发布的 Schema 也把它列为必需。
    addError(
      `${at}.sampleCount`,
      "INVALID_SAMPLE_COUNT",
      "非实测来源必须把样本数量显式写成 null，不能整键省略。"
    );
  } else if (source.sampleCount !== null) {
    addError(
      `${at}.sampleCount`,
      "UNEXPECTED_SAMPLE_COUNT",
      "非实测来源没有样本数量，必须显式写成 null，不能借样本数量制造可信感。"
    );
  }
}

const REFERENCE_CONDITION_FIELDS = new Set([
  "stitchesPer10cm",
  "roundsPer10cm",
  "hookSizeMm",
  // PRD 13.5 的 B 要求「同材料」。系数表记不下这一点的话，B 只能说明
  // 「来自实测样片」，说不出「拿同一团线量的」——所以留一个位置给它。
  "materialProfileId",
  "source"
]);

/**
 * 系数是在什么条件下测出来的。
 * PRD 13.2 的公式里有 gauge 修正与钩针修正两项，而修正规则本身是领域决策——
 * 不知道系数的测量条件就无从谈起。所以这里要求把条件记下来：
 * 本次条件与它不同时，引擎如实说算不了，而不是悄悄按 1 处理。
 */
function validateReferenceConditionsInto(conditions, addError) {
  if (conditions === null || conditions === undefined) return;
  if (!isPlainObject(conditions)) {
    addError("referenceConditions", "INVALID_REFERENCE_CONDITIONS", "测量条件必须是结构化对象或 null。");
    return;
  }
  for (const field of Object.keys(conditions)) {
    if (!REFERENCE_CONDITION_FIELDS.has(field)) {
      addError(`referenceConditions.${field}`, "UNKNOWN_FIELD", "测量条件包含不支持的字段。");
    }
  }
  for (const field of ["stitchesPer10cm", "roundsPer10cm", "hookSizeMm"]) {
    const entry = conditions[field];
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry <= 0) {
      addError(
        `referenceConditions.${field}`,
        "INVALID_REFERENCE_CONDITIONS",
        `${field} 必须是正数——不知道系数测于什么条件，就无法判断它能否用于本次。`
      );
    }
  }
  // 材料档案可以不填——很多研究基线的系数确实说不清是哪一团线量的。
  // 但填了就必须合法；填不出来的后果是 B 级只能声称「来自实测样片」，
  // 不能声称「同材料」（见 src/verified-confidence.mjs 的提醒）。
  if (Object.hasOwn(conditions, "materialProfileId")
    && conditions.materialProfileId !== null
    && (typeof conditions.materialProfileId !== "string"
      || !UUID_PATTERN.test(conditions.materialProfileId))) {
    addError(
      "referenceConditions.materialProfileId",
      "INVALID_UUID",
      "材料档案 id 必须是 UUID 或 null。"
    );
  }

  // 条件本身也要有出处，否则它只是一句声称。
  if (!isUsableSource(conditions.source)) {
    validateSourceInto(
      isPlainObject(conditions.source) ? conditions.source : {},
      addError,
      "referenceConditions.source"
    );
  }
}

const STUFFING_LEVELS = ["light", "standard", "firm"];
const STUFFING_REFERENCE_FIELDS = new Set(["stuffingLevel", "source"]);

/**
 * 填充密度是在什么填充程度下测出来的。
 * 松填和紧填差的不是一点点，拿标准填的系数去算紧填需要一条换算规则，
 * 而那条规则和 gauge 修正一样还不存在——所以这里只记条件，由引擎在不匹配时拒绝。
 */
/**
 * 「误差多少算对上了」的阈值。可以没有——没有就判不了置信 A，
 * 但绝不在代码里挑一个看起来合理的数替领域顾问做决定。
 */
function validateVerificationToleranceInto(tolerance, addError) {
  if (tolerance === null || tolerance === undefined) return;
  if (!isPlainObject(tolerance)) {
    addError("verificationTolerance", "INVALID_TOLERANCE", "容许误差必须是结构化对象或 null。");
    return;
  }
  for (const field of Object.keys(tolerance)) {
    if (!VERIFICATION_TOLERANCE_FIELDS.has(field)) {
      addError(`verificationTolerance.${field}`, "UNKNOWN_FIELD", "容许误差包含不支持的字段。");
    }
  }
  if (!Number.isFinite(tolerance.maxMeanAbsoluteErrorPercent)
    || tolerance.maxMeanAbsoluteErrorPercent <= 0
    || tolerance.maxMeanAbsoluteErrorPercent > 100) {
    addError(
      "verificationTolerance.maxMeanAbsoluteErrorPercent",
      "INVALID_TOLERANCE",
      "容许误差必须是 0 到 100 之间的百分数。"
    );
  }
  // 阈值和系数一样要带来源：一个没有出处的阈值就是一个猜出来的数。
  if (!isUsableSource(tolerance.source)) {
    validateSourceInto(
      isPlainObject(tolerance.source) ? tolerance.source : {},
      addError,
      "verificationTolerance.source"
    );
  }
}

function validateStuffingReferenceInto(reference, addError) {
  if (reference === null || reference === undefined) return;
  if (!isPlainObject(reference)) {
    addError("stuffingReference", "INVALID_STUFFING_REFERENCE", "填充参考条件必须是结构化对象或 null。");
    return;
  }
  for (const field of Object.keys(reference)) {
    if (!STUFFING_REFERENCE_FIELDS.has(field)) {
      addError(`stuffingReference.${field}`, "UNKNOWN_FIELD", "填充参考条件包含不支持的字段。");
    }
  }
  if (!STUFFING_LEVELS.includes(reference.stuffingLevel)) {
    addError(
      "stuffingReference.stuffingLevel",
      "INVALID_STUFFING_REFERENCE",
      `填充程度必须是 ${STUFFING_LEVELS.join("、")} 之一。`
    );
  }
  if (!isUsableSource(reference.source)) {
    validateSourceInto(
      isPlainObject(reference.source) ? reference.source : {},
      addError,
      "stuffingReference.source"
    );
  }
}

export function validateCoefficientTable(input) {
  const value = normalize(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_COEFFICIENT_TABLE", "系数表必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!COEFFICIENT_TABLE_FIELDS.has(field)) {
      addError(field, "UNKNOWN_FIELD", "系数表包含不支持的字段。");
    }
  }

  if (value.schemaVersion !== "2.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "系数表版本必须是 2.0.0。");
  }
  // 系数表不可变：改一个数值就是一个新的公式版本。版本号缺失时，算出来的 BOM 无从追溯。
  if (typeof value.bomFormulaVersion !== "string" || !VERSION_PATTERN.test(value.bomFormulaVersion)) {
    addError("bomFormulaVersion", "INVALID_FORMULA_VERSION", "公式版本必须是形如 1.0.0 的版本号。");
  }
  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_TIMESTAMP", "创建时间必须是 ISO-8601 UTC 时间戳。");
  }

  if (!isPlainObject(value.coefficients)) {
    addError("coefficients", "INVALID_COEFFICIENTS", "系数集合必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const key of Object.keys(value.coefficients)) {
    if (!COEFFICIENT_KEYS.includes(key)) {
      addError(`coefficients.${key}`, "UNKNOWN_FIELD", "系数集合包含不支持的系数键。");
    }
  }

  for (const key of COEFFICIENT_KEYS) {
    const at = `coefficients.${key}`;
    const entry = value.coefficients[key];
    // 少一项系数就意味着有一段公式无人认领，比填了空值更危险。
    if (!isPlainObject(entry)) {
      addError(at, "MISSING_COEFFICIENT", `缺少系数 ${labelOf(key)}，系数表必须列齐全部约定的系数键。`);
      continue;
    }
    for (const field of Object.keys(entry)) {
      if (!COEFFICIENT_FIELDS.has(field)) {
        addError(`${at}.${field}`, "UNKNOWN_FIELD", "系数条目包含不支持的字段。");
      }
    }
    if (typeof entry.unit !== "string" || entry.unit.length < 1) {
      addError(`${at}.unit`, "INVALID_UNIT", "系数必须写明单位，否则数值无法解读。");
    }

    const hasValue = entry.value !== null && entry.value !== undefined;
    if (hasValue && (typeof entry.value !== "number" || !Number.isFinite(entry.value) || entry.value <= 0)) {
      addError(`${at}.value`, "INVALID_COEFFICIENT_VALUE", "系数数值必须是正的有限数，未知时必须是 null。");
    }
    const hasSource = entry.source !== null && entry.source !== undefined;
    if (hasSource && !isPlainObject(entry.source)) {
      addError(`${at}.source`, "INVALID_SOURCE", "系数来源必须是结构化对象或 null。");
    } else if (hasSource) {
      validateSourceInto(entry.source, addError, `${at}.source`);
    }

    // 这两条是整个 Phase D 的地基：有数值必须有来源，有来源必须有数值。
    // 前者堵的是「填一个差不多的默认值让流程跑通」，后者堵的是来源与数值脱节的半成品。
    if (hasValue && !hasSource) {
      addError(
        `${at}.source`,
        "COEFFICIENT_WITHOUT_SOURCE",
        `${labelOf(key)} 填了数值却没有来源。没有来源的数值不是估算，是猜测。`
      );
    }
    if (!hasValue && hasSource) {
      addError(
        `${at}.value`,
        "SOURCE_WITHOUT_VALUE",
        `${labelOf(key)} 写了来源却没有数值，来源无从指向任何结论。`
      );
    }
  }

  validateReferenceConditionsInto(value.referenceConditions, addError);
  validateStuffingReferenceInto(value.stuffingReference, addError);
  validateVerificationToleranceInto(value.verificationTolerance, addError);

  return { ok: errors.length === 0, value, errors };
}

/**
 * 取一个系数。来源为空时返回不可用并指名缺的是哪一项，让调用方把缺失原样报给用户。
 * 系数键写错是程序错误，不是数据不足，所以直接抛——否则一个拼错的键会被当成
 * 「暂时没有数据」静默吞掉，最后变成一份少算了一整项、却看起来很正常的 BOM。
 */
export function resolveCoefficient(table, key) {
  if (!COEFFICIENT_KEYS.includes(key)) {
    throw new Error(`未知的系数键：${key}`);
  }
  const entry = isPlainObject(table) && isPlainObject(table.coefficients)
    ? table.coefficients[key]
    : null;
  // 判定必须和 validateCoefficientTable 完全一致，否则会出现「校验器判非法、
  // 取数却说可用」的裂缝——一份连公式版本都没有的表就能吐出数字，
  // 而 ADR-005 是拿「相同输入加相同公式版本」当可复算依据的。
  // 表整体合法 + 这一项确实有来源。表合法时「有值」与「有来源」互为充要条件，
  // 所以只看来源即可；但表本身不合法时，任何一项都不能拿来算。
  const usable = validateCoefficientTable(table).ok
    && isPlainObject(entry)
    && isUsableSource(entry.source);

  if (!usable) {
    return {
      key,
      usable: false,
      value: null,
      unit: isPlainObject(entry) && typeof entry.unit === "string" ? entry.unit : null,
      source: null,
      missing: `${labelOf(key)} 系数尚无来源`
    };
  }
  return {
    key,
    usable: true,
    value: entry.value,
    unit: entry.unit,
    source: entry.source,
    missing: null
  };
}

/**
 * 由一组来源推出整体置信等级，取最弱的一档。
 * A 永远推不出来：A 的定义是「当前锁定项目版本已完成合格称重和复核」，
 * 那是对成品的验证，不是对系数的验证，Phase E 才可能达到。
 */
export function confidenceForSources(sources, { materialProfileIds = null } = {}) {
  if (!Array.isArray(sources) || sources.length === 0) return "D";
  // 按下标逐个取，不用 every——它会跳过数组空洞，于是一个来源都没有的
  // new Array(n) 会被判成 B。而按系数键下标写 sources[i] 正是调用方最自然的写法。
  const entries = [];
  for (let index = 0; index < sources.length; index += 1) entries.push(sources[index]);
  if (!entries.every((source) => isUsableSource(source))) return "D";
  if (!entries.every((source) => source.kind === "measured-swatch")) return "C";

  // PRD 13.5 的 B 是「使用**同材料**、钩针和相近 gauge 的合格样本」。
  // 只看来源类型就判 B，等于让一个在棉线上量出来的系数替腈纶项目背书。
  // 所以 B 还要求每条来源都说清它是拿哪一团线量的，且那团线正是本项目在用的。
  //
  // 调用方没给材料时一律降到 C：宁可少说一档，也不说一句没有依据的话。
  if (!Array.isArray(materialProfileIds) || materialProfileIds.length === 0) return "C";
  const allowed = new Set(materialProfileIds);
  return entries.every((source) => allowed.has(source.materialProfileId)) ? "B" : "C";
}

/** 置信等级对应的展示状态。二者必须同步，否则界面会说出与数据不符的话。 */
export function statusForConfidence(level) {
  const index = CONFIDENCE_LEVELS.indexOf(level);
  return index === -1 ? null : BOM_STATUSES[index];
}

function confidenceRank(level) {
  return CONFIDENCE_LEVELS.indexOf(level);
}

function validateLockedInputsInto(lockedInputs, addError) {
  const at = "lockedInputs";
  if (!isPlainObject(lockedInputs)) {
    addError(at, "INVALID_LOCKED_INPUTS", "锁定输入必须是结构化对象，否则这份 BOM 无从复现。");
    return;
  }
  for (const field of Object.keys(lockedInputs)) {
    if (!LOCKED_INPUT_FIELDS.has(field)) {
      addError(`${at}.${field}`, "UNKNOWN_FIELD", "锁定输入包含不支持的字段。");
    }
  }
  for (const field of ["partPlanRevision", "paletteRevision"]) {
    if (!Number.isInteger(lockedInputs[field]) || lockedInputs[field] < 1) {
      addError(`${at}.${field}`, "INVALID_REVISION", `${field} 必须是不小于 1 的整数。`);
    }
  }

  // 没有图解就没有针法计数，也就没有任何用量可言。
  if (!Array.isArray(lockedInputs.patterns) || lockedInputs.patterns.length < 1) {
    addError(`${at}.patterns`, "MISSING_LOCKED_PATTERNS", "锁定输入必须至少包含一份图解。");
  } else {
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
      // jobId 只指向一次生成，图解内容仍可能被重算；锁定的是内容，所以必须带哈希。
      if (typeof pattern.patternSha256 !== "string" || !SHA256_PATTERN.test(pattern.patternSha256)) {
        addError(`${patternAt}.patternSha256`, "INVALID_HASH", "图解哈希必须是 64 位十六进制 SHA-256。");
      }
    });
  }

  if (typeof lockedInputs.coefficientsSha256 !== "string"
    || !SHA256_PATTERN.test(lockedInputs.coefficientsSha256)) {
    addError(
      `${at}.coefficientsSha256`,
      "INVALID_HASH",
      "必须锁下系数表的内容指纹，否则「这份 BOM 是拿哪一套系数算的」答不出来。"
    );
  }

  if (!Array.isArray(lockedInputs.materialProfiles)) {
    addError(`${at}.materialProfiles`, "INVALID_LOCKED_PROFILES", "锁定材料档案必须是列表，可以为空但必须存在。");
  } else {
    lockedInputs.materialProfiles.forEach((profile, index) => {
      const profileAt = `${at}.materialProfiles[${index}]`;
      if (!isPlainObject(profile)) {
        addError(profileAt, "INVALID_LOCKED_PROFILE", "锁定材料档案必须是结构化对象。");
        return;
      }
      for (const field of Object.keys(profile)) {
        if (!LOCKED_PROFILE_FIELDS.has(field)) {
          addError(`${profileAt}.${field}`, "UNKNOWN_FIELD", "锁定材料档案包含不支持的字段。");
        }
      }
      if (typeof profile.id !== "string" || !UUID_PATTERN.test(profile.id)) {
        addError(`${profileAt}.id`, "INVALID_UUID", "材料档案 id 必须是 UUID。");
      }
      if (!Number.isInteger(profile.revision) || profile.revision < 1) {
        addError(`${profileAt}.revision`, "INVALID_REVISION", "材料档案修订号必须是不小于 1 的整数。");
      }
    });
  }
}

/**
 * 辅料的购买方式与长度。
 *
 * 这里要分清两种 null：
 * - 按个数买的辅料**没有长度可言**——`totalLengthMm` 必须是 null，且这不算缺依据。
 * - 按长度买却没量的是**不知道**——这时必须给出理由，否则就是一个没人知道
 *   是「不适用」还是「漏了」的空值。
 */
function validateNotionPurchaseInto(item, at, addError) {
  if (item.kind !== "notion") return;

  const declared = item.purchasedBy;
  if (declared !== null && declared !== undefined
    && !["piece", "length"].includes(declared)) {
    addError(`${at}.purchasedBy`, "INVALID_PURCHASE_UNIT", "购买方式必须是 piece、length 或 null。");
    return;
  }

  const hasLength = Number.isFinite(item.totalLengthMm);
  if (declared === "length") {
    if (!Object.hasOwn(item, "totalLengthMm")) {
      addError(`${at}.totalLengthMm`, "MISSING_QUANTITY_FIELD", "totalLengthMm 必须存在，未知时显式写成 null。");
    } else if (!hasLength && (item.missing?.length ?? 0) === 0) {
      addError(`${at}.totalLengthMm`, "MISSING_WITHOUT_REASON", "按长度购买却没有长度，必须说明缺的是什么。");
    } else if (hasLength && !(item.totalLengthMm > 0)) {
      addError(`${at}.totalLengthMm`, "INVALID_LENGTH", "总长度必须是正数。");
    }
    return;
  }

  // 按个数买或还没声明：长度不适用，必须是 null。
  // 给它一个数就等于声称量过——而根本没有人量过。
  if (hasLength) {
    addError(
      `${at}.totalLengthMm`,
      "LENGTH_WITHOUT_PURCHASE_UNIT",
      "这条辅料不是按长度购买的，不该带总长度。"
    );
  }
}

function validateBomItemInto(item, addError, at) {
  if (!isPlainObject(item)) {
    addError(at, "INVALID_BOM_ITEM", "BOM 条目必须是结构化对象。");
    return null;
  }
  if (!BOM_ITEM_KINDS.includes(item.kind)) {
    addError(`${at}.kind`, "INVALID_ITEM_KIND", `条目类别必须是 ${BOM_ITEM_KINDS.join("、")} 之一。`);
    return null;
  }
  const allowed = BOM_ITEM_FIELDS_BY_KIND[item.kind];
  for (const field of Object.keys(item)) {
    if (!allowed.has(field)) {
      addError(`${at}.${field}`, "UNKNOWN_FIELD", `${item.kind} 条目不该有 ${field} 这个字段。`);
    }
  }

  // 没有映射到材料档案时是 null；不能拿任意一个档案顶上，那会直接算错克数。
  if (Object.hasOwn(item, "materialProfileId") && item.materialProfileId !== null
    && (typeof item.materialProfileId !== "string" || !UUID_PATTERN.test(item.materialProfileId))) {
    addError(`${at}.materialProfileId`, "INVALID_UUID", "材料档案 id 必须是 UUID 或 null。");
  }
  if (Object.hasOwn(item, "colorCode") && item.colorCode !== null
    && (typeof item.colorCode !== "string" || item.colorCode.length < 1)) {
    addError(`${at}.colorCode`, "INVALID_COLOR_CODE", "色号必须是非空文本或 null。");
  }
  if (item.kind === "notion") {
    if (typeof item.accessoryId !== "string" || !SLUG_PATTERN.test(item.accessoryId)) {
      addError(`${at}.accessoryId`, "INVALID_ACCESSORY_ID", "辅料必须指明它对应设计里的哪一项。");
    }
    if (typeof item.name !== "string" || item.name.length < 1) {
      addError(`${at}.name`, "INVALID_ACCESSORY_NAME", "辅料名称必须是非空文本。");
    }
    // 数出来的个数是确定的，所以它必须是个数，不能是 null。
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      addError(`${at}.quantity`, "INVALID_ACCESSORY_QUANTITY", "辅料数量必须是正整数。");
    }
    if (typeof item.specification !== "string") {
      addError(`${at}.specification`, "INVALID_ACCESSORY_SPEC", "辅料规格必须是文本，可以为空串。");
    }
  }
  if (Object.hasOwn(item, "partIds")
    && (!Array.isArray(item.partIds) || item.partIds.some((id) => !SLUG_PATTERN.test(String(id))))) {
    addError(`${at}.partIds`, "INVALID_PART_IDS", "部件清单必须是部件 id 的列表。");
  }
  if (Object.hasOwn(item, "paletteId") && item.paletteId !== null
    && !SLUG_PATTERN.test(String(item.paletteId))) {
    addError(`${at}.paletteId`, "INVALID_PALETTE_ID", "设计色 id 不合法。");
  }

  const quantityFields = ITEM_QUANTITY_FIELDS_BY_KIND[item.kind];
  for (const field of quantityFields) {
    const entry = item[field];
    // 「缺席」和「为空」不是一回事：缺席的字段在 JSON 里看不见，
    // 读的人无从判断它是没算还是被漏掉了。空值必须显式写成 null。
    if (!Object.hasOwn(item, field)) {
      addError(`${at}.${field}`, "MISSING_QUANTITY_FIELD", `${field} 必须存在，未知时显式写成 null。`);
      continue;
    }
    if (entry === null || entry === undefined) continue;
    if (field === "purchaseUnits") {
      // 购买团数是「去店里买几团」，只能是向上取整后的正整数；小数或零都不是可执行的结论。
      if (!Number.isInteger(entry) || entry < 1) {
        addError(
          `${at}.purchaseUnits`,
          "INVALID_PURCHASE_UNITS",
          "购买团数必须是向上取整后不小于 1 的整数，未知时为 null。"
        );
      }
    } else if (!isNonNegativeNumber(entry)) {
      addError(`${at}.${field}`, "INVALID_QUANTITY", `${field} 必须是非负的有限数，未知时为 null。`);
    }
  }

  if (!CONFIDENCE_LEVELS.includes(item.confidence)) {
    addError(`${at}.confidence`, "INVALID_CONFIDENCE", "条目置信等级必须是 D、C、B、A 之一。");
  } else if (item.confidence === "A") {
    // A 的定义是「当前锁定项目版本已完成合格称重和复核」，那是对成品的验证。
    // confidenceForSources 推不出 A，契约也不能让它被直接填进来——
    // 否则一份连实测来源都没有的 BOM 可以自称实物已验证。
    addError(
      `${at}.confidence`,
      "CONFIDENCE_NOT_DERIVABLE",
      "置信等级 A 需要实物称重与复核，本阶段无法得出，不能直接写入。"
    );
  }

  let missingCount = null;
  if (!Array.isArray(item.missing)) {
    addError(`${at}.missing`, "INVALID_MISSING", "缺失项必须是文本列表，可以为空但必须存在。");
  } else {
    if (item.missing.length > MAX_MISSING_REASONS) {
      addError(`${at}.missing`, "TOO_MANY_MISSING", `缺失项最多 ${MAX_MISSING_REASONS} 条。`);
    }
    item.missing.forEach((reason, index) => {
      if (typeof reason !== "string" || reason.length < 1 || reason.length > MAX_MISSING_REASON_LENGTH) {
        addError(
          `${at}.missing[${index}]`,
          "INVALID_MISSING",
          `每条缺失说明必须是 1 至 ${MAX_MISSING_REASON_LENGTH} 个字符。`
        );
      }
    });
    missingCount = item.missing.length;
  }

  const hasNull = quantityFields.some((field) => item[field] === null || item[field] === undefined);
  const hasValue = quantityFields.some((field) => item[field] !== null && item[field] !== undefined);

  if (missingCount !== null) {
    // 空位必须说明缺什么。一个不解释自己为什么是空的空位，用户只会当成「还没算完」。
    if (hasNull && missingCount === 0) {
      addError(`${at}.missing`, "MISSING_WITHOUT_REASON", "有数值为空却没有说明缺的是什么。");
    }
    // 反过来，算得出数值就说明依赖都齐了，此时还声称缺东西是自相矛盾。
    if (hasValue && missingCount > 0) {
      addError(`${at}.missing`, "VALUE_WITH_MISSING", "已经给出数值的条目不该同时声称缺少依据。");
    }
  }

  // 计划第 2 节：任一系数来源为空，该项就必须降为 D。反过来说，
  // 一个还在报缺失的条目不能自称「未校准估算」——界面会显示成已经算过一轮的样子。
  if (missingCount !== null && missingCount > 0 && item.confidence !== "D") {
    addError(
      `${at}.confidence`,
      "MISSING_REQUIRES_INCOMPLETE",
      "还在报缺失依据的条目，置信等级必须是 D「规格不完整」。"
    );
  }

  // 这是「加了免责声明照样显示购买量」的形态，必须在契约层就堵死：
  // 用户不会读免责声明，他会照着克数和团数去买线。
  if (item.confidence === "D"
    && ((item.estimatedGrams !== null && item.estimatedGrams !== undefined)
      || (item.purchaseUnits !== null && item.purchaseUnits !== undefined))) {
    addError(
      `${at}.confidence`,
      "VALUE_AT_INCOMPLETE_CONFIDENCE",
      "置信等级 D 表示规格不完整，此时不得给出克数或购买团数。"
    );
  }
  // 包装取整得有一个被取整的对象。没有克数的团数是凭空来的。
  const gramsMissing = item.estimatedGrams === null || item.estimatedGrams === undefined;
  if (item.purchaseUnits !== null && item.purchaseUnits !== undefined && gramsMissing) {
    addError(
      `${at}.purchaseUnits`,
      "UNITS_WITHOUT_GRAMS",
      "有购买团数就必须有克数，团数由克数按包装规格向上取整而来。"
    );
  }

  return CONFIDENCE_LEVELS.includes(item.confidence) ? item.confidence : null;
}

export function validateBomRevision(input) {
  const value = normalize(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_BOM_REVISION", "BOM 修订必须是结构化对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!BOM_FIELDS.has(field)) {
      addError(field, "UNKNOWN_FIELD", "BOM 修订包含不支持的字段。");
    }
  }

  if (value.schemaVersion !== "2.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "BOM 修订版本必须是 2.0.0。");
  }
  for (const field of ["id", "projectId"]) {
    if (typeof value[field] !== "string" || !UUID_PATTERN.test(value[field])) {
      addError(field, "INVALID_UUID", `${field} 必须是 UUID。`);
    }
  }
  if (!Number.isInteger(value.revision) || value.revision < 1) {
    addError("revision", "INVALID_REVISION", "修订号必须是不小于 1 的整数。");
  }
  // 换了公式版本的 BOM 与旧的不可比较，所以版本号是复现链条上不能省的一环。
  if (typeof value.bomFormulaVersion !== "string" || !VERSION_PATTERN.test(value.bomFormulaVersion)) {
    addError("bomFormulaVersion", "INVALID_FORMULA_VERSION", "公式版本必须是形如 1.0.0 的版本号。");
  }
  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_TIMESTAMP", "创建时间必须是 ISO-8601 UTC 时间戳。");
  }

  validateLockedInputsInto(value.lockedInputs, addError);

  const itemLevels = [];
  if (!Array.isArray(value.items)) {
    addError("items", "INVALID_BOM_ITEMS", "BOM 条目必须是列表。");
  } else if (value.items.length < 1) {
    addError("items", "EMPTY_BOM", "一份 BOM 至少要有一个条目。");
  } else {
    if (value.items.length > MAX_BOM_ITEMS) {
      addError("items", "TOO_MANY_BOM_ITEMS", `BOM 条目最多 ${MAX_BOM_ITEMS} 条。`);
    }
    value.items.forEach((item, index) => {
      const level = validateBomItemInto(item, addError, `items[${index}]`);
      validateNotionPurchaseInto(item, `items[${index}]`, addError);
      if (level !== null) itemLevels.push(level);
    });
  }

  if (value.confidence === "A") {
    addError(
      "confidence",
      "CONFIDENCE_NOT_DERIVABLE",
      "置信等级 A 需要实物称重与复核，本阶段无法得出，不能直接写入。"
    );
  }
  if (!CONFIDENCE_LEVELS.includes(value.confidence)) {
    addError("confidence", "INVALID_CONFIDENCE", "整体置信等级必须是 D、C、B、A 之一。");
  } else if (itemLevels.length > 0) {
    // 一项没校准，整份 BOM 就没校准。整体等级取最弱的一档，不允许被平均掉。
    const weakest = itemLevels.reduce(
      (lowest, level) => (confidenceRank(level) < confidenceRank(lowest) ? level : lowest)
    );
    if (confidenceRank(value.confidence) > confidenceRank(weakest)) {
      addError(
        "confidence",
        "CONFIDENCE_ABOVE_WEAKEST",
        `整体置信等级不得高于最弱的条目（${weakest} 级）。`
      );
    }
  }

  if (!BOM_STATUSES.includes(value.status)) {
    addError("status", "INVALID_STATUS", `展示状态必须是 ${BOM_STATUSES.join("、")} 之一。`);
  } else if (CONFIDENCE_LEVELS.includes(value.confidence)
    && value.status !== statusForConfidence(value.confidence)) {
    addError(
      "status",
      "STATUS_CONFIDENCE_MISMATCH",
      `展示状态必须与置信等级一致，${value.confidence} 级对应「${statusForConfidence(value.confidence)}」。`
    );
  }

  return { ok: errors.length === 0, value, errors };
}
