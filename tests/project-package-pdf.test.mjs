// D-11：项目包 PDF 的文档模型与分页。
//
// 画布绘制在浏览器里，这里测的是它上游那一段纯函数——也就是「PDF 上会出现什么」。
// 最要紧的两条：
// 1. PDF 上的数字必须逐字来自包里的 BomRevision，一个都不重算；
// 2. 缺口必须落在**封面**上。一份 PDF 打印出来会被当成可以照着开工的东西，
//    把「还缺装配说明」藏在末页，等于赌读的人会翻到最后。

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildProjectPackagePdfDocumentModel,
  buildProjectPackagePdfPagePlan
} from "../web/pdf-export.js";

const round = (index) => ({
  round: index + 1,
  instructionZh: `第 ${index + 1} 圈：短针一圈`,
  startCount: 12,
  endCount: 12,
  tokens: [{ type: "sc", count: 12 }]
});

const pattern = (rounds) => ({
  terminology: "US",
  glossary: { sc: "single crochet" },
  warnings: [],
  rounds: Array.from({ length: rounds }, (unused, index) => round(index)),
  finish: "留长线尾用于缝合。"
});

const PACKAGE = {
  schemaVersion: "1.0.0",
  generatedAt: "2026-08-24T10:00:00.000Z",
  disclaimer: "本项目包由 CrochetGen 研究工具生成，尚未经过实物试钩验证。",
  project: { id: "11111111-1111-4111-8111-111111111111", name: "坐姿小狐狸", status: "draft" },
  design: { revision: 2, name: "坐姿小狐狸", palette: [], accessories: [] },
  partPlan: {
    revision: 6,
    parts: [
      { id: "body", name: "身体", quantity: 1, construction: "crochet", paletteId: "orange", parentPartId: null },
      { id: "head", name: "头", quantity: 2, construction: "crochet", paletteId: "orange", parentPartId: "body" }
    ]
  },
  palette: {
    revision: 3,
    entries: [{ designPaletteId: "orange", designHex: "#c96832", materialProfileId: "x", colorCode: "橙 402" }]
  },
  patterns: [
    {
      partId: "body",
      name: "身体",
      quantity: 1,
      jobId: "44444444-4444-4444-8444-444444444444",
      patternSha256: "a".repeat(64),
      roundCount: 20,
      parameters: { targetLongestMm: 80, stitchesPer10cm: 20, roundsPer10cm: 24, hookSizeMm: 3, yarnName: "牛奶棉" },
      pattern: pattern(20)
    },
    {
      partId: "head",
      name: "头",
      quantity: 2,
      jobId: "55555555-5555-4555-8555-555555555555",
      patternSha256: "b".repeat(64),
      roundCount: 12,
      parameters: { targetLongestMm: 60, stitchesPer10cm: 20, roundsPer10cm: 24, hookSizeMm: 3, yarnName: "牛奶棉" },
      pattern: pattern(12)
    }
  ],
  assembly: {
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
    finishingNotes: "缝合后整形。",
    stale: false
  },
  bom: {
    revision: 1,
    bomFormulaVersion: "1.0.0",
    confidence: "C",
    status: "uncalibrated",
    lockedInputs: {},
    items: [{
      kind: "yarn",
      paletteId: "orange",
      colorCode: "橙 402",
      partIds: ["body", "head"],
      totalMetres: 61.08,
      estimatedGrams: 30.54,
      purchaseUnits: 1,
      confidence: "C",
      missing: []
    }],
    missingSummary: [],
    stale: false
  },
  completeness: { complete: true, missing: [] }
};

const withPackage = (overrides = {}) => ({ ...PACKAGE, ...overrides });

test("PDF 模型上的用量逐字来自包里的 BOM，一个都不重算", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  const item = model.bom.items[0];
  assert.equal(item.amount, "30.54 g");
  assert.equal(item.units, "1 团");
  assert.equal(item.name, "橙 402");
  assert.equal(model.bom.revision, 1);
  assert.equal(model.bom.formulaVersion, "1.0.0");
});

test("BOM 数值为空时印「—」，绝不补一个看起来合理的数字", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({
    bom: {
      ...PACKAGE.bom,
      confidence: "D",
      items: [{
        kind: "yarn",
        paletteId: "orange",
        colorCode: "橙 402",
        partIds: ["body"],
        totalMetres: null,
        estimatedGrams: null,
        purchaseUnits: null,
        confidence: "D",
        missing: ["短针耗线系数（sc）尚无来源"]
      }],
      missingSummary: [{ reason: "短针耗线系数（sc）尚无来源", affectedItems: 1, kinds: ["yarn"] }]
    },
    completeness: {
      complete: false,
      missing: [{ area: "bom", level: "blocking", reason: "BOM 的置信等级是 D（规格不完整）。" }]
    }
  }));
  const item = model.bom.items[0];
  assert.equal(item.amount, "—");
  assert.equal(item.units, "—");
  assert.deepEqual(item.missing, ["短针耗线系数（sc）尚无来源"]);
  assert.equal(model.bom.confidence, "D · 规格不完整");
});

test("缺口进的是封面那一组字段，不是塞在末尾", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({
    assembly: null,
    completeness: {
      complete: false,
      missing: [{ area: "assembly", level: "blocking", reason: "还没有装配说明。" }]
    }
  }));
  assert.equal(model.complete, false);
  assert.equal(model.blocking.length, 1);
  assert.match(model.blocking[0].reason, /装配说明/);

  // 封面是第一页，缺口就在封面模型上，绘制时不需要再去别处找。
  const plan = buildProjectPackagePdfPagePlan(model);
  assert.equal(plan[0].kind, "cover");
});

test("内容完整时 blocking 为空", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  assert.equal(model.complete, true);
  assert.deepEqual(model.blocking, []);
});

test("项目级说明进 advisories，不和致命缺口混在一起", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({
    completeness: {
      complete: true,
      missing: [{ area: "bom", level: "advisory", reason: "设计规格只记录数量，不记录长度。" }]
    }
  }));
  assert.deepEqual(model.blocking, []);
  assert.equal(model.advisories.length, 1);
});

test("每个部件带上件数、gauge 与目标尺寸——缺了它照着钩不出正确大小", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  const head = model.parts.find((part) => part.id === "head");
  assert.equal(head.quantity, 2);
  assert.equal(head.targetLongestMm, 60);
  assert.equal(head.stitchesPer10cm, 20);
  assert.equal(head.hook, "3 mm");
  assert.equal(head.rounds.length, 12);
});

test("没有生成参数时如实印「未记录」，不猜一个 gauge", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({
    patterns: PACKAGE.patterns.map((entry) => ({ ...entry, parameters: {} }))
  }));
  assert.equal(model.parts[0].stitchesPer10cm, "未记录");
  assert.equal(model.parts[0].hook, "未填写（当前研究版）");
});

test("图解来源版本用内容哈希标识，不用 jobId", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  assert.equal(model.parts[0].resultVersion, "a".repeat(64));
});

test("分页：封面、部件总览、逐圈、装配、BOM，顺序固定", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  const kinds = buildProjectPackagePdfPagePlan(model).map((page) => page.kind);
  assert.equal(kinds[0], "cover");
  assert.equal(kinds[1], "parts-overview");
  assert.ok(kinds.includes("part-rounds"));
  assert.ok(kinds.lastIndexOf("assembly") < kinds.lastIndexOf("bom"), "BOM 排在装配之后");
});

test("没有装配或 BOM 时对应的页不出现，不放空白页", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({
    assembly: null,
    bom: null,
    completeness: { complete: false, missing: [] }
  }));
  const kinds = buildProjectPackagePdfPagePlan(model).map((page) => page.kind);
  assert.ok(!kinds.includes("assembly"));
  assert.ok(!kinds.includes("bom"));
  assert.ok(kinds.includes("part-rounds"));
});

test("逐圈每页至多 9 圈，首尾页有标记", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  const roundPages = buildProjectPackagePdfPagePlan(model)
    .filter((page) => page.kind === "part-rounds" && page.part.id === "body");
  assert.equal(roundPages.length, 3, "20 圈分三页");
  assert.equal(roundPages[0].rounds.length, 9);
  assert.equal(roundPages[0].first, true);
  assert.equal(roundPages[2].last, true);
});

test("文件名与 ZIP 那份同一套命名，只是扩展名不同", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  assert.equal(model.fileName, "crochetgen-11111111-d2-p6.pdf");
});

test("一份图解都没有时直接拒绝，不产出一本空册子", () => {
  assert.throws(
    () => buildProjectPackagePdfDocumentModel(withPackage({ patterns: [] })),
    /图解/
  );
  assert.throws(() => buildProjectPackagePdfDocumentModel(null), /不完整/);
});

test("装配步骤带上部件名与件数，照着做的人不用回去查 id", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  const step = model.assembly.steps[0];
  assert.equal(step.partName, "头 ×2");
  assert.equal(step.targetPartName, "身体 ×1");
  assert.equal(step.targetRound, 18);
  assert.equal(model.metadata.basePartName, "身体 ×1");
});

// ---- E-10：PDF 里的实物试钩摘要 ----

const TRIAL = {
  bomRevision: 1,
  acceptedCount: 2,
  comparableCount: 2,
  meanAbsoluteErrorPercent: 14.8,
  weighings: [
    {
      id: "aaaaaaaa-0000-4000-8000-000000000000",
      revision: 2,
      testerName: "王老师",
      weighedAt: "2026-08-25T10:00:00.000Z",
      outcome: "completed",
      scale: { precisionGrams: 0.1, model: "某电子秤" },
      colors: [{ paletteId: "orange", colorCode: "橙 402", estimatedGrams: 50, actualGrams: 57.4, errorPercent: 14.8, notes: [] }],
      stuffing: null,
      total: { estimatedGrams: 50, actualGrams: 57.4, errorPercent: 14.8, partial: false },
      comparable: true
    },
    {
      id: "bbbbbbbb-0000-4000-8000-000000000000",
      revision: 4,
      testerName: "李老师",
      weighedAt: "2026-08-25T11:00:00.000Z",
      outcome: "blocked",
      scale: { precisionGrams: 1, model: "厨房秤" },
      colors: [{ paletteId: "orange", colorCode: "橙 402", estimatedGrams: null, actualGrams: 40, errorPercent: null, notes: [] }],
      stuffing: null,
      total: { estimatedGrams: null, actualGrams: 40, errorPercent: null, partial: true },
      comparable: false
    }
  ],
  suggestion: {
    basedOn: { weighings: [], sampleCount: 2 },
    groups: [{
      materialProfileId: "x",
      includesSeaming: true,
      sampleCount: 2,
      blendedGramsPerStitch: { value: 0.0478, unit: "gram-per-stitch", sampleCount: 2 },
      correctionFactor: null,
      missing: ["这一组没有一个样本有估算值（BOM 是 D 级），算不出修正系数。"]
    }],
    cannotSeparate: { keys: ["mr", "sc", "inc", "dec"], reason: "一个方程解不出四个未知数。" },
    appliesTo: { gauge: {} },
    adoptedAt: null
  }
};

test("PDF 上的误差逐字来自包里那一份，不重算", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({ trial: TRIAL }));
  assert.equal(model.trial.meanAbsoluteErrorPercent, 14.8);
  assert.equal(model.trial.weighings[0].rows[0].estimated, "50 g");
  assert.equal(model.trial.weighings[0].rows[0].actual, "57.4 g");
});

test("PDF 可能被打印成黑白——方向必须在文字里", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({ trial: TRIAL }));
  assert.equal(model.trial.weighings[0].rows[0].error, "+14.80% 实际偏高");
  assert.equal(model.trial.weighings[0].total.error, "+14.80% 实际偏高");
  // 估算为空时说「无法比较」，不印一个 0%。
  assert.equal(model.trial.weighings[1].rows[0].error, "无法比较");
  assert.equal(model.trial.weighings[1].rows[0].estimated, "尚无估算");
});

test("称重记下是谁用什么精度的秤称的", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({ trial: TRIAL }));
  assert.equal(model.trial.weighings[0].testerName, "王老师");
  assert.equal(model.trial.weighings[0].scale, "精度 0.1 g");
  assert.equal(model.trial.weighings[1].outcomeLabel, "中途停下");
});

test("「推不出四个针法系数」印在同一页上", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({ trial: TRIAL }));
  assert.match(model.trial.suggestion.cannotSeparate, /mr、sc、inc、dec/);
  assert.match(model.trial.suggestion.cannotSeparate, /解不出四个未知数/);
  assert.equal(model.trial.suggestion.groups[0].blended, "0.0478 克/针");
});

test("试钩页排在最后——它是对前面那些数的回访", () => {
  const model = buildProjectPackagePdfDocumentModel(withPackage({ trial: TRIAL }));
  const kinds = buildProjectPackagePdfPagePlan(model).map((page) => page.kind);
  assert.ok(kinds.includes("trial"));
  assert.ok(kinds.lastIndexOf("bom") < kinds.lastIndexOf("trial"), "先有估算才谈得上误差");
  assert.equal(kinds[kinds.length - 1], "trial");
});

test("没有试钩数据时不出这一页，不放空白页", () => {
  const model = buildProjectPackagePdfDocumentModel(PACKAGE);
  assert.equal(model.trial, null);
  assert.ok(!buildProjectPackagePdfPagePlan(model).some((page) => page.kind === "trial"));
});

test("称重多时分页，最后一页才印建议", () => {
  const many = {
    ...TRIAL,
    weighings: [TRIAL.weighings[0], TRIAL.weighings[1], { ...TRIAL.weighings[0], revision: 6 }]
  };
  const model = buildProjectPackagePdfDocumentModel(withPackage({ trial: many }));
  const pages = buildProjectPackagePdfPagePlan(model).filter((page) => page.kind === "trial");
  assert.equal(pages.length, 2, "每页至多两次称重");
  assert.equal(pages[0].first, true);
  assert.equal(pages[0].last, false);
  assert.equal(pages[1].last, true);
});
