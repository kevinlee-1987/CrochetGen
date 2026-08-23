import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  ConceptProviderError,
  createFakeConceptProvider,
  requestConceptImages,
  validateConceptProviderRequest,
  validateConceptProviderResult
} from "../src/concept-provider.mjs";
import { sniffImageMediaType } from "../src/concept-asset-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function designSpec(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    projectId: PROJECT_ID,
    revision: 3,
    name: "坐姿小狐狸",
    promptSummary: "橙色坐姿小狐狸，大头短肢。",
    targetDimensionsMm: { height: 220, width: 150, depth: 135 },
    style: ["大头", "短肢"],
    pose: "坐姿",
    difficulty: "beginner",
    palette: [
      { id: "orange", label: "主体橙", hex: "#c96832" },
      { id: "cream", label: "腹部米", hex: "#f2e4ce" }
    ],
    parts: [{
      id: "head",
      name: "头部",
      quantity: 1,
      targetDimensionsMm: { x: 92, y: 86, z: 88 },
      mainAxis: "y",
      startSide: "negative",
      paletteId: "orange",
      construction: "crochet"
    }],
    accessories: [],
    fieldSources: {},
    status: "confirmed",
    createdAt: "2026-08-23T00:00:00.000Z",
    confirmedAt: "2026-08-23T00:30:00.000Z",
    ...overrides
  };
}

function request(overrides = {}) {
  return {
    project: { id: PROJECT_ID },
    design: designSpec(),
    roles: ["primary"],
    referenceImages: [],
    locale: "zh-CN",
    requestId: "concept-request-1",
    ...overrides
  };
}

test("a well formed request passes and a request without a design is rejected", () => {
  assert.equal(validateConceptProviderRequest(request()).ok, true);

  const noDesign = validateConceptProviderRequest(request({ design: null }));
  assert.equal(noDesign.ok, false);
  assert.ok(noDesign.errors.some((error) => error.path === "design"));

  const badProject = validateConceptProviderRequest(request({ project: { id: "not-a-uuid" } }));
  assert.equal(badProject.ok, false);
  assert.ok(badProject.errors.some((error) => error.path === "project.id"));
});

test("requested roles must be valid, non-empty and bounded", () => {
  assert.equal(validateConceptProviderRequest(request({ roles: [] })).ok, false);
  assert.equal(validateConceptProviderRequest(request({ roles: ["poster"] })).ok, false);
  assert.equal(validateConceptProviderRequest(request({ roles: ["primary", "front", "side", "back"] })).ok, true);

  const tooMany = validateConceptProviderRequest(request({
    roles: ["primary", "front", "side", "back", "other", "primary"]
  }));
  assert.equal(tooMany.ok, false);
});

test("reference images must be sha256 digests so nothing unhashed is smuggled in", () => {
  assert.equal(validateConceptProviderRequest(request({ referenceImages: ["a".repeat(64)] })).ok, true);
  assert.equal(validateConceptProviderRequest(request({ referenceImages: ["not-a-hash"] })).ok, false);
});

test("the fake provider returns one image per requested role", async () => {
  const provider = createFakeConceptProvider();
  const result = await provider.generateConcepts(request({ roles: ["primary", "side"] }));

  assert.equal(result.provider, "fake");
  assert.deepEqual(result.images.map((image) => image.role), ["primary", "side"]);
  for (const image of result.images) {
    assert.ok(Buffer.isBuffer(image.binary));
    assert.equal(sniffImageMediaType(image.binary), "image/png", "产出必须是仓储层能接受的真实位图");
    assert.ok(Number.isInteger(image.seed));
    assert.ok(Array.isArray(image.unclearRegions));
  }
});

test("the same design and seed always produce byte-identical images", async () => {
  const provider = createFakeConceptProvider();
  const first = await provider.generateConcepts(request({ seed: 42 }));
  const second = await provider.generateConcepts(request({ seed: 42 }));

  const digest = (result) => result.images.map((image) => createHash("sha256").update(image.binary).digest("hex"));
  assert.deepEqual(digest(first), digest(second));
  assert.deepEqual(first.images.map((image) => image.seed), second.images.map((image) => image.seed));
});

test("a different seed or a different design produces different images", async () => {
  const provider = createFakeConceptProvider();
  const digest = async (input) => {
    const result = await provider.generateConcepts(input);
    return createHash("sha256").update(result.images[0].binary).digest("hex");
  };

  const base = await digest(request({ seed: 1 }));
  assert.notEqual(base, await digest(request({ seed: 2 })));
  assert.notEqual(
    base,
    await digest(request({ seed: 1, design: designSpec({ palette: [{ id: "grey", label: "灰", hex: "#808080" }] }) }))
  );
});

test("the offline provider flags what a placeholder image cannot show", async () => {
  const provider = createFakeConceptProvider();
  const result = await provider.generateConcepts(request({ roles: ["primary"] }));
  const primary = result.images[0];

  assert.ok(primary.unclearRegions.length > 0, "占位图不能假装它展示了真实结构");
  assert.ok(primary.unclearRegions.every((region) => typeof region === "string" && region.length > 0));
});

test("the provider result rejects server-owned fields and unknown fields", () => {
  const valid = {
    provider: "fake",
    model: "fixture-v1",
    promptVersion: "concept-v1",
    images: [{ role: "primary", binary: Buffer.from("x"), seed: 1, unclearRegions: [] }],
    usage: null
  };
  assert.equal(validateConceptProviderResult(valid).ok, true);

  const unknown = validateConceptProviderResult({ ...valid, extra: true });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((error) => error.path === "extra"));

  for (const field of ["id", "projectId", "revision", "status", "createdAt", "selectedAt", "sha256", "byteLength"]) {
    const result = validateConceptProviderResult({
      ...valid,
      images: [{ ...valid.images[0], [field]: "anything" }]
    });
    assert.equal(result.ok, false, field);
    assert.ok(result.errors.some((error) => error.code === "SERVER_OWNED_FIELD"), field);
  }
});

test("the provider result requires real binary content for every image", () => {
  const base = { provider: "fake", model: "m", promptVersion: "v", usage: null };
  for (const binary of [null, "not a buffer", Buffer.alloc(0)]) {
    const result = validateConceptProviderResult({
      ...base,
      images: [{ role: "primary", binary, seed: 1, unclearRegions: [] }]
    });
    assert.equal(result.ok, false, String(binary));
    assert.ok(result.errors.some((error) => error.path === "images[0].binary"));
  }

  const noSeed = validateConceptProviderResult({
    ...base,
    images: [{ role: "primary", binary: Buffer.from("x"), unclearRegions: [] }]
  });
  assert.equal(noSeed.ok, false);
  assert.ok(noSeed.errors.some((error) => error.path === "images[0].seed"));
});

test("a provider timeout is reported as a timeout and creates nothing", async () => {
  const slow = { async generateConcepts() { await new Promise((resolve) => setTimeout(resolve, 50)); } };
  await assert.rejects(
    () => requestConceptImages({ provider: slow, input: request(), timeoutMs: 5 }),
    (error) => error instanceof ConceptProviderError && error.code === "CONCEPT_PROVIDER_TIMEOUT" && error.statusCode === 504
  );
});

test("the provider is asked to stop through an abort signal", async () => {
  let sawSignal = null;
  const observer = {
    async generateConcepts({ signal }) {
      sawSignal = signal;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  await assert.rejects(() => requestConceptImages({ provider: observer, input: request(), timeoutMs: 5 }));
  assert.ok(sawSignal, "Provider 必须收到 AbortSignal");
  assert.equal(sawSignal.aborted, true, "超时后必须真的取消，而不是任由它继续跑");
});

test("an invalid provider output is reported without leaking provider internals", async () => {
  const broken = {
    async generateConcepts() {
      return { provider: "fake", model: "m", promptVersion: "v", images: [], usage: null, secret: "sk-private" };
    }
  };
  await assert.rejects(
    () => requestConceptImages({ provider: broken, input: request() }),
    (error) => {
      assert.equal(error.code, "CONCEPT_PROVIDER_INVALID_OUTPUT");
      assert.doesNotMatch(error.message, /sk-private/);
      return true;
    }
  );
});

test("a provider that throws is normalised to a safe failure", async () => {
  const failing = {
    async generateConcepts() {
      throw new Error("connect ECONNREFUSED 10.0.0.1:443 with key sk-private");
    }
  };
  await assert.rejects(
    () => requestConceptImages({ provider: failing, input: request() }),
    (error) => {
      assert.equal(error.code, "CONCEPT_PROVIDER_FAILED");
      assert.equal(error.statusCode, 502);
      assert.doesNotMatch(error.message, /sk-private|ECONNREFUSED|10\.0\.0\.1/);
      return true;
    }
  );
});

test("an invalid request is refused before the provider is ever called", async () => {
  let called = false;
  const provider = { async generateConcepts() { called = true; } };
  await assert.rejects(
    () => requestConceptImages({ provider, input: request({ design: null }) }),
    (error) => error.code === "CONCEPT_PROVIDER_INVALID_REQUEST" && error.statusCode === 400
  );
  assert.equal(called, false);
});

test("the fake provider stays offline: it performs no network access", async () => {
  const originalFetch = globalThis.fetch;
  let attempted = false;
  globalThis.fetch = () => { attempted = true; throw new Error("network access is not allowed"); };
  try {
    const provider = createFakeConceptProvider();
    const result = await provider.generateConcepts(request());
    assert.equal(result.images.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(attempted, false);
});
