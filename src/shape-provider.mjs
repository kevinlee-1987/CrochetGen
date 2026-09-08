// F-09：AI 建议轮廓走的那条路——和创意建议同一套「建议 → 人确认」的规矩。
//
// 这一层只做三件事：把请求整理成模型看得懂的样子、把模型返回的东西**当作不可信**
// 逐条过一遍 PartShape 契约、给整次调用套上超时与取消。
//
// 轮廓比创意规格更要紧一点：它直接决定要钩多大的东西，而一条编出来的轮廓
// 和一条真实的轮廓在数据里看起来一模一样。所以这里没有「差不多能用」这一档——
// 一条不合契约，整份拒绝。
//
// **来源不在这一层出现。** 模型自报 `user-confirmed` 就绕过了确认门，
// 而它没有资格陈述「这份数据怎么来的」这个事实——它就是那个来源本身。
// 盖章在服务层落盘时做，这里只负责把模型自报的那一份挡回去。

import { validatePartShapeRevision } from "./part-shape.mjs";
import { validateReferenceImages } from "./reference-image.mjs";

const PROBE_PROJECT_ID = "00000000-0000-4000-8000-000000000000";
const PROBE_TIMESTAMP = "2000-01-01T00:00:00.000Z";
const PROBE_LINEAGE = Object.freeze({
  provider: "probe",
  model: "probe",
  promptVersion: "probe",
  promptSha256: null
});

/** 一次建议里最多描述几个部件。和 PartShape 的 MAX_SHAPES 是同一个量级。 */
export const MAX_REQUEST_PARTS = 40;

export class ShapeProviderError extends Error {
  constructor(code, message, { statusCode = 502, fieldErrors = [] } = {}) {
    super(message);
    this.name = "ShapeProviderError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateShapeProviderRequest(input) {
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(input)) {
    addError("$", "INVALID_SHAPE_REQUEST", "轮廓请求必须是 JSON 对象。");
    return { ok: false, value: input, errors };
  }
  if (!isPlainObject(input.project) || typeof input.project.id !== "string"
    || !UUID_PATTERN.test(input.project.id)) {
    addError("project.id", "INVALID_SHAPE_REQUEST_PROJECT", "轮廓请求必须包含有效的项目 ID。");
  }
  if (input.design !== null && !isPlainObject(input.design)) {
    addError("design", "INVALID_SHAPE_REQUEST_DESIGN", "设计上下文必须为空或 JSON 对象。");
  }
  if (!Array.isArray(input.parts)) {
    addError("parts", "INVALID_SHAPE_REQUEST_PARTS", "部件清单必须是列表。");
  } else if (input.parts.length === 0) {
    // 一个部件都没有时不该发出这次调用：没有东西可以描述轮廓，
    // 而模型面对空清单一定会编一个出来。
    addError("parts", "EMPTY_SHAPE_REQUEST_PARTS", "部件清单为空，没有东西可以描述轮廓。");
  } else if (input.parts.length > MAX_REQUEST_PARTS) {
    addError("parts", "TOO_MANY_SHAPE_REQUEST_PARTS", `一次最多描述 ${MAX_REQUEST_PARTS} 个部件。`);
  } else {
    input.parts.forEach((part, index) => {
      if (!isPlainObject(part) || typeof part.partId !== "string" || !SLUG_PATTERN.test(part.partId)) {
        addError(`parts[${index}].partId`, "INVALID_SHAPE_REQUEST_PART", "部件 id 必须是合法 id。");
      }
    });
  }
  if (typeof input.locale !== "string" || input.locale.length < 2 || input.locale.length > 20) {
    addError("locale", "INVALID_SHAPE_REQUEST_LOCALE", "语言标识必须是 2 至 20 个字符的文本。");
  }
  if (typeof input.requestId !== "string" || input.requestId.trim().length < 1 || input.requestId.length > 120) {
    addError("requestId", "INVALID_SHAPE_REQUEST_ID", "请求 ID 必须是 1 至 120 个字符的文本。");
  }
  if (input.signal !== undefined && (!input.signal || typeof input.signal.aborted !== "boolean"
    || typeof input.signal.addEventListener !== "function")) {
    addError("signal", "INVALID_SHAPE_REQUEST_SIGNAL", "signal 必须是 AbortSignal。");
  }
  // 参考图（F-10）：图给的是形状，尺寸仍然以目标尺寸为准。
  errors.push(...validateReferenceImages(input.references).errors);

  return { ok: errors.length === 0, value: input, errors };
}

const RESULT_FIELDS = new Set([
  "provider", "model", "promptVersion", "promptSha256", "shapes", "missingInformation", "usage"
]);
/** 修订层的字段由服务端填写，模型给了也不算数——报出来而不是静默丢弃。 */
const REVISION_LEVEL_PATHS = new Set([
  "schemaVersion", "id", "projectId", "revision", "designRevision", "createdAt", "suggestedBy"
]);

export function validateShapeProviderResult(input) {
  const value = structuredClone(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (!isPlainObject(value)) {
    addError("$", "INVALID_PROVIDER_RESULT", "Provider 返回值必须是 JSON 对象。");
    return { ok: false, value, errors };
  }
  for (const field of Object.keys(value)) {
    if (!RESULT_FIELDS.has(field)) {
      addError(field, "UNKNOWN_PROVIDER_RESULT_FIELD", "Provider 返回值包含不支持的字段。");
    }
  }
  for (const field of ["provider", "model", "promptVersion"]) {
    if (typeof value[field] !== "string" || value[field].trim().length < 1 || value[field].length > 100) {
      addError(field, "INVALID_PROVIDER_METADATA", `${field} 必须是 1 至 100 个字符的文本。`);
    }
  }

  if (!Array.isArray(value.shapes)) {
    addError("shapes", "INVALID_PROVIDER_SHAPES", "轮廓必须是列表。");
  } else {
    value.shapes.forEach((shape, index) => {
      if (isPlainObject(shape) && Object.hasOwn(shape, "source")) {
        addError(
          `shapes[${index}].source`,
          "SERVER_OWNED_FIELD",
          "Provider 不能自报来源——来源是关于这份数据怎么来的事实，由服务端盖章。"
        );
      }
    });
    // 空清单是合法的：那正是「给不出来」该有的样子（ADR-007 第 5 条）。
    // 拿它去过 PartShape 契约只会撞上 EMPTY_SHAPES，而那条说的是另一件事。
    if (value.shapes.length > 0) {
      const probe = validatePartShapeRevision({
        schemaVersion: "1.0.0",
        id: PROBE_PROJECT_ID,
        projectId: PROBE_PROJECT_ID,
        revision: 1,
        designRevision: 1,
        // 盖上章再去过契约：契约要求 ai-suggested 的轮廓说得出是谁建议的，
        // 而那条谱系此刻还没生成——这里只借它检查轮廓本身。
        shapes: value.shapes.map((shape) => (
          isPlainObject(shape) ? { ...shape, source: "ai-suggested" } : shape
        )),
        suggestedBy: PROBE_LINEAGE,
        createdAt: PROBE_TIMESTAMP
      });
      for (const error of probe.errors) {
        if (REVISION_LEVEL_PATHS.has(error.path)) continue;
        // source 是我们自己盖上去的，它的错不该报给调用方。
        if (/^shapes\[\d+\]\.source$/.test(error.path)) continue;
        addError(error.path, error.code, error.message);
      }
    }
  }

  if (!Array.isArray(value.missingInformation)) {
    addError("missingInformation", "INVALID_MISSING_INFORMATION", "缺失信息必须是文本列表。");
  } else {
    value.missingInformation.forEach((item, index) => {
      if (typeof item !== "string" || item.trim().length < 1 || item.length > 120) {
        addError(`missingInformation[${index}]`, "INVALID_MISSING_INFORMATION_ITEM", "缺失信息必须是有效文本。");
      }
    });
  }

  if (value.usage !== null && value.usage !== undefined && !isPlainObject(value.usage)) {
    addError("usage", "INVALID_PROVIDER_USAGE", "usage 必须为空或 JSON 对象。");
  }
  // 指纹允许为空——假 provider 没有提示词。让它编一个出来，等于让
  // 「这一版轮廓是哪一版提示词出的」得到一个假答案。
  if (value.promptSha256 !== null && value.promptSha256 !== undefined
    && !/^[0-9a-f]{64}$/.test(value.promptSha256)) {
    addError("promptSha256", "INVALID_PROMPT_SHA256", "提示词指纹必须是 64 位十六进制或为空。");
  }

  return { ok: errors.length === 0, value, errors };
}

const AXES = ["x", "y", "z"];
const round3 = (value) => Math.round(value * 1000) / 1000;

/**
 * 两头收口的圆润轮廓：`半径 = R × sin(π × t)`，九个控制点。
 *
 * **采样密度不是随便取的。** F-11 收尾时实测过：用五个控制点折线近似的球
 * 契约通过、网格水密、门禁判 generatable，引擎却报
 * 「cannot normalize round 14 from 10 to 4 stitches」——
 * 折线在末段的收敛速率远快于真实球面，而钩针一圈最多减掉一半针数。
 * 九个点一次通过（ADR-007 已知边界）。
 */
function sineProfile(maxRadiusMm) {
  return Array.from({ length: 9 }, (_unused, index) => {
    const t = index / 8;
    return { t: round3(t), radiusMm: round3(maxRadiusMm * Math.sin(Math.PI * t)) };
  });
}

/**
 * 内置假数据（F-05 那三种状态里的第一种）。
 *
 * 它给出的是**尺寸对得上的旋转体**，不是随便一个球：轮廓与 targetDimensionsMm
 * 的比对是硬的，假 provider 给一份过不了校验的东西，本机开发就跑不通整条链路。
 */
export function createFakeShapeProvider() {
  return {
    /**
     * 自报「我是假的」。状态页要分清三种情况：接了真模型、在用内置假数据、
     * 注入了一个说不出是谁的 provider。把第二种说成第三种、或反过来，都会误导人。
     */
    describe: () => ({ vendor: "fake", model: "fixture-v1", promptVersion: "shape-v1", promptSha256: null }),

    async suggestDesignShapes({ parts = [], references = [] } = {}) {
      const shapes = [];
      const missingInformation = [];
      // 假数据读不了图。默默忽略掉会让人以为它被读过了。
      if (references.length > 0) {
        missingInformation.push(`参考图未被读取：当前使用内置假数据（共 ${references.length} 张）`);
      }

      for (const part of parts) {
        const dimensions = part?.targetDimensionsMm;
        const mainAxis = part?.mainAxis;
        if (!AXES.includes(mainAxis) || !isPlainObject(dimensions)
          || AXES.some((axis) => !Number.isFinite(dimensions[axis]) || dimensions[axis] <= 0)) {
          // 不塞一个球进去。缺主轴或缺尺寸的部件走人工填写那条路。
          missingInformation.push(`${part?.partId ?? "未知部件"}：缺主轴或目标尺寸，给不出轮廓`);
          continue;
        }
        const [first, second] = AXES.filter((axis) => axis !== mainAxis);
        const maxRadiusMm = dimensions[first] / 2;
        shapes.push({
          partId: part.partId,
          mainAxis,
          lengthMm: dimensions[mainAxis],
          crossSection: {
            [first]: 1,
            [second]: round3(dimensions[second] / dimensions[first])
          },
          profile: sineProfile(maxRadiusMm),
          caps: { start: "closed", end: "closed" }
        });
      }

      return {
        provider: "fake",
        model: "fixture-v1",
        promptVersion: "shape-v1",
        promptSha256: null,
        shapes,
        missingInformation,
        usage: null
      };
    }
  };
}

/**
 * 发起一次轮廓建议，套上超时与取消，并把返回值当作不可信的东西过一遍契约。
 *
 * 和 `requestCreativeSuggestion` 是同一套骨架——两处的失败语义必须一致，
 * 否则同一种故障在两条路上会给出两种答复。
 */
export async function requestShapeSuggestion({ provider, input, timeoutMs = 30_000 }) {
  if (!provider || typeof provider.suggestDesignShapes !== "function") {
    throw new TypeError("provider.suggestDesignShapes is required");
  }
  if (!isPlainObject(input)) throw new TypeError("input is required");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new TypeError("timeoutMs must be a positive number");

  const requestValidation = validateShapeProviderRequest(input);
  if (!requestValidation.ok) {
    throw new ShapeProviderError("SHAPE_PROVIDER_INVALID_REQUEST", "轮廓请求缺少必要的部件上下文。", {
      statusCode: 400,
      fieldErrors: requestValidation.errors
    });
  }

  const { signal: externalSignal, ...providerInput } = input;
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  let rejectControl;
  const control = new Promise((_resolve, reject) => {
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
      Promise.resolve().then(() => provider.suggestDesignShapes({ ...providerInput, signal: controller.signal })),
      control
    ]);
    const validation = validateShapeProviderResult(result);
    if (!validation.ok) {
      throw new ShapeProviderError("SHAPE_PROVIDER_INVALID_OUTPUT", "轮廓服务返回了无效的轮廓建议。", {
        fieldErrors: validation.errors
      });
    }
    return { promptSha256: null, usage: null, ...validation.value };
  } catch (error) {
    if (error instanceof ShapeProviderError) throw error;
    if (timedOut) {
      throw new ShapeProviderError("SHAPE_PROVIDER_TIMEOUT", "轮廓服务响应超时，请稍后重试。", {
        statusCode: 504
      });
    }
    if (externallyAborted) {
      throw new ShapeProviderError("SHAPE_PROVIDER_FAILED", "轮廓请求已取消。", { statusCode: 502 });
    }
    throw new ShapeProviderError("SHAPE_PROVIDER_FAILED", "轮廓服务暂时不可用，请稍后重试。", {
      statusCode: 502
    });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", abortFromCaller);
  }
}
