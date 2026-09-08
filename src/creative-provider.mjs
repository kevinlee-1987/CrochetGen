import { validateDesignSpec } from "./design-spec.mjs";
import { validateReferenceImages } from "./reference-image.mjs";

const VALIDATION_PROJECT_ID = "00000000-0000-4000-8000-000000000000";
const VALIDATION_TIMESTAMP = "2000-01-01T00:00:00.000Z";

const FOX_SUGGESTION = {
  name: "坐姿小狐狸",
  promptSummary: "22cm 高、大头短肢、圆润坐姿的小狐狸",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头", "短肢", "圆润"],
  pose: "坐姿",
  difficulty: "intermediate",
  palette: [
    { id: "orange", label: "主体橙", hex: "#C96832" },
    { id: "cream", label: "口鼻米白", hex: "#EFE3C7" }
  ],
  parts: [
    {
      id: "head",
      name: "头部",
      quantity: 1,
      targetDimensionsMm: { x: 92, y: 86, z: 88 },
      mainAxis: "z",
      startSide: "negative",
      paletteId: "orange",
      construction: "crochet"
    },
    {
      id: "body",
      name: "身体",
      quantity: 1,
      targetDimensionsMm: { x: 85, y: 75, z: 105 },
      mainAxis: "z",
      startSide: "negative",
      paletteId: "orange",
      construction: "crochet"
    },
    {
      id: "ear",
      name: "耳朵",
      quantity: 2,
      targetDimensionsMm: { x: 34, y: 18, z: 42 },
      mainAxis: "z",
      startSide: "positive",
      paletteId: "orange",
      construction: "crochet"
    },
    {
      id: "leg",
      name: "腿",
      quantity: 2,
      targetDimensionsMm: { x: 36, y: 34, z: 55 },
      mainAxis: "z",
      startSide: "negative",
      paletteId: "cream",
      construction: "crochet"
    }
  ],
  accessories: [{ id: "eyes", name: "安全眼", quantity: 2, specification: "10 mm 黑色" }],
  fieldSources: {
    name: "ai-suggested",
    promptSummary: "ai-suggested",
    targetDimensionsMm: "ai-suggested",
    style: "ai-suggested",
    pose: "ai-suggested",
    palette: "ai-suggested",
    parts: "ai-suggested"
  }
};

const RABBIT_SUGGESTION = {
  name: "长耳朵白兔",
  promptSummary: "长耳、白色、圆润站姿的小兔子",
  targetDimensionsMm: { height: 240, width: 140, depth: 120 },
  style: ["长耳", "圆润", "简洁"],
  pose: "站姿",
  difficulty: "intermediate",
  palette: [
    { id: "white", label: "主体白", hex: "#F4F1E8" },
    { id: "pink", label: "耳内粉", hex: "#E9A8B5" }
  ],
  parts: [
    {
      id: "head",
      name: "头部",
      quantity: 1,
      targetDimensionsMm: { x: 88, y: 82, z: 84 },
      mainAxis: "z",
      startSide: "negative",
      paletteId: "white",
      construction: "crochet"
    },
    {
      id: "body",
      name: "身体",
      quantity: 1,
      targetDimensionsMm: { x: 78, y: 70, z: 110 },
      mainAxis: "z",
      startSide: "negative",
      paletteId: "white",
      construction: "crochet"
    },
    {
      id: "ear",
      name: "长耳朵",
      quantity: 2,
      targetDimensionsMm: { x: 32, y: 18, z: 82 },
      mainAxis: "z",
      startSide: "positive",
      paletteId: "pink",
      construction: "crochet"
    }
  ],
  accessories: [{ id: "eyes", name: "安全眼", quantity: 2, specification: "9 mm 黑色" }],
  fieldSources: {
    name: "ai-suggested",
    promptSummary: "ai-suggested",
    targetDimensionsMm: "ai-suggested",
    style: "ai-suggested",
    pose: "ai-suggested",
    palette: "ai-suggested",
    parts: "ai-suggested"
  }
};

const GENERIC_SUGGESTION = {
  name: "原创小玩偶",
  promptSummary: "",
  targetDimensionsMm: { height: null, width: null, depth: null },
  style: [],
  pose: "",
  difficulty: "unspecified",
  palette: [],
  parts: [],
  accessories: [],
  fieldSources: { name: "ai-suggested" }
};

export class CreativeProviderError extends Error {
  constructor(code, message, { statusCode = 502, fieldErrors = [] } = {}) {
    super(message);
    this.name = "CreativeProviderError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateCreativeProviderRequest(input) {
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!isPlainObject(input)) {
    addError("$", "INVALID_PROVIDER_REQUEST", "Provider 请求必须是 JSON 对象。");
    return { ok: false, value: input, errors };
  }
  if (!isPlainObject(input.project) || typeof input.project.id !== "string" || !uuidPattern.test(input.project.id)) {
    addError("project.id", "INVALID_PROVIDER_PROJECT", "Provider 请求必须包含有效的项目 ID。");
  }
  if (!Array.isArray(input.messages)) {
    addError("messages", "INVALID_PROVIDER_MESSAGES", "Provider 消息必须是列表。");
  } else {
    input.messages.forEach((message, index) => {
      if (!isPlainObject(message) || !["user", "assistant"].includes(message.role)
        || typeof message.content !== "string" || message.content.length > 5000) {
        addError(`messages[${index}]`, "INVALID_PROVIDER_MESSAGE", "Provider 消息必须包含角色和不超过 5,000 字符的文本。");
      }
    });
  }
  if (input.currentDesign !== null && !isPlainObject(input.currentDesign)) {
    addError("currentDesign", "INVALID_CURRENT_DESIGN", "当前设计必须为空或 JSON 对象。");
  }
  if (typeof input.locale !== "string" || input.locale.length < 2 || input.locale.length > 20) {
    addError("locale", "INVALID_PROVIDER_LOCALE", "语言标识必须是 2 至 20 个字符的文本。");
  }
  if (typeof input.requestId !== "string" || input.requestId.trim().length < 1 || input.requestId.length > 120) {
    addError("requestId", "INVALID_PROVIDER_REQUEST_ID", "请求 ID 必须是 1 至 120 个字符的文本。");
  }
  if (input.signal !== undefined && (!input.signal || typeof input.signal.aborted !== "boolean"
    || typeof input.signal.addEventListener !== "function")) {
    addError("signal", "INVALID_PROVIDER_SIGNAL", "signal 必须是 AbortSignal。");
  }
  // 参考图（F-10）。缺失与空数组是同一个意思：这次不附图。
  errors.push(...validateReferenceImages(input.references).errors);
  return { ok: errors.length === 0, value: input, errors };
}

export function validateCreativeProviderResult(input) {
  const value = structuredClone(input);
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });
  if (!isPlainObject(value)) {
    addError("$", "INVALID_PROVIDER_RESULT", "Provider 返回值必须是 JSON 对象。");
    return { ok: false, value, errors };
  }
  const resultFields = new Set([
    "provider", "model", "promptVersion", "promptSha256", "suggestion", "missingInformation", "usage"
  ]);
  for (const field of Object.keys(value)) {
    if (!resultFields.has(field)) {
      addError(field, "UNKNOWN_PROVIDER_RESULT_FIELD", "Provider 返回值包含不支持的字段。");
    }
  }
  for (const field of ["provider", "model", "promptVersion"]) {
    if (typeof value[field] !== "string" || value[field].trim().length < 1 || value[field].length > 100) {
      addError(field, "INVALID_PROVIDER_METADATA", `${field} 必须是 1 至 100 个字符的文本。`);
    }
  }
  if (!isPlainObject(value.suggestion)) {
    addError("suggestion", "INVALID_PROVIDER_SUGGESTION", "Provider 建议必须是 JSON 对象。");
  } else {
    for (const field of ["schemaVersion", "projectId", "revision", "status", "createdAt", "confirmedAt"]) {
      if (Object.hasOwn(value.suggestion, field)) {
        addError(`suggestion.${field}`, "SERVER_OWNED_FIELD", "Provider 不能设置服务端拥有的修订字段。");
      }
    }
    const validation = validateDesignSpec({
      ...value.suggestion,
      schemaVersion: "2.0.0",
      projectId: VALIDATION_PROJECT_ID,
      revision: 1,
      status: "draft",
      createdAt: VALIDATION_TIMESTAMP,
      confirmedAt: null
    }, { level: "draft" });
    for (const error of validation.errors) {
      if (["schemaVersion", "projectId", "revision", "status", "createdAt", "confirmedAt"].includes(error.path)) continue;
      addError(`suggestion.${error.path}`, error.code, error.message);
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
  if (value.usage !== null && !isPlainObject(value.usage)) {
    addError("usage", "INVALID_PROVIDER_USAGE", "usage 必须为空或 JSON 对象。");
  }
  // 提示词的内容指纹（F-04/F-05）。**允许为空**——假 provider 没有提示词，
  // 让它编一个指纹出来，等于让「这份规格是哪一版提示词出来的」这个问题
  // 得到一个假答案。空表示「没有提示词」，不是「不知道」。
  if (value.promptSha256 !== null && value.promptSha256 !== undefined
    && !/^[0-9a-f]{64}$/.test(value.promptSha256)) {
    addError("promptSha256", "INVALID_PROMPT_SHA256", "提示词指纹必须是 64 位十六进制或为空。");
  }
  return { ok: errors.length === 0, value, errors };
}

function delay(durationMs, signal) {
  if (durationMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, durationMs);
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function latestUserText(messages) {
  return [...messages].reverse().find((message) => message?.role === "user")?.content ?? "";
}

function stripRevisionMetadata(design) {
  if (!isPlainObject(design)) return null;
  const value = structuredClone(design);
  for (const field of ["schemaVersion", "projectId", "revision", "status", "createdAt", "confirmedAt"]) {
    delete value[field];
  }
  return value;
}

function sizedSuggestion(suggestion, content) {
  const match = content.match(/(\d+(?:\.\d+)?)\s*(cm|厘米|mm|毫米)/i);
  if (!match) return suggestion;
  const millimeters = Number(match[1]) * (/^(cm|厘米)$/i.test(match[2]) ? 10 : 1);
  if (!Number.isFinite(millimeters) || millimeters < 10 || millimeters > 2000) return suggestion;
  return {
    ...suggestion,
    targetDimensionsMm: { ...suggestion.targetDimensionsMm, height: millimeters },
    fieldSources: { ...suggestion.fieldSources, targetDimensionsMm: "ai-suggested" }
  };
}

export function createFakeCreativeProvider({ delayMs = 0 } = {}) {
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new TypeError("delayMs must be a non-negative number");
  return {
    /**
     * 自报「我是假的」。
     *
     * 状态页要分清三种情况：接了真模型、在用内置假数据、注入了一个说不出是谁的
     * provider。**把第二种说成第三种、或反过来，都会误导人**——
     * 一个真在花钱的部署看起来像在用假数据，或者反过来让人以为已经接通了。
     * 假 provider 自己说出来，比让上层靠「有没有 describe」去猜要准。
     */
    describe: () => ({ vendor: "fake", model: "fixture-v1", promptVersion: "creative-v1", promptSha256: null }),

    async suggestDesign({ messages = [], currentDesign = null, references = [], signal } = {}) {
      await delay(delayMs, signal);
      const content = latestUserText(messages);
      const current = stripRevisionMetadata(currentDesign);
      const base = current
        ?? (/狐狸|fox/i.test(content) ? structuredClone(FOX_SUGGESTION)
          : /兔|rabbit|bunny/i.test(content) ? structuredClone(RABBIT_SUGGESTION)
            : structuredClone(GENERIC_SUGGESTION));
      const suggestion = sizedSuggestion(base, content);
      const missingInformation = suggestion.parts.length > 0
        ? []
        : ["目标尺寸", "造型主题", "主要颜色", "部件结构"];
      // **假数据读不了图，这件事必须说出来。** 默默忽略掉附上去的参考图，
      // 用户会以为它被读过了——而产出看起来完全正常，他会照着它一路做下去。
      if (references.length > 0) {
        missingInformation.unshift(`参考图未被读取：当前使用内置假数据（共 ${references.length} 张）`);
      }
      return {
        provider: "fake",
        model: "fixture-v1",
        promptVersion: "creative-v1",
        promptSha256: null,
        suggestion,
        missingInformation,
        usage: null
      };
    }
  };
}

export async function requestCreativeSuggestion({ provider, input, timeoutMs = 10_000 }) {
  if (!provider || typeof provider.suggestDesign !== "function") throw new TypeError("provider.suggestDesign is required");
  if (!isPlainObject(input)) throw new TypeError("input is required");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new TypeError("timeoutMs must be a positive number");

  const requestValidation = validateCreativeProviderRequest(input);
  if (!requestValidation.ok) {
    throw new CreativeProviderError("CREATIVE_PROVIDER_INVALID_REQUEST", "创意请求缺少必要的项目上下文。", {
      statusCode: 400,
      fieldErrors: requestValidation.errors
    });
  }

  const { signal: externalSignal, ...providerInput } = input;
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  let rejectControl;
  const control = new Promise((resolve, reject) => {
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
      Promise.resolve().then(() => provider.suggestDesign({ ...providerInput, signal: controller.signal })),
      control
    ]);
    const validation = validateCreativeProviderResult(result);
    if (!validation.ok) {
      throw new CreativeProviderError("CREATIVE_PROVIDER_INVALID_OUTPUT", "创意服务返回了无效的结构化建议。", {
        fieldErrors: validation.errors
      });
    }
    return { promptSha256: null, ...validation.value };
  } catch (error) {
    if (error instanceof CreativeProviderError) throw error;
    if (timedOut) {
      throw new CreativeProviderError("CREATIVE_PROVIDER_TIMEOUT", "创意服务响应超时，请稍后重试。", {
        statusCode: 504
      });
    }
    if (externallyAborted) {
      throw new CreativeProviderError("CREATIVE_PROVIDER_FAILED", "创意请求已取消。", { statusCode: 502 });
    }
    throw new CreativeProviderError("CREATIVE_PROVIDER_FAILED", "创意服务暂时不可用，请稍后重试。", {
      statusCode: 502
    });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", abortFromCaller);
  }
}
