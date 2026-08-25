// D-11：项目包文档模型。
//
// 这一层要守两条：
// 1. **只有一份真相**。包里的 BOM 数字必须逐字来自落盘的 BomRevision，
//    不在这里重算——三处各算一遍是计划 §9 列的头号风险。
// 2. **缺口要醒目**。一份看起来完整、实际没有装配说明的包，
//    比一份明说「还没写」的草稿危险得多：前者会被当成可以直接开工的东西。

import assert from "node:assert/strict";
import test from "node:test";

import { buildProjectPackage, packageEntries, renderReadme } from "../src/project-package.mjs";

const GENERATED_AT = "2026-08-24T10:00:00.000Z";

const PROJECT = { id: "11111111-1111-4111-8111-111111111111", name: "坐姿小狐狸", status: "draft" };

const DESIGN = {
  revision: 2,
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  accessories: [{ id: "safety-eyes", name: "安全眼", quantity: 2, specification: "12mm 黑色" }]
};

const PART_PLAN = {
  revision: 6,
  conceptAssetId: "99999999-9999-4999-8999-999999999999",
  parts: [
    { id: "body", name: "身体", quantity: 1, construction: "crochet", paletteId: "orange", parentPartId: null },
    { id: "head", name: "头", quantity: 1, construction: "crochet", paletteId: "orange", parentPartId: "body" }
  ]
};

const PALETTE = {
  revision: 3,
  entries: [{
    designPaletteId: "orange",
    designHex: "#c96832",
    materialProfileId: "33333333-3333-4333-8333-333333333333",
    colorCode: "橙 402"
  }]
};

const pattern = (rounds) => ({
  status: "ready-for-physical-trial",
  rounds: Array.from({ length: rounds }, (unused, index) => ({
    round: index + 1,
    tokens: [{ type: "sc", count: 12 }]
  }))
});

const PATTERNS = [
  { partId: "head", jobId: "55555555-5555-4555-8555-555555555555", patternSha256: "b".repeat(64), pattern: pattern(12) },
  { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64), pattern: pattern(20) }
];

const ASSEMBLY = {
  revision: 1,
  basePartId: "body",
  steps: [{
    id: "66666666-6666-4666-8666-666666666666",
    order: 1,
    partId: "head",
    targetPartId: "body",
    targetRound: 18,
    position: "身体顶端居中",
    orientation: "upward",
    method: "sew",
    instructions: "沿一圈藏针缝合。"
  }],
  finishingNotes: "缝合后整形。"
};

const BOM = {
  revision: 1,
  bomFormulaVersion: "1.0.0",
  confidence: "C",
  status: "uncalibrated",
  lockedInputs: { partPlanRevision: 6, paletteRevision: 3, coefficientsSha256: "c".repeat(64), patterns: [], materialProfiles: [] },
  items: [{
    kind: "yarn",
    paletteId: "orange",
    materialProfileId: "33333333-3333-4333-8333-333333333333",
    colorCode: "橙 402",
    partIds: ["body", "head"],
    baseMetres: 57.6,
    seamAllowanceMetres: 0.6,
    wasteMetres: 2.88,
    totalMetres: 61.08,
    estimatedGrams: 30.54,
    purchaseUnits: 1,
    confidence: "C",
    missing: []
  }]
};

function build(overrides = {}) {
  return buildProjectPackage({
    project: PROJECT,
    designSpec: DESIGN,
    partPlan: PART_PLAN,
    palette: PALETTE,
    patterns: PATTERNS,
    assembly: ASSEMBLY,
    bom: BOM,
    generatedAt: GENERATED_AT,
    ...overrides
  });
}

const blockingAreas = (pkg) => pkg.completeness.missing
  .filter((gap) => gap.level === "blocking")
  .map((gap) => gap.area);

test("齐全时是一份完整的包", () => {
  const pkg = build();
  assert.equal(pkg.completeness.complete, true);
  assert.deepEqual(pkg.completeness.missing, []);
});

test("BOM 的数字逐字来自落盘修订，不在这里重算", () => {
  const pkg = build();
  assert.deepEqual(pkg.bom.items, BOM.items);
  assert.equal(pkg.bom.revision, 1);
  assert.equal(pkg.bom.bomFormulaVersion, "1.0.0");
  assert.equal(pkg.bom.confidence, "C");
  // lockedInputs 一起带上，拿到包的人才能复核这些数是怎么来的。
  assert.deepEqual(pkg.bom.lockedInputs, BOM.lockedInputs);
});

test("装配说明原样带过来", () => {
  const pkg = build();
  assert.deepEqual(pkg.assembly.steps, ASSEMBLY.steps);
  assert.equal(pkg.assembly.basePartId, "body");
});

test("没有装配说明时可以导出，但标成 blocking", () => {
  const pkg = build({ assembly: null });
  assert.equal(pkg.completeness.complete, false);
  assert.deepEqual(blockingAreas(pkg), ["assembly"]);
  assert.match(pkg.completeness.missing[0].reason, /装配说明/);
});

test("只有一个部件时没有装配可言，不算 blocking", () => {
  const pkg = build({
    partPlan: { ...PART_PLAN, parts: [PART_PLAN.parts[0]] },
    patterns: [PATTERNS[1]],
    assembly: null
  });
  assert.deepEqual(blockingAreas(pkg), [], "单件项目照样是完整的");
  assert.equal(pkg.completeness.complete, true);
  assert.equal(pkg.completeness.missing[0].level, "advisory");
});

test("装配说明过期时标成 blocking——圈号可能指向不存在的位置", () => {
  const pkg = build({ assemblyStale: true });
  assert.deepEqual(blockingAreas(pkg), ["assembly"]);
  assert.match(pkg.completeness.missing[0].reason, /过期/);
  assert.equal(pkg.assembly.stale, true, "包里也要看得见这一条");
});

test("没有 BOM 时可以导出，但明说没有任何用量", () => {
  const pkg = build({ bom: null });
  assert.equal(pkg.bom, null);
  assert.deepEqual(blockingAreas(pkg), ["bom"]);
  assert.match(pkg.completeness.missing[0].reason, /用量/);
});

test("D 级 BOM 能导出，但一眼看得见它没给数值", () => {
  const pkg = build({
    bom: { ...BOM, confidence: "D", status: "spec-incomplete" },
    bomMissingSummary: [{ reason: "短针耗线系数（sc）尚无来源", affectedItems: 1, kinds: ["yarn"] }]
  });
  assert.deepEqual(blockingAreas(pkg), ["bom"]);
  assert.match(pkg.completeness.missing[0].reason, /D|规格不完整/);
  assert.equal(pkg.bom.missingSummary[0].reason, "短针耗线系数（sc）尚无来源");
});

test("BOM 过期时标成 blocking", () => {
  const pkg = build({ bomStale: true });
  assert.deepEqual(blockingAreas(pkg), ["bom"]);
  assert.match(pkg.completeness.missing[0].reason, /过期/);
});

test("有部件缺图解时标成 blocking，并点名", () => {
  const pkg = build({ patterns: [PATTERNS[1]] });
  assert.ok(blockingAreas(pkg).includes("patterns"));
  const gap = pkg.completeness.missing.find((entry) => entry.area === "patterns");
  assert.match(gap.reason, /head/);
});

test("有未映射的设计色时标成 blocking，并点名", () => {
  const pkg = build({
    palette: {
      revision: 3,
      entries: [
        PALETTE.entries[0],
        { designPaletteId: "cream", designHex: "#f2e4ce", materialProfileId: null, colorCode: null }
      ]
    }
  });
  const gap = pkg.completeness.missing.find((entry) => entry.area === "palette");
  assert.equal(gap.level, "blocking");
  assert.match(gap.reason, /cream/);
});

test("项目级说明是 advisory，不把一份能用的包判成不完整", () => {
  const note = "设计规格只记录数量，不记录长度。";
  const pkg = build({ bomNotes: [note] });
  assert.equal(pkg.completeness.complete, true, "说明不该拖垮完整性");
  assert.deepEqual(
    pkg.completeness.missing.map((gap) => gap.level),
    ["advisory"]
  );
  assert.equal(pkg.completeness.missing[0].reason, note);
});

test("图解按部件 id 排序，同一组修订产出逐字段相同的包", () => {
  const first = build();
  const second = build();
  assert.deepEqual(first, second);
  assert.deepEqual(first.patterns.map((entry) => entry.partId), ["body", "head"]);
});

test("缺口清单是排过序的，不随输入顺序抖动", () => {
  const a = build({ assembly: null, bom: null, patterns: [] });
  const b = build({ bom: null, patterns: [], assembly: null });
  assert.deepEqual(a.completeness.missing, b.completeness.missing);
});

test("图解带上部件名与件数——照着做的人要知道这一份要钩几个", () => {
  const pkg = build();
  const head = pkg.patterns.find((entry) => entry.partId === "head");
  assert.equal(head.name, "头");
  assert.equal(head.quantity, 1);
  assert.equal(head.roundCount, 12);
  assert.equal(head.patternSha256, "b".repeat(64));
});

test("生成时间必须由调用方传入，不在这里取当前时间", () => {
  assert.throws(() => build({ generatedAt: undefined }), TypeError);
  assert.equal(build().generatedAt, GENERATED_AT);
});

test("缺了设计规格或部件计划时直接拒绝，不产出一份空壳", () => {
  assert.throws(() => build({ designSpec: null }), TypeError);
  assert.throws(() => build({ partPlan: null }), TypeError);
  assert.throws(() => build({ project: null }), TypeError);
});

test("每份包都带免责声明——这是研究工具的产物，没经过实物验证", () => {
  assert.match(build().disclaimer, /未经过实物试钩验证/);
});

test("ZIP 条目就是从模型里拆出来的，不另行整理", () => {
  const pkg = build();
  const entries = packageEntries(pkg);
  const names = entries.map((entry) => entry.name);
  assert.deepEqual(names, [
    "project-package.json",
    "README.txt",
    "patterns/body.json",
    "patterns/head.json",
    "assembly.json",
    "bom.json"
  ]);
  // 拆出来的那一份必须和模型里那一段一模一样，否则 ZIP 和 JSON 就有两份真相。
  const bomEntry = entries.find((entry) => entry.name === "bom.json");
  assert.deepEqual(JSON.parse(bomEntry.data), pkg.bom);
  const bodyEntry = entries.find((entry) => entry.name === "patterns/body.json");
  assert.deepEqual(JSON.parse(bodyEntry.data), pkg.patterns[0].pattern);
});

test("没有装配或 BOM 时不放空文件，条目直接不出现", () => {
  const names = packageEntries(build({ assembly: null, bom: null })).map((entry) => entry.name);
  assert.ok(!names.includes("assembly.json"));
  assert.ok(!names.includes("bom.json"));
  assert.ok(names.includes("project-package.json"));
});

test("README 把缺口写在最前面，不赌读的人会读完", () => {
  const text = renderReadme(build({ assembly: null }));
  const warningAt = text.indexOf("并不完整");
  const contentsAt = text.indexOf("【内容】");
  assert.ok(warningAt > -1 && warningAt < contentsAt, "缺口必须在内容清单之前");
  assert.match(text, /装配说明/);
});

test("README 在内容完整时明说完整", () => {
  assert.match(renderReadme(build()), /内容完整/);
});

test("README 列出每一份图解与它的件数圈数", () => {
  const text = renderReadme(build());
  assert.match(text, /patterns\/body\.json/);
  assert.match(text, /20 圈/);
  assert.match(text, /置信等级 C/);
});

test("系数表变过之后包里说明「这些数是按旧系数算的」，但不拦路", () => {
  const notice = "算这份 BOM 时用的那套系数已经改过了。";
  const pkg = build({ bomCoefficientsNotice: notice });
  // 旧数字仍然自洽，所以不是 blocking；但拿到包的人有权知道重算可能不同。
  assert.equal(pkg.completeness.complete, true);
  const gap = pkg.completeness.missing.find((entry) => entry.reason === notice);
  assert.equal(gap.level, "advisory");
  assert.equal(gap.area, "bom");
});

test("没有 BOM 时不挂这条说明——没有数就谈不上按旧系数算", () => {
  const pkg = build({ bom: null, bomCoefficientsNotice: "系数改过了。" });
  assert.ok(!pkg.completeness.missing.some((entry) => /系数改过了/.test(entry.reason)));
});

// ---- E-10：项目包里的实物试钩摘要 ----

const weighingEntry = (revision, { bomRevision = 1, errorPercent = 14.8, comparable = true } = {}) => ({
  weighing: {
    id: `${String(revision).padStart(8, "0")}-0000-4000-8000-000000000000`,
    revision,
    testerName: "王老师",
    weighedAt: "2026-08-25T10:00:00.000Z",
    outcome: "completed",
    scale: { precisionGrams: 0.1, model: "某电子秤" },
    lockedInputs: { bomRevision }
  },
  comparison: {
    comparable,
    colors: [{
      paletteId: "orange",
      colorCode: "橙 402",
      estimatedGrams: 50,
      actualGrams: 57.4,
      errorPercent,
      notes: []
    }],
    stuffing: null,
    total: { estimatedGrams: 50, actualGrams: 57.4, errorPercent, partial: false }
  }
});

const SUGGESTION = {
  basedOn: { weighings: ["x"], sampleCount: 2 },
  groups: [{
    materialProfileId: "33333333-3333-4333-8333-333333333333",
    includesSeaming: true,
    sampleCount: 2,
    blendedGramsPerStitch: { value: 0.0478, unit: "gram-per-stitch", sampleCount: 2 },
    correctionFactor: null,
    missing: []
  }],
  cannotSeparate: { keys: ["mr", "sc", "inc", "dec"], reason: "一个方程解不出四个未知数。" },
  appliesTo: { gauge: { stitchesPer10cm: 20, roundsPer10cm: 22, hookSizeMm: 3 } },
  adoptedAt: null
};

test("没有称重也没有建议时，试钩那一节就是空的，不是一堆零", () => {
  assert.equal(build().trial, null);
});

test("已采信的称重进摘要，误差原样带过来不重算", () => {
  const pkg = build({ trialWeighings: [weighingEntry(2)] });
  assert.equal(pkg.trial.acceptedCount, 1);
  assert.equal(pkg.trial.comparableCount, 1);
  assert.equal(pkg.trial.meanAbsoluteErrorPercent, 14.8);
  assert.equal(pkg.trial.weighings[0].total.errorPercent, 14.8);
  assert.equal(pkg.trial.weighings[0].colors[0].colorCode, "橙 402");
});

test("**只收对照这一版 BOM 的称重**——别的版本的误差属于另一次估算", () => {
  const pkg = build({
    trialWeighings: [weighingEntry(2), weighingEntry(3, { bomRevision: 9, errorPercent: 80 })]
  });
  assert.equal(pkg.trial.acceptedCount, 1, "第 9 版那次不进这份包");
  assert.equal(pkg.trial.meanAbsoluteErrorPercent, 14.8, "80% 那次不该拉高平均");
  // 但要说出来，否则用户会以为那次称重丢了。
  const gap = pkg.completeness.missing.find((entry) => entry.area === "trial");
  assert.equal(gap.level, "advisory");
  assert.match(gap.reason, /1 次/);
});

test("多次称重取绝对值平均，一高一低不相互抵消", () => {
  const pkg = build({
    trialWeighings: [weighingEntry(2, { errorPercent: 20 }), weighingEntry(3, { errorPercent: -20 })]
  });
  assert.equal(pkg.trial.meanAbsoluteErrorPercent, 20);
});

test("不可比的称重照样列出来，但不进平均", () => {
  const pkg = build({
    trialWeighings: [weighingEntry(2), weighingEntry(3, { comparable: false, errorPercent: null })]
  });
  assert.equal(pkg.trial.acceptedCount, 2, "两次都列出来");
  assert.equal(pkg.trial.comparableCount, 1);
  assert.equal(pkg.trial.meanAbsoluteErrorPercent, 14.8);
  assert.equal(pkg.trial.weighings[1].comparable, false);
});

test("一次可比的都没有时如实说没有，不给一个 0%", () => {
  const pkg = build({
    trialWeighings: [weighingEntry(2, { comparable: false, errorPercent: null })]
  });
  assert.equal(pkg.trial.comparableCount, 0);
  assert.equal(pkg.trial.meanAbsoluteErrorPercent, null);
});

test("校准建议原样带上，包括「推不出四个针法系数」那一条", () => {
  const pkg = build({ trialWeighings: [weighingEntry(2)], calibrationSuggestion: SUGGESTION });
  assert.deepEqual(pkg.trial.suggestion.cannotSeparate.keys, ["mr", "sc", "inc", "dec"]);
  assert.equal(pkg.trial.suggestion.adoptedAt, null, "采纳是人的动作");
  assert.equal(pkg.trial.suggestion.groups[0].blendedGramsPerStitch.value, 0.0478);
});

test("称重记的是谁用什么秤称的——少了它这份数据没法复核", () => {
  const pkg = build({ trialWeighings: [weighingEntry(2)] });
  assert.equal(pkg.trial.weighings[0].testerName, "王老师");
  assert.equal(pkg.trial.weighings[0].scale.precisionGrams, 0.1);
});

test("摘要按修订号排序，同一组输入产出逐字段相同的包", () => {
  const a = build({ trialWeighings: [weighingEntry(3), weighingEntry(2)] });
  const b = build({ trialWeighings: [weighingEntry(2), weighingEntry(3)] });
  assert.deepEqual(a.trial, b.trial);
  assert.deepEqual(a.trial.weighings.map((entry) => entry.revision), [2, 3]);
});

test("ZIP 里多一份 trial-feedback.json，内容就是模型里那一段", () => {
  const pkg = build({ trialWeighings: [weighingEntry(2)], calibrationSuggestion: SUGGESTION });
  const entries = packageEntries(pkg);
  const names = entries.map((entry) => entry.name);
  assert.ok(names.includes("trial-feedback.json"));
  const file = entries.find((entry) => entry.name === "trial-feedback.json");
  assert.deepEqual(JSON.parse(file.data), pkg.trial);
});

test("没有试钩数据时不放空文件", () => {
  const names = packageEntries(build()).map((entry) => entry.name);
  assert.ok(!names.includes("trial-feedback.json"));
});

test("README 列出试钩摘要与平均绝对误差", () => {
  const text = renderReadme(build({ trialWeighings: [weighingEntry(2)] }));
  assert.match(text, /trial-feedback\.json/);
  assert.match(text, /14\.8%/);

  const withoutError = renderReadme(build({
    trialWeighings: [weighingEntry(2, { comparable: false, errorPercent: null })]
  }));
  assert.match(withoutError, /尚无可比误差/);
});

test("空的校准建议不算「有试钩数据」——0 样本的建议摆进包里会让人以为有东西可看", () => {
  const empty = {
    basedOn: { weighings: [], sampleCount: 0 },
    groups: [],
    cannotSeparate: { keys: ["mr", "sc", "inc", "dec"], reason: "…" },
    appliesTo: { gauge: null },
    adoptedAt: null
  };
  const pkg = build({ calibrationSuggestion: empty });
  assert.equal(pkg.trial, null);
  assert.ok(!packageEntries(pkg).some((entry) => entry.name === "trial-feedback.json"));
});
