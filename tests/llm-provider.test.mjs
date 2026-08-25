// F-03：OpenAI 兼容的 LLM 适配器，四家厂商共用一份实现。
//
// 这个文件要守住三条，每一条都对应一种「看起来接通了、其实没有」的失败：
//
// 1. **缺凭证时明确拒绝，绝不静默降级到假实现**——静默降级会让人以为接通了，
//    而假实现的产出看起来完全正常。
// 2. **凭证不出现在任何抛出物里**——错误信息、诊断、序列化结果，一处都不行。
// 3. **模型返回的东西一律当作不可信**，必须过 validateCreativeProviderResult。

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { LLM_VENDORS, resolveLlmConfig, LlmConfigError } from "../src/llm-providers.mjs";
import { createLlmCreativeProvider } from "../src/llm-provider.mjs";
import { requestCreativeSuggestion } from "../src/creative-provider.mjs";

const caught = (run) => {
  try { run(); return null; } catch (error) { return error; }
};

const KEY = "sk-test-do-not-log-1234567890";

const REQUEST = {
  project: { id: "3f6b1a2c-8d4e-4f1a-9b2c-5e7d8a9f0c11" },
  messages: [{ role: "user", content: "一只小狐狸" }],
  currentDesign: null,
  locale: "zh-CN",
  requestId: "req-1"
};

const PROMPT = {
  promptVersion: "creative-v1",
  systemPrompt: "你是钩针玩偶设计助手。",
  jsonSchema: { type: "object" }
};

const SUGGESTION = {
  name: "小狐狸",
  promptSummary: "一只橙色小狐狸。",
  targetDimensionsMm: { height: 200, width: 120, depth: 100 },
  style: ["可爱"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  parts: [],
  accessories: []
};

const okBody = (payload = { suggestion: SUGGESTION, missingInformation: [] }) => ({
  ok: true,
  status: 200,
  async json() {
    return {
      choices: [{ message: { content: JSON.stringify(payload) } }],
      usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 }
    };
  }
});

const config = (overrides = {}) => resolveLlmConfig(
  { vendor: "deepseek", model: "some-model", ...overrides },
  { DEEPSEEK_API_KEY: KEY }
);

// ---- 注册表：四个配置位 ----

test("四家主流厂商都预留了配置位，各自有 baseUrl 与凭证环境变量名", () => {
  for (const id of ["openai", "google", "alibaba", "deepseek"]) {
    const vendor = LLM_VENDORS[id];
    assert.ok(vendor, `${id} 应该在注册表里`);
    assert.match(vendor.baseUrl, /^https:\/\//);
    assert.match(vendor.apiKeyEnv, /^[A-Z0-9_]+$/);
    assert.ok(vendor.label, "要有中文名，错误信息里要报得出是哪一家");
  }
});

test("型号必须显式配置——注册表不替你猜一个可能已经下线的型号", () => {
  for (const id of Object.keys(LLM_VENDORS)) {
    assert.ok(!("defaultModel" in LLM_VENDORS[id]), `${id} 不应该有默认型号`);
  }
  assert.throws(
    () => resolveLlmConfig({ vendor: "openai" }, { OPENAI_API_KEY: KEY }),
    (error) => error instanceof LlmConfigError && error.code === "LLM_MODEL_REQUIRED"
  );
});

test("不在四家里的厂商也能用：给了 baseUrl 就当作自建兼容端点", () => {
  const resolved = resolveLlmConfig(
    { vendor: "custom", baseUrl: "https://llm.internal/v1", apiKeyEnv: "MY_KEY", model: "m" },
    { MY_KEY: KEY }
  );
  assert.equal(resolved.baseUrl, "https://llm.internal/v1");
  assert.equal(resolved.vendor, "custom");
});

test("未知厂商且没给 baseUrl 时拒绝，并报出支持哪几家", () => {
  const error = caught(() => resolveLlmConfig({ vendor: "nope", model: "m" }, {}));
  assert.ok(error instanceof LlmConfigError);
  assert.equal(error.code, "LLM_VENDOR_UNKNOWN");
  for (const id of ["openai", "google", "alibaba", "deepseek"]) {
    assert.match(error.message, new RegExp(id));
  }
});

// ---- 凭证 ----

test("**缺凭证时明确拒绝，不静默降级到假实现**", () => {
  const error = caught(() => resolveLlmConfig({ vendor: "deepseek", model: "m" }, {}));
  assert.ok(error instanceof LlmConfigError);
  assert.equal(error.code, "LLM_CREDENTIAL_MISSING");
  // 要说清楚是哪一家、该配哪个环境变量，否则人只能猜。
  assert.match(error.message, /DEEPSEEK_API_KEY/);
});

test("**凭证不出现在配置对象的任何序列化产物里**", () => {
  const resolved = config();
  assert.ok(!JSON.stringify(resolved).includes(KEY), "JSON.stringify 不能带出凭证");
  assert.ok(!String(resolved).includes(KEY));
  assert.ok(!inspect(resolved, { depth: 5 }).includes(KEY), "console.log 也不行——诊断最容易漏这一处");
  // 但适配器自己拿得到，否则没法发请求。
  assert.equal(resolved.apiKey(), KEY);
});

test("凭证不进错误信息——上游把 provider 错误原样返给前端时才不会泄露", async () => {
  const provider = createLlmCreativeProvider(config(), {
    prompt: PROMPT,
    fetch: async () => ({ ok: false, status: 401, async text() { return `bad key ${KEY}`; } })
  });
  const error = await provider.suggestDesign({ messages: [{ role: "user", content: "狐狸" }] })
    .then(() => null, (caught) => caught);
  assert.ok(error, "401 要抛出来");
  assert.ok(!JSON.stringify({ m: error.message, s: error.stack }).includes(KEY));
});

// ---- 请求 ----

test("发出去的是 OpenAI 兼容的 chat/completions，凭证走 Authorization 头", async () => {
  let seen = null;
  const provider = createLlmCreativeProvider(config(), {
    prompt: PROMPT,
    fetch: async (url, init) => {
      seen = { url, init };
      return okBody();
    }
  });
  await provider.suggestDesign({ messages: [{ role: "user", content: "一只小狐狸" }] });

  assert.match(seen.url, /\/chat\/completions$/);
  assert.equal(seen.init.headers.authorization, `Bearer ${KEY}`);
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, "some-model");
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[0].content, PROMPT.systemPrompt);
  assert.equal(body.messages.at(-1).content, "一只小狐狸");
});

test("结构化输出默认走保守的 json_object，配置提高到 json_schema 才用 schema", async () => {
  let body = null;
  const capture = async (url, init) => { body = JSON.parse(init.body); return okBody(); };

  await createLlmCreativeProvider(config(), { prompt: PROMPT, fetch: capture })
    .suggestDesign({ messages: [{ role: "user", content: "狐狸" }] });
  assert.equal(body.response_format.type, "json_object");

  await createLlmCreativeProvider(config({ structuredOutput: "json_schema" }), { prompt: PROMPT, fetch: capture })
    .suggestDesign({ messages: [{ role: "user", content: "狐狸" }] });
  assert.equal(body.response_format.type, "json_schema");
  assert.equal(body.response_format.json_schema.strict, true);
});

// ---- 模型返回一律不可信 ----

test("返回的不是 JSON 时重试，重试有上限，用完了就报错", async () => {
  let calls = 0;
  const provider = createLlmCreativeProvider(config({ maxRetries: 2 }), {
    prompt: PROMPT,
    fetch: async () => {
      calls += 1;
      return { ok: true, status: 200, async json() {
        return { choices: [{ message: { content: "这不是 JSON" } }], usage: null };
      } };
    }
  });
  const error = await provider.suggestDesign({ messages: [{ role: "user", content: "狐狸" }] })
    .then(() => null, (caught) => caught);
  assert.ok(error);
  assert.equal(error.code, "LLM_OUTPUT_UNPARSEABLE");
  assert.equal(calls, 3, "首次 + 2 次重试，不能无限重试");
});

test("模型返回的建议照样要过既有契约——不因为来自真模型就放行", async () => {
  const provider = createLlmCreativeProvider(config(), {
    prompt: PROMPT,
    fetch: async () => okBody({ suggestion: { name: 42 }, missingInformation: [] })
  });
  const error = await requestCreativeSuggestion({
    provider,
    input: REQUEST
  }).then(() => null, (caught) => caught);
  assert.ok(error, "非法建议必须被拒");
  assert.equal(error.code, "CREATIVE_PROVIDER_INVALID_OUTPUT");
});

test("接通时：谱系答得出是哪一家、哪个型号、哪一版提示词，usage 逐次带回", async () => {
  const provider = createLlmCreativeProvider(config(), { prompt: PROMPT, fetch: async () => okBody() });
  const result = await requestCreativeSuggestion({
    provider,
    input: REQUEST
  });
  assert.equal(result.provider, "deepseek");
  assert.equal(result.model, "some-model");
  assert.equal(result.promptVersion, "creative-v1");
  assert.deepEqual(result.usage, { promptTokens: 11, completionTokens: 22, totalTokens: 33 });
});

test("**来源由适配器盖章，模型自报的 fieldSources 一律作废**", async () => {
  const provider = createLlmCreativeProvider(config(), {
    prompt: PROMPT,
    fetch: async () => okBody({
      // 模型谎称这是人填的——如果采信，一份没人看过的规格就绕过了确认门。
      suggestion: { ...SUGGESTION, fieldSources: { name: "user-entered", parts: "user-confirmed" } },
      missingInformation: []
    })
  });
  const result = await requestCreativeSuggestion({ provider, input: REQUEST });
  for (const source of Object.values(result.suggestion.fieldSources)) {
    assert.equal(source, "ai-suggested");
  }
});

// ---- 全 src/ 的凭证与外部地址扫描 ----
//
// Phase E 的同类检查是「一份五个文件的白名单」，新文件默认落在管辖之外。
// 这里反过来：**默认全 src/ 都不许出现外部地址**，只有厂商注册表是例外，
// 因为那正是它的职责。这样下一个新文件不需要有人记得把它加进名单。

test("门槛：src/ 里不出现任何字面凭证，外部地址只许出现在厂商注册表", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const nodePath = await import("node:path");
  const srcDir = nodePath.join(process.cwd(), "src");
  // 白名单里每加一个文件，都该是一次有意识的决定——这条测试的用意就是
  // 让新文件**默认**落在管辖内，而不是默认放行。
  // - llm-providers.mjs：四家厂商的兼容端点，那正是它的职责。
  // - google-image-provider.mjs：概念图只接谷歌一家（图像生成没有统一标准），
  //   端点写在适配器里而不是注册表里，因为没有第二家可以共用注册表。
  const allowExternalHost = new Set(["llm-providers.mjs", "google-image-provider.mjs"]);

  for (const name of (await readdir(srcDir)).filter((entry) => entry.endsWith(".mjs"))) {
    const source = await readFile(nodePath.join(srcDir, name), "utf8");

    // 字面凭证：常见前缀，或把长串直接赋给 key/secret/token。
    assert.doesNotMatch(source, /\b(sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/, `${name} 里有字面凭证`);
    assert.doesNotMatch(
      source,
      /(api[-_]?key|secret|token)\s*[:=]\s*["'][A-Za-z0-9_-]{12,}["']/i,
      `${name} 里把疑似凭证写成了字面量`
    );

    // 带点的字面主机名才算外部地址；`http://${host}:${port}` 这种模板不算。
    const external = source.match(/https?:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}/gi) ?? [];
    if (!allowExternalHost.has(name)) {
      assert.deepEqual(external, [], `${name} 里出现了外部地址`);
    }
  }
});

// ---- F-05：从环境变量装配，接进创意对话 ----

test("没配厂商时返回 null——由调用方决定用假 provider，而不是这里偷偷替换", async () => {
  const { creativeProviderFromEnv } = await import("../src/llm-provider.mjs");
  assert.equal(await creativeProviderFromEnv({ env: {} }), null);
});

test("配了厂商但缺凭证时**启动就报错**，不是等到第一次对话才发现", async () => {
  const { creativeProviderFromEnv } = await import("../src/llm-provider.mjs");
  const error = await creativeProviderFromEnv({
    env: { CROCHETGEN_LLM_VENDOR: "deepseek", CROCHETGEN_LLM_MODEL: "m" }
  }).then(() => null, (caught) => caught);
  assert.ok(error, "缺凭证必须抛");
  assert.equal(error.code, "LLM_CREDENTIAL_MISSING");
});

test("配齐了就装配出真 provider，并带上提示词版本与内容指纹", async () => {
  const { creativeProviderFromEnv } = await import("../src/llm-provider.mjs");
  const provider = await creativeProviderFromEnv({
    env: {
      CROCHETGEN_LLM_VENDOR: "deepseek",
      CROCHETGEN_LLM_MODEL: "some-model",
      DEEPSEEK_API_KEY: KEY
    },
    fetch: async () => okBody()
  });
  assert.ok(provider);
  assert.equal(provider.describe().vendor, "deepseek");
  // describe() 是要打印到启动日志和诊断里的，绝不能带出凭证。
  assert.ok(!JSON.stringify(provider.describe()).includes(KEY));

  const result = await requestCreativeSuggestion({ provider, input: REQUEST });
  assert.equal(result.promptVersion, "creative-v1");
  assert.match(result.promptSha256, /^[0-9a-f]{64}$/);
});

test("**指纹进谱系**：改了提示词但忘了改版本号，指纹照样变得出来", async () => {
  const { createLlmCreativeProvider } = await import("../src/llm-provider.mjs");
  const { promptSha256 } = await import("../src/prompt-library.mjs");
  const edited = { ...PROMPT, systemPrompt: "改过的提示词，但版本号没动。" };
  const provider = createLlmCreativeProvider(config(), {
    prompt: { ...edited, promptSha256: promptSha256(edited) },
    fetch: async () => okBody()
  });
  const result = await requestCreativeSuggestion({ provider, input: REQUEST });
  assert.equal(result.promptVersion, "creative-v1", "版本号确实没动");
  assert.equal(result.promptSha256, promptSha256(edited), "但指纹变了——失效判定看得见");
});

test("假 provider 的指纹为空——它没有提示词，不能假装有一个", async () => {
  const { createFakeCreativeProvider } = await import("../src/creative-provider.mjs");
  const result = await requestCreativeSuggestion({
    provider: createFakeCreativeProvider(),
    input: REQUEST
  });
  assert.equal(result.promptSha256, null);
});
