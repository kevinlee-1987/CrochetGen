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

// ---- F-09：同一份适配器，第二种产出 ----
//
// 轮廓和创意规格共用厂商配置、共用超时重试、共用凭证规矩。
// 不同的只有提示词文件与那份契约——所以这里只测「确实是同一份实现」
// 以及「轮廓这条路自己的那几条」。

const SHAPE_REQUEST = {
  project: { id: "3f6b1a2c-8d4e-4f1a-9b2c-5e7d8a9f0c11" },
  design: { name: "小狐狸", promptSummary: "一只橙色小狐狸。" },
  parts: [{ partId: "head", name: "头部", mainAxis: "z", targetDimensionsMm: { x: 92, y: 86, z: 92 } }],
  locale: "zh-CN",
  requestId: "req-shape-1"
};

const SHAPE_PROMPT = {
  promptVersion: "shape-v1",
  systemPrompt: "你在为一只钩针玩偶的每个部件给出造型轮廓。",
  jsonSchema: { type: "object" }
};

const MODEL_SHAPE = {
  partId: "head",
  mainAxis: "z",
  lengthMm: 92,
  crossSection: { x: 1, y: 0.935 },
  profile: [
    { t: 0, radiusMm: 0 },
    { t: 0.25, radiusMm: 32.527 },
    { t: 0.5, radiusMm: 46 },
    { t: 0.75, radiusMm: 32.527 },
    { t: 1, radiusMm: 0 }
  ],
  caps: { start: "closed", end: "closed" }
};

const shapeBody = (payload = { shapes: [MODEL_SHAPE], missingInformation: [] }) => ({
  ok: true,
  status: 200,
  async json() {
    return {
      choices: [{ message: { content: JSON.stringify(payload) } }],
      usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 }
    };
  }
});

test("轮廓也走 OpenAI 兼容的 chat/completions，和创意共用同一份厂商配置", async () => {
  const { createLlmShapeProvider } = await import("../src/llm-provider.mjs");
  const { requestShapeSuggestion } = await import("../src/shape-provider.mjs");
  const calls = [];
  const provider = createLlmShapeProvider(config(), {
    prompt: SHAPE_PROMPT,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return shapeBody();
    }
  });
  const result = await requestShapeSuggestion({ provider, input: SHAPE_REQUEST });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.deepseek.com/v1/chat/completions");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, "some-model");
  assert.equal(sent.messages[0].role, "system");
  assert.equal(sent.messages[0].content, SHAPE_PROMPT.systemPrompt);
  // 部件清单必须真的发出去：模型看不到目标尺寸就只能编一个。
  assert.match(JSON.stringify(sent.messages), /head/);
  assert.match(JSON.stringify(sent.messages), /92/);

  assert.equal(result.provider, "deepseek");
  assert.equal(result.model, "some-model");
  assert.equal(result.promptVersion, "shape-v1");
  assert.deepEqual(result.usage, { promptTokens: 7, completionTokens: 9, totalTokens: 16 });
});

test("**来源由适配器盖章，模型自报的 source 一律作废**", async () => {
  const { createLlmShapeProvider } = await import("../src/llm-provider.mjs");
  const { requestShapeSuggestion } = await import("../src/shape-provider.mjs");
  const provider = createLlmShapeProvider(config(), {
    prompt: SHAPE_PROMPT,
    // 模型自报 user-confirmed 就绕过了确认门——它没有资格陈述这个事实。
    fetch: async () => shapeBody({
      shapes: [{ ...MODEL_SHAPE, source: "user-confirmed" }],
      missingInformation: []
    })
  });
  const result = await requestShapeSuggestion({ provider, input: SHAPE_REQUEST });
  assert.equal(Object.hasOwn(result.shapes[0], "source"), false);
});

test("模型返回的轮廓照样要过 PartShape 契约——不因为来自真模型就放行", async () => {
  const { createLlmShapeProvider } = await import("../src/llm-provider.mjs");
  const { requestShapeSuggestion } = await import("../src/shape-provider.mjs");
  const provider = createLlmShapeProvider(config(), {
    prompt: SHAPE_PROMPT,
    // 封口端半径不为 0：会漏出一圈开放边。
    fetch: async () => shapeBody({
      shapes: [{ ...MODEL_SHAPE, profile: [{ t: 0, radiusMm: 12 }, { t: 1, radiusMm: 0 }] }],
      missingInformation: []
    })
  });
  const error = await requestShapeSuggestion({ provider, input: SHAPE_REQUEST })
    .then(() => null, (caught) => caught);
  assert.equal(error.code, "SHAPE_PROVIDER_INVALID_OUTPUT");
});

test("轮廓这条路的重试同样只针对「返回的不是 JSON」，且有上限", async () => {
  const { createLlmShapeProvider } = await import("../src/llm-provider.mjs");
  const { requestShapeSuggestion } = await import("../src/shape-provider.mjs");
  let attempts = 0;
  const provider = createLlmShapeProvider(config({ maxRetries: 1 }), {
    prompt: SHAPE_PROMPT,
    fetch: async () => {
      attempts += 1;
      return { ok: true, status: 200, async json() { return { choices: [{ message: { content: "不是 JSON" } }] }; } };
    }
  });
  const error = await requestShapeSuggestion({ provider, input: SHAPE_REQUEST })
    .then(() => null, (caught) => caught);
  assert.equal(attempts, 2, "一次原始调用加一次重试，不许无限试下去");
  assert.equal(error.code, "SHAPE_PROVIDER_FAILED");
});

test("轮廓适配器的凭证同样不进错误信息", async () => {
  const { createLlmShapeProvider } = await import("../src/llm-provider.mjs");
  const provider = createLlmShapeProvider(config(), {
    prompt: SHAPE_PROMPT,
    fetch: async () => ({ ok: false, status: 401, async text() { return `bad key ${KEY}`; } })
  });
  const error = await provider.suggestDesignShapes(SHAPE_REQUEST).then(() => null, (caught) => caught);
  assert.match(error.message, /401/, "状态码要留着——401 和 429 要分得清");
  assert.equal(inspect(error, { depth: 8 }).includes(KEY), false);
});

test("没配厂商时轮廓 provider 也返回 null，缺凭证时同样启动就报错", async () => {
  const { shapeProviderFromEnv } = await import("../src/llm-provider.mjs");
  assert.equal(await shapeProviderFromEnv({ env: {} }), null);

  const error = await shapeProviderFromEnv({
    env: { CROCHETGEN_LLM_VENDOR: "deepseek", CROCHETGEN_LLM_MODEL: "deepseek-chat" }
  }).then(() => null, (caught) => caught);
  assert.ok(error instanceof LlmConfigError);
  assert.equal(error.code, "LLM_CREDENTIAL_MISSING");
});

test("装配出来的轮廓 provider 说得出自己用的是哪一版提示词", async () => {
  const { shapeProviderFromEnv } = await import("../src/llm-provider.mjs");
  const provider = await shapeProviderFromEnv({
    env: {
      CROCHETGEN_LLM_VENDOR: "deepseek",
      CROCHETGEN_LLM_MODEL: "deepseek-chat",
      DEEPSEEK_API_KEY: KEY
    },
    fetch: async () => shapeBody()
  });
  const described = provider.describe();
  assert.equal(described.vendor, "deepseek");
  assert.equal(described.promptVersion, "shape-v1");
  assert.match(described.promptSha256, /^[0-9a-f]{64}$/);
  assert.equal(inspect(described, { depth: 8 }).includes(KEY), false);
});

// ---- F-10：多模态读参考图 ----
//
// 图必须跟着**那一句话**走。用户说的是「照这张图改耳朵」，把图和这句话拆到
// 两条消息里，模型就得自己猜它们的对应关系。
//
// 还有一条更要紧：**没有读图提示词就拒绝把图发出去**。模型收到几张没有任何说明的图，
// 多半会从图上估一个尺寸出来，而一张图没有比例尺——估出来的毫米数会一路走到
// 线材用量和购买清单上。

const REFERENCES = [
  {
    id: "5c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
    mediaType: "image/png",
    byteLength: 8,
    sha256: "d".repeat(64),
    base64: "aGVsbG8="
  }
];

const READING_PROMPT = { ...PROMPT, referenceImagePrompt: "用户附了参考图，照着图看造型，不要照着图猜尺寸。" };

test("参考图挂在最后一条用户消息上，和那句话在一起", async () => {
  const { createLlmCreativeProvider } = await import("../src/llm-provider.mjs");
  const calls = [];
  const provider = createLlmCreativeProvider(config(), {
    prompt: READING_PROMPT,
    fetch: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return okBody();
    }
  });
  await requestCreativeSuggestion({
    provider,
    input: { ...REQUEST, references: REFERENCES }
  });

  const sent = calls[0].messages;
  // 读图那一段插在正文之后：它是对这一次请求的补充说明，不是另一套人格。
  assert.equal(sent[0].content, PROMPT.systemPrompt);
  assert.equal(sent[1].content, READING_PROMPT.referenceImagePrompt);

  const lastUser = sent.findLast((message) => message.role === "user");
  assert.ok(Array.isArray(lastUser.content), "带图的那条消息是内容块列表");
  assert.deepEqual(lastUser.content[0], { type: "text", text: "一只小狐狸" });
  assert.deepEqual(lastUser.content[1], {
    type: "image_url",
    image_url: { url: "data:image/png;base64,aGVsbG8=" }
  });
});

test("**没有读图提示词就拒绝把图发出去**，而不是静默地发一堆没说明的图", async () => {
  const { createLlmCreativeProvider } = await import("../src/llm-provider.mjs");
  let called = false;
  const provider = createLlmCreativeProvider(config(), {
    prompt: PROMPT,
    fetch: async () => {
      called = true;
      return okBody();
    }
  });
  const error = await provider.suggestDesign({ ...REQUEST, references: REFERENCES })
    .then(() => null, (caught) => caught);
  assert.equal(error.code, "LLM_REFERENCE_NOT_SUPPORTED");
  assert.equal(called, false, "一个字节都不该发出去");
});

test("不附图时消息结构和从前逐条一致——读图不该改动既有那条路", async () => {
  const { createLlmCreativeProvider } = await import("../src/llm-provider.mjs");
  const calls = [];
  const provider = createLlmCreativeProvider(config(), {
    prompt: READING_PROMPT,
    fetch: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return okBody();
    }
  });
  await requestCreativeSuggestion({ provider, input: REQUEST });
  assert.deepEqual(calls[0].messages, [
    { role: "system", content: PROMPT.systemPrompt },
    { role: "user", content: "一只小狐狸" }
  ]);
});

test("轮廓那条路同样读得了图，同样在没有读图提示词时拒绝", async () => {
  const { createLlmShapeProvider } = await import("../src/llm-provider.mjs");
  const { requestShapeSuggestion } = await import("../src/shape-provider.mjs");
  const calls = [];
  const provider = createLlmShapeProvider(config(), {
    prompt: { ...SHAPE_PROMPT, referenceImagePrompt: "图给的是形状，尺寸仍以目标尺寸为准。" },
    fetch: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return shapeBody();
    }
  });
  await requestShapeSuggestion({ provider, input: { ...SHAPE_REQUEST, references: REFERENCES } });
  const lastUser = calls[0].messages.findLast((message) => message.role === "user");
  assert.equal(lastUser.content[1].image_url.url, "data:image/png;base64,aGVsbG8=");

  const blind = createLlmShapeProvider(config(), { prompt: SHAPE_PROMPT, fetch: async () => shapeBody() });
  const error = await blind.suggestDesignShapes({ ...SHAPE_REQUEST, references: REFERENCES })
    .then(() => null, (caught) => caught);
  assert.equal(error.code, "LLM_REFERENCE_NOT_SUPPORTED");
});

test("两份内置提示词都带读图那一段——不然读参考图这条路根本发不出去", async () => {
  const { loadPrompt, DEFAULT_PROMPT_PATH, DEFAULT_SHAPE_PROMPT_PATH } = await import("../src/prompt-library.mjs");
  for (const source of [DEFAULT_PROMPT_PATH, DEFAULT_SHAPE_PROMPT_PATH]) {
    const prompt = await loadPrompt(source);
    assert.equal(typeof prompt.referenceImagePrompt, "string", source);
    // 「图上看不出来的写进 missingInformation」是这一段存在的全部理由。
    assert.match(prompt.referenceImagePrompt, /尺寸/);
  }
});
