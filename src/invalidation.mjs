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
export const MODEL_STALE = "MODEL_STALE";
export const MODEL_SUPERSEDED = "MODEL_SUPERSEDED";
export const PATTERN_CHANGED = "PATTERN_CHANGED";
export const PATTERN_SET_CHANGED = "PATTERN_SET_CHANGED";
export const PALETTE_CHANGED = "PALETTE_CHANGED";
export const MATERIAL_PROFILE_CHANGED = "MATERIAL_PROFILE_CHANGED";

const REASON_MESSAGES = {
  [DESIGN_CHANGED]: "设计规格已经改动，这一项是照着更早的设计做的，需要重新确认。",
  [CONCEPT_RESELECTED]: "已选概念图已经更换，部件计划需要照新图重新确认。",
  [PART_PLAN_CHANGED]: "该部件在最新确认的部件计划里已经改动，模型需要重新生成。",
  [PART_PLAN_STALE]: "上游部件计划已过期，这个任务的结果不再可信。",
  [PART_REMOVED]: "该部件已经不在最新确认的部件计划里。",
  [MODEL_STALE]: "这个任务用的标准化模型已经过期，图解需要照新模型重新生成。",
  [MODEL_SUPERSEDED]: "这个部件已经有更新的已确认模型，图解是照旧模型生成的。",
  [PATTERN_CHANGED]: "有部件的图解已经重新生成，用量要照新图解重算。",
  [PATTERN_SET_CHANGED]: "参与计算的部件集合已经变化，用量要重算。",
  [PALETTE_CHANGED]: "颜色到线材的映射已经改动，用量与购买数量要重算。",
  [MATERIAL_PROFILE_CHANGED]: "材料档案已经改版，包装规格变了购买团数也会变。"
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
  sourcePart = null,
  modelPartStale = false,
  modelSuperseded = false
} = {}) {
  const reasons = [];
  if (confirmedPartPlanRevision !== null && task?.partPlanRevision !== confirmedPartPlanRevision) {
    if (currentPart === null) reasons.push(PART_REMOVED);
    else if (partSignature(currentPart) !== partSignature(sourcePart)) reasons.push(PART_PLAN_CHANGED);
  }
  if (partPlanStale) reasons.push(PART_PLAN_STALE);
  // 只有走标准化那条路的任务才受模型资产影响；
  // Phase B 的手工绑定任务压根不认识模型资产。
  if (task?.modelAssetId) {
    if (modelPartStale) reasons.push(MODEL_STALE);
    if (modelSuperseded) reasons.push(MODEL_SUPERSEDED);
  }
  return {
    ...summarize(reasons),
    // 产物跟着任务一起标过期，但文件本身一个字节都不动。
    modelStale: reasons.length > 0 && Boolean(task?.modelJobId || task?.patternJobId)
  };
}

/**
 * 模型部件的失效判定。逐件独立：改一个部件不该牵连同一份模型里的其他部件。
 * 与部件任务同一套规则——按内容签名比对，而不是按计划修订号。
 */
export function modelPartInvalidation(part, {
  assetPartPlanRevision = null,
  confirmedPartPlanRevision = null,
  partPlanStale = false,
  currentPart = null,
  sourcePart = null
} = {}) {
  const reasons = [];
  if (confirmedPartPlanRevision !== null && assetPartPlanRevision !== confirmedPartPlanRevision) {
    if (currentPart === null) reasons.push(PART_REMOVED);
    else if (partSignature(currentPart) !== partSignature(sourcePart)) reasons.push(PART_PLAN_CHANGED);
  }
  if (partPlanStale) reasons.push(PART_PLAN_STALE);
  return summarize(reasons);
}

/**
 * 比对两组图解锁定。
 *
 * 按**内容哈希**比而不是按 jobId：同一份几何重跑一次产出相同图解，
 * 这时报过期只会让用户白重算一遍。部件集合变了是另一回事——
 * 多一个少一个部件，下游要重算的东西完全不同，所以单独一条原因。
 */
function comparePatternSets(lockedPatterns = [], currentPatterns = []) {
  const lockedParts = lockedPatterns.map((entry) => entry.partId).sort();
  const currentParts = currentPatterns.map((entry) => entry.partId).sort();
  if (lockedParts.join(",") !== currentParts.join(",")) {
    return { reasons: [PATTERN_SET_CHANGED], details: [] };
  }
  const currentByPart = new Map(currentPatterns.map((entry) => [entry.partId, entry]));
  const changed = lockedPatterns
    .filter((entry) => currentByPart.get(entry.partId)?.patternSha256 !== entry.patternSha256)
    .map((entry) => entry.partId);
  if (!changed.length) return { reasons: [], details: [] };
  return {
    reasons: [PATTERN_CHANGED],
    details: [`已重新生成图解的部件：${changed.sort().join("、")}。`]
  };
}

/**
 * 装配说明的失效判定。
 *
 * 比 BOM 少看两样：材料档案和调色板改动不影响装配——换一团同规格的线，
 * 头还是缝在身体第 18 圈上。多看的那样在契约层：圈号的上界锁在 roundCount 里，
 * 图解一旦重算，「缝在第 18 圈」可能指向一个不存在的位置，所以图解变了必须报。
 */
export function assemblyInvalidation(assembly, current = {}) {
  if (!assembly) return summarize([]);

  const locked = assembly.lockedInputs ?? {};
  const reasons = [];
  if (locked.partPlanRevision !== current.partPlanRevision) reasons.push(PART_PLAN_CHANGED);

  const patternDrift = comparePatternSets(locked.patterns, current.patterns);
  reasons.push(...patternDrift.reasons);

  const summarized = summarize(reasons);
  return {
    ...summarized,
    messages: summarized.messages.map((message, index) => (
      summarized.reasons[index] === PATTERN_CHANGED && patternDrift.details.length
        ? `${message}${patternDrift.details[0]}`
        : message
    ))
  };
}

/**
 * 称重记录的失效判定（E-11）。
 *
 * 这里有一个必须分清的区别：**过期不等于无效**。
 *
 * 一条过期的称重记录说的是「它描述的是这个项目的旧样子」，不是「它称错了」。
 * 秤上那个数是实物量出来的，图解改版、调色板重映射都不会让它变得不对——
 * 它仍然是那团线在那一版图解下的一次真实观测。所以：
 *
 * - 界面上要标出它过期（用户不该以为它反映当前状态）；
 * - 它不能用来证明**当前这一版**「对上了」（置信 A 的判定见 verified-confidence）；
 * - 但它**照样进校准建议的汇总**——把一次真实观测因为下游改版而丢掉，
 *   丢的是这个项目最贵的数据。
 *
 * 对照的 BOM 换了一版也单独说：那同样不是这条记录失效，
 * 只是「你现在看到的估算已经不是它当初对照的那一份」。
 */
export function trialWeighingInvalidation(weighing, current = {}) {
  if (!weighing) {
    return { ...summarize([]), comparedBomSuperseded: false, comparedBomNotice: null };
  }

  const locked = weighing.lockedInputs ?? {};
  const reasons = [];

  if (locked.partPlanRevision !== current.partPlanRevision) reasons.push(PART_PLAN_CHANGED);
  if (locked.paletteRevision !== current.paletteRevision) reasons.push(PALETTE_CHANGED);

  const lockedProfiles = (locked.materialProfiles ?? [])
    .map((entry) => `${entry.id}@${entry.revision}`).sort().join(",");
  const currentProfiles = (current.materialProfiles ?? [])
    .map((entry) => `${entry.id}@${entry.revision}`).sort().join(",");
  if (lockedProfiles !== currentProfiles) reasons.push(MATERIAL_PROFILE_CHANGED);

  const patternDrift = comparePatternSets(locked.patterns, current.patterns);
  reasons.push(...patternDrift.reasons);

  const bomSuperseded = current.bomRevision !== undefined
    && locked.bomRevision !== current.bomRevision;

  const summarized = summarize(reasons);
  return {
    ...summarized,
    messages: summarized.messages.map((message, index) => (
      summarized.reasons[index] === PATTERN_CHANGED && patternDrift.details.length
        ? `${message}${patternDrift.details[0]}`
        : message
    )),
    comparedBomSuperseded: bomSuperseded,
    comparedBomNotice: bomSuperseded
      ? `这次称重对照的是第 ${locked.bomRevision} 版 BOM，当前是第 ${current.bomRevision} 版。`
        + "称出来的克数没有因此变得不对——它称的是实物；只是误差要和它当初那一版比。"
      : null
  };
}

/**
 * BOM 的失效判定。
 *
 * 它锁的不是一个上游版本号，而是一整组 lockedInputs——那正是「这份 BOM 是怎么来的」。
 * 所以判定就是把当初锁的那组和现在的那组逐项比，哪一项对不上就说哪一项。
 *
 * 图解按内容哈希比而不是按 jobId：同一份几何重跑一次产出相同图解，
 * 没有任何东西需要重算，这时报过期只会让用户白重算一遍。
 *
 * 系数表升版单独处理：它不是失效。旧 BOM 是当时那份公式下的事实，
 * 自动重写它等于抹掉历史；标明「按旧公式算的」，由用户决定要不要重算。
 */
export function bomInvalidation(bom, current = {}) {
  if (!bom) {
    return {
      ...summarize([]),
      recomputedFormula: false,
      formulaNotice: null,
      coefficientsChanged: false,
      coefficientsNotice: null
    };
  }

  const locked = bom.lockedInputs ?? {};
  const reasons = [];
  const details = [];

  if (locked.partPlanRevision !== current.partPlanRevision) reasons.push(PART_PLAN_CHANGED);
  if (locked.paletteRevision !== current.paletteRevision) reasons.push(PALETTE_CHANGED);

  const lockedProfiles = (locked.materialProfiles ?? [])
    .map((entry) => `${entry.id}@${entry.revision}`).sort().join(",");
  const currentProfiles = (current.materialProfiles ?? [])
    .map((entry) => `${entry.id}@${entry.revision}`).sort().join(",");
  if (lockedProfiles !== currentProfiles) reasons.push(MATERIAL_PROFILE_CHANGED);

  const patternDrift = comparePatternSets(locked.patterns, current.patterns);
  reasons.push(...patternDrift.reasons);
  details.push(...patternDrift.details);

  const formulaChanged = current.bomFormulaVersion !== undefined
    && current.bomFormulaVersion !== bom.bomFormulaVersion;

  // 系数表变了和公式版本变了是两件事，用户要做的动作也不同：
  // 公式版本变了意味着算法可能不同；系数被填上值意味着**现在算得出数值了**。
  // 两者都不是失效——旧 BOM 是当时那套系数下的事实，自动重写它等于抹掉历史。
  const coefficientsChanged = current.coefficientsSha256 !== undefined
    && locked.coefficientsSha256 !== undefined
    && current.coefficientsSha256 !== locked.coefficientsSha256;

  const summarized = summarize(reasons);
  return {
    ...summarized,
    messages: summarized.messages.map((message, index) => (
      summarized.reasons[index] === PATTERN_CHANGED && details.length
        ? `${message}${details[0]}`
        : message
    )),
    recomputedFormula: formulaChanged,
    formulaNotice: formulaChanged
      ? `这份 BOM 是按公式版本 ${bom.bomFormulaVersion} 算的，当前是 ${current.bomFormulaVersion}。`
        + "旧结果不会被自动重写；要用新公式请重新计算。"
      : null,
    coefficientsChanged,
    coefficientsNotice: coefficientsChanged
      ? "算这份 BOM 时用的那套系数已经改过了（例如有人采纳了一条校准建议）。"
        + "旧结果不会被自动重写；重新计算会产出一份新修订。"
      : null
  };
}

/**
 * 项目级阶段状态，读时推导。
 *
 * B-11 把实体级失效改成了推导，但 downstreamState 的 partPlan 与 models
 * 还留着 Phase A 的粗粒度规则——两套真相并存。这里收口成一套。
 *
 * 规则的底线是：从未产出过的阶段是 not-started，不是 stale。
 * 界面不能对尚未发生的事做任何表述。
 */
export function deriveDownstreamState({
  hasDesignDraft = false,
  confirmedDesignRevision = null,
  activeDesignRevision = null,
  partPlan = null,
  partPlanStale = false,
  modelParts = [],
  patternTasks = [],
  bomRevisions = 0,
  bomStale = false,
  assemblyVersions = 0,
  assemblyStale = false
} = {}) {
  const concept = !hasDesignDraft
    ? "not-started"
    : confirmedDesignRevision === null
      ? "in-progress"
      : confirmedDesignRevision === activeDesignRevision
        ? "ready"
        : "stale";

  const planStage = !partPlan
    ? "not-started"
    : partPlan.status !== "confirmed"
      ? "in-progress"
      : partPlanStale
        ? "stale"
        : "ready";

  const models = modelParts.length === 0
    ? "not-started"
    : modelParts.some((part) => part.stale)
      ? "stale"
      // 还有部件没就绪就不能说已完成——"部分就绪"不是"就绪"。
      : modelParts.every((part) => part.ready)
        ? "ready"
        : "in-progress";

  const patterns = patternTasks.length === 0
    ? "not-started"
    : patternTasks.some((task) => task.stale)
      ? "stale"
      : patternTasks.every((task) => task.status === "succeeded")
        ? "ready"
        // 失败的部件还能重来，整个阶段说成已过期会让用户以为要从头再来。
        : "in-progress";

  const bom = bomRevisions === 0
    ? "not-started"
    // 上游图解还在动的时候，已经算出来的 BOM 就不再可信——
    // 它锁的是当时那一版图解，而那一版正在被替换。
    : (bomStale || patterns !== "ready")
      ? "stale"
      : "ready";

  // 装配和 BOM 同一套判法：上游图解还在动的时候，已经写好的说明就不再可信——
  // 它锁的是当时那一版图解，而「缝在第 18 圈」离开那一版就可能指向不存在的位置。
  const assembly = assemblyVersions === 0
    ? "not-started"
    : (assemblyStale || patterns !== "ready")
      ? "stale"
      : "ready";

  return {
    concept,
    partPlan: planStage,
    models,
    patterns,
    assembly,
    bom
  };
}
