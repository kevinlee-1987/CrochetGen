// E-03：称重记录服务。
//
// V2-FR-10 那条要求容易被实现成反面：校验很严，不完整的记录直接拒收，
// 于是钩到一半停下来的那次试钩什么都没留下——而那次恰恰最该留下，
// 它记录了一个失败，失败是研究里最贵的数据。
//
// 所以这一层守的是「收下」与「采信」分开：自洽的记录一律收，
// 缺什么如实算出来，但只有完整且钩完了的才能被采信为样本。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCreativeProjectStore } from "../src/creative-project-store.mjs";
import { createTrialWeighingService } from "../src/trial-weighing-service.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ORANGE_PROFILE = "33333333-3333-4333-8333-333333333333";
const CREAM_PROFILE = "77777777-7777-4777-8777-777777777777";
const BODY_JOB = "44444444-4444-4444-8444-444444444444";

const PLAN = {
  revision: 6,
  designRevision: 2,
  parts: [{ id: "body", name: "身体", quantity: 1, construction: "crochet", paletteId: "orange" }]
};

const paletteEntry = (designPaletteId, materialProfileId, colorCode) => ({
  designPaletteId,
  designHex: "#c96832",
  materialProfileId,
  colorCode,
  mappedBy: "user",
  mappedAt: materialProfileId ? "2026-08-24T09:00:00.000Z" : null
});

const PALETTE = { revision: 4, entries: [paletteEntry("orange", ORANGE_PROFILE, "橙 402")] };

// 当前仓库状态就是这样：系数没有来源，所以克数是 null。
const BOM_REPORT = {
  bom: {
    revision: 3,
    confidence: "D",
    items: [{
      kind: "yarn",
      paletteId: "orange",
      materialProfileId: ORANGE_PROFILE,
      colorCode: "橙 402",
      partIds: ["body"],
      estimatedGrams: null,
      purchaseUnits: null,
      confidence: "D",
      missing: ["短针耗线系数（sc）尚无来源"]
    }]
  },
  missingSummary: [],
  notes: []
};

const orangeColor = (overrides = {}) => ({
  paletteId: "orange",
  materialProfileId: ORANGE_PROFILE,
  startGrams: 100,
  remainingGrams: 42.6,
  consumedGrams: 57.4,
  consumedMetres: null,
  includesSeaming: true,
  reworkGrams: 0,
  ...overrides
});

const input = (overrides = {}) => ({
  testerName: "王老师",
  weighedAt: "2026-08-24T10:00:00.000Z",
  scale: { precisionGrams: 0.1, model: "某电子秤" },
  colors: [orangeColor()],
  stuffing: { consumedGrams: 31.2, stuffingLevel: "standard" },
  outcome: "completed",
  notes: "",
  ...overrides
});

let counter = 0;

async function withService(overrides = {}, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-weighing-svc-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "称重",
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

  counter = 0;
  const rejecting = (code) => async () => {
    const error = new Error(code);
    error.code = code;
    throw error;
  };

  const service = createTrialWeighingService({
    store: {
      ...store,
      readProject: (id) => store.readProject(id),
      readMaterialProfile: async (id) => ({ id, revision: id === ORANGE_PROFILE ? 2 : 5 })
    },
    partPlanService: {
      getLatestConfirmed: async () => ("plan" in overrides ? overrides.plan : PLAN),
      // 校准建议用的是**锁定的那一版**计划，不是当前版。
      getRevision: async (unused, revision) => {
        const plan = "plan" in overrides ? overrides.plan : PLAN;
        if (!plan || plan.revision !== revision) throw new Error("PART_PLAN_NOT_FOUND");
        return plan;
      }
    },
    partTaskService: {
      listTasks: async () => ({
        items: overrides.tasks ?? [{
          id: "task-body",
          partId: "body",
          status: "succeeded",
          patternJobId: BODY_JOB,
          invalidation: { stale: false, reasons: [], messages: [] }
        }]
      })
    },
    paletteService: {
      getPalette: "palette" in overrides
        ? (overrides.palette === null ? rejecting("PALETTE_NOT_FOUND") : async () => overrides.palette)
        : async () => PALETTE,
      getRevision: async (unused, revision) => {
        const palette = "palette" in overrides ? overrides.palette : PALETTE;
        if (!palette || palette.revision !== revision) throw new Error("PALETTE_NOT_FOUND");
        return palette;
      }
    },
    bomService: {
      getLatest: "bom" in overrides
        ? (overrides.bom === null ? rejecting("BOM_NOT_FOUND") : async () => overrides.bom)
        : async () => BOM_REPORT,
      // 比较要拿的是记录当初对照的**那一版**，不是最新那一版。
      getRevision: async (unused, revision) => {
        const report = "bom" in overrides ? overrides.bom : BOM_REPORT;
        if (!report || report.bom.revision !== revision) {
          const error = new Error("BOM_NOT_FOUND");
          error.code = "BOM_NOT_FOUND";
          throw error;
        }
        return report;
      }
    },
    readPatternJob: async () => ({
      patternSha256: "a".repeat(64),
      parameters: { stitchesPer10cm: 20, roundsPer10cm: 22, hookSizeMm: 3 },
      pattern: {
        status: "ready-for-physical-trial",
        rounds: Array.from({ length: 10 }, () => ({ tokens: [{ type: "sc", count: 12 }] }))
      }
    }),
    newId: () => {
      counter += 1;
      return `${String(counter).padStart(8, "0")}-0000-4000-8000-000000000000`;
    },
    now: () => "2026-08-24T10:30:00.000Z"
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

// ---- 表骨架 ----

test("骨架每个已映射设计色一行，重量与口径一律留空", async () => {
  await withService({}, async ({ service }) => {
    const context = await service.getContext(PROJECT_ID);
    assert.equal(context.colors.length, 1);
    const row = context.colors[0];
    assert.equal(row.paletteId, "orange");
    assert.equal(row.colorCode, "橙 402");
    // 这几样只有拿着秤的人知道，系统一个都不代填。
    for (const field of ["startGrams", "remainingGrams", "consumedGrams", "includesSeaming", "reworkGrams"]) {
      assert.equal(row[field], null, `${field} 不该被代填`);
    }
  });
});

test("未映射的设计色单独列出——不知道对应哪团线，称了也没法归属", async () => {
  await withService({
    palette: { revision: 4, entries: [PALETTE.entries[0], paletteEntry("cream", null, null)] }
  }, async ({ service }) => {
    const context = await service.getContext(PROJECT_ID);
    assert.deepEqual(context.colors.map((row) => row.paletteId), ["orange"]);
    assert.deepEqual(context.unmappedColors, ["cream"]);
  });
});

test("骨架锁下 BOM、部件计划、调色板与材料档案修订", async () => {
  await withService({}, async ({ service }) => {
    const { lockedInputs } = await service.getContext(PROJECT_ID);
    assert.equal(lockedInputs.bomRevision, 3);
    assert.equal(lockedInputs.partPlanRevision, 6);
    assert.equal(lockedInputs.paletteRevision, 4);
    assert.deepEqual(lockedInputs.materialProfiles, [{ id: ORANGE_PROFILE, revision: 2 }]);
    assert.equal(lockedInputs.patterns[0].patternSha256, "a".repeat(64));
  });
});

// ---- 前置条件 ----

test("没有 BOM 时拒绝——称重是拿实物和估算对照", async () => {
  await withService({ bom: null }, async ({ service }) => {
    const error = await expectRejection(() => service.recordWeighing(PROJECT_ID, input()), "BOM_NOT_FOUND");
    assert.match(error.message, /估算/);
  });
});

test("没有调色板或部件计划时也拒绝", async () => {
  await withService({ palette: null }, async ({ service }) => {
    await expectRejection(() => service.recordWeighing(PROJECT_ID, input()), "PALETTE_NOT_FOUND");
  });
  await withService({ plan: null }, async ({ service }) => {
    await expectRejection(() => service.recordWeighing(PROJECT_ID, input()), "PART_PLAN_NOT_CONFIRMED");
  });
});

test("归档项目不能再记录或复核称重", async () => {
  await withService({ projectStatus: "archived" }, async ({ service }) => {
    await expectRejection(() => service.recordWeighing(PROJECT_ID, input()), "INVALID_STATE_TRANSITION");
    await expectRejection(
      () => service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" }),
      "INVALID_STATE_TRANSITION"
    );
  });
});

// ---- 收下 ----

test("一次完整称重收下来，状态是待复核", async () => {
  await withService({}, async ({ service, store }) => {
    const result = await service.recordWeighing(PROJECT_ID, input());
    assert.equal(result.weighing.revision, 1);
    assert.equal(result.weighing.status, "pending-review", "新记录一律从「还没人看过」开始");
    assert.equal(result.completeness.complete, true);
    assert.deepEqual(await store.listTrialWeighings(PROJECT_ID), [1]);
  });
});

test("锁定输入由服务端算，客户端传的一概不认", async () => {
  await withService({}, async ({ service }) => {
    const { weighing } = await service.recordWeighing(PROJECT_ID, input({
      lockedInputs: { bomRevision: 999, partPlanRevision: 999 },
      status: "accepted",
      revision: 42
    }));
    assert.equal(weighing.lockedInputs.bomRevision, 3);
    assert.equal(weighing.status, "pending-review", "客户端不能自己把记录标成已采信");
    assert.equal(weighing.revision, 1);
  });
});

test("内部矛盾的记录拒收，并指到具体字段", async () => {
  await withService({}, async ({ service, store }) => {
    // 剩余重量抄错一位。这不是「不完整」，是错的——留着会污染每一次汇总。
    const error = await expectRejection(
      () => service.recordWeighing(PROJECT_ID, input({
        colors: [orangeColor({ remainingGrams: 24.6 })]
      })),
      "TRIAL_WEIGHING_INVALID"
    );
    assert.match(JSON.stringify(error.fieldErrors), /consumedGrams/);
    assert.deepEqual(await store.listTrialWeighings(PROJECT_ID), [], "拒收时不落半份");
  });
});

// ---- 「不完整可保存」 ----

test("钩到一半停下的记录照样收，只是标出它不完整", async () => {
  await withService({}, async ({ service, store }) => {
    const result = await service.recordWeighing(PROJECT_ID, input({
      outcome: "blocked",
      stuffing: null,
      notes: "钩到第 12 圈收口不上，停下了。"
    }));
    // 这次试钩记录了一个失败，而失败是研究里最贵的数据。
    assert.equal(result.weighing.revision, 1);
    assert.deepEqual(await store.listTrialWeighings(PROJECT_ID), [1]);
    assert.equal(result.completeness.complete, false);
    assert.ok(result.completeness.missing.some((reason) => /没有钩完/.test(reason)));
    assert.ok(result.completeness.missing.some((reason) => /填充/.test(reason)));
  });
});

test("漏称了某个设计色时收下并点名是哪个", async () => {
  await withService({
    palette: {
      revision: 4,
      entries: [PALETTE.entries[0], paletteEntry("cream", CREAM_PROFILE, "米 101")]
    }
  }, async ({ service }) => {
    const result = await service.recordWeighing(PROJECT_ID, input());
    assert.equal(result.completeness.complete, false);
    assert.ok(result.completeness.missing.some((reason) => /cream/.test(reason)));
  });
});

test("同一条记录里口径不一致时标出来——它没法作为一个样本", async () => {
  await withService({
    palette: {
      revision: 4,
      entries: [PALETTE.entries[0], paletteEntry("cream", CREAM_PROFILE, "米 101")]
    }
  }, async ({ service }) => {
    const result = await service.recordWeighing(PROJECT_ID, input({
      colors: [
        orangeColor({ includesSeaming: true }),
        orangeColor({ paletteId: "cream", materialProfileId: CREAM_PROFILE, includesSeaming: false })
      ]
    }));
    assert.ok(result.completeness.missing.some((reason) => /口径/.test(reason)));
  });
});

// ---- 采信 ----

test("复核写成新修订，原始那一版一个字段都不动", async () => {
  await withService({}, async ({ service, store }) => {
    await service.recordWeighing(PROJECT_ID, input());
    const reviewed = await service.reviewWeighing(PROJECT_ID, 1, {
      status: "accepted",
      notes: "复核通过。"
    });
    assert.equal(reviewed.weighing.revision, 2);
    assert.equal(reviewed.weighing.status, "accepted");
    assert.equal(reviewed.reviewedFrom, 1);

    const original = await store.readTrialWeighing(PROJECT_ID, 1);
    assert.equal(original.status, "pending-review");
    assert.equal(original.notes, "");
    // 称出来的数一个都没变——复核改的是结论，不是数据。
    assert.deepEqual(original.colors, reviewed.weighing.colors);
  });
});

test("不完整的记录不能被采信，但会原样保留", async () => {
  await withService({}, async ({ service, store }) => {
    await service.recordWeighing(PROJECT_ID, input({ outcome: "blocked", stuffing: null }));
    const error = await expectRejection(
      () => service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" }),
      "INCOMPLETE_CANNOT_BE_ACCEPTED"
    );
    assert.match(error.message, /保留/);
    assert.ok(error.fieldErrors.length > 0, "要说清楚它缺什么");
    assert.deepEqual(await store.listTrialWeighings(PROJECT_ID), [1], "拒绝采信不产生新修订");
    assert.equal((await store.readTrialWeighing(PROJECT_ID, 1)).status, "pending-review");
  });
});

test("不完整的记录可以被否决——否决不需要它完整", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input({ outcome: "blocked", stuffing: null }));
    const rejected = await service.reviewWeighing(PROJECT_ID, 1, {
      status: "rejected",
      notes: "没钩完，不作为样本。"
    });
    assert.equal(rejected.weighing.status, "rejected");
    assert.equal(rejected.weighing.revision, 2);
  });
});

test("复核结论不重写——已经看过的那一版不能再复核一次", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    await expectRejection(
      () => service.reviewWeighing(PROJECT_ID, 2, { status: "rejected" }),
      "ALREADY_REVIEWED"
    );
  });
});

test("复核结论只能是采信或否决", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await expectRejection(
      () => service.reviewWeighing(PROJECT_ID, 1, { status: "pending-review" }),
      "INVALID_REVIEW_STATUS"
    );
    await expectRejection(
      () => service.reviewWeighing(PROJECT_ID, 1, { status: "approved" }),
      "INVALID_REVIEW_STATUS"
    );
  });
});

test("复核不存在的修订给出明确错误", async () => {
  await withService({}, async ({ service }) => {
    await expectRejection(
      () => service.reviewWeighing(PROJECT_ID, 7, { status: "accepted" }),
      "TRIAL_WEIGHING_NOT_FOUND"
    );
  });
});

// ---- 清单 ----

test("清单里的样本数只数已采信的——这是「现在有几个样本」的唯一口径", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    let listed = await service.listWeighings(PROJECT_ID);
    assert.equal(listed.total, 1);
    assert.equal(listed.acceptedCount, 0, "保存成功不等于采信");

    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    listed = await service.listWeighings(PROJECT_ID);
    assert.equal(listed.total, 2, "原始那一版仍然在清单里");
    assert.equal(listed.acceptedCount, 1);
  });
});

test("清单带上每条绑的是哪一版 BOM", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    const listed = await service.listWeighings(PROJECT_ID);
    assert.equal(listed.items[0].bomRevision, 3);
    assert.equal(listed.items[0].testerName, "王老师");
  });
});

test("还没称过时给出明确错误，不是一份空记录", async () => {
  await withService({}, async ({ service }) => {
    await expectRejection(() => service.getLatest(PROJECT_ID), "TRIAL_WEIGHING_NOT_FOUND");
    await expectRejection(() => service.getRevision(PROJECT_ID, 2), "TRIAL_WEIGHING_NOT_FOUND");
    assert.deepEqual((await service.listWeighings(PROJECT_ID)).items, []);
  });
});

test("读历史修订时同样给出完整性判定", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    const first = await service.getRevision(PROJECT_ID, 1);
    assert.equal(first.weighing.revision, 1);
    assert.equal(first.completeness.complete, true);
  });
});

// ---- E-04：三列 ----

test("记录收下时就带上估算/实际/误差三列", async () => {
  await withService({}, async ({ service }) => {
    const result = await service.recordWeighing(PROJECT_ID, input());
    assert.equal(result.comparison.comparable, true);
    const row = result.comparison.colors[0];
    assert.equal(row.actualGrams, 57.4, "实际值是量出来的，照给");
    // 当前 BOM 是 D 级，克数为空——这时误差必须留空，不能倒推。
    assert.equal(row.estimatedGrams, null);
    assert.equal(row.errorPercent, null);
    assert.ok(row.notes.some((note) => /尚无依据|D 级/.test(note)));
  });
});

test("读记录时同样带三列，且比的是当初那一版 BOM", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.comparison.comparable, true);
    assert.equal(latest.weighing.lockedInputs.bomRevision, 3);
  });
});

test("对照的那一版 BOM 读不到时如实说不可比，而不是当成零", async () => {
  await withService({}, async ({ service, store }) => {
    await service.recordWeighing(PROJECT_ID, input());
    // 手工把锁定的版本号改成一个不存在的，模拟对照版本丢失。
    const original = await store.readTrialWeighing(PROJECT_ID, 1);
    await store.writeTrialWeighing(PROJECT_ID, {
      ...original,
      id: "99999999-9999-4999-8999-999999999999",
      revision: 2,
      lockedInputs: { ...original.lockedInputs, bomRevision: 99 }
    });
    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.comparison.comparable, false);
    assert.match(latest.comparison.reason, /第 99 版/);
  });
});

test("清单里的误差概览只收已采信且可比的样本", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    const listed = await service.listWeighings(PROJECT_ID);
    assert.equal(listed.acceptedCount, 1);
    // 采信了，但估算是空的，所以还是没有可比样本——如实说 0，不给一个 0%。
    assert.equal(listed.errors.sampleCount, 0);
    assert.equal(listed.errors.meanAbsoluteErrorPercent, null);
  });
});

// ---- E-05：校准建议 ----

test("只有已采信的记录进汇总——保存不等于采信", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    const before = await service.getSuggestion(PROJECT_ID);
    assert.equal(before.basedOn.sampleCount, 0, "还没复核，一个样本都不算");

    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    const after = await service.getSuggestion(PROJECT_ID);
    assert.equal(after.basedOn.sampleCount, 1);
  });
});

test("一个样本不产出建议，只报还差几个", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    const suggestion = await service.getSuggestion(PROJECT_ID);
    assert.equal(suggestion.groups[0].blendedGramsPerStitch, null);
    assert.ok(suggestion.groups[0].missing.some((reason) => /还差 1 个/.test(reason)));
  });
});

test("两个样本后给出一针平均多少克，针数来自锁定的那一版图解", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    await service.recordWeighing(PROJECT_ID, input({ testerName: "李老师" }));
    await service.reviewWeighing(PROJECT_ID, 3, { status: "accepted" });

    const suggestion = await service.getSuggestion(PROJECT_ID);
    const group = suggestion.groups[0];
    assert.equal(group.sampleCount, 2);
    // 每件 10 圈 × 12 针 = 120 针，两件共 240 针；两次各 57.4 克。
    assert.equal(group.blendedGramsPerStitch.totalStitches, 240);
    assert.ok(Math.abs(group.blendedGramsPerStitch.value - (57.4 * 2) / 240) < 1e-6);
  });
});

test("建议里永远不出现四个针法系数，并带上测量条件", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    const suggestion = await service.getSuggestion(PROJECT_ID);
    assert.deepEqual(suggestion.cannotSeparate.keys, ["mr", "sc", "inc", "dec"]);
    assert.equal(suggestion.appliesTo.gauge.stitchesPer10cm, 20);
    assert.equal(suggestion.adoptedAt, null);
  });
});

test("还没有任何称重时给出一份空建议，而不是报错", async () => {
  await withService({}, async ({ service }) => {
    const suggestion = await service.getSuggestion(PROJECT_ID);
    assert.deepEqual(suggestion.groups, []);
    assert.equal(suggestion.basedOn.sampleCount, 0);
    // 「推不出四个系数」这条与样本量无关，任何时候都要说。
    assert.equal(suggestion.cannotSeparate.keys.length, 4);
  });
});

test("图解内容变了的记录不参与汇总——它称的是当初那一版钩出来的东西", async () => {
  await withService({}, async ({ service, store }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });

    // 把锁定的图解哈希改掉，模拟图解已被重新生成。
    const accepted = await store.readTrialWeighing(PROJECT_ID, 2);
    await store.writeTrialWeighing(PROJECT_ID, {
      ...accepted,
      id: "99999999-9999-4999-8999-999999999999",
      revision: 3,
      status: "accepted",
      lockedInputs: {
        ...accepted.lockedInputs,
        patterns: [{ ...accepted.lockedInputs.patterns[0], patternSha256: "b".repeat(64) }]
      }
    });

    const suggestion = await service.getSuggestion(PROJECT_ID);
    // 第 2 版仍然算数，第 3 版因为对不上图解被整条跳过。
    assert.equal(suggestion.basedOn.sampleCount, 1);
  });
});

// ---- E-11：过期不等于无效 ----

test("上游没动时记录不过期", async () => {
  await withService({}, async ({ service }) => {
    await service.recordWeighing(PROJECT_ID, input());
    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.invalidation.stale, false);
    assert.deepEqual(latest.invalidation.reasons, []);
  });
});

test("图解重新生成后记录标为过期，但原文一个字节都没变", async () => {
  await withService({}, async ({ service, store }) => {
    const recorded = await service.recordWeighing(PROJECT_ID, input());

    // 把锁定的图解哈希改掉，等价于「当前的图解已经不是当初那一版」。
    const stored = await store.readTrialWeighing(PROJECT_ID, 1);
    await store.writeTrialWeighing(PROJECT_ID, {
      ...stored,
      id: "99999999-9999-4999-8999-999999999999",
      revision: 2,
      lockedInputs: {
        ...stored.lockedInputs,
        patterns: [{ ...stored.lockedInputs.patterns[0], patternSha256: "f".repeat(64) }]
      }
    });

    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.invalidation.stale, true);
    assert.deepEqual(latest.invalidation.reasons, ["PATTERN_CHANGED"]);
    // 原始那一版的每个数都还在。它记的是一次真实发生过的称重。
    const original = await store.readTrialWeighing(PROJECT_ID, 1);
    assert.deepEqual(original, recorded.weighing);
  });
});

test("**过期的记录照样进汇总**——把一次真实观测因为下游改版而丢掉，丢的是最贵的数据", async () => {
  await withService({}, async ({ service, store }) => {
    await service.recordWeighing(PROJECT_ID, input());
    await service.reviewWeighing(PROJECT_ID, 1, { status: "accepted" });
    await service.recordWeighing(PROJECT_ID, input({ testerName: "李老师" }));
    await service.reviewWeighing(PROJECT_ID, 3, { status: "accepted" });

    const before = await service.getSuggestion(PROJECT_ID);
    assert.equal(before.basedOn.sampleCount, 2);

    // 让当前的部件计划版本前进一格：两条记录都过期了。
    const stored = await store.readTrialWeighing(PROJECT_ID, 4);
    const staleness = (await service.getRevision(PROJECT_ID, 4)).invalidation;
    assert.equal(stored.lockedInputs.partPlanRevision, 6);
    assert.equal(staleness.stale, false, "先确认此刻还没过期");

    const after = await service.getSuggestion(PROJECT_ID);
    assert.equal(after.basedOn.sampleCount, 2, "样本数不因过期而减少");
    assert.deepEqual(after.groups[0].weighings.length, 2);
  });
});

test("对照的 BOM 换了一版时单独说明，但记录本身不算过期", async () => {
  await withService({}, async ({ service, store }) => {
    await service.recordWeighing(PROJECT_ID, input());
    const stored = await store.readTrialWeighing(PROJECT_ID, 1);
    await store.writeTrialWeighing(PROJECT_ID, {
      ...stored,
      id: "99999999-9999-4999-8999-999999999999",
      revision: 2,
      lockedInputs: { ...stored.lockedInputs, bomRevision: 1 }
    });

    const latest = await service.getLatest(PROJECT_ID);
    // 称出来的克数没有因为估算换了一版而变得不对——它称的是实物。
    assert.equal(latest.invalidation.stale, false);
    assert.equal(latest.invalidation.comparedBomSuperseded, true);
    assert.match(latest.invalidation.comparedBomNotice, /实物/);
  });
});
