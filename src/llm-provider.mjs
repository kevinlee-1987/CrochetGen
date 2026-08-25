// F-03：OpenAI 兼容的创意 provider 适配器。四家厂商共用这**一份**实现。
//
// 它实现的是既有的 `suggestDesign` 契约，所以对上层是一次替换而不是一条新路：
// `requestCreativeSuggestion` 那一层的超时、取消、以及
// `validateCreativeProviderResult` 全部原样生效——**模型返回的东西一律不可信**，
// 它和假 provider 走完全同一道校验。
//
// 零 runtime 依赖：用 fetch 手写，不引任何厂商 SDK。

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
