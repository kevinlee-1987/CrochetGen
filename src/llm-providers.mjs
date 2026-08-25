// F-03：厂商注册表——四个主流配置位，外加一个自建端点的口子。
//
// 这份表只记**不随型号变化的东西**：接口地址和凭证环境变量名。
//
// **它不记默认型号。** 型号是四家里迭代最快的一项，写死一个默认值就等于埋一颗
// 「几个月后突然 404」的雷，而那时报出来的错会指向别处。所以型号必须显式配置，
// 缺了就拒绝——这和 ADR-004「单位不确定就拒绝」是同一条：不知道的东西不猜。
//
// 同理，`structuredOutput` 的默认值取**四家都支持**的 `json_object`，
// 而不是按厂商各猜一个能力矩阵。哪一家确实支持严格 schema，在配置里显式调高即可。
//
// ⚠️ 地址在接入前需要复核一遍：这几个兼容端点的路径各家改过，
// 本文件写于 2026-08，不保证仍然正确。复核方式见 docs/phase-f-development-plan.md §4.3。

export class LlmConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LlmConfigError";
    this.code = code;
  }
}

/** 四家主流厂商的 OpenAI 兼容端点。 */
export const LLM_VENDORS = Object.freeze({
  openai: Object.freeze({
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY"
  }),
  google: Object.freeze({
    label: "谷歌 Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKeyEnv: "GOOGLE_API_KEY"
  }),
  alibaba: Object.freeze({
    label: "阿里通义千问",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "DASHSCOPE_API_KEY"
  }),
  deepseek: Object.freeze({
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY"
  })
});

const STRUCTURED_OUTPUT = new Set(["json_object", "json_schema"]);

/**
 * 把一份配置和一份环境变量解析成适配器能用的东西。
 *
 * 凭证**不作为属性存在返回值上**，只经由 `apiKey()` 取。这样
 * `JSON.stringify`、`console.log`、以及任何把配置写进诊断的地方都带不出它——
 * 靠「记得别打印」是守不住的，得让它根本不在那里。
 */
export function resolveLlmConfig(input, env = {}) {
  if (!input || typeof input !== "object") {
    throw new LlmConfigError("LLM_CONFIG_INVALID", "LLM 配置必须是对象。");
  }

  const vendorId = input.vendor;
  const known = LLM_VENDORS[vendorId];
  const baseUrl = input.baseUrl ?? known?.baseUrl;
  const apiKeyEnv = input.apiKeyEnv ?? known?.apiKeyEnv;

  if (!baseUrl || !apiKeyEnv) {
    throw new LlmConfigError(
      "LLM_VENDOR_UNKNOWN",
      `不认识厂商「${vendorId}」。内置支持：${Object.keys(LLM_VENDORS).join("、")}；`
      + "自建的兼容端点请同时给出 baseUrl 与 apiKeyEnv。"
    );
  }

  const model = input.model;
  if (typeof model !== "string" || model.trim() === "") {
    throw new LlmConfigError(
      "LLM_MODEL_REQUIRED",
      `必须指明型号：${known?.label ?? vendorId} 的型号更新很快，这里不替你猜一个。`
    );
  }

  const structuredOutput = input.structuredOutput ?? "json_object";
  if (!STRUCTURED_OUTPUT.has(structuredOutput)) {
    throw new LlmConfigError(
      "LLM_STRUCTURED_OUTPUT_INVALID",
      `structuredOutput 只能是 ${[...STRUCTURED_OUTPUT].join(" 或 ")}。`
    );
  }

  const key = env[apiKeyEnv];
  if (typeof key !== "string" || key.trim() === "") {
    // 这里绝不能退回假实现：假实现的产出看起来完全正常，人会以为已经接通了。
    throw new LlmConfigError(
      "LLM_CREDENTIAL_MISSING",
      `没有配置 ${known?.label ?? vendorId} 的凭证：请设置环境变量 ${apiKeyEnv}。`
      + "在配好之前不会调用模型，也不会退回到假数据。"
    );
  }
  const secret = key.trim();

  const resolved = {
    vendor: vendorId,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKeyEnv,
    model: model.trim(),
    structuredOutput,
    maxRetries: Number.isInteger(input.maxRetries) && input.maxRetries >= 0 ? input.maxRetries : 2,
    apiKey: () => secret
  };
  // 凭证只在闭包里；toJSON 明确挡掉 apiKey 这个函数属性被序列化的可能。
  Object.defineProperty(resolved, "toJSON", {
    enumerable: false,
    value: () => ({
      vendor: resolved.vendor,
      baseUrl: resolved.baseUrl,
      apiKeyEnv: resolved.apiKeyEnv,
      model: resolved.model,
      structuredOutput: resolved.structuredOutput,
      maxRetries: resolved.maxRetries
    })
  });
  return resolved;
}
