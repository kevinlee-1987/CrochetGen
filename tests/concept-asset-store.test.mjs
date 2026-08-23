import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MAX_CONCEPT_ASSET_BYTES,
  MAX_CONCEPT_ASSETS_PER_DESIGN,
  createConceptAssetStore,
  sniffImageMediaType
} from "../src/concept-asset-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

// 最小合法位图，用于验证服务端按内容而不是按扩展名判断类型。
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);
const JPEG = Buffer.concat([Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"), Buffer.from("ffd9", "hex")]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from("WEBPVP8 ", "ascii"),
  Buffer.alloc(14)
]);
const GIF = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.alloc(10)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function makeStore() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-concept-store-"));
  return { dataDir, store: createConceptAssetStore({ dataDir }) };
}

function assetInput(overrides = {}) {
  return {
    projectId: PROJECT_ID,
    designRevision: 3,
    role: "primary",
    source: "user-upload",
    unclearRegions: [],
    provider: null,
    referenceHashes: [],
    createdAt: "2026-08-23T00:00:00.000Z",
    ...overrides
  };
}

test("image type is sniffed from content, never from a supplied name or MIME", () => {
  assert.equal(sniffImageMediaType(PNG), "image/png");
  assert.equal(sniffImageMediaType(JPEG), "image/jpeg");
  assert.equal(sniffImageMediaType(WEBP), "image/webp");

  assert.equal(sniffImageMediaType(GIF), null);
  assert.equal(sniffImageMediaType(SVG), null);
  assert.equal(sniffImageMediaType(Buffer.from("not an image", "utf8")), null);
  assert.equal(sniffImageMediaType(Buffer.alloc(0)), null);
});

test("a PNG renamed as .jpg is still stored as image/png", async () => {
  const { store } = await makeStore();
  const asset = await store.writeAsset(assetInput(), PNG, { fileName: "trap.jpg", mediaType: "image/jpeg" });
  assert.equal(asset.mediaType, "image/png");
  assert.equal(asset.byteLength, PNG.byteLength);
  assert.equal(asset.sha256, sha256(PNG));
});

test("content that is not an accepted image is rejected before anything is written", async () => {
  const { store, dataDir } = await makeStore();
  for (const [label, buffer] of [["gif", GIF], ["svg", SVG], ["text", Buffer.from("hello", "utf8")]]) {
    await assert.rejects(
      () => store.writeAsset(assetInput(), buffer),
      (error) => error.code === "UNSUPPORTED_IMAGE_TYPE",
      label
    );
  }
  const projectsRoot = path.join(dataDir, "creative-projects");
  await assert.rejects(() => readdir(projectsRoot), (error) => error.code === "ENOENT");
});

test("an oversized image is rejected and the limit is explicit", async () => {
  const { store } = await makeStore();
  assert.equal(MAX_CONCEPT_ASSET_BYTES, 8 * 1024 * 1024);
  const oversized = Buffer.concat([PNG, Buffer.alloc(MAX_CONCEPT_ASSET_BYTES)]);
  await assert.rejects(
    () => store.writeAsset(assetInput(), oversized),
    (error) => error.code === "CONCEPT_ASSET_TOO_LARGE"
  );
});

test("an empty upload is rejected", async () => {
  const { store } = await makeStore();
  await assert.rejects(
    () => store.writeAsset(assetInput(), Buffer.alloc(0)),
    (error) => error.code === "UNSUPPORTED_IMAGE_TYPE"
  );
});

test("stored file names come from the server and never from the client", async () => {
  const { store, dataDir } = await makeStore();
  const asset = await store.writeAsset(assetInput(), PNG, { fileName: "../../escape.png" });
  const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "concept-assets");
  const files = await readdir(directory);
  // 每个修订一个不可变文件，所以元数据带四位修订号后缀。
  assert.ok(files.includes(`${asset.id}.0001.json`));
  assert.ok(files.includes(`${asset.id}.png`));
  assert.ok(files.every((name) => !name.includes("escape")));
  assert.ok(files.every((name) => name.startsWith(asset.id)));
});

test("metadata and binary round-trip and survive a fresh store instance", async () => {
  const { store, dataDir } = await makeStore();
  const written = await store.writeAsset(assetInput({ unclearRegions: ["背面结构未在图中体现"] }), PNG);

  const reopened = createConceptAssetStore({ dataDir });
  const asset = await reopened.readAsset(PROJECT_ID, written.id);
  assert.deepEqual(asset, written);

  const binary = await reopened.readAssetBinary(PROJECT_ID, written.id);
  assert.deepEqual(binary, PNG);
});

test("assets are immutable: the same id can never be rewritten", async () => {
  const { store } = await makeStore();
  const asset = await store.writeAsset(assetInput(), PNG);
  await assert.rejects(
    () => store.writeAssetWithId(PROJECT_ID, asset.id, assetInput(), JPEG),
    (error) => error.code === "CONCEPT_ASSET_ALREADY_EXISTS"
  );
  assert.deepEqual(await store.readAssetBinary(PROJECT_ID, asset.id), PNG);
});

test("selection is recorded on a new revision rather than by editing the stored asset", async () => {
  const { store } = await makeStore();
  const candidate = await store.writeAsset(assetInput(), PNG);
  assert.equal(candidate.status, "candidate");
  assert.equal(candidate.revision, 1);

  const selected = await store.recordSelection(PROJECT_ID, candidate.id, {
    status: "selected",
    selectedAt: "2026-08-23T01:00:00.000Z"
  });
  assert.equal(selected.status, "selected");
  assert.equal(selected.revision, 2);
  assert.equal(selected.sha256, candidate.sha256, "二进制不变，只是状态变了");

  const history = await store.listAssetRevisions(PROJECT_ID, candidate.id);
  assert.deepEqual(history.map((item) => [item.revision, item.status]), [[1, "candidate"], [2, "selected"]]);
});

test("listing returns assets for one design revision, newest first, with diagnostics for bad files", async () => {
  const { store, dataDir } = await makeStore();
  const first = await store.writeAsset(assetInput({ createdAt: "2026-08-23T00:00:00.000Z" }), PNG);
  const second = await store.writeAsset(
    assetInput({ role: "side", createdAt: "2026-08-23T01:00:00.000Z" }),
    JPEG
  );
  await store.writeAsset(assetInput({ designRevision: 4 }), WEBP);

  const listed = await store.listAssets(PROJECT_ID, { designRevision: 3 });
  assert.deepEqual(listed.items.map((item) => item.id), [second.id, first.id]);
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.diagnostics, []);

  const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "concept-assets");
  const corruptId = randomUUID();
  await writeFile(path.join(directory, `${corruptId}.json`), "{ not json", "utf8");

  const afterCorruption = await store.listAssets(PROJECT_ID, { designRevision: 3 });
  assert.equal(afterCorruption.items.length, 2, "损坏文件不能让整个列表失败");
  assert.equal(afterCorruption.diagnostics.length, 1);
  assert.equal(afterCorruption.diagnostics[0].assetId, corruptId);
});

test("the number of assets per design revision is bounded", async () => {
  const { store } = await makeStore();
  assert.equal(MAX_CONCEPT_ASSETS_PER_DESIGN, 24);
  for (let index = 0; index < MAX_CONCEPT_ASSETS_PER_DESIGN; index += 1) {
    await store.writeAsset(assetInput({ role: "other" }), PNG);
  }
  await assert.rejects(
    () => store.writeAsset(assetInput({ role: "other" }), PNG),
    (error) => error.code === "TOO_MANY_CONCEPT_ASSETS"
  );
});

test("project and asset ids are validated before any path is built", async () => {
  const { store } = await makeStore();
  for (const badId of ["../escape", "not-a-uuid", "", "..%2f..%2fetc"]) {
    await assert.rejects(
      () => store.readAsset(badId, "22222222-2222-4222-8222-222222222222"),
      (error) => error.code === "INVALID_PROJECT_ID",
      badId
    );
    await assert.rejects(
      () => store.readAsset(PROJECT_ID, badId),
      (error) => error.code === "INVALID_CONCEPT_ASSET_ID",
      badId
    );
  }
});

test("reading a missing asset reports a not-found code rather than a filesystem error", async () => {
  const { store } = await makeStore();
  await assert.rejects(
    () => store.readAsset(PROJECT_ID, "33333333-3333-4333-8333-333333333333"),
    (error) => error.code === "CONCEPT_ASSET_NOT_FOUND"
  );
  await assert.rejects(
    () => store.readAssetBinary(PROJECT_ID, "33333333-3333-4333-8333-333333333333"),
    (error) => error.code === "CONCEPT_ASSET_NOT_FOUND"
  );
});

test("a corrupted metadata file is reported as corrupted, not as valid data", async () => {
  const { store, dataDir } = await makeStore();
  const asset = await store.writeAsset(assetInput(), PNG);
  const metadataPath = path.join(dataDir, "creative-projects", PROJECT_ID, "concept-assets", `${asset.id}.0001.json`);
  await writeFile(metadataPath, "{ truncated", "utf8");

  await assert.rejects(
    () => store.readAsset(PROJECT_ID, asset.id),
    (error) => error.code === "CONCEPT_ASSET_CORRUPTED"
  );
});

test("stored metadata always passes the ConceptAsset schema", async () => {
  const { store, dataDir } = await makeStore();
  const { validateConceptAsset } = await import("../src/concept-asset.mjs");
  const asset = await store.writeAsset(
    assetInput({
      source: "provider",
      provider: { name: "fake", model: "fixture-v1", promptVersion: "concept-v1", seed: 7 },
      referenceHashes: [sha256(JPEG)]
    }),
    PNG
  );

  const raw = JSON.parse(await readFile(
    path.join(dataDir, "creative-projects", PROJECT_ID, "concept-assets", `${asset.id}.0001.json`),
    "utf8"
  ));
  const validation = validateConceptAsset(raw);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});

test("no temporary files are left behind after a successful write", async () => {
  const { store, dataDir } = await makeStore();
  await store.writeAsset(assetInput(), PNG);
  const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "concept-assets");
  const files = await readdir(directory);
  assert.deepEqual(files.filter((name) => name.startsWith(".") || name.endsWith(".tmp")), []);
});
