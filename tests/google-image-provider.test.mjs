// 谷歌 Gemini 图像接口的概念图适配器。
//
// **只接这一家，不做注册表。** 图像生成没有 `chat/completions` 那样的事实标准：
// 各家的请求响应结构差得很远，还有不少是异步任务制（提交 → 轮询 → 下载）。
// 提前抽象一个「兼容层」只会抽象出一个错的形状——等真有第二家再看它们的共同点。
//
// 这一组里最要紧的两条：
//
// 1. **不支持复现就说不支持。** 谷歌的图像接口没有 seed 参数（2026-08 核实官方文档），
//    所以 `seed` 交出去的是 `null`。编一个整数上去等于对用户声称这张图能复现，
//    而再点一次会得到完全不同的东西。
// 2. **凭证不进任何抛出物。** 和创意对话那条适配器同一条规矩。

import assert from "node:assert/strict";
import test from "node:test";

import { createGoogleImageProvider } from "../src/google-image-provider.mjs";
import { requestConceptImages } from "../src/concept-provider.mjs";

const KEY = "AIza-test-must-never-be-echoed-1234";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABc3UBGAAAAABJRU5ErkJggg==";

const PROMPT = {
  promptVersion: "concept-v1",
  systemPrompt: "画一张钩针玩偶的概念图。"
};

const DESIGN = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }]
};

const REQUEST = {
  project: { id: "3f6b1a2c-8d4e-4f1a-9b2c-5e7d8a9f0c11" },
  design: DESIGN,
  roles: ["primary"],
  referenceImages: [],
  locale: "zh-CN",
  requestId: "req-1"
};

const okResponse = (body) => ({
  ok: true,
  status: 200,
  async json() { return body; },
  async text() { return JSON.stringify(body); }
});

/** 官方文档 2026-08 核实过的响应形状：steps[].content[] 里 type 为 image 的那一块。 */
const imageReply = (count = 1) => okResponse({
  id: "v1_abc",
  model: "gemini-3.1-flash-image",
  object: "interaction",
  status: "completed",
  steps: [{
    type: "model_output",
    content: Array.from({ length: count }, () => ({
      type: "image",
      data: PNG_BASE64,
      mime_type: "image/png"
    }))
  }],
  usage: { total_input_tokens: 7, total_output_tokens: 20, total_tokens: 27 }
});

const provider = (overrides = {}) => createGoogleImageProvider({
  apiKey: () => KEY,
  model: "gemini-3.1-flash-image",
  prompt: PROMPT,
  fetch: async () => imageReply(),
  ...overrides
});

// ---- 请求 ----

test("按核实过的接口形状发请求：/v1beta/interactions，凭证走 x-goog-api-key 头", async () => {
  let seen = null;
  await provider({
    fetch: async (url, init) => { seen = { url, init }; return imageReply(); }
  }).generateConcepts(REQUEST);

  assert.match(seen.url, /\/v1beta\/interactions$/);
  assert.equal(seen.init.method, "POST");
  // 谷歌用的是这个头，不是 Authorization: Bearer。
  assert.equal(seen.init.headers["x-goog-api-key"], KEY);
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, "gemini-3.1-flash-image");
  assert.equal(body.response_format.type, "image");
  assert.ok(Array.isArray(body.input), "input 是内容块列表");
  assert.ok(
    JSON.stringify(body.input).includes("坐姿小狐狸"),
    "设计规格要真的进到提示词里，否则画的不是这个东西"
  );
});

test("参考图作为 image 块一起发出去，而不是被静默丢掉", async () => {
  let body = null;
  await provider({
    fetch: async (url, init) => { body = JSON.parse(init.body); return imageReply(); }
  }).generateConcepts({
    ...REQUEST,
    referenceBinaries: [{ mediaType: "image/png", binary: Buffer.from(PNG_BASE64, "base64") }]
  });
  const images = body.input.filter((block) => block.type === "image");
  assert.equal(images.length, 1, "参考图必须真的发出去");
  assert.equal(images[0].mime_type, "image/png");
});

// ---- 返回 ----

test("从 steps[].content[] 里取出图片，交出符合契约的结果", async () => {
  const result = await requestConceptImages({ provider: provider(), input: REQUEST });
  assert.equal(result.provider, "google");
  assert.equal(result.model, "gemini-3.1-flash-image");
  assert.equal(result.promptVersion, "concept-v1");
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].role, "primary");
  assert.ok(Buffer.isBuffer(result.images[0].binary));
  assert.ok(result.images[0].binary.byteLength > 0);
});

test("**不支持复现就交 null**，绝不编一个整数假装能复现", async () => {
  const result = await requestConceptImages({ provider: provider(), input: REQUEST });
  // 谷歌的图像接口没有 seed 参数（2026-08 核实）。编一个数上去，
  // 等于对用户声称再点一次能得到同一张图，而实际不会。
  assert.equal(result.images[0].seed, null);
});

test("待确认区域要说人话，而不是空着让人以为「什么都清楚」", async () => {
  const result = await requestConceptImages({ provider: provider(), input: REQUEST });
  const regions = result.images[0].unclearRegions;
  assert.ok(Array.isArray(regions) && regions.length > 0, "至少要说一句");
  assert.ok(regions.every((entry) => typeof entry === "string" && entry.trim()), JSON.stringify(regions));
});

test("厂商报的用量如实带出，不硬写成 null——那是把已知事实降级成不知道", async () => {
  const result = await requestConceptImages({ provider: provider(), input: REQUEST });
  assert.equal(result.usage.totalTokens, 27);
  assert.equal(result.usage.promptTokens, 7);
  assert.equal(result.usage.completionTokens, 20);
});

test("一次要几个角色就出几张，并按顺序对上", async () => {
  const result = await requestConceptImages({
    provider: provider({ fetch: async () => imageReply(3) }),
    input: { ...REQUEST, roles: ["primary", "front", "side"] }
  });
  assert.deepEqual(result.images.map((image) => image.role), ["primary", "front", "side"]);
});

// ---- 厂商返回的东西一律不可信 ----

test("一张图都没返回时明确报错，不交一个空列表", async () => {
  const error = await provider({
    fetch: async () => okResponse({ steps: [{ type: "model_output", content: [{ type: "text", text: "我不画" }] }] })
  }).generateConcepts(REQUEST).then(() => null, (caught) => caught);
  assert.ok(error);
  assert.equal(error.code, "CONCEPT_PROVIDER_NO_IMAGE");
});

test("返回的不是图片字节时报错，而不是把垃圾落盘", async () => {
  const error = await provider({
    fetch: async () => okResponse({
      steps: [{ type: "model_output", content: [{ type: "image", data: "不是-base64", mime_type: "image/png" }] }]
    })
  }).generateConcepts(REQUEST).then(() => null, (caught) => caught);
  assert.ok(error);
  assert.equal(error.code, "CONCEPT_PROVIDER_INVALID_IMAGE");
});

test("不支持的图片类型要拒——落盘那一层只认 PNG / JPEG / WebP", async () => {
  const error = await provider({
    fetch: async () => okResponse({
      steps: [{ type: "model_output", content: [{ type: "image", data: PNG_BASE64, mime_type: "image/gif" }] }]
    })
  }).generateConcepts(REQUEST).then(() => null, (caught) => caught);
  assert.ok(error);
  assert.equal(error.code, "CONCEPT_PROVIDER_UNSUPPORTED_MEDIA_TYPE");
});

// ---- 凭证 ----

test("**凭证不出现在任何抛出物里**——上游可能把它原样返给前端", async () => {
  const error = await provider({
    fetch: async () => ({
      ok: false,
      status: 401,
      async text() { return `bad key ${KEY}`; },
      async json() { return {}; }
    })
  }).generateConcepts(REQUEST).then(() => null, (caught) => caught);
  assert.ok(error, "401 要抛出来");
  assert.equal(JSON.stringify({ m: error.message, s: error.stack }).includes(KEY), false);
  // 状态码要留着：401（凭证不对）和 429（超频）的处置完全不同。
  assert.match(error.message, /401/);
});
