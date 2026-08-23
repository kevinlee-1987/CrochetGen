// B-11 失效传播：上游变了，下游已经产出的东西就不再可信。
//
// 这里全部是纯推导，不落盘也不改任何已有状态。原因有三：
// 过期是「当前上游和当初产出时的上游不一致」这个即时事实，存一份就会有两份真相；
// 派生出来的结论重启后自然还成立，不需要迁移或补偿任务；
// 而且推导天然做不到删除下游数据，正好符合 Phase B「只更新状态」的约束。

export const DESIGN_CHANGED = "DESIGN_CHANGED";
export const CONCEPT_RESELECTED = "CONCEPT_RESELECTED";
export const PART_PLAN_CHANGED = "PART_PLAN_CHANGED";
export const PART_PLAN_STALE = "PART_PLAN_STALE";
export const PART_REMOVED = "PART_REMOVED";

const REASON_MESSAGES = {
  [DESIGN_CHANGED]: "设计规格已经改动，这一项是照着更早的设计做的，需要重新确认。",
  [CONCEPT_RESELECTED]: "已选概念图已经更换，部件计划需要照新图重新确认。",
  [PART_PLAN_CHANGED]: "该部件在最新确认的部件计划里已经改动，模型需要重新生成。",
  [PART_PLAN_STALE]: "上游部件计划已过期，这个任务的结果不再可信。",
  [PART_REMOVED]: "该部件已经不在最新确认的部件计划里。"
};

export function describeStaleReason(reason) {
  return REASON_MESSAGES[reason] ?? null;
}

function summarize(reasons) {
  return {
    stale: reasons.length > 0,
    reasons,
    messages: reasons.map(describeStaleReason)
  };
}

/**
 * 概念图跟着「当前活动设计修订」走，而不是已确认修订：
 * 已确认设计一被编辑就产生新的活动草稿，这时照着旧设计画的图已经开始不准了，
 * 等到重新确认才提示就太晚。与 Phase A 的 downstreamState 触发时机一致。
 */
export function conceptAssetInvalidation(asset, { activeDesignRevision = null } = {}) {
  const reasons = asset && asset.designRevision === activeDesignRevision ? [] : [DESIGN_CHANGED];
  return {
    ...summarize(reasons),
    requiresReselection: reasons.length > 0 && asset?.status === "selected"
  };
}

/**
 * 找出某个设计修订下当前被选中的概念图。
 * 规则必须和 confirmPlan 挑图时完全一致（同一修订下的第一张 selected），
 * 否则会凭空造出「概念图被换过」的假过期。
 */
export function selectedConceptAssetId(assets = [], { designRevision = null } = {}) {
  const match = assets.find(
    (asset) => asset?.designRevision === designRevision && asset?.status === "selected"
  );
  return match?.id ?? null;
}

export function partPlanInvalidation(plan, {
  activeDesignRevision = null,
  selectedConceptAssetId: selectedId = null
} = {}) {
  if (!plan) return summarize([]);
  const reasons = [];
  if (plan.designRevision !== activeDesignRevision) reasons.push(DESIGN_CHANGED);
  // 草稿计划还没绑定概念图，换图对它不构成失效。
  if (plan.status === "confirmed" && plan.conceptAssetId !== selectedId) reasons.push(CONCEPT_RESELECTED);
  return summarize(reasons);
}

// 影响模型的是用户填写的部件内容；gaugeWarning 是从尺寸派生出来的提示，
// 把它算进签名会让「重新确认但什么都没改」也变成过期。
const SIGNIFICANT_PART_FIELDS = [
  "id",
  "name",
  "semanticType",
  "quantity",
  "targetDimensionsMm",
  "mainAxis",
  "startSide",
  "paletteId",
  "construction",
  "symmetryLabel",
  "parentPartId"
];

export function partSignature(part) {
  if (!part) return null;
  return JSON.stringify(SIGNIFICANT_PART_FIELDS.map((field) => {
    const value = part[field];
    if (field === "targetDimensionsMm") return ["x", "y", "z"].map((axis) => value?.[axis] ?? null);
    return value ?? null;
  }));
}

/**
 * 部件任务按内容而不是按修订号判断过期：部件计划重新确认时修订号必然变，
 * 但只有这个部件自己的内容变了，已经生成的模型才真的作废。
 * 上游计划整体过期时无条件传播，因为那时连比较的基准都不可信了。
 */
export function partTaskInvalidation(task, {
  confirmedPartPlanRevision = null,
  partPlanStale = false,
  currentPart = null,
  sourcePart = null
} = {}) {
  const reasons = [];
  if (confirmedPartPlanRevision !== null && task?.partPlanRevision !== confirmedPartPlanRevision) {
    if (currentPart === null) reasons.push(PART_REMOVED);
    else if (partSignature(currentPart) !== partSignature(sourcePart)) reasons.push(PART_PLAN_CHANGED);
  }
  if (partPlanStale) reasons.push(PART_PLAN_STALE);
  return {
    ...summarize(reasons),
    // 模型跟着任务一起标过期，但产物本身一个字节都不动。
    modelStale: reasons.length > 0 && Boolean(task?.modelJobId)
  };
}
