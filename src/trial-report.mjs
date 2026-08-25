// 首批 10 套汇总报告（E-08）：尺寸、外形、耗线、图解修改四类分析。
//
// 这份报告最重要的行为是**在样本不够时拒绝下结论**。
//
// 从 2 套记录里算出「完成率 100%」，那个数字在算术上没错，作为结论却是假的——
// 它看起来和从 10 套里算出的 100% 一模一样，而 PRD 第 22 节的门槛说的是后者。
// 所以每一条门槛只有三种状态：达成、未达成、**算不出**。「算不出」不是失败，
// 是这份报告能给出的最诚实的回答。
//
// 另一件事是数据来源。这份报告要把两类记录放在一起看：
//
// - **Phase E 的称重记录**（`TrialWeighing`）：绑项目，记耗线。
// - **Phase 0 的试钩反馈**（见 docs/physical-trial-feedback-v1.md）：绑单个生成任务，
//   记实测尺寸、图解修改和问题圈数。
//
// 计划 §3 明确写了这两者**不合并**——合并会让一份 Phase 0 的老记录突然多出几个
// 空字段。所以这里的做法是「放在一起看」而不是「并成一条」：各自统计各自能答的，
// 报告里分成两节，谁也不假装知道对方那半边的事。

/** PRD 第 22 节：首轮至少完成 10 套。这是规格里的数，不是可调的阈值。 */
export const TARGET_COHORT_SIZE = 10;

/** PRD 第 22 节的第三条门槛。同样来自规格，不是替领域顾问定的容许误差。 */
export const YARN_ERROR_GATE_PERCENT = 25;

/** PRD 第 22 节的第二条门槛。 */
export const COMPLETION_GATE_PERCENT = 80;

const GATE_STATUSES = Object.freeze(["met", "not-met", "cannot-evaluate"]);

const round2 = (value) => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null);

function mean(values) {
  if (!values.length) return null;
  return round2(values.reduce((sum, value) => sum + value, 0) / values.length);
}

/**
 * 检查一条称重记录的锁定输入自不自洽——PRD 门槛里的「无数据串版」。
 *
 * 这一条和样本量无关：哪怕只有一套记录，也答得出「它指的那些版本还在不在」。
 * 所以它是三条门槛里唯一一条现在就能真的判的。
 */
function checkLineage(entry) {
  const locked = entry.weighing?.lockedInputs ?? null;
  const problems = [];
  if (!locked) {
    problems.push("称重记录没有锁定输入，无从复核它称的是哪一版。");
    return problems;
  }
  for (const [field, label] of [
    ["bomRevision", "BOM 修订"],
    ["partPlanRevision", "部件计划修订"],
    ["paletteRevision", "调色板修订"]
  ]) {
    if (!Number.isInteger(locked[field]) || locked[field] < 1) {
      problems.push(`${label}缺失或非法。`);
    }
  }
  if (!Array.isArray(locked.patterns) || locked.patterns.length === 0) {
    problems.push("没有锁定任何图解。");
  }
  // 称的颜色必须在锁定的材料档案里：对不上说明这条记录把两批数据串在了一起。
  const lockedProfiles = new Set((locked.materialProfiles ?? []).map((profile) => profile.id));
  for (const color of entry.weighing?.colors ?? []) {
    if (color.materialProfileId && !lockedProfiles.has(color.materialProfileId)) {
      problems.push(`称了材料档案 ${color.materialProfileId}，但它不在锁定输入里。`);
    }
  }
  // 比较结果必须是对着锁定的那一版算的。
  if (entry.comparison && entry.comparison.comparable === false && entry.comparison.reason) {
    if (/不能比较|不是它当初/.test(entry.comparison.reason)) {
      problems.push(entry.comparison.reason);
    }
  }
  return problems;
}

function gate(id, label, status, detail) {
  if (!GATE_STATUSES.includes(status)) throw new TypeError(`未知的门槛状态：${status}`);
  return { id, label, status, detail };
}

/**
 * 汇总首批记录。
 *
 * `projects`：`[{ projectId, name, weighings: [{ weighing, comparison }], feedbacks: [...] }]`
 * - `weighings` 只应包含**已采信**的（V2-FR-10：保存不等于采信）。
 * - `feedbacks` 是 Phase 0 的试钩反馈，形如
 *   `{ outcome, errorPercent: { meanAbsolute }, patternModified, modifications, problematicRounds }`。
 */
export function buildTrialReport({
  projects = [],
  generatedAt,
  targetCohortSize = TARGET_COHORT_SIZE
} = {}) {
  if (typeof generatedAt !== "string") throw new TypeError("generatedAt 必须由调用方传入。");

  const weighingEntries = projects.flatMap((project) => (project.weighings ?? [])
    .map((entry) => ({ ...entry, projectId: project.projectId, projectName: project.name })));
  const feedbacks = projects.flatMap((project) => (project.feedbacks ?? [])
    .map((entry) => ({ ...entry, projectId: project.projectId, projectName: project.name })));

  // ---- 谱系：唯一一条现在就判得了的门槛 ----
  const lineageProblems = weighingEntries.flatMap((entry) => checkLineage(entry)
    .map((problem) => ({
      projectId: entry.projectId,
      weighingId: entry.weighing?.id ?? null,
      problem
    })));

  // ---- 耗线 ----
  const comparableErrors = weighingEntries
    .filter((entry) => entry.comparison?.comparable === true
      && Number.isFinite(entry.comparison?.total?.errorPercent))
    .map((entry) => entry.comparison.total.errorPercent);
  const yarn = {
    weighingCount: weighingEntries.length,
    comparableCount: comparableErrors.length,
    meanAbsoluteErrorPercent: mean(comparableErrors.map(Math.abs)),
    // 有符号平均单独给：只看绝对值会漏掉「每次都低估」这种最该被发现的模式。
    meanSignedErrorPercent: mean(comparableErrors)
  };

  // ---- 完成率（Phase 0 的试钩反馈才知道钩没钩完）----
  const completed = feedbacks.filter((entry) => entry.outcome === "completed").length;
  const completion = {
    attempted: feedbacks.length,
    completed,
    blocked: feedbacks.length - completed,
    ratePercent: feedbacks.length ? round2((completed / feedbacks.length) * 100) : null
  };

  // ---- 尺寸与外形 ----
  const sizeErrors = feedbacks
    .map((entry) => entry.errorPercent?.meanAbsolute)
    .filter((value) => Number.isFinite(value));
  const size = {
    sampleCount: sizeErrors.length,
    meanAbsoluteErrorPercent: mean(sizeErrors),
    worst: feedbacks
      .filter((entry) => Number.isFinite(entry.errorPercent?.meanAbsolute))
      .map((entry) => ({
        projectId: entry.projectId,
        jobId: entry.jobId ?? null,
        meanAbsoluteErrorPercent: entry.errorPercent.meanAbsolute
      }))
      .sort((left, right) => right.meanAbsoluteErrorPercent - left.meanAbsoluteErrorPercent)
      .slice(0, 5)
  };

  // ---- 图解修改 ----
  const modified = feedbacks.filter((entry) => entry.patternModified === true);
  const roundCounts = new Map();
  for (const entry of feedbacks) {
    for (const round of entry.problematicRounds ?? []) {
      roundCounts.set(round, (roundCounts.get(round) ?? 0) + 1);
    }
  }
  const patternChanges = {
    sampleCount: feedbacks.length,
    modifiedCount: modified.length,
    ratePercent: feedbacks.length ? round2((modified.length / feedbacks.length) * 100) : null,
    // 反复出问题的圈号最有信息量：同一圈被多次标出来，说明那不是手误。
    hotRounds: [...roundCounts.entries()]
      .map(([roundNumber, count]) => ({ round: roundNumber, count }))
      .filter((entry) => entry.count > 1)
      .sort((left, right) => (right.count - left.count) || (left.round - right.round))
      .slice(0, 10)
  };

  // ---- 门槛：样本不够就说算不出，绝不从 2 套里报一个 100% ----
  const enough = projects.length >= targetCohortSize;
  const shortfall = Math.max(0, targetCohortSize - projects.length);

  const gates = [
    lineageProblems.length > 0
      ? gate("lineage", `首批 ${targetCohortSize} 套完整记录无数据串版`, "not-met",
        `发现 ${lineageProblems.length} 处锁定输入对不上。`)
      : weighingEntries.length === 0
        ? gate("lineage", `首批 ${targetCohortSize} 套完整记录无数据串版`, "cannot-evaluate",
          "还没有任何已采信的称重记录。")
        : enough
          ? gate("lineage", `首批 ${targetCohortSize} 套完整记录无数据串版`, "met",
            `${weighingEntries.length} 条记录的锁定输入都自洽。`)
          : gate("lineage", `首批 ${targetCohortSize} 套完整记录无数据串版`, "cannot-evaluate",
            `目前 ${weighingEntries.length} 条记录都自洽，但只有 ${projects.length} 套项目，`
            + `还差 ${shortfall} 套才谈得上「首批 ${targetCohortSize} 套」。`),

    !enough
      ? gate("completion", `实物完成率不低于 ${COMPLETION_GATE_PERCENT}%`, "cannot-evaluate",
        `只有 ${projects.length} 套项目，还差 ${shortfall} 套。`
        + "从两三套里算出来的完成率不是完成率。")
      : completion.ratePercent === null
        ? gate("completion", `实物完成率不低于 ${COMPLETION_GATE_PERCENT}%`, "cannot-evaluate",
          "没有任何试钩反馈，算不出完成率。")
        : gate(
          "completion",
          `实物完成率不低于 ${COMPLETION_GATE_PERCENT}%`,
          completion.ratePercent >= COMPLETION_GATE_PERCENT ? "met" : "not-met",
          `${completion.completed}/${completion.attempted} 完成，${completion.ratePercent}%。`
        ),

    yarn.comparableCount === 0
      ? gate("yarn-error", `总线材克数平均绝对误差不高于 ${YARN_ERROR_GATE_PERCENT}%`, "cannot-evaluate",
        "一个可比样本都没有：BOM 还是 D 级，没有估算可以对照。"
        + "这条要先等 PRD 24.1 第 4 条（耗线系数来源）确认。")
      : !enough
        ? gate("yarn-error", `总线材克数平均绝对误差不高于 ${YARN_ERROR_GATE_PERCENT}%`, "cannot-evaluate",
          `只有 ${projects.length} 套项目，还差 ${shortfall} 套。`)
        : gate(
          "yarn-error",
          `总线材克数平均绝对误差不高于 ${YARN_ERROR_GATE_PERCENT}%`,
          yarn.meanAbsoluteErrorPercent <= YARN_ERROR_GATE_PERCENT ? "met" : "not-met",
          `${yarn.comparableCount} 个可比样本，平均绝对误差 ${yarn.meanAbsoluteErrorPercent}%。`
        )
  ];

  return {
    schemaVersion: "1.0.0",
    generatedAt,
    cohort: {
      targetCount: targetCohortSize,
      projectCount: projects.length,
      shortfall,
      enough
    },
    yarn,
    completion,
    size,
    patternChanges,
    lineageProblems,
    gates,
    // 一句话结论。样本不够时它说的是「还差几套」，不是任何达成与否的判断。
    verdict: enough
      ? gates.every((entry) => entry.status === "met")
        ? "首批门槛全部达成。"
        : gates.some((entry) => entry.status === "not-met")
          ? "有门槛未达成，详见逐条说明。"
          : "样本已够，但仍有门槛判不了，详见逐条说明。"
      : `样本不足：目前 ${projects.length} 套，还差 ${shortfall} 套。`
        + "在凑够之前，这份报告只统计现状，不给出任何达成与否的结论。"
  };
}
