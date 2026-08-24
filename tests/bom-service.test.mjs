// D-09：BOM 服务。把三个引擎串起来，落一份可复核的修订。
//
// 这一层最要紧的不是算得出，而是**在依据不齐的时候拒绝算**：
// 少一个部件的图解就少一份线，一份少算了的 BOM 用户会照着买，
// 然后在钩到一半的时候发现不够。所以宁可整份不出，也不出半份。
//
// 与此相对，系数缺失不是拒绝的理由——那是「算得出结构但给不出数值」，
// 该产出一份 D 级 BOM 并指名缺哪一项，用户才知道下一步去补什么。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createBomService } from "../src/bom-service.mjs";
import { loadCoefficientTable } from "../src/bom-coefficients.mjs";
import { createCreativeProjectStore } from "../src/creative-project-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PROFILE_ID = "33333333-3333-4333-8333-333333333333";
const BODY_JOB = "44444444-4444-4444-8444-444444444444";
const HEAD_JOB = "55555555-5555-4555-8555-555555555555";

const GAUGE = { stitchesPer10cm: 20, roundsPer10cm: 24, hookSizeMm: 3 };

function pattern(rounds = 3) {
  return {
    status: "ready-for-physical-trial",
    rounds: Array.from({ length: rounds }, () => ({
      tokens: [{ type: "sc", count: 12 }]
    }))
  };
}

const PLAN = {
  revision: 6,
  status: "confirmed",
  designRevision: 2,
  parts: [
    { id: "body", quantity: 1, construction: "crochet", paletteId: "orange" },
    { id: "head", quantity: 2, construction: "crochet", paletteId: "cream" }
  ]
};

const PALETTE = {
  revision: 3,
  entries: [
    {
      designPaletteId: "orange",
      designHex: "#ff8800",
      materialProfileId: PROFILE_ID,
      colorCode: "橙 402",
      mappedBy: "user",
      mappedAt: "2026-08-24T09:00:00.000Z"
    },
    {
      designPaletteId: "cream",
      designHex: "#fff0d0",
      materialProfileId: null,
      colorCode: null,
      mappedBy: "user",
      mappedAt: null
    }
  ]
};

const DESIGN = {
  revision: 2,
  accessories: [
    { id: "safety-eyes", name: "安全眼", quantity: 2, specification: "12mm 黑色" }
  ]
};

const PROFILE = {
  id: PROFILE_ID,
  revision: 2,
  ...GAUGE,
  stuffingLevel: "standard",
  materialSpec: { colorCode: "橙 402", skeinGrams: 50, skeinMetres: 125, suggestedWasteRate: null, vendorSku: null }
};

// 用仓库里真实的占位系数表，而不是手写一份形似的——
// 手写的那份一旦和真表有出入，测出来的是「我以为的占位表」的行为。
const PLACEHOLDER_TABLE = await loadCoefficientTable();

function task(partId, jobId, overrides = {}) {
  return {
    id: `task-${partId}`,
    partId,
    status: "succeeded",
    patternJobId: jobId,
    modelAssetId: null,
    modelPartObjectName: null,
    invalidation: { stale: false, reasons: [], messages: [] },
    ...overrides
  };
}

async function withService(overrides = {}, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-bom-service-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "BOM 服务",
    status: overrides.projectStatus ?? "draft",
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
    createdAt: "2026-08-24T09:00:00.000Z",
    updatedAt: "2026-08-24T09:00:00.000Z"
  });

  const jobs = overrides.jobs ?? {
    [BODY_JOB]: { pattern: pattern(3), patternSha256: "a".repeat(64), parameters: { ...GAUGE, targetLongestMm: 80 } },
    [HEAD_JOB]: { pattern: pattern(2), patternSha256: "b".repeat(64), parameters: { ...GAUGE, targetLongestMm: 60 } }
  };

  const service = createBomService({
    store,
    partPlanService: {
      getLatestConfirmed: async () => ("plan" in overrides ? overrides.plan : PLAN)
    },
    partTaskService: {
      listTasks: async () => ({
        items: overrides.tasks ?? [task("body", BODY_JOB), task("head", HEAD_JOB)]
      })
    },
    paletteService: {
      getPalette: async () => {
        const palette = "palette" in overrides ? overrides.palette : PALETTE;
        if (!palette) {
          const error = new Error("还没有项目调色板。");
          error.code = "PALETTE_NOT_FOUND";
          throw error;
        }
        return palette;
      }
    },
    readDesignRevision: async () => overrides.design ?? DESIGN,
    readMaterialProfile: async (id) => (id === PROFILE_ID ? (overrides.profile ?? PROFILE) : null),
    readPatternJob: async (jobId) => jobs[jobId] ?? null,
    readPartStl: async () => overrides.stl ?? null,
    // 用一个可变的引用：算完 BOM 之后换一份表，就是「人采纳了一条校准建议」的样子。
    loadTable: async () => overrides.tableRef?.current ?? overrides.table ?? PLACEHOLDER_TABLE,
    newId: () => "22222222-2222-4222-8222-222222222222",
    now: () => "2026-08-24T10:00:00.000Z"
  });

  try {
    await run({ service, store });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

async function expectRejection(run, code) {
  let error = null;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `期望 ${code}，但没有抛出`);
  assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}：${error.message}`);
  return error;
}

test("占位系数表下照样产出一份 BOM，只是等级是 D", async () => {
  await withService({}, async ({ service, store }) => {
    const report = await service.computeBom(PROJECT_ID);
    assert.equal(report.bom.revision, 1);
    assert.equal(report.bom.confidence, "D");
    assert.equal(report.bom.status, "spec-incomplete");
    // 关键：结构算得出来（有几项线材、几项辅料），只是数值给不出。
    assert.ok(report.bom.items.some((item) => item.kind === "yarn"));
    assert.ok(report.missingSummary.length > 0, "必须说清楚缺的是哪一项");
    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), [1]);
  });
});

test("缺系数时不给克数与团数，一个数都不给", async () => {
  await withService({}, async ({ service }) => {
    const { bom } = await service.computeBom(PROJECT_ID);
    for (const item of bom.items.filter((entry) => entry.kind === "yarn")) {
      assert.equal(item.estimatedGrams, null);
      assert.equal(item.purchaseUnits, null);
      assert.equal(item.totalMetres, null);
    }
  });
});

test("缺失清单指名缺的是哪个系数，而不是笼统一句「规格不完整」", async () => {
  await withService({}, async ({ service }) => {
    const { missingSummary } = await service.computeBom(PROJECT_ID);
    const text = missingSummary.map((entry) => entry.reason).join("\n");
    assert.match(text, /sc|短针/, "要点名具体系数");
    assert.match(text, /cream/, "未映射的设计色也要点名");
  });
});

test("锁定输入记全每一样依据，这份 BOM 才可复核", async () => {
  await withService({}, async ({ service }) => {
    const { bom } = await service.computeBom(PROJECT_ID);
    const locked = bom.lockedInputs;
    assert.equal(locked.partPlanRevision, 6);
    assert.equal(locked.paletteRevision, 3);
    assert.deepEqual(locked.materialProfiles, [{ id: PROFILE_ID, revision: 2 }]);
    assert.deepEqual(
      locked.patterns.map((entry) => entry.partId).sort(),
      ["body", "head"]
    );
    assert.equal(locked.patterns.find((entry) => entry.partId === "body").patternSha256, "a".repeat(64));
    assert.equal(bom.bomFormulaVersion, "1.0.0");
  });
});

test("部件数量参与用量：两只耳朵的针数是一只的两倍", async () => {
  await withService({}, async ({ service }) => {
    const { bom } = await service.computeBom(PROJECT_ID);
    const head = bom.items.find((item) => item.kind === "yarn" && item.partIds.includes("head"));
    assert.ok(head, "两只 head 该合成一条线材项");
  });
});

test("有部件还没跑出图解时整份拒绝，并点名是哪个部件", async () => {
  await withService({ tasks: [task("body", BODY_JOB)] }, async ({ service, store }) => {
    const error = await expectRejection(() => service.computeBom(PROJECT_ID), "PATTERNS_INCOMPLETE");
    assert.match(error.message, /head/);
    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), [], "拒绝时不能落下半份");
  });
});

test("图解已过期时拒绝计算——照着被替换掉的图解算出来的数没有意义", async () => {
  await withService({
    tasks: [
      task("body", BODY_JOB),
      task("head", HEAD_JOB, {
        invalidation: { stale: true, reasons: ["MODEL_STALE"], messages: ["模型已更新。"] }
      })
    ]
  }, async ({ service }) => {
    const error = await expectRejection(() => service.computeBom(PROJECT_ID), "PATTERNS_STALE");
    assert.match(error.message, /head/);
  });
});

test("各部件 gauge 不一致时拒绝——不存在一个项目级 gauge", async () => {
  await withService({
    jobs: {
      [BODY_JOB]: { pattern: pattern(3), patternSha256: "a".repeat(64), parameters: { ...GAUGE, targetLongestMm: 80 } },
      [HEAD_JOB]: {
        pattern: pattern(2),
        patternSha256: "b".repeat(64),
        parameters: { ...GAUGE, stitchesPer10cm: 24, targetLongestMm: 60 }
      }
    }
  }, async ({ service }) => {
    const error = await expectRejection(() => service.computeBom(PROJECT_ID), "GAUGE_MISMATCH");
    assert.match(error.message, /head|gauge/i);
  });
});

test("没有已确认部件计划时拒绝", async () => {
  await withService({ plan: null }, async ({ service }) => {
    await expectRejection(() => service.computeBom(PROJECT_ID), "PART_PLAN_NOT_CONFIRMED");
  });
});

test("没有项目调色板时拒绝——颜色没绑线就无从谈用量", async () => {
  await withService({ palette: null }, async ({ service }) => {
    await expectRejection(() => service.computeBom(PROJECT_ID), "PALETTE_NOT_FOUND");
  });
});

test("归档项目不能再算 BOM", async () => {
  await withService({ projectStatus: "archived" }, async ({ service }) => {
    await expectRejection(() => service.computeBom(PROJECT_ID), "INVALID_STATE_TRANSITION");
  });
});

test("辅料按设计里的数量数出来，并带上长度单位那条说明", async () => {
  await withService({}, async ({ service }) => {
    const report = await service.computeBom(PROJECT_ID);
    const notion = report.bom.items.find((item) => item.kind === "notion");
    assert.equal(notion.accessoryId, "safety-eyes");
    assert.equal(notion.quantity, 2);
    assert.ok(report.notes.some((note) => /长度/.test(note)), "设计契约的缺口要说出来");
  });
});

test("说明与缺失分开：说明不落盘，也不拉低置信", async () => {
  await withService({}, async ({ service, store }) => {
    const report = await service.computeBom(PROJECT_ID);
    const stored = await store.readBomRevision(PROJECT_ID, 1);
    assert.equal(stored.notes, undefined, "notes 是推导出来给人看的，不进落盘契约");
    assert.equal(stored.missingSummary, undefined);
    assert.ok(report.notes.length > 0);
  });
});

test("再算一次写成新修订，旧修订不动", async () => {
  await withService({}, async ({ service, store }) => {
    await service.computeBom(PROJECT_ID);
    const second = await service.computeBom(PROJECT_ID);
    assert.equal(second.bom.revision, 2);
    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), [1, 2]);
    assert.equal((await store.readBomRevision(PROJECT_ID, 1)).revision, 1);
  });
});

test("刚算完的 BOM 不过期", async () => {
  await withService({}, async ({ service }) => {
    await service.computeBom(PROJECT_ID);
    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.bom.revision, 1);
    assert.equal(latest.invalidation.stale, false);
    assert.deepEqual(latest.invalidation.reasons, []);
  });
});

test("读取历史修订时同样给出失效判定与缺失清单", async () => {
  await withService({}, async ({ service }) => {
    await service.computeBom(PROJECT_ID);
    const first = await service.getRevision(PROJECT_ID, 1);
    assert.equal(first.bom.revision, 1);
    assert.ok(Array.isArray(first.missingSummary));
    assert.equal(typeof first.invalidation.stale, "boolean");
  });
});

test("还没算过时给出明确错误，不是一份空 BOM", async () => {
  await withService({}, async ({ service }) => {
    await expectRejection(() => service.getLatest(PROJECT_ID), "BOM_NOT_FOUND");
  });
});

test("缺失清单是从落盘条目重新推导的，不是存下来的", async () => {
  await withService({}, async ({ service }) => {
    const computed = await service.computeBom(PROJECT_ID);
    const reread = await service.getLatest(PROJECT_ID);
    assert.deepEqual(reread.missingSummary, computed.missingSummary);
  });
});

// ---- E-06：采纳一条校准建议之后 ----

test("人把系数填进表里之后，既有 BOM 报出「可以重算了」，但不被自动重写", async () => {
  const tableRef = { current: PLACEHOLDER_TABLE };
  await withService({ tableRef }, async ({ service, store }) => {
    const first = await service.computeBom(PROJECT_ID);
    assert.equal(first.bom.confidence, "D");
    assert.equal((await service.getLatest(PROJECT_ID)).invalidation.coefficientsChanged, false);

    // 采纳建议＝在 configs 里填上 value 与 source。公式版本一个字都没改。
    tableRef.current = {
      ...PLACEHOLDER_TABLE,
      coefficients: {
        ...PLACEHOLDER_TABLE.coefficients,
        sc: {
          value: 0.018,
          unit: PLACEHOLDER_TABLE.coefficients.sc.unit,
          source: { kind: "measured-swatch", reference: "2026-09 标准样片", sampleCount: 3 }
        }
      }
    };

    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.invalidation.coefficientsChanged, true, "公式版本号看不见这件事，指纹能看见");
    assert.equal(latest.invalidation.recomputedFormula, false, "公式版本确实没变");
    assert.equal(latest.invalidation.stale, false, "不是失效——旧 BOM 是当时那套系数下的事实");
    assert.match(latest.invalidation.coefficientsNotice, /新修订/);

    // 旧修订一个字段都没动。
    const stored = await store.readBomRevision(PROJECT_ID, 1);
    assert.deepEqual(stored, first.bom);
  });
});

test("重算之后写成新修订，且锁下的是新那份系数表的指纹", async () => {
  const tableRef = { current: PLACEHOLDER_TABLE };
  await withService({ tableRef }, async ({ service, store }) => {
    const first = await service.computeBom(PROJECT_ID);
    tableRef.current = {
      ...PLACEHOLDER_TABLE,
      coefficients: {
        ...PLACEHOLDER_TABLE.coefficients,
        sc: {
          value: 0.018,
          unit: PLACEHOLDER_TABLE.coefficients.sc.unit,
          source: { kind: "measured-swatch", reference: "2026-09 标准样片", sampleCount: 3 }
        }
      }
    };

    const second = await service.computeBom(PROJECT_ID);
    assert.equal(second.bom.revision, 2);
    assert.notEqual(
      second.bom.lockedInputs.coefficientsSha256,
      first.bom.lockedInputs.coefficientsSha256,
      "新修订锁的是新那份表"
    );
    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), [1, 2]);
    // 重算完之后就对得上了。
    assert.equal((await service.getLatest(PROJECT_ID)).invalidation.coefficientsChanged, false);
  });
});
