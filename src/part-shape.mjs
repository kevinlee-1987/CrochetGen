// PartShape 轮廓契约（F-01）：部件的造型描述。
//
// 一个部件是一个旋转体：沿 mainAxis 从 t=0 到 t=1，每个 t 上给出半径。
// 球、椭球、胶囊、锥、水滴、梨、束腰——全是同一条曲线的不同形状，
// 加一种形状不需要加代码（ADR-007 第 1 条）。
//
// 这份契约不是防御性编程。F-02 的生成器之所以敢说「产出的网格必过门禁」，
// 靠的就是这里挡住了所有生成不出闭合体的输入：
//
// - 封口端的半径不为 0 → 会漏出一圈开放边；
// - 中途半径收到 0 → 把一个体断成两个，门禁会判 resplit；
// - t 不单调 → 环与环之间的三角形会翻面。
//
// 放松任何一条，「水密性是构造保证的」这句话就不成立了。

export const CAP_KINDS = Object.freeze(["closed", "open"]);
export const SHAPE_SOURCES = Object.freeze(["ai-suggested", "user-entered", "user-confirmed"]);
export const MAIN_AXES = Object.freeze(["x", "y", "z"]);

export const MIN_PROFILE_POINTS = 2;
export const MAX_PROFILE_POINTS = 64;
export const MAX_SHAPES = 40;
export const MAX_LENGTH_MM = 2000;
export const MAX_RADIUS_MM = 1000;

/**
 * 目标尺寸按毫米取整带来的误差。
 *
 * **这不是一个可调的阈值**，是取整这件事本身：一份记成 92 毫米的尺寸，
 * 真实值可能落在 91.5 到 92.5 之间。和 ADR-006 里「称了两次所以容差是两倍精度」
 * 一样，这个数来自事实而非选择。
 */
export const DIMENSION_TOLERANCE_MM = 0.5;

// x → y → z 循环。保持右手序，也让「主轴之外的两个轴」有唯一确定的顺序。
const AXIS_CYCLE = ["x", "y", "z"];

/** 主轴之外的两个轴，按 x→y→z 循环取。 */
export function crossSectionAxes(mainAxis) {
  const index = AXIS_CYCLE.indexOf(mainAxis);
  if (index === -1) return [];
  return [AXIS_CYCLE[(index + 1) % 3], AXIS_CYCLE[(index + 2) % 3]];
}

const REVISION_FIELDS = new Set([
  "schemaVersion",
  "id",
  "projectId",
  "revision",
  "designRevision",
  "shapes",
  "suggestedBy",
  "createdAt"
]);
const SUGGESTED_BY_FIELDS = new Set(["provider", "model", "promptVersion", "promptSha256"]);
const SHAPE_FIELDS = new Set([
  "partId",
  "mainAxis",
  "lengthMm",
  "crossSection",
  "profile",
  "caps",
  "source"
]);
const PROFILE_POINT_FIELDS = new Set(["t", "radiusMm"]);
const CAP_FIELDS = new Set(["start", "end"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

function rejectUnknownFields(value, allowed, at, addError) {
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) {
      addError(at ? `${at}.${field}` : field, "UNKNOWN_FIELD", "包含不支持的字段。");
    }
  }
}

const round3 = (value) => Math.round(value * 1000) / 1000;

/**
 * 校验一条轮廓，并回传它的最大半径（尺寸比对要用）。
 * 拿不到最大半径时返回 null——那说明轮廓本身就不合法，比对无从谈起。
 */
function validateProfileInto(shape, at, addError) {
  const { profile, caps } = shape;
  if (!Array.isArray(profile)) {
    addError(`${at}.profile`, "INVALID_PROFILE", "轮廓必须是控制点列表。");
    return null;
  }
  if (profile.length < MIN_PROFILE_POINTS) {
    addError(`${at}.profile`, "PROFILE_TOO_SHORT", `轮廓至少要 ${MIN_PROFILE_POINTS} 个控制点。`);
    return null;
  }
  if (profile.length > MAX_PROFILE_POINTS) {
    addError(`${at}.profile`, "PROFILE_TOO_LONG", `轮廓最多 ${MAX_PROFILE_POINTS} 个控制点。`);
    return null;
  }

  let usable = true;
  let previousT = null;
  let maxRadius = 0;

  profile.forEach((point, index) => {
    const pointAt = `${at}.profile[${index}]`;
    if (!isPlainObject(point)) {
      addError(pointAt, "INVALID_PROFILE_POINT", "控制点必须是结构化对象。");
      usable = false;
      return;
    }
    rejectUnknownFields(point, PROFILE_POINT_FIELDS, pointAt, addError);

    if (!Number.isFinite(point.t) || point.t < 0 || point.t > 1) {
      addError(`${pointAt}.t`, "INVALID_T", "t 必须落在 0 与 1 之间。");
      usable = false;
    } else {
      // 首尾必须锚在 0 和 1 上：轮廓描述的是整个部件，不是它的一段。
      const isFirst = index === 0;
      const isLast = index === profile.length - 1;
      if ((isFirst && point.t !== 0) || (isLast && point.t !== 1)) {
        addError(
          `${pointAt}.t`,
          "PROFILE_NOT_ANCHORED",
          "轮廓必须从 t=0 开始、到 t=1 结束——它描述的是整个部件。"
        );
        usable = false;
      } else if (previousT !== null && point.t <= previousT) {
        // 不单调的话，环与环之间的三角形会翻面。
        addError(`${pointAt}.t`, "PROFILE_NOT_MONOTONIC", "t 必须严格递增。");
        usable = false;
      }
      previousT = point.t;
    }

    if (!Number.isFinite(point.radiusMm) || point.radiusMm < 0 || point.radiusMm > MAX_RADIUS_MM) {
      addError(`${pointAt}.radiusMm`, "INVALID_RADIUS", `半径必须落在 0 与 ${MAX_RADIUS_MM} 毫米之间。`);
      usable = false;
      return;
    }
    maxRadius = Math.max(maxRadius, point.radiusMm);

    const isEnd = index === 0 || index === profile.length - 1;
    if (isEnd) {
      const cap = index === 0 ? caps?.start : caps?.end;
      if (cap === "closed" && point.radiusMm !== 0) {
        addError(
          `${pointAt}.radiusMm`,
          "CAP_RADIUS_MISMATCH",
          "封口端的半径必须是 0——半径不为 0 的封口会漏出一圈开放边。"
        );
        usable = false;
      }
      if (cap === "open" && point.radiusMm === 0) {
        addError(
          `${pointAt}.radiusMm`,
          "CAP_RADIUS_MISMATCH",
          "开口端的半径必须大于 0——半径为 0 的开口是一个点，不是开口。"
        );
        usable = false;
      }
      return;
    }

    // 中途收到 0 会把一个体断成两个，门禁会判 resplit。
    if (point.radiusMm === 0) {
      addError(
        `${pointAt}.radiusMm`,
        "INVALID_RADIUS",
        "轮廓中间的半径必须大于 0——收到 0 等于把一个体断成两个。"
      );
      usable = false;
    }
  });

  return usable && maxRadius > 0 ? maxRadius : null;
}

function validateCrossSectionInto(shape, at, addError) {
  const { crossSection, mainAxis } = shape;
  if (!isPlainObject(crossSection)) {
    addError(`${at}.crossSection`, "INVALID_CROSS_SECTION", "横截面比例必须是结构化对象。");
    return null;
  }
  const expected = crossSectionAxes(mainAxis);
  if (expected.length === 0) return null;

  const keys = Object.keys(crossSection).sort();
  if (keys.join(",") !== [...expected].sort().join(",")) {
    // 按轴名写而不是按位置写，校验器才检查得了（ADR-007 第 2 条）。
    addError(
      `${at}.crossSection`,
      "CROSS_SECTION_AXES_MISMATCH",
      `主轴是 ${mainAxis}，横截面必须正好给出 ${expected.join("、")} 两个方向的比例。`
    );
    return null;
  }

  let usable = true;
  for (const axis of expected) {
    if (!Number.isFinite(crossSection[axis]) || crossSection[axis] <= 0 || crossSection[axis] > 10) {
      addError(`${at}.crossSection.${axis}`, "INVALID_CROSS_SECTION", "横截面比例必须是正数。");
      usable = false;
    }
  }
  return usable ? expected : null;
}

/**
 * 轮廓与目标尺寸的比对（ADR-007 第 3 条）。
 *
 * 这是**刻意的冗余**：两处独立填写、系统比对，是唯一能发现抄错的地方。
 * 对不上就报出差多少毫米，绝不拿其中一个去覆盖另一个。
 */
function validateDimensionsInto(shape, at, { maxRadius, axes, dimensions }, addError) {
  if (maxRadius === null || axes === null || !dimensions) return false;

  const mismatched = [];
  for (const axis of axes) {
    const expected = dimensions[axis];
    if (!Number.isFinite(expected)) continue;
    const derived = 2 * maxRadius * shape.crossSection[axis];
    const difference = Math.abs(derived - expected);
    if (difference > DIMENSION_TOLERANCE_MM) {
      mismatched.push(`${axis} 轴：轮廓算出 ${round3(derived)} 毫米，设计写的是 ${expected} 毫米，`
        + `差 ${round3(difference)} 毫米`);
    }
  }

  if (mismatched.length > 0) {
    addError(
      `${at}.profile`,
      "DIMENSION_MISMATCH",
      `轮廓与设计规格的目标尺寸对不上——${mismatched.join("；")}。`
      + "两处说的是同一件事，对不上说明其中一处抄错了，请核对后再确认。"
    );
    return false;
  }
  return true;
}

/**
 * 建议这一版轮廓的是谁（F-09）。
 *
 * 创意那条路把谱系挂在助手消息上，轮廓这条路没有对话，只能落在修订本身。
 * **有 ai-suggested 的轮廓就必须说得出是谁建议的**——否则「这一版轮廓是哪一版
 * 提示词出来的」事后答不出来，而那个问题将来一定会被问到。
 *
 * 指纹允许为空：假 provider 没有提示词，让它编一个出来等于给这个问题一个假答案。
 * 空表示「没有提示词」，不是「不知道」。
 */
function validateSuggestedByInto(value, addError) {
  const lineage = value.suggestedBy;
  const hasSuggested = Array.isArray(value.shapes)
    && value.shapes.some((shape) => isPlainObject(shape) && shape.source === "ai-suggested");

  if (lineage === undefined) {
    if (hasSuggested) {
      addError(
        "suggestedBy",
        "SUGGESTION_LINEAGE_MISSING",
        "这一版里有 AI 建议的轮廓，必须记下是哪个厂商、哪个型号、哪一版提示词建议的。"
      );
    }
    return;
  }

  if (!isPlainObject(lineage)) {
    addError("suggestedBy", "INVALID_SUGGESTION_LINEAGE", "建议来源必须是结构化对象。");
    return;
  }
  rejectUnknownFields(lineage, SUGGESTED_BY_FIELDS, "suggestedBy", addError);

  for (const field of ["provider", "model", "promptVersion"]) {
    if (typeof lineage[field] !== "string" || lineage[field].trim() === "" || lineage[field].length > 100) {
      addError(`suggestedBy.${field}`, "INVALID_SUGGESTION_LINEAGE", `${field} 必须是 1 至 100 个字符的文本。`);
    }
  }
  if (lineage.promptSha256 !== null && !SHA256_PATTERN.test(String(lineage.promptSha256 ?? ""))) {
    addError(
      "suggestedBy.promptSha256",
      "INVALID_PROMPT_SHA256",
      "提示词指纹必须是 64 位十六进制，或为空表示这个 provider 没有提示词。"
    );
  }
}

/**
 * 校验一份 PartShape 修订。
 *
 * `options.targetDimensions`：`{ [partId]: { x, y, z } }`，来自已确认的部件计划。
 * **拿不到就不做这项比对**，并在 `checkedDimensions` 里如实说哪些部件比过了——
 * 不能默默通过，也不能编一个尺寸出来比。
 */
export function validatePartShapeRevision(input, { targetDimensions = null } = {}) {
  const value = input;
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });
  const checkedDimensions = [];

  if (!isPlainObject(value)) {
    addError("$", "INVALID_PART_SHAPE_REVISION", "轮廓修订必须是结构化对象。");
    return { ok: false, value, errors, checkedDimensions };
  }
  rejectUnknownFields(value, REVISION_FIELDS, "", addError);

  if (value.schemaVersion !== "1.0.0") {
    addError("schemaVersion", "INVALID_SCHEMA_VERSION", "轮廓修订的契约版本必须是 1.0.0。");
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
  if (!isIsoTimestamp(value.createdAt)) {
    addError("createdAt", "INVALID_TIMESTAMP", "创建时间必须是 ISO-8601 UTC 时间戳。");
  }

  if (!Array.isArray(value.shapes)) {
    addError("shapes", "INVALID_SHAPES", "轮廓列表必须是数组。");
    return { ok: false, value, errors, checkedDimensions };
  }
  if (value.shapes.length === 0) {
    addError("shapes", "EMPTY_SHAPES", "一条轮廓都没有，这不是一份有意义的修订。");
    return { ok: false, value, errors, checkedDimensions };
  }
  if (value.shapes.length > MAX_SHAPES) {
    addError("shapes", "TOO_MANY_SHAPES", `轮廓最多 ${MAX_SHAPES} 条。`);
    return { ok: false, value, errors, checkedDimensions };
  }

  const seen = new Set();
  value.shapes.forEach((shape, index) => {
    const at = `shapes[${index}]`;
    if (!isPlainObject(shape)) {
      addError(at, "INVALID_SHAPE", "轮廓必须是结构化对象。");
      return;
    }
    rejectUnknownFields(shape, SHAPE_FIELDS, at, addError);

    if (typeof shape.partId !== "string" || !SLUG_PATTERN.test(shape.partId)) {
      addError(`${at}.partId`, "INVALID_PART_ID", "部件 id 必须是合法 id。");
    } else if (seen.has(shape.partId)) {
      addError(`${at}.partId`, "DUPLICATE_SHAPE", "同一个部件不能给两条轮廓。");
    } else {
      seen.add(shape.partId);
      if (targetDimensions && !Object.hasOwn(targetDimensions, shape.partId)) {
        // 轮廓不能凭空描述一个设计里没有的部件。
        addError(`${at}.partId`, "UNKNOWN_PART", `设计里没有部件「${shape.partId}」。`);
      }
    }

    if (!MAIN_AXES.includes(shape.mainAxis)) {
      addError(`${at}.mainAxis`, "INVALID_MAIN_AXIS", "主轴必须是 x、y 或 z。");
    }
    if (!Number.isFinite(shape.lengthMm) || shape.lengthMm <= 0 || shape.lengthMm > MAX_LENGTH_MM) {
      addError(
        `${at}.lengthMm`,
        "INVALID_LENGTH",
        "部件长度必须是正数——它是 t 从 0 到 1 映射到的那段距离。"
      );
    }
    if (!SHAPE_SOURCES.includes(shape.source)) {
      addError(`${at}.source`, "INVALID_SOURCE", "来源必须是 ai-suggested、user-entered 或 user-confirmed。");
    }

    if (!isPlainObject(shape.caps)) {
      addError(`${at}.caps`, "INVALID_CAP", "封口方式必须是结构化对象。");
    } else {
      rejectUnknownFields(shape.caps, CAP_FIELDS, `${at}.caps`, addError);
      for (const end of ["start", "end"]) {
        if (!CAP_KINDS.includes(shape.caps[end])) {
          addError(`${at}.caps.${end}`, "INVALID_CAP", "封口方式必须是 closed 或 open。");
        }
      }
    }

    const axes = validateCrossSectionInto(shape, at, addError);
    const maxRadius = validateProfileInto(shape, at, addError);

    const dimensions = targetDimensions?.[shape.partId] ?? null;
    if (dimensions && validateDimensionsInto(shape, at, { maxRadius, axes, dimensions }, addError)) {
      checkedDimensions.push(shape.partId);
    }
  });

  validateSuggestedByInto(value, addError);

  return { ok: errors.length === 0, value, errors, checkedDimensions: checkedDimensions.sort() };
}
