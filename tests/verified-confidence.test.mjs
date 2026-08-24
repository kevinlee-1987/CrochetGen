// E-07：置信等级 A 的判定。
//
// A 与 B 在说两件不同的事：B 说的是系数怎么来的，A 说的是**这一版**的估算
// 和实物对上了。后者是「这份 BOM 与某次称重之间」的关系，不是任何一方的属性——
// 所以它不落盘，读的时候推。存一个 A 进去，图解改掉之后它会留在那里继续说
// 「已验证」，而它验证的是另一版东西。

import assert from "node:assert/strict";
import test from "node:test";

import { deriveVerifiedConfidence } from "../src/verified-confidence.mjs";

const PROFILE = "33333333-3333-4333-8333-333333333333";
const BODY_SHA = "a".repeat(64);
const SOURCE = { kind: "measured-swatch", reference: "2026-09 标准样片第 3 批", sampleCount: 5 };

const bom = (overrides = {}) => ({
  revision: 3,
  confidence: "B",
  bomFormulaVersion: "1.0.0",
  lockedInputs: {
    partPlanRevision: 6,
    paletteRevision: 4,
    coefficientsSha256: "c".repeat(64),
    materialProfiles: [{ id: PROFILE, revision: 2 }],
    patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: BODY_SHA }]
  },
  items: [{
    kind: "yarn",
    materialProfileId: PROFILE,
    estimatedGrams: 50,
    confidence: "B",
    missing: []
  }],
  ...overrides
});

const weighing = (overrides = {}) => ({
  id: "22222222-2222-4222-8222-222222222222",
  status: "accepted",
  lockedInputs: {
    bomRevision: 3,
    partPlanRevision: 6,
    paletteRevision: 4,
    patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: BODY_SHA }],
    materialProfiles: [{ id: PROFILE, revision: 2 }]
  },
  ...overrides
});

const comparison = (errorPercent) => ({
  comparable: true,
  total: { estimatedGrams: 50, actualGrams: 50, errorPercent, partial: false }
});

const TOLERANCE = { maxMeanAbsoluteErrorPercent: 25, source: SOURCE };

const derive = (overrides = {}) => deriveVerifiedConfidence({
  bom: bom(),
  verifications: [{ weighing: weighing(), comparison: comparison(10) }],
  tolerance: TOLERANCE,
  referenceMaterialProfileId: PROFILE,
  ...overrides
});

// ---- 走到 A ----

test("同一版有已采信的称重且误差在容许内时升到 A", () => {
  const result = derive();
  assert.equal(result.level, "A");
  assert.equal(result.status, "physically-verified");
  assert.deepEqual(result.reasons, []);
});

test("A 必须指得出它凭什么——指不出证据的「已验证」和一句口号没区别", () => {
  const evidence = derive().evidence;
  assert.deepEqual(evidence.weighingIds, ["22222222-2222-4222-8222-222222222222"]);
  assert.equal(evidence.sampleCount, 1);
  assert.equal(evidence.meanAbsoluteErrorPercent, 10);
  assert.equal(evidence.tolerancePercent, 25);
  assert.deepEqual(evidence.toleranceSource, SOURCE);
});

test("多次称重取平均绝对误差，符号不相互抵消", () => {
  const result = derive({
    verifications: [
      { weighing: weighing(), comparison: comparison(20) },
      {
        weighing: weighing({ id: "44444444-0000-4000-8000-000000000000" }),
        comparison: comparison(-20)
      }
    ]
  });
  // 一次高 20% 一次低 20%，有符号平均是 0，但那不叫「对上了」。
  assert.equal(result.evidence.meanAbsoluteErrorPercent, 20);
  assert.equal(result.level, "A", "20% 仍在容许的 25% 之内");
});

// ---- 停在 B ----

test("误差超出容许时停在 B，并把两个数都说出来", () => {
  const result = derive({
    verifications: [{ weighing: weighing(), comparison: comparison(40) }]
  });
  assert.equal(result.level, "B");
  assert.match(result.reasons[0], /40%/);
  assert.match(result.reasons[0], /25%/);
  // 判不到 A 也要留下证据，用户才知道差多少。
  assert.equal(result.evidence.meanAbsoluteErrorPercent, 40);
});

test("**别的版本**的称重不算数——那个「对上了」是对另一版说的", () => {
  const otherBom = derive({
    verifications: [{
      weighing: weighing({ lockedInputs: { ...weighing().lockedInputs, bomRevision: 2 } }),
      comparison: comparison(5)
    }]
  });
  assert.equal(otherBom.level, "B");
  assert.match(otherBom.reasons[0], /第 3 版/);
});

test("图解重新生成后立刻退回 B——那次称重称的是旧那一版钩出来的东西", () => {
  const result = derive({
    verifications: [{
      weighing: weighing({
        lockedInputs: {
          ...weighing().lockedInputs,
          patterns: [{ ...weighing().lockedInputs.patterns[0], patternSha256: "b".repeat(64) }]
        }
      }),
      comparison: comparison(5)
    }]
  });
  assert.equal(result.level, "B", "A 绑定的是这一版，不是这个项目");
});

test("部件数量对不上时也不算同一版", () => {
  const result = derive({
    verifications: [{
      weighing: weighing({
        lockedInputs: {
          ...weighing().lockedInputs,
          patterns: [
            ...weighing().lockedInputs.patterns,
            { partId: "head", jobId: "55555555-5555-4555-8555-555555555555", patternSha256: "b".repeat(64) }
          ]
        }
      }),
      comparison: comparison(5)
    }]
  });
  assert.equal(result.level, "B");
});

test("这一版还没有已采信的称重时停在 B", () => {
  const result = derive({ verifications: [] });
  assert.equal(result.level, "B");
  assert.match(result.reasons[0], /还没有已采信的称重/);
  assert.equal(result.evidence, null);
});

test("称重口径与估算对不上时不参与判定，并说清楚被排除了几次", () => {
  const result = derive({
    verifications: [{
      weighing: weighing(),
      comparison: { comparable: false, total: { errorPercent: null } }
    }]
  });
  assert.equal(result.level, "B");
  assert.ok(result.reasons.some((reason) => /1 次称重.*对不上/.test(reason)));
});

// ---- 阈值必须来自数据 ----

test("没有带来源的容许误差时判不了 A，且不挑一个看起来合理的数", () => {
  for (const tolerance of [
    null,
    { maxMeanAbsoluteErrorPercent: 25, source: null },
    { maxMeanAbsoluteErrorPercent: 25, source: { kind: "measured-swatch", reference: "x", sampleCount: 1 } },
    { maxMeanAbsoluteErrorPercent: 0, source: SOURCE }
  ]) {
    const result = derive({ tolerance });
    assert.equal(result.level, "B", JSON.stringify(tolerance));
    assert.ok(result.reasons.some((reason) => /容许误差/.test(reason)));
  }
});

test("判不了 A 时的理由指向 PRD 24.1 第 5 条，用户知道卡在谁那里", () => {
  const result = derive({ tolerance: null });
  assert.match(result.reasons[0], /24\.1 第 5 条|领域顾问/);
});

// ---- 从 D / C 起步 ----

test("D 级和 C 级都升不到 A——没有估算就没有「对上」这回事", () => {
  for (const confidence of ["D", "C"]) {
    const result = derive({ bom: bom({ confidence }) });
    assert.equal(result.level, confidence);
    assert.match(result.reasons[0], /要先有 B 级估算/);
    assert.equal(result.evidence, null);
  }
});

test("D 级 BOM 的展示状态跟着它自己走，不被判定改写", () => {
  const result = derive({ bom: bom({ confidence: "D" }) });
  assert.equal(result.status, "spec-incomplete");
});

// ---- B 的界限 ----

test("系数表没记它是拿哪团线量的时候，B 不许声称「同材料」", () => {
  const result = derive({ referenceMaterialProfileId: null });
  // PRD 13.5 的 B 要求同材料；系数表记不下这一点，就说出来。
  assert.ok(result.caveats.some((note) => /哪一份材料档案/.test(note)));
});

test("系数是拿另一团线量的时候要点出来", () => {
  const result = derive({
    referenceMaterialProfileId: "99999999-9999-4999-8999-999999999999"
  });
  assert.ok(result.caveats.some((note) => /不是同一团/.test(note)));
});

test("材料对得上时没有提醒", () => {
  assert.deepEqual(derive().caveats, []);
});

test("提醒不阻止升到 A——它是提醒，不是拦路的东西", () => {
  const result = derive({ referenceMaterialProfileId: null });
  assert.equal(result.level, "A");
  assert.ok(result.caveats.length > 0);
});

test("没有 BOM 时直接抛错", () => {
  assert.throws(() => deriveVerifiedConfidence({ bom: null }), TypeError);
});

test("相同输入产出相同结论", () => {
  assert.deepEqual(derive(), derive());
});
