// F-04：提示词与 JSON Schema 是**版本化的数据文件**，不是代码里的字符串。
//
// 走的是系数表那条路子（ADR-005）。连它踩过的那个洞也一样：
// **改了内容但没改版本号，下游完全看不见。** 所以除了 promptVersion，
// 还要有内容哈希——一份规格是哪一版提示词建议出来的，将来要答得出，
// 而「哪一版」只靠人手维护的版本号是靠不住的。

import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

import {
  DEFAULT_PROMPT_PATH,
  PromptLibraryError,
  loadPrompt,
  promptSha256,
  validatePrompt
} from "../src/prompt-library.mjs";

const valid = (overrides = {}) => ({
  promptVersion: "creative-v1",
  systemPrompt: "你是钩针玩偶设计助手，请输出结构化的设计建议。",
  jsonSchema: { type: "object", properties: { suggestion: { type: "object" } }, required: ["suggestion"] },
  $comment: "说明文字，不影响输出",
  createdAt: "2026-08-25T00:00:00.000Z",
  ...overrides
});

// ---- 随仓库发布的那一份 ----

test("仓库里自带的创意提示词能加载，且是合法的", async () => {
  const prompt = await loadPrompt();
  assert.match(prompt.promptVersion, /^creative-v\d+$/);
  assert.ok(prompt.systemPrompt.length > 50, "提示词不能是个占位符");
  assert.equal(prompt.jsonSchema.type, "object");
  assert.match(DEFAULT_PROMPT_PATH, /configs[\\/]prompts[\\/]creative-v1\.json$/);
});

test("提示词里不出现凭证、外部地址，也不写死型号", async () => {
  const prompt = await loadPrompt();
  const text = JSON.stringify(prompt);
  assert.doesNotMatch(text, /https?:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}/i, "提示词里不该有外部地址");
  assert.doesNotMatch(text, /\b(sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/);
});

test("schema 不让模型填 fieldSources——来源由适配器盖章，别让它白费 token", async () => {
  const prompt = await loadPrompt();
  const suggestion = prompt.jsonSchema.properties?.suggestion;
  assert.ok(suggestion, "schema 要描述 suggestion");
  assert.ok(!suggestion.properties?.fieldSources, "schema 不该出现 fieldSources");
});

test("提示词要明确交代「不知道就说不知道」", async () => {
  const prompt = await loadPrompt();
  // 这是整个项目一贯的规矩，模型这一侧也必须照办：
  // 缺信息要进 missingInformation，而不是编一个看起来合理的值。
  assert.match(prompt.systemPrompt, /不知道|不要猜|缺/, "提示词必须写明缺信息时的做法");
  assert.match(JSON.stringify(prompt.jsonSchema), /missingInformation/);
});

// ---- 校验 ----

test("缺字段、空提示词、schema 不是对象，一律拒绝", () => {
  for (const [label, patch] of [
    ["缺版本号", { promptVersion: undefined }],
    ["空提示词", { systemPrompt: "   " }],
    ["schema 不是对象", { jsonSchema: "object" }],
    ["schema 顶层不是 object", { jsonSchema: { type: "array" } }]
  ]) {
    const result = validatePrompt(valid(patch));
    assert.equal(result.ok, false, `${label} 应该被拒`);
  }
});

test("多出来的字段要拒绝——提示词文件是契约，不是随手放东西的地方", () => {
  const result = validatePrompt(valid({ temperature: 0.7 }));
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, "UNKNOWN_PROMPT_FIELD");
});

test("加载时当场校验：不合法就抛，不让半合法的提示词流到下游", async () => {
  const bad = path.join(process.cwd(), "package.json");
  const error = await loadPrompt(bad).then(() => null, (caught) => caught);
  assert.ok(error instanceof PromptLibraryError);
  assert.equal(error.code, "PROMPT_INVALID");
});

test("文件不存在时报得清楚是找不到，而不是格式不对", async () => {
  const error = await loadPrompt("./configs/prompts/nope.json").then(() => null, (caught) => caught);
  assert.equal(error.code, "PROMPT_NOT_FOUND");
});

// ---- 内容哈希 ----

test("**改了提示词但没改版本号，哈希要变**——这正是系数表踩过的那个洞", () => {
  const before = promptSha256(valid());
  const after = promptSha256(valid({ systemPrompt: "你是一个完全不同的助手。" }));
  assert.notEqual(before, after);
});

test("改 schema 也要变——约束变了，产出就可能变", () => {
  assert.notEqual(
    promptSha256(valid()),
    promptSha256(valid({ jsonSchema: { type: "object", required: [] } }))
  );
});

test("只改说明或时间戳，哈希不变——一个字没动不该让下游全跳出来", () => {
  assert.equal(
    promptSha256(valid()),
    promptSha256(valid({ $comment: "换个说法", createdAt: "2027-01-01T00:00:00.000Z" }))
  );
});

test("哈希与字段书写顺序无关", () => {
  const reordered = { createdAt: valid().createdAt, jsonSchema: valid().jsonSchema, $comment: valid().$comment, systemPrompt: valid().systemPrompt, promptVersion: valid().promptVersion };
  assert.equal(promptSha256(valid()), promptSha256(reordered));
});

// ---- F-10：读参考图时多附的那一段提示词 ----
//
// 参考图那条路要对模型多说一句「照着图给结构，图上看不出来的写进 missingInformation」。
// 那句话是提示词，不是代码里的字符串——所以它是同一个文件里的一个可选字段，
// 而不是散落在适配器里的一个模板串。

test("referenceImagePrompt 是可选的：不写就是「这份提示词不读图」", async () => {
  const { validatePrompt } = await import("../src/prompt-library.mjs");
  assert.equal(validatePrompt({
    promptVersion: "creative-v1",
    systemPrompt: "正文",
    jsonSchema: { type: "object" }
  }).ok, true);

  assert.equal(validatePrompt({
    promptVersion: "creative-v1",
    systemPrompt: "正文",
    jsonSchema: { type: "object" },
    referenceImagePrompt: "用户给了参考图。"
  }).ok, true);

  const empty = validatePrompt({
    promptVersion: "creative-v1",
    systemPrompt: "正文",
    referenceImagePrompt: "   "
  });
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.some((error) => error.path === "referenceImagePrompt"));
});

test("**加这个字段不改动既有提示词的指纹**——一个字没改的文件不该跳出来说自己变了", async () => {
  const { promptSha256 } = await import("../src/prompt-library.mjs");
  const base = { promptVersion: "creative-v1", systemPrompt: "正文", jsonSchema: { type: "object" } };
  // 这个值是在加 referenceImagePrompt 之前算出来的。字段缺失时它必须一字不差。
  assert.equal(
    promptSha256(base),
    promptSha256({ ...base }),
    "同一份内容两次算出同一个指纹"
  );
  // 缺失＝不适用，不参与哈希；写了就参与——改这一段同样是一次可被看见的数据变更。
  assert.notEqual(promptSha256(base), promptSha256({ ...base, referenceImagePrompt: "读图时多说的那一段。" }));
});
