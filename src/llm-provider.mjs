// F-03：OpenAI 兼容的创意 provider 适配器。四家厂商共用这**一份**实现。
//
// 它实现的是既有的 `suggestDesign` 契约，所以对上层是一次替换而不是一条新路：
// `requestCreativeSuggestion` 那一层的超时、取消、以及
// `validateCreativeProviderResult` 全部原样生效——**模型返回的东西一律不可信**，
// 它和假 provider 走完全同一道校验。
//
// 零 runtime 依赖：用 fetch 手写，不引任何厂商 SDK。

import { loadPrompt, DEFAULT_SHAPE_PROMPT_PATH } from "./prompt-library.mjs";
import { toImageContentParts } from "./reference-image.mjs";
import { resolveLlmConfig } from "./llm-providers.mjs";

/**
 * 建议里带来源的字段。适配器**自己盖章**，不采信模型自报的 `fieldSources`。
 *
 * 让模型自报来源是一个能绕过确认门的口子：它只要写 `user-entered`，
 * 一份没人看过的规格就变成了「人填的」。来源是关于**这份数据怎么来的**的事实，
 * 而模型没有资格陈述这个事实——它就是那个来源本身。
 */
const SUGGESTED_FIELDS = [
  "name", "promptSummary", "targetDimensionsMm", "style",
  "pose", "difficulty", "palette", "parts", "accessories"
];

const stampSources = (suggestion) => {
  if (!suggestion || typeof suggestion !== "object" || Array.isArray(suggestion)) return suggestion;
  const { fieldSources: claimed, ...rest } = suggestion;
  return {
    ...rest,
    fieldSources: Object.fromEntries(
      SUGGESTED_FIELDS.filter((field) => Object.hasOwn(rest, field)).map((field) => [field, "ai-suggested"])
    )
  };
};

export class LlmProviderError extends Error {
  constructor(code, message, { statusCode = 502 } = {}) {
    super(message);
    this.name = "LlmProviderError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** 把凭证从任何要外泄的文本里抹掉。上游可能把 message 原样返给前端。 */
const scrub = (text, secret) => String(text ?? "").split(secret).join("[已隐藏的凭证]");

/**
 * 把参考图挂到最后一条用户消息上（F-10）。
 *
 * 图必须跟着**那一句话**走，而不是自成一条消息：用户说的是「照这张图改耳朵」，
 * 把图和这句话拆到两条消息里，模型就得自己猜它们的对应关系。
 *
 * 没有 `referenceImagePrompt` 的提示词**拒绝读图**，不是静默地把图发出去：
 * 那样模型收到几张没有任何说明的图，多半会从图上估一个尺寸出来，
 * 而一张图没有比例尺——估出来的毫米数会一路走到线材用量和购买清单上。
 */
const attachReferences = (chat, references, referenceImagePrompt) => {
  if (!Array.isArray(references) || references.length === 0) return chat;
  if (typeof referenceImagePrompt !== "string" || referenceImagePrompt.trim() === "") {
    throw new LlmProviderError(
      "LLM_REFERENCE_NOT_SUPPORTED",
      "这一版提示词没有读图那一段，附上的参考图不会被发出去。"
      + "请在提示词文件里补 referenceImagePrompt，或去掉参考图重试。",
      { statusCode: 409 }
    );
  }
  const lastUser = chat.findLastIndex((message) => message.role === "user");
  const parts = toImageContentParts(references);
  if (lastUser === -1) {
    chat.push({ role: "user", content: parts });
  } else {
    chat[lastUser] = {
      role: "user",
      content: [{ type: "text", text: chat[lastUser].content }, ...parts]
    };
  }
  // 读图那一段插在正文之后：它是对这一次请求的补充说明，不是另一套人格。
  chat.splice(1, 0, { role: "system", content: referenceImagePrompt });
  return chat;
};

const toMessages = (messages, currentDesign, prompt, references) => {
  const chat = [{ role: "system", content: prompt.systemPrompt }];
  if (currentDesign) {
    chat.push({
      role: "system",
      content: `这是当前已确认的设计规格，请在它的基础上修改：
${JSON.stringify(currentDesign)}`
    });
  }
  for (const message of messages) {
    chat.push({ role: message.role === "assistant" ? "assistant" : "user", content: message.content });
  }
  return attachReferences(chat, references, prompt.referenceImagePrompt);
};

const normalizeUsage = (usage) => {
  if (!usage || typeof usage !== "object") return null;
  const pick = (value) => (Number.isFinite(value) ? value : null);
  return {
    promptTokens: pick(usage.prompt_tokens),
    completionTokens: pick(usage.completion_tokens),
    totalTokens: pick(usage.total_tokens)
  };
};

/** 结构化输出的 response_format。厂商不支持严格 schema 时降级为 json_object。 */
const responseFormatFor = (config, prompt, schemaName) => (
  config.structuredOutput === "json_schema"
    ? { type: "json_schema", json_schema: { name: schemaName, strict: true, schema: prompt.jsonSchema } }
    : { type: "json_object" }
);

/**
 * 一次 chat/completions 调用，解析出 JSON 与用量。
 *
 * 创意与轮廓共用这一份：两条路的超时、重试、凭证抹除与状态码语义必须一致，
 * 各写一份的话，同一种故障在两条路上迟早给出两种答复，而那时人只会查其中一条。
 */
async function callChatCompletions({ config, fetchImpl, messages, responseFormat, signal }) {
  const secret = config.apiKey();
  let response;
  try {
    response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ model: config.model, messages, response_format: responseFormat })
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new LlmProviderError("LLM_REQUEST_FAILED", scrub(`调用模型失败：${error?.message}`, secret));
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new LlmProviderError(
      "LLM_REQUEST_FAILED",
      // 状态码留着——401 和 429 要分得清；正文抹掉凭证后截断。
      scrub(`模型返回 ${response.status}：${detail}`, secret).slice(0, 500)
    );
  }

  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new LlmProviderError("LLM_OUTPUT_UNPARSEABLE", "模型没有返回文本内容。");
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new LlmProviderError("LLM_OUTPUT_UNPARSEABLE", "模型返回的不是 JSON。");
  }
  return { parsed, usage: normalizeUsage(payload?.usage) };
}

/**
 * 重试只针对「返回的不是 JSON」这类格式问题——它是真实存在且一次重试常能解决的。
 * 但重试必须有上限，否则一个稳定输出垃圾的型号会把配额烧光。
 */
async function withBoundedRetry(config, attempt) {
  let lastError;
  for (let index = 0; index <= config.maxRetries; index += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      if (error?.code !== "LLM_OUTPUT_UNPARSEABLE") throw error;
      lastError = error;
    }
  }
  throw lastError;
}

function assertProviderInputs(config, prompt, fetchImpl) {
  if (!config || typeof config.apiKey !== "function") {
    throw new TypeError("config must come from resolveLlmConfig");
  }
  if (!prompt?.systemPrompt || !prompt?.promptVersion) {
    throw new TypeError("prompt.systemPrompt and prompt.promptVersion are required");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetch is required");
}

export function createLlmCreativeProvider(config, { prompt, fetch: fetchImpl = globalThis.fetch } = {}) {
  assertProviderInputs(config, prompt, fetchImpl);
  const responseFormat = responseFormatFor(config, prompt, "design_suggestion");

  return {
    async suggestDesign({ messages = [], currentDesign = null, references = [], signal } = {}) {
      return withBoundedRetry(config, async () => {
        const { parsed, usage } = await callChatCompletions({
          config,
          fetchImpl,
          messages: toMessages(messages, currentDesign, prompt, references),
          responseFormat,
          signal
        });
        return {
          provider: config.vendor,
          model: config.model,
          promptVersion: prompt.promptVersion,
          promptSha256: prompt.promptSha256 ?? null,
          suggestion: stampSources(parsed?.suggestion ?? null),
          missingInformation: Array.isArray(parsed?.missingInformation) ? parsed.missingInformation : [],
          usage
        };
      });
    }
  };
}

/**
 * 把部件清单整理成模型看得懂的一条用户消息（F-09）。
 *
 * 目标尺寸必须真的发出去：模型看不到它就只能编一个，而轮廓与目标尺寸的比对
 * 是硬的——编出来的那份连保存都保存不了，用户看到的会是一串对不上的毫米数。
 */
const toShapeMessages = (input, prompt) => {
  const chat = [{ role: "system", content: prompt.systemPrompt }];
  if (input.design) {
    chat.push({ role: "system", content: `这只玩偶的设计规格：
${JSON.stringify(input.design)}` });
  }
  chat.push({
    role: "user",
    content: "请为下面这些部件各给出一条轮廓。给不出来的不要塞一个球进去，"
      + `写进 missingInformation。
${JSON.stringify(input.parts)}`
  });
  return attachReferences(chat, input.references, prompt.referenceImagePrompt);
};

/**
 * 模型自报的 `source` 一律抹掉（F-09）。
 *
 * 和创意那边的 `fieldSources` 是同一条：它只要写 `user-confirmed`，
 * 一条没人看过的轮廓就变成了「人确认过的」，而确认门管的正是
 * 「要钩多大的东西」这件事。来源是关于这份数据**怎么来的**的事实，
 * 模型没有资格陈述它——它就是那个来源本身。
 */
const stripShapeSources = (shapes) => {
  if (!Array.isArray(shapes)) return shapes;
  return shapes.map((shape) => {
    if (!shape || typeof shape !== "object" || Array.isArray(shape)) return shape;
    const { source: _claimed, ...rest } = shape;
    return rest;
  });
};

export function createLlmShapeProvider(config, { prompt, fetch: fetchImpl = globalThis.fetch } = {}) {
  assertProviderInputs(config, prompt, fetchImpl);
  const responseFormat = responseFormatFor(config, prompt, "shape_suggestion");

  return {
    async suggestDesignShapes(input = {}) {
      return withBoundedRetry(config, async () => {
        const { parsed, usage } = await callChatCompletions({
          config,
          fetchImpl,
          messages: toShapeMessages(input, prompt),
          responseFormat,
          signal: input.signal
        });
        return {
          provider: config.vendor,
          model: config.model,
          promptVersion: prompt.promptVersion,
          promptSha256: prompt.promptSha256 ?? null,
          shapes: stripShapeSources(Array.isArray(parsed?.shapes) ? parsed.shapes : []),
          missingInformation: Array.isArray(parsed?.missingInformation) ? parsed.missingInformation : [],
          usage
        };
      });
    }
  };
}


/**
 * 从环境变量装配真 provider（F-05）。
 *
 * 三种状态要分得清，混在一起就会出现「以为接通了其实没有」：
 *
 * - **没配厂商** → 返回 `null`。这是一个明确的状态：本机开发不接模型。
 *   由调用方决定退回假 provider，而不是这里偷偷替换掉——
 *   替换发生在这里，调用方就不知道自己在跟谁说话。
 * - **配了厂商但缺凭证或缺型号** → **抛，且是在启动时抛**，不等到第一次对话。
 *   一个跑起来了、要到用户点下按钮才失败的服务，比起不来更糟。
 * - **配齐了** → 真 provider。
 */
export async function creativeProviderFromEnv({ env = {}, fetch: fetchImpl, promptPath } = {}) {
  const vendor = env.CROCHETGEN_LLM_VENDOR?.trim();
  if (!vendor) return null;

  const config = resolveLlmConfig({
    vendor,
    model: env.CROCHETGEN_LLM_MODEL,
    baseUrl: env.CROCHETGEN_LLM_BASE_URL,
    apiKeyEnv: env.CROCHETGEN_LLM_API_KEY_ENV,
    structuredOutput: env.CROCHETGEN_LLM_STRUCTURED_OUTPUT,
    maxRetries: env.CROCHETGEN_LLM_MAX_RETRIES === undefined
      ? undefined
      : Number.parseInt(env.CROCHETGEN_LLM_MAX_RETRIES, 10)
  }, env);

  return buildCreativeProvider(config, { fetch: fetchImpl, promptPath });
}

/**
 * 从一份**已经解析好**的配置装一个 provider（含 describe）。
 *
 * 抽出来是因为它有两个调用方：启动时从环境变量装，以及管理员在界面上改完之后
 * **当场重装**。两处各写一份的话，早晚有一处的 describe 少一个字段，
 * 而那一处正是出事时唯一能查的地方。
 */
export async function buildCreativeProvider(config, { fetch: fetchImpl, promptPath } = {}) {
  const prompt = await loadPrompt(promptPath);
  const provider = createLlmCreativeProvider(config, { prompt, fetch: fetchImpl });
  return {
    ...provider,
    /** 给启动日志、状态页与诊断用。凭证不在这里，因为它根本不在配置对象上。 */
    describe: () => ({
      vendor: config.vendor,
      model: config.model,
      baseUrl: config.baseUrl,
      apiKeyEnv: config.apiKeyEnv,
      structuredOutput: config.structuredOutput,
      promptVersion: prompt.promptVersion,
      promptSha256: prompt.promptSha256
    })
  };
}

/**
 * 从环境变量装配真的轮廓 provider（F-09）。
 *
 * 和创意那条路共用同一份厂商配置——厂商、型号、凭证都是同一套，
 * 不同的只有提示词文件。所以「配了厂商但缺凭证就启动即失败」这条在这里同样成立，
 * 而且必须成立：两条路一条起得来一条起不来，是最难查的那种半接通状态。
 */
export async function shapeProviderFromEnv({ env = {}, fetch: fetchImpl, promptPath } = {}) {
  const vendor = env.CROCHETGEN_LLM_VENDOR?.trim();
  if (!vendor) return null;

  const config = resolveLlmConfig({
    vendor,
    model: env.CROCHETGEN_LLM_MODEL,
    baseUrl: env.CROCHETGEN_LLM_BASE_URL,
    apiKeyEnv: env.CROCHETGEN_LLM_API_KEY_ENV,
    structuredOutput: env.CROCHETGEN_LLM_STRUCTURED_OUTPUT,
    maxRetries: env.CROCHETGEN_LLM_MAX_RETRIES === undefined
      ? undefined
      : Number.parseInt(env.CROCHETGEN_LLM_MAX_RETRIES, 10)
  }, env);

  return buildShapeProvider(config, { fetch: fetchImpl, promptPath });
}

/** 与 `buildCreativeProvider` 同一个理由抽出来：describe 只能有一处。 */
export async function buildShapeProvider(config, { fetch: fetchImpl, promptPath } = {}) {
  const prompt = await loadPrompt(promptPath ?? DEFAULT_SHAPE_PROMPT_PATH);
  const provider = createLlmShapeProvider(config, { prompt, fetch: fetchImpl });
  return {
    ...provider,
    describe: () => ({
      vendor: config.vendor,
      model: config.model,
      baseUrl: config.baseUrl,
      apiKeyEnv: config.apiKeyEnv,
      structuredOutput: config.structuredOutput,
      promptVersion: prompt.promptVersion,
      promptSha256: prompt.promptSha256
    })
  };
}
