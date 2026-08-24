// D-07：置信等级判定与缺失项报告。
// 把线材、填充棉、辅料三个引擎的逐条结论汇成一份项目级的 BomRevision。
//
// 这一层的价值全在「怎么把坏消息说清楚」：一份 D 级 BOM 如果只说「规格不完整」，
// 用户不知道该去补什么；说清楚补哪一项才能往下走，他才有下一步可做。

import assert from "node:assert/strict";
import test from "node:test";

import { validateBomRevision } from "../src/bom.mjs";
import { assembleBom, collectMissing, projectConfidence } from "../src/bom-assembly.mjs";

const LOCKED_INPUTS = {
  partPlanRevision: 6,
  patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }],
  materialProfiles: [{ id: "11111111-1111-4111-8111-111111111111", revision: 2 }],
  paletteRevision: 3, coefficientsSha256: "c".repeat(64)
};

const yarnItem = (overrides = {}) => ({
  kind: "yarn",
  paletteId: "orange",
  materialProfileId: "11111111-1111-4111-8111-111111111111",
  colorCode: "橙 402",
  partIds: ["body"],
  baseMetres: 1.8,
  seamAllowanceMetres: 0.3,
  wasteMetres: 0.09,
  totalMetres: 2.19,
  estimatedGrams: 1.095,
  purchaseUnits: 1,
  confidence: "B",
  missing: [],
  ...overrides
});

const blockedYarn = (missing) => yarnItem({
  baseMetres: null,
  seamAllowanceMetres: null,
  wasteMetres: null,
  totalMetres: null,
  estimatedGrams: null,
  purchaseUnits: null,
  confidence: "D",
  missing
});

const stuffingItem = (overrides = {}) => ({
  kind: "stuffing",
  partIds: ["body"],
  volumeCm3: 113.1,
  estimatedGrams: 3.39,
  confidence: "C",
  missing: [],
  ...overrides
});

const notionItem = (overrides = {}) => ({
  kind: "notion",
  accessoryId: "safety-eyes",
  name: "安全眼",
  quantity: 2,
  specification: "12mm 黑色",
  confidence: "C",
  missing: [],
  ...overrides
});

function assemble(overrides = {}) {
  return assembleBom({
    id: "22222222-2222-4222-8222-222222222222",
    projectId: "33333333-3333-4333-8333-333333333333",
    revision: 1,
    bomFormulaVersion: "1.0.0",
    lockedInputs: LOCKED_INPUTS,
    yarnItems: [yarnItem()],
    stuffingItem: stuffingItem(),
    notionItems: [notionItem()],
    notes: [],
    createdAt: "2026-08-24T10:00:00.000Z",
    ...overrides
  });
}

test("整体置信取最弱的那一档", () => {
  assert.equal(projectConfidence([{ confidence: "B" }, { confidence: "B" }]), "B");
  assert.equal(projectConfidence([{ confidence: "B" }, { confidence: "C" }]), "C");
  assert.equal(projectConfidence([{ confidence: "C" }, { confidence: "D" }]), "D");
  assert.equal(projectConfidence([]), "D", "一条都没有时不能声称已校准");
});

test("组装出来的 BOM 通过契约校验", () => {
  const { bom } = assemble();
  const validation = validateBomRevision(bom);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});

test("整体置信被最弱的一条拉下来，status 跟着走", () => {
  const { bom } = assemble({ yarnItems: [blockedYarn(["短针耗线系数（sc）尚无来源"])] });
  assert.equal(bom.confidence, "D");
  assert.equal(bom.status, "spec-incomplete");
  assert.equal(validateBomRevision(bom).ok, true);
});

test("全部就绪时整体才是 B", () => {
  const { bom } = assemble({
    stuffingItem: stuffingItem({ confidence: "B" }),
    notionItems: [notionItem({ confidence: "B" })]
  });
  assert.equal(bom.confidence, "B");
  assert.equal(bom.status, "profile-calibrated");
});

test("三个引擎的条目按固定顺序排列，同一份输入产出逐字段相同的结果", () => {
  const first = assemble();
  const second = assemble();
  assert.deepEqual(first, second);
  assert.deepEqual(first.bom.items.map((item) => item.kind), ["yarn", "stuffing", "notion"]);
});

test("同一条缺失原因在多个条目里出现时只报一次", () => {
  const reason = "短针耗线系数（sc）尚无来源";
  const report = assemble({
    yarnItems: [
      blockedYarn([reason]),
      blockedYarn([reason, "设计色「cream」还没有映射到线材。"])
    ]
  });
  const occurrences = report.missingSummary.filter((entry) => entry.reason === reason);
  assert.equal(occurrences.length, 1, "同一件事说一遍就够了");
  assert.equal(occurrences[0].affectedItems, 2, "但要说清楚它卡住了几条");
});

test("缺失清单是排过序的，不随条目顺序抖动", () => {
  const a = assemble({
    yarnItems: [blockedYarn(["乙原因"]), blockedYarn(["甲原因"])]
  });
  const b = assemble({
    yarnItems: [blockedYarn(["甲原因"]), blockedYarn(["乙原因"])]
  });
  assert.deepEqual(
    a.missingSummary.map((entry) => entry.reason),
    b.missingSummary.map((entry) => entry.reason)
  );
});

test("缺失清单指明每条卡住了哪些条目，用户知道去看哪一项", () => {
  const report = assemble({
    yarnItems: [blockedYarn(["设计色「cream」还没有映射到线材。"])]
  });
  const entry = report.missingSummary[0];
  assert.equal(entry.affectedItems, 1);
  assert.deepEqual(entry.kinds, ["yarn"]);
});

test("全部就绪时缺失清单是空的", () => {
  assert.deepEqual(assemble().missingSummary, []);
});

test("项目级说明与缺失项分开——说明不是拦路的东西", () => {
  const note = "设计规格只记录数量，不记录长度。";
  const report = assemble({ notes: [note] });
  assert.deepEqual(report.notes, [note]);
  assert.deepEqual(report.missingSummary, [], "说明不该把一份算得出的 BOM 拖成 D");
  assert.equal(report.bom.confidence, "C");
});

test("条目声称有数值却还报缺失时，组装阶段就拦下来", () => {
  // 引擎不该产出这种条目；真出了，也不能让它流进一份可交付的 BOM。
  assert.throws(
    () => assemble({ yarnItems: [yarnItem({ missing: ["某项尚无来源"] })] }),
    /自相矛盾|缺失/
  );
});

test("条目在报缺失却不是 D 级时也拦下来", () => {
  assert.throws(
    () => assemble({ yarnItems: [blockedYarn(["某项尚无来源"])].map((item) => ({ ...item, confidence: "C" })) }),
    /置信|D/
  );
});

test("一条条目都没有时是错误，不是一份空 BOM", () => {
  assert.throws(
    () => assemble({ yarnItems: [], stuffingItem: null, notionItems: [] }),
    /没有任何条目|空/
  );
});

test("没有填充部件时不产出填充项，其余照常", () => {
  const { bom } = assemble({ stuffingItem: null });
  assert.deepEqual(bom.items.map((item) => item.kind), ["yarn", "notion"]);
  assert.equal(validateBomRevision(bom).ok, true);
});

test("锁定输入原样带进 BOM，这份结果才可复算", () => {
  const { bom } = assemble();
  assert.deepEqual(bom.lockedInputs, LOCKED_INPUTS);
  assert.equal(bom.bomFormulaVersion, "1.0.0");
});

test("条目保留可追溯的来龙去脉：线材记部件，辅料记设计里的哪一项", () => {
  const { bom } = assemble();
  const yarn = bom.items.find((item) => item.kind === "yarn");
  assert.deepEqual(yarn.partIds, ["body"]);
  assert.equal(yarn.paletteId, "orange");

  const notion = bom.items.find((item) => item.kind === "notion");
  assert.equal(notion.accessoryId, "safety-eyes");
  assert.equal(notion.quantity, 2);
});

test("collectMissing 可以单独用，行为与组装时一致", () => {
  const summary = collectMissing([
    { kind: "yarn", missing: ["甲"] },
    { kind: "stuffing", missing: ["甲", "乙"] }
  ]);
  assert.deepEqual(summary.map((entry) => entry.reason), ["乙", "甲"].sort());
  const jia = summary.find((entry) => entry.reason === "甲");
  assert.equal(jia.affectedItems, 2);
  assert.deepEqual(jia.kinds.sort(), ["stuffing", "yarn"]);
});
