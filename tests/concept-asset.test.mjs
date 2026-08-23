import assert from "node:assert/strict";
import test from "node:test";

import { CONCEPT_ROLES, normalizeConceptAsset, validateConceptAsset } from "../src/concept-asset.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ASSET_ID = "22222222-2222-4222-8222-222222222222";

function uploadedAsset(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    id: ASSET_ID,
    projectId: PROJECT_ID,
    revision: 1,
    designRevision: 3,
    role: "primary",
    source: "user-upload",
    status: "candidate",
    mediaType: "image/png",
    byteLength: 148213,
    sha256: "a".repeat(64),
    unclearRegions: [],
    provider: null,
    referenceHashes: [],
    createdAt: "2026-08-23T00:00:00.000Z",
    selectedAt: null,
    ...overrides
  };
}

function generatedAsset(overrides = {}) {
  return uploadedAsset({
    source: "provider",
    provider: { name: "fake", model: "fixture-v1", promptVersion: "concept-v1", seed: 12345 },
    ...overrides
  });
}

test("concept roles cover a primary reference plus the standard views", () => {
  assert.deepEqual(CONCEPT_ROLES, ["primary", "front", "side", "back", "other"]);
});

test("a valid uploaded asset passes and a valid generated asset passes", () => {
  assert.equal(validateConceptAsset(uploadedAsset()).ok, true);
  assert.equal(validateConceptAsset(generatedAsset()).ok, true);
});

test("normalisation trims free text and leaves the binary metadata untouched", () => {
  const result = normalizeConceptAsset(uploadedAsset({
    unclearRegions: ["  背面结构未在图中体现  ", "尾巴长度不明确"]
  }));
  assert.deepEqual(result.unclearRegions, ["背面结构未在图中体现", "尾巴长度不明确"]);
  assert.equal(result.sha256, "a".repeat(64));
  assert.equal(result.byteLength, 148213);
});

test("unknown fields are rejected rather than silently stored", () => {
  const result = validateConceptAsset(uploadedAsset({ extra: true }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.path === "extra"));
});

test("only PNG, JPEG and WebP are accepted as concept media types", () => {
  for (const mediaType of ["image/png", "image/jpeg", "image/webp"]) {
    assert.equal(validateConceptAsset(uploadedAsset({ mediaType })).ok, true, mediaType);
  }
  for (const mediaType of ["image/svg+xml", "text/html", "application/octet-stream", "image/gif"]) {
    const result = validateConceptAsset(uploadedAsset({ mediaType }));
    assert.equal(result.ok, false, mediaType);
    assert.ok(result.errors.some((error) => error.path === "mediaType"));
  }
});

test("a user upload must not claim a provider and a generated asset must name one", () => {
  const uploadWithProvider = validateConceptAsset(uploadedAsset({
    provider: { name: "fake", model: "m", promptVersion: "v", seed: 1 }
  }));
  assert.equal(uploadWithProvider.ok, false);
  assert.ok(uploadWithProvider.errors.some((error) => error.path === "provider"));

  const generatedWithoutProvider = validateConceptAsset(generatedAsset({ provider: null }));
  assert.equal(generatedWithoutProvider.ok, false);
  assert.ok(generatedWithoutProvider.errors.some((error) => error.path === "provider"));
});

test("a generated asset records model, prompt version and seed for reproducibility", () => {
  for (const field of ["name", "model", "promptVersion", "seed"]) {
    const provider = { name: "fake", model: "fixture-v1", promptVersion: "concept-v1", seed: 1 };
    delete provider[field];
    const result = validateConceptAsset(generatedAsset({ provider }));
    assert.equal(result.ok, false, field);
    assert.ok(result.errors.some((error) => error.path === `provider.${field}`), field);
  }
});

test("selection state and timestamp must agree", () => {
  assert.equal(validateConceptAsset(uploadedAsset({ status: "candidate", selectedAt: null })).ok, true);
  assert.equal(
    validateConceptAsset(uploadedAsset({ status: "selected", selectedAt: "2026-08-23T01:00:00.000Z" })).ok,
    true
  );

  const selectedWithoutTime = validateConceptAsset(uploadedAsset({ status: "selected", selectedAt: null }));
  assert.equal(selectedWithoutTime.ok, false);
  assert.ok(selectedWithoutTime.errors.some((error) => error.path === "selectedAt"));

  const rejectedWithTime = validateConceptAsset(
    uploadedAsset({ status: "rejected", selectedAt: "2026-08-23T01:00:00.000Z" })
  );
  assert.equal(rejectedWithTime.ok, false);
});

test("unclear regions are required, bounded and never invented by the system", () => {
  const missing = validateConceptAsset(uploadedAsset({ unclearRegions: undefined }));
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((error) => error.path === "unclearRegions"));

  const tooMany = validateConceptAsset(uploadedAsset({
    unclearRegions: Array.from({ length: 11 }, (_, index) => `区域 ${index}`)
  }));
  assert.equal(tooMany.ok, false);

  const tooLong = validateConceptAsset(uploadedAsset({ unclearRegions: ["区".repeat(201)] }));
  assert.equal(tooLong.ok, false);
});

test("hashes, byte length and design revision are strictly typed", () => {
  const badHash = validateConceptAsset(uploadedAsset({ sha256: "not-a-hash" }));
  assert.equal(badHash.ok, false);
  assert.ok(badHash.errors.some((error) => error.path === "sha256"));

  assert.equal(validateConceptAsset(uploadedAsset({ byteLength: 0 })).ok, false);
  assert.equal(validateConceptAsset(uploadedAsset({ byteLength: -1 })).ok, false);
  assert.equal(validateConceptAsset(uploadedAsset({ byteLength: 1.5 })).ok, false);
  assert.equal(validateConceptAsset(uploadedAsset({ designRevision: 0 })).ok, false);
  assert.equal(validateConceptAsset(uploadedAsset({ designRevision: null })).ok, false);
});

test("reference hashes are a bounded list of sha256 digests", () => {
  assert.equal(validateConceptAsset(generatedAsset({ referenceHashes: ["b".repeat(64)] })).ok, true);
  assert.equal(validateConceptAsset(generatedAsset({ referenceHashes: ["short"] })).ok, false);
  assert.equal(
    validateConceptAsset(generatedAsset({
      referenceHashes: Array.from({ length: 9 }, () => "b".repeat(64))
    })).ok,
    false
  );
});

test("an invalid asset reports every problem at once with stable paths", () => {
  const result = validateConceptAsset(uploadedAsset({
    role: "poster",
    source: "scanner",
    status: "approved",
    mediaType: "image/gif"
  }));
  assert.equal(result.ok, false);
  const paths = result.errors.map((error) => error.path).sort();
  assert.deepEqual(paths, ["mediaType", "role", "source", "status"]);
  assert.ok(result.errors.every((error) => typeof error.code === "string" && error.code.length > 0));
  assert.ok(result.errors.every((error) => typeof error.message === "string" && error.message.length > 0));
});

test("the published schema stays in step with the runtime validator", async () => {
  const { readFile } = await import("node:fs/promises");
  const schema = JSON.parse(await readFile(new URL("../schemas/concept-asset-v2.schema.json", import.meta.url), "utf8"));

  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.role.enum, CONCEPT_ROLES);
  assert.deepEqual(schema.properties.mediaType.enum, ["image/png", "image/jpeg", "image/webp"]);
  assert.equal(schema.properties.unclearRegions.maxItems, 10);
  assert.equal(schema.properties.referenceHashes.maxItems, 8);

  // Schema 的必需字段集合必须和校验器接受的字段集合完全一致。
  const accepted = Object.keys(uploadedAsset());
  assert.deepEqual([...schema.required].sort(), accepted.sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), accepted.sort());
});
