import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createFakeCreativeProvider,
  requestCreativeSuggestion,
  validateCreativeProviderRequest,
  validateCreativeProviderResult
} from "../src/creative-provider.mjs";

const fixtureRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "creative-provider");
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

async function fixture(name) {
  return JSON.parse(await readFile(path.join(fixtureRoot, `${name}-v1.json`), "utf8"));
}

function input(content, overrides = {}) {
  return {
    project: { id: PROJECT_ID, name: "新玩偶", activeDesignRevision: null },
    messages: [{ id: "message-1", role: "user", content, status: "completed" }],
    currentDesign: null,
    locale: "zh-CN",
    requestId: "request-1",
    ...overrides
  };
}

test("fake provider returns deterministic fox, rabbit, and generic fixture contracts", async () => {
  const provider = createFakeCreativeProvider();
  const cases = ["fox", "rabbit", "generic"];

  for (const fixtureName of cases) {
    const { prompt, expected } = await fixture(fixtureName);
    const first = await requestCreativeSuggestion({ provider, input: input(prompt), timeoutMs: 100 });
    const second = await requestCreativeSuggestion({ provider, input: input(prompt), timeoutMs: 100 });
    assert.deepEqual(second, first);
    assert.equal(first.provider, expected.provider);
    assert.equal(first.model, expected.model);
    assert.equal(first.promptVersion, expected.promptVersion);
    assert.equal(first.suggestion.name, expected.name);
    assert.equal(first.suggestion.targetDimensionsMm.height, expected.heightMm);
    assert.equal(first.suggestion.parts.length, expected.partTypes);
    assert.deepEqual(first.missingInformation, expected.missingInformation);
    assert.deepEqual(validateCreativeProviderResult(first), { ok: true, value: first, errors: [] });
  }
});

test("fake provider applies an explicit size change to the current design without mutating it", async () => {
  const provider = createFakeCreativeProvider();
  const currentDesign = (await requestCreativeSuggestion({
    provider,
    input: input("做一只 22cm 高、大头短肢的坐姿小狐狸"),
    timeoutMs: 100
  })).suggestion;
  const original = structuredClone(currentDesign);

  const result = await requestCreativeSuggestion({
    provider,
    input: input("高度改成 24cm", { currentDesign }),
    timeoutMs: 100
  });

  assert.equal(result.suggestion.targetDimensionsMm.height, 240);
  assert.equal(result.suggestion.fieldSources.targetDimensionsMm, "ai-suggested");
  assert.deepEqual(currentDesign, original);
});

test("provider timeout and external abort are mapped to stable sanitized errors", async () => {
  const provider = createFakeCreativeProvider({ delayMs: 50 });
  await assert.rejects(
    requestCreativeSuggestion({ provider, input: input("小狐狸"), timeoutMs: 5 }),
    (error) => error.code === "CREATIVE_PROVIDER_TIMEOUT"
      && error.statusCode === 504
      && !error.message.includes("src/")
  );

  const controller = new AbortController();
  const request = requestCreativeSuggestion({
    provider,
    input: input("小狐狸", { signal: controller.signal }),
    timeoutMs: 100
  });
  controller.abort();
  await assert.rejects(request, (error) => error.code === "CREATIVE_PROVIDER_FAILED" && error.statusCode === 502);
});

test("provider exceptions and malformed outputs cannot leak or masquerade as valid suggestions", async () => {
  const leakingProvider = {
    async suggestDesign() {
      throw new Error("C:\\private\\provider.mjs API_KEY=secret-value");
    }
  };
  await assert.rejects(
    requestCreativeSuggestion({ provider: leakingProvider, input: input("小狐狸"), timeoutMs: 100 }),
    (error) => error.code === "CREATIVE_PROVIDER_FAILED"
      && !error.message.includes("private")
      && !error.message.includes("secret-value")
  );

  const invalid = await fixture("invalid");
  const validation = validateCreativeProviderResult(invalid);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.length >= 3);

  await assert.rejects(
    requestCreativeSuggestion({
      provider: { async suggestDesign() { return invalid; } },
      input: input("小狐狸"),
      timeoutMs: 100
    }),
    (error) => error.code === "CREATIVE_PROVIDER_INVALID_OUTPUT" && error.fieldErrors.length >= 3
  );
});

test("provider request context is validated and suggestions cannot claim server-owned revision fields", async () => {
  const requestValidation = validateCreativeProviderRequest({
    project: { id: "../escape" },
    messages: "not-an-array",
    currentDesign: [],
    locale: "",
    requestId: ""
  });
  assert.equal(requestValidation.ok, false);
  assert.deepEqual(new Set(requestValidation.errors.map(({ path }) => path)), new Set([
    "project.id",
    "messages",
    "currentDesign",
    "locale",
    "requestId"
  ]));

  await assert.rejects(
    requestCreativeSuggestion({ provider: createFakeCreativeProvider(), input: {}, timeoutMs: 100 }),
    (error) => error.code === "CREATIVE_PROVIDER_INVALID_REQUEST" && error.statusCode === 400
  );

  const valid = await requestCreativeSuggestion({
    provider: createFakeCreativeProvider(),
    input: input("小狐狸"),
    timeoutMs: 100
  });
  const forged = structuredClone(valid);
  forged.suggestion.projectId = PROJECT_ID;
  forged.suggestion.revision = 999;
  forged.internalTrace = "do-not-accept";
  const outputValidation = validateCreativeProviderResult(forged);
  assert.equal(outputValidation.ok, false);
  assert.deepEqual(new Set(outputValidation.errors.map(({ path }) => path)), new Set([
    "internalTrace",
    "suggestion.projectId",
    "suggestion.revision"
  ]));
});
