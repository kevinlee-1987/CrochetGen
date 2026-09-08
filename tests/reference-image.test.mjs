// F-10：附给模型的参考图。
//
// 这一层挡的是三件会真的发生的事：
//
// 1. 附了十几张图，请求体几十兆，厂商直接拒——而拒之前那些字节已经发出去了；
// 2. 附了一张 SVG 或 GIF，前者能带脚本，后者有动画帧与解码歧义；
// 3. 谱系里留了图的字节副本——图本身已经在概念图仓储里，留副本没有意义，
//    要答的问题只是「这份规格是照哪一张图、哪一个版本出来的」。

import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_REFERENCE_IMAGES,
  MAX_REFERENCE_TOTAL_BYTES,
  REFERENCE_MEDIA_TYPES,
  referenceLineage,
  toImageContentParts,
  validateReferenceImages
} from "../src/reference-image.mjs";

const reference = (overrides = {}) => ({
  id: "3f6b1a2c-8d4e-4f1a-9b2c-5e7d8a9f0c11",
  mediaType: "image/png",
  byteLength: 1024,
  sha256: "c".repeat(64),
  base64: "aGVsbG8=",
  ...overrides
});

const expectError = (references, path, code) => {
  const validation = validateReferenceImages(references);
  assert.equal(validation.ok, false, "本该判为不合法");
  const matched = validation.errors.find((error) => error.path === path && error.code === code);
  assert.ok(matched, `期望 ${path} 上的 ${code}，实际：${JSON.stringify(validation.errors)}`);
  return matched;
};

test("不附图与附一个空清单是同一个意思，两者都合法", () => {
  for (const value of [undefined, null, []]) {
    assert.equal(validateReferenceImages(value).ok, true, String(value));
  }
});

test("一份合法的参考图清单通过校验", () => {
  assert.equal(validateReferenceImages([reference()]).ok, true);
});

test("张数有上限——多到某个数之后模型只会更糊涂，而每一张都在花钱", () => {
  assert.equal(MAX_REFERENCE_IMAGES, 4);
  const many = Array.from({ length: MAX_REFERENCE_IMAGES + 1 }, () => reference());
  expectError(many, "references", "TOO_MANY_REFERENCES");
});

test("**加起来**也有上限——四张 8 MiB 的图转成 base64 是四十多兆", () => {
  assert.equal(MAX_REFERENCE_TOTAL_BYTES, 8 * 1024 * 1024);
  const heavy = Array.from({ length: 3 }, () => reference({ byteLength: 3 * 1024 * 1024 }));
  const error = expectError(heavy, "references", "REFERENCES_TOO_LARGE");
  // 说得出超了多少，人才知道要缩到什么程度。
  assert.match(error.message, /9437184 字节/);
});

test("只收 PNG / JPEG / WebP——SVG 能带脚本，GIF 有动画帧与解码歧义", () => {
  assert.deepEqual(REFERENCE_MEDIA_TYPES, ["image/png", "image/jpeg", "image/webp"]);
  expectError([reference({ mediaType: "image/svg+xml" })], "references[0].mediaType", "UNSUPPORTED_REFERENCE_TYPE");
  expectError([reference({ mediaType: "image/gif" })], "references[0].mediaType", "UNSUPPORTED_REFERENCE_TYPE");
});

test("id、指纹、字节数、内容一个都不能缺", () => {
  expectError([reference({ id: "not-a-uuid" })], "references[0].id", "INVALID_REFERENCE_ID");
  expectError([reference({ sha256: "短" })], "references[0].sha256", "INVALID_REFERENCE_SHA256");
  expectError([reference({ byteLength: 0 })], "references[0].byteLength", "INVALID_REFERENCE_BYTES");
  expectError([reference({ base64: "" })], "references[0].base64", "INVALID_REFERENCE_BYTES");
  expectError(["一张图"], "references[0]", "INVALID_REFERENCE");
  expectError("一张图", "references", "INVALID_REFERENCES");
});

test("**谱系只留 id 与指纹，不留字节**——图本身在概念图仓储里", () => {
  const lineage = referenceLineage([reference()]);
  assert.deepEqual(lineage, [{
    id: "3f6b1a2c-8d4e-4f1a-9b2c-5e7d8a9f0c11",
    sha256: "c".repeat(64),
    mediaType: "image/png"
  }]);
  // id 只说得出是哪一条记录，说不出那条记录当时是什么内容——所以指纹必须跟着走。
  assert.ok(lineage.every((entry) => typeof entry.sha256 === "string"));
  assert.equal(JSON.stringify(lineage).includes("aGVsbG8="), false);
});

test("发给模型的是 data URI，不是外链", () => {
  // 外链要求厂商能访问到我们的部署，而这个部署可能压根不对公网开放；
  // 更要紧的是那等于把用户的参考图挂到一个可猜的地址上。
  assert.deepEqual(toImageContentParts([reference()]), [{
    type: "image_url",
    image_url: { url: "data:image/png;base64,aGVsbG8=" }
  }]);
});
