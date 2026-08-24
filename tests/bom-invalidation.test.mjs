// D-09：BOM 的失效传播。
//
// BOM 的过期判定和别处不太一样：它锁的不是一个上游版本号，而是一整组
// lockedInputs。所以判定就是把当初锁的那组和现在的那组逐项比——
// 哪一项对不上，就说哪一项对不上。

import assert from "node:assert/strict";
import test from "node:test";

import {
  bomInvalidation,
  deriveDownstreamState,
  trialWeighingInvalidation
} from "../src/invalidation.mjs";

const LOCKED = {
  partPlanRevision: 6,
  patterns: [
    { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) },
    { partId: "head", jobId: "55555555-5555-4555-8555-555555555555", patternSha256: "b".repeat(64) }
  ],
  materialProfiles: [{ id: "33333333-3333-4333-8333-333333333333", revision: 2 }],
  paletteRevision: 3, coefficientsSha256: "c".repeat(64)
};

const CURRENT = {
  partPlanRevision: 6,
  patterns: [
    { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) },
    { partId: "head", jobId: "55555555-5555-4555-8555-555555555555", patternSha256: "b".repeat(64) }
  ],
  materialProfiles: [{ id: "33333333-3333-4333-8333-333333333333", revision: 2 }],
  paletteRevision: 3, coefficientsSha256: "c".repeat(64),
  bomFormulaVersion: "1.0.0"
};

const bom = (overrides = {}) => ({
  bomFormulaVersion: "1.0.0",
  lockedInputs: LOCKED,
  ...overrides
});

test("锁定输入与当前状态一致时不过期", () => {
  const result = bomInvalidation(bom(), CURRENT);
  assert.equal(result.stale, false);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.recomputedFormula, false);
});

test("某个部件的图解重新生成后，BOM 过期并指名是哪个部件", () => {
  const result = bomInvalidation(bom(), {
    ...CURRENT,
    patterns: [
      CURRENT.patterns[0],
      { ...CURRENT.patterns[1], patternSha256: "c".repeat(64) }
    ]
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PATTERN_CHANGED"]);
  assert.match(result.messages[0], /head/, "要说清楚是哪个部件的图解变了");
});

test("图解 job 换了但内容一样时不算过期", () => {
  // 同一份几何重跑一次，产出的图解内容相同——没有任何东西需要重算。
  const result = bomInvalidation(bom(), {
    ...CURRENT,
    patterns: [
      { ...CURRENT.patterns[0], jobId: "66666666-6666-4666-8666-666666666666" },
      CURRENT.patterns[1]
    ]
  });
  assert.equal(result.stale, false, "按内容哈希判，不按 job id");
});

test("部件被移除或新增时 BOM 过期", () => {
  const removed = bomInvalidation(bom(), { ...CURRENT, patterns: [CURRENT.patterns[0]] });
  assert.equal(removed.stale, true);
  assert.deepEqual(removed.reasons, ["PATTERN_SET_CHANGED"]);

  const added = bomInvalidation(bom(), {
    ...CURRENT,
    patterns: [...CURRENT.patterns, {
      partId: "arm",
      jobId: "77777777-7777-4777-8777-777777777777",
      patternSha256: "d".repeat(64)
    }]
  });
  assert.equal(added.stale, true);
  assert.deepEqual(added.reasons, ["PATTERN_SET_CHANGED"]);
});

test("调色板映射改动使 BOM 过期", () => {
  const result = bomInvalidation(bom(), { ...CURRENT, paletteRevision: 4, coefficientsSha256: "c".repeat(64), });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PALETTE_CHANGED"]);
});

test("材料档案改版使 BOM 过期——包装规格变了，团数就变了", () => {
  const result = bomInvalidation(bom(), {
    ...CURRENT,
    materialProfiles: [{ id: LOCKED.materialProfiles[0].id, revision: 3 }]
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["MATERIAL_PROFILE_CHANGED"]);
});

test("部件计划改版使 BOM 过期——数量变了用量就变了", () => {
  const result = bomInvalidation(bom(), { ...CURRENT, partPlanRevision: 8 });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PART_PLAN_CHANGED"]);
});

test("系数表升版不算过期，但要标明这份是按旧公式算的", () => {
  const result = bomInvalidation(bom(), { ...CURRENT, bomFormulaVersion: "1.1.0" });
  // 不自动重算：旧 BOM 是当时那份公式下的事实，重写它等于抹掉历史。
  assert.equal(result.recomputedFormula, true);
  assert.equal(result.stale, false, "升版不是失效，是提示可以重算");
  assert.match(result.formulaNotice, /1\.0\.0/);
  assert.match(result.formulaNotice, /1\.1\.0/);
});

test("多项同时对不上时全部列出来，不只报第一条", () => {
  const result = bomInvalidation(bom(), {
    ...CURRENT,
    paletteRevision: 4, coefficientsSha256: "c".repeat(64),
    partPlanRevision: 8
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons.sort(), ["PALETTE_CHANGED", "PART_PLAN_CHANGED"]);
  assert.equal(result.messages.length, 2);
});

test("没有 BOM 时不产生任何失效结论", () => {
  const result = bomInvalidation(null, CURRENT);
  assert.equal(result.stale, false);
  assert.deepEqual(result.reasons, []);
});

test("BOM 阶段按有没有产出以及是否过期推导", () => {
  const base = {
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }],
    patternTasks: [{ status: "succeeded", stale: false }]
  };
  assert.equal(deriveDownstreamState(base).bom, "not-started", "还没算过就是未开始");
  assert.equal(
    deriveDownstreamState({ ...base, bomRevisions: 1, bomStale: false }).bom,
    "ready"
  );
  assert.equal(
    deriveDownstreamState({ ...base, bomRevisions: 1, bomStale: true }).bom,
    "stale"
  );
});

test("上游图解还没跑完时，BOM 阶段不该显示成就绪", () => {
  const state = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }],
    patternTasks: [{ status: "running", stale: false }],
    bomRevisions: 1,
    bomStale: false
  });
  assert.equal(state.patterns, "in-progress");
  assert.equal(state.bom, "stale", "上游还在动，已经算出来的 BOM 就不再可信");
});

test("装配阶段仍然是未开始——它不在 Phase D 的交付里", () => {
  const state = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }],
    patternTasks: [{ status: "succeeded", stale: false }],
    bomRevisions: 1,
    bomStale: false
  });
  assert.equal(state.assembly, "not-started");
});

// ---- E-06：采纳建议是「填数据」，公式版本号看不见它 ----

test("系数表内容变了要说出来——这正是采纳一条校准建议之后的样子", () => {
  // 人把 sc.value 与 sc.source 填进 configs 之后，bomFormulaVersion 仍是 1.0.0。
  // 只比对公式版本的话，一份本来能重算出克数的 D 级 BOM 会一直显示成「没问题」。
  const result = bomInvalidation(bom(), {
    ...CURRENT,
    coefficientsSha256: "d".repeat(64)
  });
  assert.equal(result.coefficientsChanged, true);
  assert.match(result.coefficientsNotice, /系数/);
  assert.match(result.coefficientsNotice, /新修订/);
  // 和公式升版同一条道理：不是失效。旧 BOM 是当时那套系数下的事实。
  assert.equal(result.stale, false);
  assert.deepEqual(result.reasons, []);
});

test("系数表没变时不报——重新保存一次文件但一个数都没改，不该惊动所有 BOM", () => {
  const result = bomInvalidation(bom(), CURRENT);
  assert.equal(result.coefficientsChanged, false);
  assert.equal(result.coefficientsNotice, null);
});

test("公式升版与系数改动各说各的——用户要做的动作不同", () => {
  const result = bomInvalidation(bom(), {
    ...CURRENT,
    bomFormulaVersion: "1.1.0",
    coefficientsSha256: "d".repeat(64)
  });
  // 公式变了意味着算法可能不同；系数被填上值意味着现在算得出数值了。
  assert.equal(result.recomputedFormula, true);
  assert.equal(result.coefficientsChanged, true);
  assert.notEqual(result.formulaNotice, result.coefficientsNotice);
});

test("没有 BOM 时两个通知都是空的", () => {
  const result = bomInvalidation(null, CURRENT);
  assert.equal(result.coefficientsChanged, false);
  assert.equal(result.coefficientsNotice, null);
  assert.equal(result.recomputedFormula, false);
});

// ---- E-11：称重记录的失效判定 ----

const WEIGHING_LOCKED = {
  bomRevision: 3,
  partPlanRevision: 6,
  paletteRevision: 4,
  patterns: [
    { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }
  ],
  materialProfiles: [{ id: "33333333-3333-4333-8333-333333333333", revision: 2 }]
};

const weighing = (overrides = {}) => ({
  id: "22222222-2222-4222-8222-222222222222",
  status: "accepted",
  lockedInputs: WEIGHING_LOCKED,
  ...overrides
});

const weighingCurrent = { ...WEIGHING_LOCKED };

test("称重记录与当前状态一致时不过期", () => {
  const result = trialWeighingInvalidation(weighing(), weighingCurrent);
  assert.equal(result.stale, false);
  assert.deepEqual(result.reasons, []);
});

test("图解重新生成后称重记录过期，并点名是哪个部件", () => {
  const result = trialWeighingInvalidation(weighing(), {
    ...weighingCurrent,
    patterns: [{ ...WEIGHING_LOCKED.patterns[0], patternSha256: "b".repeat(64) }]
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PATTERN_CHANGED"]);
  assert.match(result.messages[0], /body/);
});

test("调色板映射改动后过期——称的可能是另一团线", () => {
  const result = trialWeighingInvalidation(weighing(), { ...weighingCurrent, paletteRevision: 5 });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PALETTE_CHANGED"]);
});

test("材料档案改版后过期", () => {
  const result = trialWeighingInvalidation(weighing(), {
    ...weighingCurrent,
    materialProfiles: [{ id: "33333333-3333-4333-8333-333333333333", revision: 3 }]
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["MATERIAL_PROFILE_CHANGED"]);
});

test("部件数量改动后过期", () => {
  const result = trialWeighingInvalidation(weighing(), { ...weighingCurrent, partPlanRevision: 8 });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PART_PLAN_CHANGED"]);
});

test("BOM 重算后称重记录标为「对照的估算已被替换」，但这不是它自己过期", () => {
  const result = trialWeighingInvalidation(weighing(), { ...weighingCurrent, bomRevision: 5 });
  // 称出来的克数没有因为估算换了一版而变得不对——它称的是实物。
  assert.equal(result.stale, false, "实物数据不因估算换版而失效");
  assert.equal(result.comparedBomSuperseded, true);
  assert.match(result.comparedBomNotice, /第 3 版/);
  assert.match(result.comparedBomNotice, /第 5 版/);
});

test("多项同时对不上时全部列出来", () => {
  const result = trialWeighingInvalidation(weighing(), {
    ...weighingCurrent,
    paletteRevision: 5,
    partPlanRevision: 8
  });
  assert.deepEqual(result.reasons.sort(), ["PALETTE_CHANGED", "PART_PLAN_CHANGED"]);
  assert.equal(result.messages.length, 2);
});

test("没有称重记录时不产生任何结论", () => {
  const result = trialWeighingInvalidation(null, weighingCurrent);
  assert.equal(result.stale, false);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.comparedBomSuperseded, false);
});
