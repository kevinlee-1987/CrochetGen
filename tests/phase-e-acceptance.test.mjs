// E-12：Phase E 退出门槛的可执行版本。
// 逐条对应 docs/phase-e-development-plan.md 第 9 节的**代码侧**。
// 数据侧那三条（10 套实物记录、完成率、平均绝对误差）需要真实的线和秤，
// 记在 docs/phase-e-acceptance.md 里，**不在这里按通过记录**。

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createBomService } from "../src/bom-service.mjs";
import { createCreativeProjectStore } from "../src/creative-project-store.mjs";
import { loadCoefficientTable } from "../src/bom-coefficients.mjs";
import { deriveVerifiedConfidence } from "../src/verified-confidence.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PROFILE_ID = "33333333-3333-4333-8333-333333333333";
const BODY_JOB = "44444444-4444-4444-8444-444444444444";
const BODY_SHA = "a".repeat(64);
const SOURCE = {
  kind: "measured-swatch",
  reference: "2026-09 标准样片第 3 批",
  sampleCount: 5,
  // 拿哪一团线量的：不写清楚就只能算 C，B 需要同材料（PRD 13.5）。
  materialProfileId: PROFILE_ID
};

// ---- 门槛 ----

test("门槛：package.json 仍然是零 runtime 依赖", async () => {
  const manifest = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.deepEqual(manifest.devDependencies ?? {}, {});
  assert.deepEqual(manifest.peerDependencies ?? {}, {});
});

test("门槛：Phase E 那六个烟测一个都没少，且每个烟测的脚本文件真的存在", async () => {
  // 原来这里断言的是「烟测正好有六个」。数量写死会在**加**烟测时变红，
  // 而加烟测是好事——它把一次合理增长报成了门槛不达标。
  // 门槛真正要守的是「Phase E 验收时那六条通路一条都没被删掉」，
  // 所以改成按名字点名，新增的不受影响、少了一个仍然立刻变红。
  const manifest = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  const smokes = Object.entries(manifest.scripts).filter(([name]) => name.startsWith("smoke:"));
  for (const name of ["web", "creative", "concept", "model", "bom", "calibration"]) {
    assert.ok(
      Object.hasOwn(manifest.scripts, `smoke:${name}`),
      `Phase E 验收依赖的 smoke:${name} 不见了`
    );
  }
  assert.equal(manifest.scripts["smoke:calibration"], "node scripts/smoke-calibration-workflow.mjs");
  const scripts = await readdir(path.join(projectRoot, "scripts"));
  for (const [, command] of smokes) {
    assert.ok(scripts.includes(path.basename(command.replace("node scripts/", ""))));
  }
});

test("门槛：引擎里没有任何阈值字面量——容许误差与样本量都从数据读", async () => {
  const engines = [
    "trial-weighing.mjs", "trial-weighing-service.mjs",
    "weighing-comparison.mjs", "calibration-suggestion.mjs", "verified-confidence.mjs"
  ];
  for (const name of engines) {
    const source = await readFile(path.join(projectRoot, "src", name), "utf8");
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""))
      .join("\n");
    for (const key of ["tolerance", "threshold", "maxError", "errorPercent", "maxMeanAbsoluteErrorPercent"]) {
      assert.ok(
        !new RegExp(`${key}\\s*[:=]\\s*\\d`, "i").test(code),
        `${name} 里出现了 ${key} 的字面量阈值`
      );
    }
  }
});

test("门槛：**校准建议不被任何引擎读取**——ADR-005 的头号风险", async () => {
  const engines = [
    "bom.mjs", "bom-coefficients.mjs", "bom-assembly.mjs", "bom-service.mjs",
    "yarn-usage.mjs", "stuffing-usage.mjs", "stitch-usage.mjs", "verified-confidence.mjs"
  ];
  for (const name of engines) {
    const source = await readFile(path.join(projectRoot, "src", name), "utf8");
    assert.ok(!source.includes("calibration-suggestion"), `${name} 引用了校准建议`);
  }
});

test("门槛：仓库里那份系数表既没有系数来源，也没有容许误差", async () => {
  const table = await loadCoefficientTable();
  for (const [key, entry] of Object.entries(table.coefficients)) {
    assert.equal(entry.source, null, `${key} 不该带来源`);
  }
  // 没有容许误差就判不了置信 A，而不是退而求其次挑一个 25%。
  assert.equal(table.verificationTolerance, undefined);
});

test("门槛：称重记录与建议不写入任何凭证或外部地址", async () => {
  const files = [
    "trial-weighing.mjs", "trial-weighing-service.mjs", "weighing-comparison.mjs",
    "calibration-suggestion.mjs", "verified-confidence.mjs"
  ];
  for (const name of files) {
    const source = await readFile(path.join(projectRoot, "src", name), "utf8");
    assert.ok(!/https?:\/\/(?!localhost|127\.0\.0\.1)/.test(source), `${name} 里出现了外部地址`);
    assert.ok(!/api[-_]?key|secret|token\s*[:=]\s*["']/i.test(source), `${name} 里出现了疑似凭证`);
  }
});

// ---- 8.1-7 与 8.1-8：走到 B，再走到 A ----

function calibratedTable(base, { withTolerance = false } = {}) {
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
    coefficients: Object.fromEntries(
      Object.entries(values).map(([key, entry]) => [key, { ...entry, source: SOURCE }])
    ),
    referenceConditions: {
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      hookSizeMm: 3,
      materialProfileId: PROFILE_ID,
      source: SOURCE
    },
    stuffingReference: { stuffingLevel: "standard", source: SOURCE },
    ...(withTolerance
      ? { verificationTolerance: { maxMeanAbsoluteErrorPercent: 25, source: SOURCE } }
      : {})
  };
}

const PLAN = {
  revision: 6,
  designRevision: 2,
  parts: [{ id: "body", name: "身体", quantity: 1, construction: "crochet", paletteId: "orange" }]
};

const PALETTE = {
  revision: 4,
  entries: [{
    designPaletteId: "orange",
    designHex: "#c96832",
    materialProfileId: PROFILE_ID,
    colorCode: "橙 402",
    mappedBy: "user",
    mappedAt: "2026-08-25T09:00:00.000Z"
  }]
};

const PATTERN = {
  status: "ready-for-physical-trial",
  rounds: Array.from({ length: 10 }, () => ({ tokens: [{ type: "sc", count: 12 }] }))
};

async function withBomService(overrides, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-phase-e-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "验收",
    status: "draft",
    activeWorkspace: "creative",
    activeConversationId: null,
    activeDesignRevision: 2,
    confirmedDesignRevision: 2,
    downstreamState: {
      concept: "not-started",
      partPlan: "not-started",
      models: "not-started",
      patterns: "not-started",
      assembly: "not-started",
      bom: "not-started"
    },
    createdAt: "2026-08-25T09:00:00.000Z",
    updatedAt: "2026-08-25T09:00:00.000Z"
  });

  let counter = 0;
  const service = createBomService({
    store,
    partPlanService: { getLatestConfirmed: async () => PLAN },
    partTaskService: {
      listTasks: async () => ({
        items: [{
          id: "task-body",
          partId: "body",
          status: "succeeded",
          patternJobId: BODY_JOB,
          invalidation: { stale: false, reasons: [], messages: [] }
        }]
      })
    },
    paletteService: { getPalette: async () => PALETTE },
    readDesignRevision: async () => ({ revision: 2, accessories: [] }),
    readMaterialProfile: async () => ({
      id: PROFILE_ID,
      revision: 2,
      stuffingLevel: "standard",
      materialSpec: { skeinGrams: 100, skeinMetres: 200 }
    }),
    readPatternJob: async () => ({
      pattern: PATTERN,
      patternSha256: BODY_SHA,
      parameters: { stitchesPer10cm: 20, roundsPer10cm: 22, hookSizeMm: 3, targetLongestMm: 50 }
    }),
    readPartStl: async () => null,
    loadTable: async () => overrides.table,
    listVerifications: overrides.listVerifications ?? (async () => []),
    newId: () => {
      counter += 1;
      return `${String(counter).padStart(8, "0")}-0000-4000-8000-000000000000`;
    },
    now: () => "2026-08-25T10:00:00.000Z"
  });

  try {
    await run({ service, store });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("8.1-7：把建议抄进系数表并写上来源之后，BOM 才升到 B", async () => {
  const base = await loadCoefficientTable();

  await withBomService({ table: base }, async ({ service }) => {
    const before = await service.computeBom(PROJECT_ID);
    assert.equal(before.bom.confidence, "D", "占位表下必须是 D");
  });

  await withBomService({ table: calibratedTable(base) }, async ({ service }) => {
    const after = await service.computeBom(PROJECT_ID);
    assert.equal(after.bom.confidence, "B", "实测样片来源 + 条件对得上 → B");
    assert.ok(after.bom.items.some((item) => item.kind === "yarn" && item.estimatedGrams > 0));
  });
});

test("8.1-8：当前版本有已采信称重且误差达标后升到 A", async () => {
  const base = await loadCoefficientTable();
  const table = calibratedTable(base, { withTolerance: true });

  await withBomService({ table }, async ({ service }) => {
    const computed = await service.computeBom(PROJECT_ID);
    assert.equal(computed.bom.confidence, "B");

    // 还没有称重时停在 B，并说清楚差什么。
    const withoutWeighing = await service.getLatest(PROJECT_ID);
    assert.equal(withoutWeighing.verified.level, "B");
    assert.match(withoutWeighing.verified.reasons[0], /还没有已采信的称重/);
  });

  const estimatedGrams = await (async () => {
    let grams = null;
    await withBomService({ table }, async ({ service }) => {
      const computed = await service.computeBom(PROJECT_ID);
      grams = computed.bom.items.find((item) => item.kind === "yarn").estimatedGrams;
    });
    return grams;
  })();

  const weighing = (revision, actualGrams) => ({
    id: `${String(revision).padStart(8, "0")}-1111-4111-8111-111111111111`,
    status: "accepted",
    lockedInputs: {
      bomRevision: 1,
      partPlanRevision: 6,
      paletteRevision: 4,
      patterns: [{ partId: "body", jobId: BODY_JOB, patternSha256: BODY_SHA }],
      materialProfiles: [{ id: PROFILE_ID, revision: 2 }]
    },
    colors: [{
      paletteId: "orange",
      materialProfileId: PROFILE_ID,
      startGrams: 100,
      remainingGrams: 100 - actualGrams,
      consumedGrams: actualGrams,
      consumedMetres: null,
      includesSeaming: true,
      reworkGrams: 0
    }],
    stuffing: null
  });

  // 实际比估算高 10%，在容许的 25% 之内。
  const close = Math.round(estimatedGrams * 1.1 * 100) / 100;
  await withBomService({
    table,
    listVerifications: async () => [{
      weighing: weighing(1, close),
      comparison: { comparable: true, total: { estimatedGrams, actualGrams: close, errorPercent: 10, partial: false } }
    }]
  }, async ({ service }) => {
    await service.computeBom(PROJECT_ID);
    const verified = (await service.getLatest(PROJECT_ID)).verified;
    assert.equal(verified.level, "A");
    assert.equal(verified.status, "physically-verified");
    assert.equal(verified.evidence.meanAbsoluteErrorPercent, 10);
    assert.equal(verified.evidence.tolerancePercent, 25);
    assert.deepEqual(verified.caveats, [], "系数表记了材料档案，B 的界限提醒不该出现");
  });

  // 误差超出容许时停在 B。
  await withBomService({
    table,
    listVerifications: async () => [{
      weighing: weighing(1, estimatedGrams * 1.5),
      comparison: { comparable: true, total: { estimatedGrams, actualGrams: estimatedGrams * 1.5, errorPercent: 50, partial: false } }
    }]
  }, async ({ service }) => {
    await service.computeBom(PROJECT_ID);
    const verified = (await service.getLatest(PROJECT_ID)).verified;
    assert.equal(verified.level, "B");
    assert.match(verified.reasons[0], /50%/);
  });
});

test("8.1-9：改一次图解后 A 退回 B——那个「对上了」是对旧的一版说的", () => {
  const bom = {
    revision: 3,
    confidence: "B",
    lockedInputs: {
      patterns: [{ partId: "body", jobId: BODY_JOB, patternSha256: BODY_SHA }]
    },
    items: [{ kind: "yarn", materialProfileId: PROFILE_ID, estimatedGrams: 50, confidence: "B", missing: [] }]
  };
  const verification = (sha) => ({
    weighing: {
      id: "22222222-2222-4222-8222-222222222222",
      lockedInputs: {
        bomRevision: 3,
        patterns: [{ partId: "body", jobId: BODY_JOB, patternSha256: sha }]
      }
    },
    comparison: { comparable: true, total: { errorPercent: 5 } }
  });
  const tolerance = { maxMeanAbsoluteErrorPercent: 25, source: SOURCE };

  assert.equal(
    deriveVerifiedConfidence({ bom, verifications: [verification(BODY_SHA)], tolerance }).level,
    "A"
  );
  assert.equal(
    deriveVerifiedConfidence({ bom, verifications: [verification("b".repeat(64))], tolerance }).level,
    "B",
    "图解内容一变，A 立刻退回 B"
  );
});

test("8.1-6 的另一半：产出建议时全局系数表一个字节都没变", async () => {
  // smoke:calibration 在真实文件上验过一遍；这里再从代码结构上确认一次：
  // 校准建议模块根本不写文件。
  const source = await readFile(path.join(projectRoot, "src", "calibration-suggestion.mjs"), "utf8");
  assert.ok(!/writeFile|createWriteStream|appendFile/.test(source), "建议模块不该写任何文件");
  assert.ok(!source.includes("node:fs"), "建议模块不该碰文件系统");
});

test("回归：BOM 服务与称重服务不得互相调用——一个请求就能把进程挂死", async () => {
  // smoke:calibration 第一次跑就撞上了这个：GET /trial-weighings 直接超时。
  // 称重服务读对照 BOM 必须走原始修订，不能走会去推导置信 A 的那条路，
  // 因为置信 A 又要读所有已采信的称重。
  const server = await readFile(path.join(projectRoot, "src", "web-server.mjs"), "utf8");
  const listVerifications = server.slice(
    server.indexOf("listVerifications:"),
    server.indexOf("listVerifications:") + 900
  );
  assert.ok(
    !listVerifications.includes("trialWeighingService."),
    "listVerifications 不能回头调用称重服务"
  );
  assert.ok(
    server.includes("readBomRevision: (id, revision) => creativeProjectStore.readBomRevision"),
    "称重服务必须拿到原始 BOM 读取器"
  );
});
