// F-03：OpenAI 兼容的创意 provider 适配器。四家厂商共用这**一份**实现。
//
// 它实现的是既有的 `suggestDesign` 契约，所以对上层是一次替换而不是一条新路：
// `requestCreativeSuggestion` 那一层的超时、取消、以及
// `validateCreativeProviderResult` 全部原样生效——**模型返回的东西一律不可信**，
// 它和假 provider 走完全同一道校验。
//
// 零 runtime 依赖：用 fetch 手写，不引任何厂商 SDK。

import { loadPrompt } from "./prompt-library.mjs";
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

const toMessages = (messages, currentDesign, systemPrompt) => {
  const chat = [{ role: "system", content: systemPrompt }];
  if (currentDesign) {
    chat.push({
      role: "system",
      content: `这是当前已确认的设计规格，请在它的基础上修改：\n${JSON.stringify(currentDesign)}`
    });
  }
  for (const message of messages) {
    chat.push({ role: message.role === "assistant" ? "assistant" : "user", content: message.content });
  }
  return chat;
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

export function createLlmCreativeProvider(config, { prompt, fetch: fetchImpl = globalThis.fetch } = {}) {
  if (!config || typeof config.apiKey !== "function") {
    throw new TypeError("config must come from resolveLlmConfig");
  }
  if (!prompt?.systemPrompt || !prompt?.promptVersion) {
    throw new TypeError("prompt.systemPrompt and prompt.promptVersion are required");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetch is required");

  const responseFormat = config.structuredOutput === "json_schema"
    ? { type: "json_schema", json_schema: { name: "design_suggestion", strict: true, schema: prompt.jsonSchema } }
    : { type: "json_object" };

  const callOnce = async ({ messages, currentDesign, signal }) => {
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
        body: JSON.stringify({
          model: config.model,
          messages: toMessages(messages, currentDesign, prompt.systemPrompt),
          response_format: responseFormat
        })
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
  };

  return {
    async suggestDesign({ messages = [], currentDesign = null, signal } = {}) {
      let lastError;
      // 重试只针对「返回的不是 JSON」这类格式问题——它是真实存在且一次重试常能解决的。
      // 但重试必须有上限，否则一个稳定输出垃圾的型号会把配额烧光。
      for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
        try {
          const { parsed, usage } = await callOnce({ messages, currentDesign, signal });
          return {
            provider: config.vendor,
            model: config.model,
            promptVersion: prompt.promptVersion,
            promptSha256: prompt.promptSha256 ?? null,
            suggestion: stampSources(parsed?.suggestion ?? null),
            missingInformation: Array.isArray(parsed?.missingInformation) ? parsed.missingInformation : [],
            usage
          };
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          if (error?.code !== "LLM_OUTPUT_UNPARSEABLE") throw error;
          lastError = error;
        }
      }
      throw lastError;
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
