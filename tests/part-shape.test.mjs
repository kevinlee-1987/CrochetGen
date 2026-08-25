// F-01：PartShape 轮廓契约。
//
// 这一层守的是「这条轮廓能不能生成出一个水密的体」。它不是防御性编程——
// F-02 的生成器之所以敢说「产出的网格必过门禁」，靠的就是这里挡住了所有
// 生成不出闭合体的输入（ADR-007 第 4 条）。
//
// 另一半是那条刻意的冗余：轮廓的最大半径和 targetDimensionsMm 说的是同一件事，
// 两处独立填写、系统比对，才发现得了抄错。

import assert from "node:assert/strict";
import test from "node:test";

import {
  CAP_KINDS,
  DIMENSION_TOLERANCE_MM,
  SHAPE_SOURCES,
  crossSectionAxes,
  validatePartShapeRevision
} from "../src/part-shape.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

// 一个半径 46 毫米的球：t=0 与 t=1 收到 0，中间最粗。
const sphereProfile = (radiusMm = 46) => [
  { t: 0, radiusMm: 0 },
  { t: 0.25, radiusMm: radiusMm * 0.707 },
  { t: 0.5, radiusMm },
  { t: 0.75, radiusMm: radiusMm * 0.707 },
  { t: 1, radiusMm: 0 }
];

const shape = (overrides = {}) => ({
  partId: "head",
  mainAxis: "z",
  lengthMm: 92,
  crossSection: { x: 1, y: 0.94 },
  profile: sphereProfile(),
  caps: { start: "closed", end: "closed" },
  source: "ai-suggested",
  ...overrides
});

// 与 crossSection 对得上的目标尺寸：2 × 46 × 1 = 92，2 × 46 × 0.94 = 86.48。
const targetDimensions = { head: { x: 92, y: 86.48, z: 92 } };

const revision = (overrides = {}) => ({
  schemaVersion: "1.0.0",
  id: "22222222-2222-4222-8222-222222222222",
  projectId: PROJECT_ID,
  revision: 1,
  designRevision: 2,
  shapes: [shape()],
  createdAt: "2026-08-25T10:00:00.000Z",
  ...overrides
});

function expectError(value, path, code, options) {
  const result = validatePartShapeRevision(value, options);
  assert.equal(result.ok, false, "本该判为不合法");
  const matched = result.errors.find((error) => error.path === path && error.code === code);
  assert.ok(matched, `期望 ${path} 上的 ${code}，实际：${JSON.stringify(result.errors)}`);
  return matched;
}

const validate = (value, options = { targetDimensions }) => validatePartShapeRevision(value, options);

test("一份完整的轮廓修订通过校验", () => {
  const result = validate(revision());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.value, revision());
});

test("未知字段一律拒绝，不静默丢弃", () => {
  expectError(revision({ generator: "meshy" }), "generator", "UNKNOWN_FIELD");
  expectError(revision({ shapes: [shape({ smooth: true })] }), "shapes[0].smooth", "UNKNOWN_FIELD");
});

// ---- ADR-007 第 4 条：端点与封口必须对得上 ----

test("封口端的半径不为 0 时拒绝——那会漏出一圈开放边", () => {
  const error = expectError(
    revision({ shapes: [shape({ profile: [{ t: 0, radiusMm: 12 }, { t: 1, radiusMm: 0 }] })] }),
    "shapes[0].profile[0].radiusMm",
    "CAP_RADIUS_MISMATCH"
  );
  assert.match(error.message, /封口/);
});

test("开口端的半径为 0 时拒绝——那是一个点，不是开口", () => {
  expectError(
    revision({
      shapes: [shape({
        profile: [{ t: 0, radiusMm: 0 }, { t: 1, radiusMm: 0 }],
        caps: { start: "closed", end: "open" }
      })]
    }),
    "shapes[0].profile[1].radiusMm",
    "CAP_RADIUS_MISMATCH"
  );
});

test("开口端是合法的——不是每个部件都两头收口", () => {
  const tube = revision({
    shapes: [shape({
      partId: "body",
      profile: [{ t: 0, radiusMm: 0 }, { t: 0.5, radiusMm: 46 }, { t: 1, radiusMm: 30 }],
      caps: { start: "closed", end: "open" }
    })]
  });
  assert.equal(
    validate(tube, { targetDimensions: { body: targetDimensions.head } }).ok,
    true,
    JSON.stringify(validate(tube, { targetDimensions: { body: targetDimensions.head } }).errors)
  );
});

test("封口方式只认 closed / open", () => {
  assert.deepEqual(CAP_KINDS, ["closed", "open"]);
  expectError(
    revision({ shapes: [shape({ caps: { start: "rounded", end: "closed" } })] }),
    "shapes[0].caps.start",
    "INVALID_CAP"
  );
});

// ---- 轮廓自身 ----

test("t 必须从 0 到 1 且严格递增", () => {
  expectError(
    revision({ shapes: [shape({ profile: [{ t: 0.2, radiusMm: 0 }, { t: 1, radiusMm: 0 }] })] }),
    "shapes[0].profile[0].t",
    "PROFILE_NOT_ANCHORED"
  );
  expectError(
    revision({ shapes: [shape({ profile: [{ t: 0, radiusMm: 0 }, { t: 0.8, radiusMm: 0 }] })] }),
    "shapes[0].profile[1].t",
    "PROFILE_NOT_ANCHORED"
  );
  expectError(
    revision({
      shapes: [shape({
        profile: [
          { t: 0, radiusMm: 0 },
          { t: 0.6, radiusMm: 46 },
          { t: 0.4, radiusMm: 30 },
          { t: 1, radiusMm: 0 }
        ]
      })]
    }),
    "shapes[0].profile[2].t",
    "PROFILE_NOT_MONOTONIC"
  );
});

test("中间的半径必须为正——中途收到 0 等于把一个体断成两个", () => {
  const error = expectError(
    revision({
      shapes: [shape({
        profile: [
          { t: 0, radiusMm: 0 },
          { t: 0.5, radiusMm: 0 },
          { t: 1, radiusMm: 0 }
        ]
      })]
    }),
    "shapes[0].profile[1].radiusMm",
    "INVALID_RADIUS"
  );
  assert.match(error.message, /断成/);
});

test("至少要两个控制点，太多也拒绝", () => {
  expectError(
    revision({ shapes: [shape({ profile: [{ t: 0, radiusMm: 0 }] })] }),
    "shapes[0].profile",
    "PROFILE_TOO_SHORT"
  );
  expectError(
    revision({
      shapes: [shape({
        profile: Array.from({ length: 200 }, (unused, index) => ({
          t: index / 199,
          radiusMm: index === 0 || index === 199 ? 0 : 10
        }))
      })]
    }),
    "shapes[0].profile",
    "PROFILE_TOO_LONG"
  );
});

// ---- ADR-007 第 2 条：横截面按轴名写 ----

test("横截面的键必须正好是主轴之外的两个轴", () => {
  assert.deepEqual(crossSectionAxes("z"), ["x", "y"]);
  assert.deepEqual(crossSectionAxes("x"), ["y", "z"]);
  assert.deepEqual(crossSectionAxes("y"), ["z", "x"]);

  // 主轴自己不该出现在横截面里——它是长度方向，不是截面方向。
  const error = expectError(
    revision({ shapes: [shape({ crossSection: { x: 1, z: 0.9 } })] }),
    "shapes[0].crossSection",
    "CROSS_SECTION_AXES_MISMATCH"
  );
  assert.match(error.message, /x、y/);
});

test("横截面比例必须为正", () => {
  expectError(
    revision({ shapes: [shape({ crossSection: { x: 1, y: 0 } })] }),
    "shapes[0].crossSection.y",
    "INVALID_CROSS_SECTION"
  );
});

// ---- ADR-007 第 3 条：刻意的冗余 ----

test("轮廓与目标尺寸对不上时拒绝，并报出差多少毫米", () => {
  const error = expectError(
    revision({ shapes: [shape({ profile: sphereProfile(30) })] }),
    "shapes[0].profile",
    "DIMENSION_MISMATCH",
    { targetDimensions }
  );
  // 2 × 30 × 1 = 60，目标是 92，差 32 毫米。
  assert.match(error.message, /32/);
  assert.match(error.message, /x/);
});

test("差在取整误差之内时接受——目标尺寸本来就是按毫米记的", () => {
  assert.equal(DIMENSION_TOLERANCE_MM, 0.5);
  const nudged = revision({ shapes: [shape({ profile: sphereProfile(46.2) })] });
  // 2 × 46.2 = 92.4，与 92 差 0.4，在取整误差之内。
  assert.equal(validate(nudged).ok, true, JSON.stringify(validate(nudged).errors));

  const tooFar = revision({ shapes: [shape({ profile: sphereProfile(46.4) })] });
  assert.equal(validate(tooFar).ok, false, "差 0.8 毫米超出取整误差");
});

test("拿不到目标尺寸时不做这项比对，也不假装比过了", () => {
  // 调用方没给尺寸就只校验轮廓本身。**不能**在这里默默通过一个对不上的轮廓，
  // 但也不能编一个尺寸出来比。
  const result = validatePartShapeRevision(
    revision({ shapes: [shape({ profile: sphereProfile(30) })] }),
    {}
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.checkedDimensions, [], "要如实说哪些部件没比过");
});

test("比过尺寸的部件会被记下来，读的人知道这份轮廓核对到什么程度", () => {
  const result = validate(revision());
  assert.deepEqual(result.checkedDimensions, ["head"]);
});

test("设计里没有这个部件时拒绝——轮廓不能凭空描述一个不存在的部件", () => {
  expectError(
    revision({ shapes: [shape({ partId: "tail" })] }),
    "shapes[0].partId",
    "UNKNOWN_PART",
    { targetDimensions }
  );
});

// ---- 来源与结构 ----

test("来源沿用设计规格那一套，AI 建议要能和人填的分开", () => {
  assert.deepEqual(SHAPE_SOURCES, ["ai-suggested", "user-entered", "user-confirmed"]);
  for (const source of SHAPE_SOURCES) {
    assert.equal(validate(revision({ shapes: [shape({ source })] })).ok, true, source);
  }
  expectError(revision({ shapes: [shape({ source: "generated" })] }), "shapes[0].source", "INVALID_SOURCE");
});

test("同一个部件不能给两条轮廓", () => {
  expectError(
    revision({ shapes: [shape(), shape()] }),
    "shapes[1].partId",
    "DUPLICATE_SHAPE"
  );
});

test("一条轮廓都没有时不是一份有意义的修订", () => {
  expectError(revision({ shapes: [] }), "shapes", "EMPTY_SHAPES");
});

test("部件长度必须为正——它是 t 从 0 到 1 映射到的那段距离", () => {
  expectError(revision({ shapes: [shape({ lengthMm: 0 })] }), "shapes[0].lengthMm", "INVALID_LENGTH");
});

test("主轴只认 x / y / z", () => {
  expectError(revision({ shapes: [shape({ mainAxis: "w" })] }), "shapes[0].mainAxis", "INVALID_MAIN_AXIS");
});

test("修订号、时间戳与 id 按既有规矩校验", () => {
  expectError(revision({ revision: 0 }), "revision", "INVALID_REVISION");
  expectError(revision({ schemaVersion: "2.0.0" }), "schemaVersion", "INVALID_SCHEMA_VERSION");
  expectError(revision({ createdAt: "2026-08-25" }), "createdAt", "INVALID_TIMESTAMP");
  expectError(revision({ id: "not-a-uuid" }), "id", "INVALID_UUID");
  expectError(revision({ designRevision: 0 }), "designRevision", "INVALID_REVISION");
});
