// C-11：把失效传播延伸到模型和图解，并把 downstreamState 收口成读时推导。
// 沿用 B-11 的两条原则：只更新状态不删除数据；按内容签名判定而不是版本号。

import assert from "node:assert/strict";
import test from "node:test";

import {
  deriveDownstreamState,
  modelPartInvalidation,
  partTaskInvalidation
} from "../src/invalidation.mjs";

const planPart = (overrides = {}) => ({
  id: "body",
  name: "身体",
  semanticType: "body",
  quantity: 1,
  targetDimensionsMm: { x: 50, y: 50, z: 50 },
  mainAxis: "z",
  startSide: "positive",
  paletteId: "orange",
  construction: "crochet",
  symmetryLabel: null,
  parentPartId: null,
  gaugeWarning: null,
  ...overrides
});

const modelPart = (overrides = {}) => ({
  objectName: "Body",
  partId: "body",
  normalizedSha256: "b".repeat(64),
  gate: { outcome: "generatable", reasons: [], preflightVersion: "1.1.0" },
  ...overrides
});

test("模型部件挂在最新已确认计划上且内容没变时不过期", () => {
  const result = modelPartInvalidation(modelPart(), {
    assetPartPlanRevision: 4,
    confirmedPartPlanRevision: 4,
    currentPart: planPart(),
    sourcePart: planPart()
  });
  assert.equal(result.stale, false);
  assert.deepEqual(result.reasons, []);
});

test("部件计划重新确认但这个部件没改时，模型不过期", () => {
  const result = modelPartInvalidation(modelPart(), {
    assetPartPlanRevision: 4,
    confirmedPartPlanRevision: 6,
    currentPart: planPart(),
    sourcePart: planPart()
  });
  assert.equal(result.stale, false, "版本号变了不等于内容变了");
});

test("只有这个部件自己的内容变了，模型才过期", () => {
  const changed = modelPartInvalidation(modelPart(), {
    assetPartPlanRevision: 4,
    confirmedPartPlanRevision: 6,
    currentPart: planPart({ targetDimensionsMm: { x: 50, y: 90, z: 50 } }),
    sourcePart: planPart()
  });
  assert.equal(changed.stale, true);
  assert.deepEqual(changed.reasons, ["PART_PLAN_CHANGED"]);
  assert.ok(changed.messages[0].length > 0);
});

test("部件已从最新已确认计划中删除时模型过期", () => {
  const result = modelPartInvalidation(modelPart(), {
    assetPartPlanRevision: 4,
    confirmedPartPlanRevision: 6,
    currentPart: null,
    sourcePart: planPart()
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PART_REMOVED"]);
});

test("上游部件计划整体过期时无条件传播到模型", () => {
  const result = modelPartInvalidation(modelPart(), {
    assetPartPlanRevision: 4,
    confirmedPartPlanRevision: 4,
    partPlanStale: true,
    currentPart: planPart(),
    sourcePart: planPart()
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PART_PLAN_STALE"]);
});

test("改一个部件不会牵连同一份模型里的其他部件", () => {
  const context = {
    assetPartPlanRevision: 4,
    confirmedPartPlanRevision: 6,
    partPlanStale: false
  };
  const head = modelPartInvalidation(modelPart({ objectName: "Head", partId: "head" }), {
    ...context,
    currentPart: planPart({ id: "head", name: "头部", quantity: 2 }),
    sourcePart: planPart({ id: "head", name: "头部", quantity: 1 })
  });
  const body = modelPartInvalidation(modelPart(), {
    ...context,
    currentPart: planPart(),
    sourcePart: planPart()
  });

  assert.equal(head.stale, true, "改过的部件过期");
  assert.equal(body.stale, false, "没改的部件不受牵连");
});

test("部件任务随它绑定的那个模型部件一起过期", () => {
  const result = partTaskInvalidation(
    { partPlanRevision: 6, partId: "body", modelAssetId: "a", patternJobId: "j", status: "succeeded" },
    {
      confirmedPartPlanRevision: 6,
      currentPart: planPart(),
      sourcePart: planPart(),
      modelPartStale: true
    }
  );
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["MODEL_STALE"]);
});

test("同一部件出现更新的已确认模型时，旧任务过期", () => {
  const result = partTaskInvalidation(
    { partPlanRevision: 6, partId: "body", modelAssetId: "old", patternJobId: "j", status: "succeeded" },
    {
      confirmedPartPlanRevision: 6,
      currentPart: planPart(),
      sourcePart: planPart(),
      modelSuperseded: true
    }
  );
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["MODEL_SUPERSEDED"]);
});

test("模型没问题时部件任务不因模型过期", () => {
  const result = partTaskInvalidation(
    { partPlanRevision: 6, partId: "body", modelAssetId: "a", patternJobId: "j", status: "succeeded" },
    {
      confirmedPartPlanRevision: 6,
      currentPart: planPart(),
      sourcePart: planPart(),
      modelPartStale: false,
      modelSuperseded: false
    }
  );
  assert.equal(result.stale, false);
});

test("Phase B 的手工绑定任务不受模型资产状态影响", () => {
  const result = partTaskInvalidation(
    { partPlanRevision: 6, partId: "body", modelJobId: "job", modelAssetId: null, status: "succeeded" },
    {
      confirmedPartPlanRevision: 6,
      currentPart: planPart(),
      sourcePart: planPart(),
      modelSuperseded: true
    }
  );
  assert.equal(result.stale, false, "它压根没有走标准化那条路");
});

test("从未产出过的阶段是未开始，不是已过期", () => {
  const state = deriveDownstreamState({
    hasDesignDraft: false,
    confirmedDesignRevision: null,
    activeDesignRevision: null,
    partPlan: null,
    modelParts: [],
    patternTasks: []
  });
  assert.deepEqual(state, {
    concept: "not-started",
    partPlan: "not-started",
    models: "not-started",
    patterns: "not-started",
    assembly: "not-started",
    bom: "not-started"
  });
});

test("部件计划只有草稿时是进行中，确认后是就绪", () => {
  const draft = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "draft" },
    partPlanStale: false,
    modelParts: [],
    patternTasks: []
  });
  assert.equal(draft.partPlan, "in-progress");

  const confirmed = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    partPlanStale: false,
    modelParts: [],
    patternTasks: []
  });
  assert.equal(confirmed.partPlan, "ready");
});

test("部件计划过期时 downstreamState 也说它过期", () => {
  const state = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 3,
    partPlan: { status: "confirmed" },
    partPlanStale: true,
    modelParts: [],
    patternTasks: []
  });
  assert.equal(state.partPlan, "stale");
  assert.equal(state.concept, "stale", "设计一被编辑，创意阶段就过期");
});

test("模型阶段按逐件状态推导，而不是有没有上传过", () => {
  const partial = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }, { ready: false, stale: false }],
    patternTasks: []
  });
  assert.equal(partial.models, "in-progress", "还有部件没就绪就不能说已完成");

  const ready = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }, { ready: true, stale: false }],
    patternTasks: []
  });
  assert.equal(ready.models, "ready");

  const stale = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }, { ready: true, stale: true }],
    patternTasks: []
  });
  assert.equal(stale.models, "stale", "一个部件的模型过期，整个阶段就不再可信");
});

test("图解阶段区分进行中、全部成功和已过期", () => {
  const base = {
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }]
  };
  assert.equal(deriveDownstreamState({ ...base, patternTasks: [] }).patterns, "not-started");
  assert.equal(
    deriveDownstreamState({ ...base, patternTasks: [{ status: "running", stale: false }] }).patterns,
    "in-progress"
  );
  assert.equal(
    deriveDownstreamState({ ...base, patternTasks: [{ status: "succeeded", stale: false }] }).patterns,
    "ready"
  );
  assert.equal(
    deriveDownstreamState({ ...base, patternTasks: [{ status: "succeeded", stale: true }] }).patterns,
    "stale"
  );
  assert.equal(
    deriveDownstreamState({ ...base, patternTasks: [{ status: "failed", stale: false }] }).patterns,
    "in-progress",
    "失败的部件还能重来，整个阶段不该说成已过期"
  );
});

test("装配与 BOM 是 Phase D 的事，始终是未开始", () => {
  const state = deriveDownstreamState({
    hasDesignDraft: true,
    confirmedDesignRevision: 2,
    activeDesignRevision: 2,
    partPlan: { status: "confirmed" },
    modelParts: [{ ready: true, stale: false }],
    patternTasks: [{ status: "succeeded", stale: false }]
  });
  assert.equal(state.assembly, "not-started");
  assert.equal(state.bom, "not-started");
});
