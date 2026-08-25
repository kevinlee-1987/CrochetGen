// E-08：首批 10 套汇总报告。
//
// 这一层最要紧的行为是**在样本不够时拒绝下结论**。
// 从 2 套记录里算出「完成率 100%」，算术上没错，作为结论却是假的——
// 它看起来和从 10 套里算出的 100% 一模一样，而门槛说的是后者。

import assert from "node:assert/strict";
import test from "node:test";

import {
  COMPLETION_GATE_PERCENT,
  TARGET_COHORT_SIZE,
  YARN_ERROR_GATE_PERCENT,
  buildTrialReport
} from "../src/trial-report.mjs";

const PROFILE = "33333333-3333-4333-8333-333333333333";

const weighing = (index, { errorPercent = 10, comparable = true, profileId = PROFILE } = {}) => ({
  weighing: {
    id: `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`,
    revision: 2,
    lockedInputs: {
      bomRevision: 1,
      partPlanRevision: 6,
      paletteRevision: 4,
      patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }],
      materialProfiles: [{ id: PROFILE, revision: 2 }]
    },
    colors: [{ paletteId: "orange", materialProfileId: profileId, consumedGrams: 57.4 }]
  },
  comparison: comparable
    ? { comparable: true, total: { estimatedGrams: 50, actualGrams: 57.4, errorPercent, partial: false } }
    : { comparable: false, reason: "找不到第 1 版 BOM。", total: { errorPercent: null } }
});

const feedback = (overrides = {}) => ({
  jobId: "44444444-4444-4444-8444-444444444444",
  outcome: "completed",
  errorPercent: { meanAbsolute: 4.2 },
  patternModified: false,
  modifications: [],
  problematicRounds: [],
  ...overrides
});

const project = (index, overrides = {}) => ({
  projectId: `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`,
  name: `项目 ${index}`,
  weighings: [weighing(index)],
  feedbacks: [feedback()],
  ...overrides
});

const cohort = (count, overrides = {}) => Array.from(
  { length: count },
  (unused, index) => project(index + 1, overrides)
);

const build = (projects, extra = {}) => buildTrialReport({
  projects,
  generatedAt: "2026-08-25T10:00:00.000Z",
  ...extra
});

// ---- 最要紧的一条：样本不够就不下结论 ----

test("样本不够时不报完成率的达成与否，而是说还差几套", () => {
  const report = build(cohort(2));
  assert.equal(report.cohort.enough, false);
  assert.equal(report.cohort.shortfall, TARGET_COHORT_SIZE - 2);

  const completionGate = report.gates.find((entry) => entry.id === "completion");
  assert.equal(completionGate.status, "cannot-evaluate");
  assert.match(completionGate.detail, /还差 8 套/);
  // 从两三套里算出来的 100% 和从十套里算出来的 100% 长得一模一样。
  assert.match(completionGate.detail, /不是完成率/);
});

test("样本不够时结论只说现状，一个达成与否的判断都不给", () => {
  const report = build(cohort(3));
  assert.match(report.verdict, /还差 7 套/);
  assert.match(report.verdict, /不给出任何达成与否的结论/);
  assert.ok(!report.gates.some((entry) => entry.status === "met"));
});

test("统计数字照样给——不下结论不等于不统计", () => {
  const report = build(cohort(2));
  assert.equal(report.completion.attempted, 2);
  assert.equal(report.completion.completed, 2);
  assert.equal(report.completion.ratePercent, 100, "现状就是 100%，只是它还不构成结论");
  assert.equal(report.yarn.comparableCount, 2);
  assert.equal(report.yarn.meanAbsoluteErrorPercent, 10);
});

// ---- 谱系：唯一一条现在就判得了的 ----

test("锁定输入对不上时直接判未达成，这条和样本量无关", () => {
  const broken = [project(1, {
    weighings: [weighing(1, { profileId: "99999999-9999-4999-8999-999999999999" })]
  })];
  const report = build(broken);
  const lineage = report.gates.find((entry) => entry.id === "lineage");
  assert.equal(lineage.status, "not-met", "只有一套也答得出「它指的那些版本对不对得上」");
  assert.equal(report.lineageProblems.length, 1);
  assert.match(report.lineageProblems[0].problem, /不在锁定输入里/);
});

test("缺锁定输入的记录被点出来", () => {
  const report = build([project(1, {
    weighings: [{ weighing: { id: "x", colors: [] }, comparison: null }]
  })]);
  assert.match(report.lineageProblems[0].problem, /没有锁定输入/);
});

test("一条称重都没有时谱系判不了，而不是判通过", () => {
  const report = build([project(1, { weighings: [] })]);
  const lineage = report.gates.find((entry) => entry.id === "lineage");
  assert.equal(lineage.status, "cannot-evaluate");
  assert.match(lineage.detail, /还没有任何已采信的称重/);
});

test("样本够且全部自洽时谱系判达成", () => {
  const report = build(cohort(TARGET_COHORT_SIZE));
  const lineage = report.gates.find((entry) => entry.id === "lineage");
  assert.equal(lineage.status, "met");
  assert.deepEqual(report.lineageProblems, []);
});

// ---- 耗线 ----

test("一个可比样本都没有时说清楚是卡在系数上", () => {
  const report = build(cohort(TARGET_COHORT_SIZE, {
    weighings: [weighing(1, { comparable: false })]
  }));
  const yarnGate = report.gates.find((entry) => entry.id === "yarn-error");
  assert.equal(yarnGate.status, "cannot-evaluate");
  assert.match(yarnGate.detail, /D 级/);
  // 用户要知道卡在谁那里。
  assert.match(yarnGate.detail, /24\.1 第 4 条/);
  assert.equal(report.yarn.meanAbsoluteErrorPercent, null, "不给一个 0%");
});

test("样本够且误差在门槛内时判达成", () => {
  const report = build(cohort(TARGET_COHORT_SIZE));
  const yarnGate = report.gates.find((entry) => entry.id === "yarn-error");
  assert.equal(yarnGate.status, "met");
  assert.match(yarnGate.detail, /10%/);
});

test("误差超出门槛时判未达成", () => {
  const report = build(cohort(TARGET_COHORT_SIZE, {
    weighings: [weighing(1, { errorPercent: YARN_ERROR_GATE_PERCENT + 5 })]
  }));
  assert.equal(report.gates.find((entry) => entry.id === "yarn-error").status, "not-met");
});

test("耗线误差取绝对值平均，并单独给有符号平均", () => {
  const projects = [
    project(1, { weighings: [weighing(1, { errorPercent: 20 })] }),
    project(2, { weighings: [weighing(2, { errorPercent: -20 })] })
  ];
  const report = build(projects);
  assert.equal(report.yarn.meanAbsoluteErrorPercent, 20);
  // 一高一低不能抵消成「估得很准」；有符号平均把方向留下来。
  assert.equal(report.yarn.meanSignedErrorPercent, 0);
});

// ---- 完成率 ----

test("完成率低于门槛时判未达成", () => {
  const projects = cohort(TARGET_COHORT_SIZE).map((entry, index) => ({
    ...entry,
    feedbacks: [feedback({ outcome: index < 7 ? "completed" : "blocked" })]
  }));
  const report = build(projects);
  assert.equal(report.completion.ratePercent, 70);
  const completionGate = report.gates.find((entry) => entry.id === "completion");
  assert.equal(completionGate.status, "not-met");
  assert.ok(COMPLETION_GATE_PERCENT > 70);
});

test("样本够但一条试钩反馈都没有时判不了完成率", () => {
  const report = build(cohort(TARGET_COHORT_SIZE, { feedbacks: [] }));
  const completionGate = report.gates.find((entry) => entry.id === "completion");
  assert.equal(completionGate.status, "cannot-evaluate");
  assert.equal(report.completion.ratePercent, null, "不给一个 0%");
});

// ---- 尺寸与图解修改：来自 Phase 0 的反馈，不与称重合并 ----

test("尺寸误差来自 Phase 0 的试钩反馈，和称重各统计各的", () => {
  const projects = [
    project(1, { feedbacks: [feedback({ errorPercent: { meanAbsolute: 3 } })] }),
    project(2, { feedbacks: [feedback({ errorPercent: { meanAbsolute: 9 } })] })
  ];
  const report = build(projects);
  assert.equal(report.size.sampleCount, 2);
  assert.equal(report.size.meanAbsoluteErrorPercent, 6);
  // 耗线那一节的样本数是称重的条数，两边互不影响。
  assert.equal(report.yarn.weighingCount, 2);
});

test("尺寸偏差最大的几套排在前面，方便先去看它们", () => {
  const projects = [
    project(1, { feedbacks: [feedback({ errorPercent: { meanAbsolute: 3 } })] }),
    project(2, { feedbacks: [feedback({ errorPercent: { meanAbsolute: 18 } })] })
  ];
  const report = build(projects);
  assert.equal(report.size.worst[0].meanAbsoluteErrorPercent, 18);
  assert.equal(report.size.worst.length, 2);
});

test("图解修改率与反复出问题的圈号", () => {
  const projects = [
    project(1, { feedbacks: [feedback({ patternModified: true, problematicRounds: [8, 12] })] }),
    project(2, { feedbacks: [feedback({ patternModified: true, problematicRounds: [8] })] }),
    project(3, { feedbacks: [feedback({ patternModified: false, problematicRounds: [] })] })
  ];
  const report = build(projects);
  assert.equal(report.patternChanges.modifiedCount, 2);
  assert.equal(report.patternChanges.ratePercent, 66.67);
  // 只报被标出不止一次的圈号：同一圈反复出问题才说明那不是手误。
  assert.deepEqual(report.patternChanges.hotRounds, [{ round: 8, count: 2 }]);
});

test("只出现一次的问题圈号不进热点——一次是手误，两次才是信号", () => {
  const report = build([project(1, {
    feedbacks: [feedback({ problematicRounds: [4, 8, 15] })]
  })]);
  assert.deepEqual(report.patternChanges.hotRounds, []);
});

// ---- 其他 ----

test("一套项目都没有时是一份合法的空报告，不抛错", () => {
  const report = build([]);
  assert.equal(report.cohort.projectCount, 0);
  assert.equal(report.completion.ratePercent, null);
  assert.equal(report.yarn.meanAbsoluteErrorPercent, null);
  assert.deepEqual(report.patternChanges.hotRounds, []);
  for (const entry of report.gates) {
    assert.equal(entry.status, "cannot-evaluate", `${entry.id} 不该在没有数据时下结论`);
  }
});

test("生成时间必须由调用方传入", () => {
  assert.throws(() => buildTrialReport({ projects: [] }), TypeError);
});

test("相同输入产出逐字段相同的报告", () => {
  assert.deepEqual(build(cohort(4)), build(cohort(4)));
});

test("样本量门槛可以调，但默认来自 PRD 第 22 节", () => {
  assert.equal(TARGET_COHORT_SIZE, 10);
  const report = build(cohort(2), { targetCohortSize: 2 });
  assert.equal(report.cohort.enough, true);
  assert.equal(report.gates.find((entry) => entry.id === "completion").status, "met");
});
