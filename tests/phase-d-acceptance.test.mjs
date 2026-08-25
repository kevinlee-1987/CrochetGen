// D-12：Phase D 退出门槛的可执行版本。
// 逐条对应 docs/phase-d-development-plan.md 第 9 节，凡是能自动判定的都在这里判定。
// Lighthouse accessibility 和浏览器控制台两条需要真实浏览器，记在 docs/phase-d-acceptance.md 里。
//
// 8.1 的 15 个端到端用例大多已经在各自的测试里逐条覆盖（见验收报告的对照表）；
// 这里只补三类：没有别处覆盖的、跨模块才验得了的、以及**门槛本身**——
// 「没有一个数字是猜出来的」这条如果只写在文档里，早晚会有人在代码里塞一个默认值。

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { assembleBom } from "../src/bom-assembly.mjs";
import { assessAvailability, loadCoefficientTable } from "../src/bom-coefficients.mjs";
import { bomInvalidation } from "../src/invalidation.mjs";
import { buildProjectPackage } from "../src/project-package.mjs";
import { computeYarnItems } from "../src/yarn-usage.mjs";
import { validateCoefficientTable } from "../src/bom.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 实测样片要说清是拿哪一团线量的：PRD 13.5 的 B 要求同材料。
const PROFILE_ID = "33333333-3333-4333-8333-333333333333";
const SOURCE = {
  kind: "measured-swatch",
  reference: "2026-09 标准样片第 3 批",
  sampleCount: 5,
  materialProfileId: PROFILE_ID
};

/** 一份系数齐全的表，用来验「补上来源之后会怎样」。 */
function calibratedTable(base, { omit = [] } = {}) {
  const values = {
    mr: { value: 0.42, unit: "metre-per-stitch" },
    sc: { value: 0.018, unit: "metre-per-stitch" },
    inc: { value: 0.026, unit: "metre-per-stitch" },
    dec: { value: 0.021, unit: "metre-per-stitch" },
    seamAllowanceMetres: { value: 0.3, unit: "metre" },
    wasteRate: { value: 0.05, unit: "ratio" },
    stuffingDensityGramsPerCm3: { value: 0.03, unit: "gram-per-cubic-centimetre" }
  };
  return {
    ...base,
    coefficients: Object.fromEntries(Object.entries(values).map(([key, entry]) => [
      key,
      // 单位始终要写明，哪怕数值和来源都还是空的——它是数值的解读方式，
      // 不是数值本身。仓库里那份占位表就是这样。
      omit.includes(key)
        ? { value: null, unit: entry.unit, source: null }
        : { ...entry, source: SOURCE }
    ])),
    referenceConditions: {
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      hookSizeMm: 3,
      source: SOURCE
    },
    stuffingReference: { stuffingLevel: "standard", source: SOURCE }
  };
}

test("门槛：package.json 仍然是零 runtime 依赖", async () => {
  const manifest = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.deepEqual(manifest.devDependencies ?? {}, {});
  assert.deepEqual(manifest.peerDependencies ?? {}, {});
  // PDF 与 ZIP 都是自研的，这条门槛是它们存在的理由。
  assert.equal(manifest.scripts["smoke:bom"], "node scripts/smoke-bom-workflow.mjs");
});

test("门槛：Phase D 的五个烟测都还在，且每个烟测脚本都真的存在", async () => {
  const manifest = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  const smokes = Object.entries(manifest.scripts).filter(([name]) => name.startsWith("smoke:"));
  // 按名字点验而不是数个数：后续阶段加烟测是进展，不是 Phase D 的退化。
  for (const name of ["smoke:web", "smoke:creative", "smoke:concept", "smoke:model", "smoke:bom"]) {
    assert.ok(manifest.scripts[name], `${name} 不见了`);
  }
  const scripts = await readdir(path.join(projectRoot, "scripts"));
  for (const [, command] of smokes) {
    const file = path.basename(command.replace("node scripts/", ""));
    assert.ok(scripts.includes(file), `${file} 不存在`);
  }
});

test("门槛：仓库里那份系数表所有来源都为空——补数据是一次数据变更，不是代码变更", async () => {
  const table = await loadCoefficientTable();
  assert.equal(validateCoefficientTable(table).ok, true, "占位表本身必须是合法的");
  for (const [key, entry] of Object.entries(table.coefficients)) {
    assert.equal(entry.source, null, `${key} 不该带来源`);
    assert.equal(entry.value, null, `${key} 不该带数值`);
  }
  assert.equal(table.referenceConditions, null);
  assert.equal(table.stuffingReference, null);
  // 为什么全是空，必须写在数据文件里；否则读到原始 JSON 的人会当成遗漏。
  assert.ok(typeof table.$comment === "string" && table.$comment.length > 0);
});

test("门槛：引擎代码里没有字面量系数——有一个就等于有一个猜出来的数", async () => {
  // ADR-005 的头号风险：为了让流程跑通，在代码里塞一个「差不多的」默认值。
  const engines = ["yarn-usage.mjs", "stuffing-usage.mjs", "bom-assembly.mjs", "bom-service.mjs"];
  for (const name of engines) {
    const source = await readFile(path.join(projectRoot, "src", name), "utf8");
    const code = source
      // 注释里出现数字是在解释，不是在取值。
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""))
      .join("\n");
    for (const key of ["mr", "sc", "inc", "dec", "wasteRate", "seamAllowanceMetres"]) {
      assert.ok(
        !new RegExp(`${key}\\s*[:=]\\s*0?\\.\\d`).test(code),
        `${name} 里出现了 ${key} 的字面量系数`
      );
    }
  }
});

test("8.1-1/2：占位表下给得出结构与缺失项，给不出克数与团数", async () => {
  const table = await loadCoefficientTable();
  const availability = assessAvailability(table, "yarn", { materialProfileIds: [PROFILE_ID] });
  assert.equal(availability.usable, false);
  assert.equal(availability.confidence, "D");
  // 必须点名具体是哪一项，「数据不足」等于让用户自己猜。
  assert.ok(availability.missing.some((reason) => reason.includes("sc")));
  assert.ok(availability.missing.some((reason) => reason.includes("wasteRate")));

  // 辅料不经过任何系数，占位表下照样数得出来——降级粒度是条目不是整份。
  assert.equal(assessAvailability(table, "notion").usable, true);
});

test("8.1-3：补上线材那几项来源后只有线材升级，填充棉仍为 D", async () => {
  const base = await loadCoefficientTable();
  const table = calibratedTable(base, { omit: ["stuffingDensityGramsPerCm3"] });
  assert.equal(validateCoefficientTable(table).ok, true, JSON.stringify(validateCoefficientTable(table).errors));

  const yarn = assessAvailability(table, "yarn", { materialProfileIds: [PROFILE_ID] });
  assert.equal(yarn.usable, true);
  assert.equal(yarn.confidence, "B", "实测样片来源可以到 B");

  const stuffing = assessAvailability(table, "stuffing", { materialProfileIds: [PROFILE_ID] });
  assert.equal(stuffing.usable, false, "没补的那一项不该跟着升级");
  assert.equal(stuffing.confidence, "D");
});

test("8.1-9/确定性：相同输入与公式版本产出逐字节相同的 BOM", async () => {
  const table = calibratedTable(await loadCoefficientTable());
  const palette = {
    revision: 3,
    entries: [{
      designPaletteId: "orange",
      designHex: "#c96832",
      materialProfileId: "33333333-3333-4333-8333-333333333333",
      colorCode: "橙 402",
      mappedBy: "user",
      mappedAt: "2026-08-24T09:00:00.000Z"
    }]
  };
  const profilesById = new Map([[
    PROFILE_ID,
    { id: PROFILE_ID, revision: 2, materialSpec: { skeinGrams: 100, skeinMetres: 200 } }
  ]]);
  const usage = { counts: { mr: 1, sc: 240, inc: 24, dec: 12 } };
  const projectGauge = { stitchesPer10cm: 20, roundsPer10cm: 22, hookSizeMm: 3 };

  const compute = (order) => computeYarnItems({
    contributions: order.map((partId) => ({ partId, paletteId: "orange", usage })),
    table,
    palette,
    profilesById,
    projectGauge
  });

  // 汇总顺序不能影响结果：浮点误差让末位飘一下，「相同输入产出相同 BOM」就不成立了。
  const first = compute(["body", "head"]);
  const second = compute(["head", "body"]);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.ok(first[0].estimatedGrams > 0, "补齐来源后确实算得出克数");
  assert.equal(first[0].purchaseUnits, Math.ceil(first[0].estimatedGrams / 100));
});

test("8.1-11：系数表升版后既有 BOM 标为按旧公式计算，且不被自动重写", () => {
  const bom = {
    bomFormulaVersion: "1.0.0",
    lockedInputs: {
      partPlanRevision: 6,
      paletteRevision: 3, coefficientsSha256: "c".repeat(64),
      materialProfiles: [],
      patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }]
    }
  };
  const current = { ...bom.lockedInputs, bomFormulaVersion: "1.1.0" };
  const result = bomInvalidation(bom, current);

  assert.equal(result.recomputedFormula, true);
  assert.equal(result.stale, false, "升版不是失效——旧 BOM 是当时那份公式下的事实");
  assert.match(result.formulaNotice, /1\.0\.0/);
  assert.match(result.formulaNotice, /1\.1\.0/);
  assert.equal(bom.bomFormulaVersion, "1.0.0", "原对象一个字段都不许改");
});

test("8.1-13：任一部件缺图解时整套包不得标为可开始试钩", () => {
  const pkg = buildProjectPackage({
    project: { id: "11111111-1111-4111-8111-111111111111", name: "小狐狸", status: "draft" },
    designSpec: { revision: 2, name: "小狐狸", targetDimensionsMm: {}, palette: [], accessories: [] },
    partPlan: {
      revision: 6,
      parts: [
        { id: "body", name: "身体", quantity: 1, construction: "crochet" },
        { id: "head", name: "头", quantity: 1, construction: "crochet" }
      ]
    },
    patterns: [{ partId: "body", jobId: "x", patternSha256: "a".repeat(64), pattern: { rounds: [{}] } }],
    generatedAt: "2026-08-24T10:00:00.000Z"
  });
  assert.equal(pkg.completeness.complete, false);
  const gap = pkg.completeness.missing.find((entry) => entry.area === "patterns");
  assert.equal(gap.level, "blocking");
  assert.match(gap.reason, /head/);
});

test("8.1-14：未规划装配时能导出草稿，但缺失内容被醒目标记", () => {
  const pkg = buildProjectPackage({
    project: { id: "11111111-1111-4111-8111-111111111111", name: "小狐狸", status: "draft" },
    designSpec: { revision: 2, name: "小狐狸", targetDimensionsMm: {}, palette: [], accessories: [] },
    partPlan: {
      revision: 6,
      parts: [
        { id: "body", name: "身体", quantity: 1, construction: "crochet" },
        { id: "head", name: "头", quantity: 1, construction: "crochet" }
      ]
    },
    patterns: [
      { partId: "body", jobId: "x", patternSha256: "a".repeat(64), pattern: { rounds: [{}] } },
      { partId: "head", jobId: "y", patternSha256: "b".repeat(64), pattern: { rounds: [{}] } }
    ],
    assembly: null,
    generatedAt: "2026-08-24T10:00:00.000Z"
  });
  // 草稿本身还是产出来了——不能因为不完整就什么都拿不到。
  assert.ok(pkg.patterns.length === 2);
  const gap = pkg.completeness.missing.find((entry) => entry.area === "assembly");
  assert.equal(gap.level, "blocking");
  assert.equal(pkg.completeness.complete, false);
});

test("门槛：免责声明不能代替空值——D 级条目一律不许带数值", () => {
  // ADR-005 的第二条风险：出现一个「仅供参考」的购买团数。
  assert.throws(
    () => assembleBom({
      id: "22222222-2222-4222-8222-222222222222",
      projectId: "33333333-3333-4333-8333-333333333333",
      revision: 1,
      bomFormulaVersion: "1.0.0",
      lockedInputs: {
        partPlanRevision: 6,
        paletteRevision: 3, coefficientsSha256: "c".repeat(64),
        materialProfiles: [],
        patterns: [{ partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }]
      },
      yarnItems: [{
        kind: "yarn",
        paletteId: "orange",
        materialProfileId: "33333333-3333-4333-8333-333333333333",
        colorCode: "橙 402",
        partIds: ["body"],
        baseMetres: null,
        seamAllowanceMetres: null,
        wasteMetres: null,
        totalMetres: null,
        estimatedGrams: 86.4,
        purchaseUnits: 1,
        confidence: "D",
        missing: ["短针耗线系数（sc）尚无来源"]
      }],
      notes: [],
      createdAt: "2026-08-24T10:00:00.000Z"
    }),
    /自相矛盾|缺失/
  );
});

test("门槛：Phase D 的代码里没有任何凭证或外部服务地址", async () => {
  const files = [
    "bom.mjs", "bom-assembly.mjs", "bom-coefficients.mjs", "bom-service.mjs",
    "assembly.mjs", "assembly-service.mjs", "project-package.mjs",
    "project-package-service.mjs", "zip-store.mjs", "yarn-usage.mjs",
    "stuffing-usage.mjs", "stitch-usage.mjs", "project-palette.mjs", "project-palette-service.mjs"
  ];
  for (const name of files) {
    const source = await readFile(path.join(projectRoot, "src", name), "utf8");
    assert.ok(!/https?:\/\/(?!localhost|127\.0\.0\.1)/.test(source), `${name} 里出现了外部地址`);
    assert.ok(!/api[-_]?key|secret|token\s*[:=]\s*["']/i.test(source), `${name} 里出现了疑似凭证`);
  }
});

test("门槛：Phase 0 至 C 的入口在 Phase D 之后依然可用", async () => {
  const source = await readFile(path.join(projectRoot, "src", "web-server.mjs"), "utf8");
  // 新增功能不能遮挡已经跑通的流程（CLAUDE.md 的长期约束）。
  for (const route of [
    "/api/jobs",
    "/api/trial-profiles",
    "/api/projects",
    "/api/creative-projects"
  ]) {
    assert.ok(source.includes(route), `${route} 不见了`);
  }
  // Phase 0 的多部件装配走的仍是它自己那条路，没有被创意项目的装配路由抢走。
  assert.match(source, /\/api\\\/projects\\\/\(\[0-9a-f-\]\{36\}\)\\\/assembly/);
});
