import assert from "node:assert/strict";
import test from "node:test";

import {
  conceptAssetInvalidation,
  partPlanInvalidation,
  partSignature,
  partTaskInvalidation,
  selectedConceptAssetId
} from "../src/invalidation.mjs";

const asset = (overrides = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  designRevision: 2,
  role: "primary",
  status: "candidate",
  ...overrides
});

const plan = (overrides = {}) => ({
  revision: 2,
  designRevision: 2,
  conceptAssetId: null,
  status: "draft",
  parts: [],
  ...overrides
});

const part = (overrides = {}) => ({
  id: "body",
  name: "身体",
  semanticType: "body",
  quantity: 1,
  targetDimensionsMm: { x: 120, y: 130, z: 110 },
  mainAxis: "y",
  startSide: "negative",
  paletteId: "orange",
  construction: "crochet",
  symmetryLabel: null,
  parentPartId: null,
  gaugeWarning: null,
  ...overrides
});

const task = (overrides = {}) => ({
  id: "22222222-2222-4222-8222-222222222222",
  partPlanRevision: 3,
  partId: "body",
  status: "succeeded",
  modelJobId: "44444444-4444-4444-8444-444444444444",
  ...overrides
});

test("概念图挂在当前已确认设计上时不过期", () => {
  const result = conceptAssetInvalidation(asset(), { activeDesignRevision: 2 });
  assert.equal(result.stale, false);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.requiresReselection, false);
});

test("已确认设计被编辑后概念图过期", () => {
  const result = conceptAssetInvalidation(asset(), { activeDesignRevision: 4 });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["DESIGN_CHANGED"]);
  assert.equal(result.messages.length, 1, "每条原因都要有一句可直接展示的中文说明");
});

test("已选概念图过期后必须重新确认", () => {
  const selected = conceptAssetInvalidation(asset({ status: "selected" }), { activeDesignRevision: 4 });
  assert.equal(selected.requiresReselection, true);
  const candidate = conceptAssetInvalidation(asset({ status: "candidate" }), { activeDesignRevision: 4 });
  assert.equal(candidate.requiresReselection, false, "未被选中的候选图过期不需要重新确认");
});

test("已选概念图按指定设计修订挑选，与确认部件计划时的规则一致", () => {
  const items = [
    asset({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", designRevision: 1, status: "selected" }),
    asset({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", designRevision: 2, status: "candidate" }),
    asset({ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", designRevision: 2, status: "selected" })
  ];
  assert.equal(
    selectedConceptAssetId(items, { designRevision: 2 }),
    "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
  );
  assert.equal(selectedConceptAssetId(items, { designRevision: 3 }), null);
  assert.equal(selectedConceptAssetId([], { designRevision: 2 }), null);
});

test("已确认设计被编辑后部件计划过期", () => {
  const result = partPlanInvalidation(plan({ designRevision: 2 }), {
    activeDesignRevision: 4,
    selectedConceptAssetId: null
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["DESIGN_CHANGED"]);
});

test("概念图重新选择后已确认部件计划过期", () => {
  const confirmed = plan({
    status: "confirmed",
    conceptAssetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  });
  const same = partPlanInvalidation(confirmed, {
    activeDesignRevision: 2,
    selectedConceptAssetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  });
  assert.equal(same.stale, false);

  const reselected = partPlanInvalidation(confirmed, {
    activeDesignRevision: 2,
    selectedConceptAssetId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
  });
  assert.equal(reselected.stale, true);
  assert.deepEqual(reselected.reasons, ["CONCEPT_RESELECTED"]);
});

test("草稿部件计划还没绑定概念图，不因概念图选择而过期", () => {
  const result = partPlanInvalidation(plan({ status: "draft", conceptAssetId: null }), {
    activeDesignRevision: 2,
    selectedConceptAssetId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
  });
  assert.equal(result.stale, false);
});

test("部件签名只看用户填写的内容，忽略派生出来的 gauge 提示", () => {
  assert.equal(partSignature(part()), partSignature(part({ gaugeWarning: "最小边过小。" })));
  assert.notEqual(partSignature(part()), partSignature(part({ quantity: 2 })));
  assert.notEqual(
    partSignature(part()),
    partSignature(part({ targetDimensionsMm: { x: 120, y: 131, z: 110 } }))
  );
  assert.notEqual(partSignature(part()), partSignature(part({ parentPartId: "torso" })));
});

test("部件计划确认内容变化后对应部件任务与模型过期", () => {
  const result = partTaskInvalidation(task(), {
    confirmedPartPlanRevision: 5,
    partPlanStale: false,
    currentPart: part({ quantity: 2 }),
    sourcePart: part()
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PART_PLAN_CHANGED"]);
  assert.equal(result.modelStale, true, "已绑定的模型跟着任务一起过期");
});

test("部件计划重新确认但该部件内容没变时任务不过期", () => {
  const result = partTaskInvalidation(task(), {
    confirmedPartPlanRevision: 5,
    partPlanStale: false,
    currentPart: part(),
    sourcePart: part()
  });
  assert.equal(result.stale, false);
  assert.equal(result.modelStale, false);
});

test("部件已从最新已确认计划中删除时任务过期", () => {
  const result = partTaskInvalidation(task(), {
    confirmedPartPlanRevision: 5,
    partPlanStale: false,
    currentPart: null,
    sourcePart: part()
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PART_REMOVED"]);
});

test("上游部件计划过期会传播到部件任务", () => {
  const result = partTaskInvalidation(task({ partPlanRevision: 5 }), {
    confirmedPartPlanRevision: 5,
    partPlanStale: true,
    currentPart: part(),
    sourcePart: part()
  });
  assert.equal(result.stale, true);
  assert.deepEqual(result.reasons, ["PART_PLAN_STALE"]);
});

test("没有绑定模型的过期任务不会谎称模型过期", () => {
  const result = partTaskInvalidation(task({ status: "draft", modelJobId: null }), {
    confirmedPartPlanRevision: 5,
    partPlanStale: true,
    currentPart: part(),
    sourcePart: part()
  });
  assert.equal(result.stale, true);
  assert.equal(result.modelStale, false);
});
