// D-10：装配说明服务。
//
// 两条要守住的：
// 1. **不猜装配关系**。部件计划里没填父子关系，就如实说不知道，
//    绝不按「头通常缝在身体上」去补——猜错一次，用户会照着把耳朵缝在肚子上。
// 2. **依据不全就整份拒绝**。缺一个部件的图解、图解已过期，都不给半份说明。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createAssemblyService } from "../src/assembly-service.mjs";
import { createCreativeProjectStore } from "../src/creative-project-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const BODY_JOB = "44444444-4444-4444-8444-444444444444";
const HEAD_JOB = "55555555-5555-4555-8555-555555555555";

const pattern = (rounds) => ({ rounds: Array.from({ length: rounds }, () => ({ tokens: [] })) });

const PLAN = {
  revision: 6,
  status: "confirmed",
  designRevision: 2,
  parts: [
    { id: "body", quantity: 1, construction: "crochet", parentPartId: null },
    { id: "head", quantity: 1, construction: "crochet", parentPartId: "body" }
  ]
};

function task(partId, jobId, overrides = {}) {
  return {
    id: `task-${partId}`,
    partId,
    status: "succeeded",
    patternJobId: jobId,
    invalidation: { stale: false, reasons: [], messages: [] },
    ...overrides
  };
}

const STEP = {
  partId: "head",
  targetPartId: "body",
  targetRound: 18,
  position: "身体顶端居中",
  orientation: "upward",
  method: "sew",
  instructions: "把头对准身体顶端，用主体色线沿一圈藏针缝合。"
};

let idCounter = 0;

async function withService(overrides = {}, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-assembly-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "装配",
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
    [BODY_JOB]: { pattern: pattern(20), patternSha256: "a".repeat(64) },
    [HEAD_JOB]: { pattern: pattern(12), patternSha256: "b".repeat(64) }
  };

  idCounter = 0;
  const service = createAssemblyService({
    store,
    partPlanService: {
      getLatestConfirmed: async () => ("plan" in overrides ? overrides.plan : PLAN)
    },
    partTaskService: {
      listTasks: async () => ({
        items: overrides.tasks ?? [task("body", BODY_JOB), task("head", HEAD_JOB)]
      })
    },
    readPatternJob: async (jobId) => jobs[jobId] ?? null,
    newId: () => {
      idCounter += 1;
      return `${String(idCounter).padStart(8, "0")}-0000-4000-8000-000000000000`;
    },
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

test("骨架只带出用户已经填过的父子关系，圈号和做法一律留空", async () => {
  await withService({}, async ({ service }) => {
    const suggestion = await service.getSuggestion(PROJECT_ID);
    assert.equal(suggestion.basePartId, "body");
    assert.equal(suggestion.steps.length, 1);
    assert.deepEqual(
      { partId: suggestion.steps[0].partId, targetPartId: suggestion.steps[0].targetPartId },
      { partId: "head", targetPartId: "body" }
    );
    // 这三样系统没有任何依据可以代填。
    assert.equal(suggestion.steps[0].targetRound, null);
    assert.equal(suggestion.steps[0].position, "");
    assert.equal(suggestion.steps[0].method, null);
    assert.deepEqual(suggestion.unplanned, []);
  });
});

test("部件计划没填父子关系时说不知道，不按常识补一个", async () => {
  await withService({
    plan: {
      ...PLAN,
      parts: PLAN.parts.map((part) => ({ ...part, parentPartId: null }))
    }
  }, async ({ service }) => {
    const suggestion = await service.getSuggestion(PROJECT_ID);
    assert.equal(suggestion.basePartId, null, "两个根部件，系统真的不知道哪个是底座");
    assert.deepEqual(suggestion.steps, [], "一步都不猜");
    assert.deepEqual(suggestion.unplanned.sort(), ["body", "head"]);
  });
});

test("骨架锁下每份图解的圈数，圈号才有东西可校验", async () => {
  await withService({}, async ({ service }) => {
    const { lockedInputs } = await service.getSuggestion(PROJECT_ID);
    assert.equal(lockedInputs.partPlanRevision, 6);
    assert.equal(lockedInputs.patterns.find((entry) => entry.partId === "body").roundCount, 20);
    assert.equal(lockedInputs.patterns.find((entry) => entry.partId === "head").roundCount, 12);
  });
});

test("保存一版完整装配说明，底座由步骤推出来", async () => {
  await withService({}, async ({ service, store }) => {
    const { assembly } = await service.saveAssembly(PROJECT_ID, {
      steps: [STEP],
      finishingNotes: "缝合后整形。"
    });
    assert.equal(assembly.revision, 1);
    assert.equal(assembly.basePartId, "body");
    assert.equal(assembly.steps[0].order, 1);
    assert.ok(assembly.steps[0].id, "步骤 id 由服务端生成");
    assert.deepEqual(await store.listAssemblyVersions(PROJECT_ID), [1]);
  });
});

test("圈号超出目标部件的圈数时拒绝保存，不落下半份", async () => {
  await withService({}, async ({ service, store }) => {
    // body 只有 20 圈；第 21 圈在这一版图解里根本不存在。
    const error = await expectRejection(
      () => service.saveAssembly(PROJECT_ID, { steps: [{ ...STEP, targetRound: 21 }] }),
      "ASSEMBLY_INVALID"
    );
    assert.match(JSON.stringify(error.fieldErrors), /targetRound/);
    assert.deepEqual(await store.listAssemblyVersions(PROJECT_ID), []);
  });
});

test("有部件没被装上时拒绝保存", async () => {
  await withService({}, async ({ service }) => {
    await expectRejection(
      () => service.saveAssembly(PROJECT_ID, { steps: [] }),
      "ASSEMBLY_INVALID"
    );
  });
});

test("改一版写成新修订，旧的一个字段不动", async () => {
  await withService({}, async ({ service, store }) => {
    await service.saveAssembly(PROJECT_ID, { steps: [STEP], finishingNotes: "第一版。" });
    const second = await service.saveAssembly(PROJECT_ID, {
      steps: [{ ...STEP, targetRound: 19 }],
      finishingNotes: "第二版。"
    });
    assert.equal(second.assembly.revision, 2);
    assert.deepEqual(await store.listAssemblyVersions(PROJECT_ID), [1, 2]);
    const first = await store.readAssemblyVersion(PROJECT_ID, 1);
    assert.equal(first.steps[0].targetRound, 18);
    assert.equal(first.finishingNotes, "第一版。");
  });
});

test("有部件还没跑出图解时整份拒绝，并点名", async () => {
  await withService({ tasks: [task("body", BODY_JOB)] }, async ({ service }) => {
    const error = await expectRejection(
      () => service.saveAssembly(PROJECT_ID, { steps: [STEP] }),
      "PATTERNS_INCOMPLETE"
    );
    assert.match(error.message, /head/);
    await expectRejection(() => service.getSuggestion(PROJECT_ID), "PATTERNS_INCOMPLETE");
  });
});

test("图解已过期时拒绝——照着被替换的图解写下的圈号可能指向不存在的位置", async () => {
  await withService({
    tasks: [
      task("body", BODY_JOB),
      task("head", HEAD_JOB, {
        invalidation: { stale: true, reasons: ["MODEL_STALE"], messages: ["模型已更新。"] }
      })
    ]
  }, async ({ service }) => {
    const error = await expectRejection(
      () => service.saveAssembly(PROJECT_ID, { steps: [STEP] }),
      "PATTERNS_STALE"
    );
    assert.match(error.message, /head/);
  });
});

test("没有已确认部件计划时拒绝", async () => {
  await withService({ plan: null }, async ({ service }) => {
    await expectRejection(() => service.getSuggestion(PROJECT_ID), "PART_PLAN_NOT_CONFIRMED");
    await expectRejection(
      () => service.saveAssembly(PROJECT_ID, { steps: [STEP] }),
      "PART_PLAN_NOT_CONFIRMED"
    );
  });
});

test("归档项目不能再改装配说明", async () => {
  await withService({ projectStatus: "archived" }, async ({ service }) => {
    await expectRejection(
      () => service.saveAssembly(PROJECT_ID, { steps: [STEP] }),
      "INVALID_STATE_TRANSITION"
    );
  });
});

test("刚保存的装配说明不过期", async () => {
  await withService({}, async ({ service }) => {
    await service.saveAssembly(PROJECT_ID, { steps: [STEP] });
    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.invalidation.stale, false);
    assert.deepEqual(latest.invalidation.reasons, []);
  });
});

test("图解重新生成后装配说明过期，并说清楚是哪个部件", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-assembly-stale-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "装配",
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
    createdAt: "2026-08-24T09:00:00.000Z",
    updatedAt: "2026-08-24T09:00:00.000Z"
  });

  // 可变的图解表：保存之后再改一份，模拟图解被重新生成。
  const jobs = {
    [BODY_JOB]: { pattern: pattern(20), patternSha256: "a".repeat(64) },
    [HEAD_JOB]: { pattern: pattern(12), patternSha256: "b".repeat(64) }
  };
  let counter = 0;
  const service = createAssemblyService({
    store,
    partPlanService: { getLatestConfirmed: async () => PLAN },
    partTaskService: {
      listTasks: async () => ({ items: [task("body", BODY_JOB), task("head", HEAD_JOB)] })
    },
    readPatternJob: async (jobId) => jobs[jobId] ?? null,
    newId: () => {
      counter += 1;
      return `${String(counter).padStart(8, "0")}-0000-4000-8000-000000000000`;
    },
    now: () => "2026-08-24T10:00:00.000Z"
  });

  try {
    await service.saveAssembly(PROJECT_ID, { steps: [STEP] });
    jobs[HEAD_JOB] = { pattern: pattern(14), patternSha256: "c".repeat(64) };

    const latest = await service.getLatest(PROJECT_ID);
    assert.equal(latest.invalidation.stale, true);
    assert.deepEqual(latest.invalidation.reasons, ["PATTERN_CHANGED"]);
    assert.match(latest.invalidation.messages[0], /head/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("还没写过装配说明时给出明确错误，不是一份空说明", async () => {
  await withService({}, async ({ service }) => {
    await expectRejection(() => service.getLatest(PROJECT_ID), "ASSEMBLY_NOT_FOUND");
    await expectRejection(() => service.getRevision(PROJECT_ID, 3), "ASSEMBLY_NOT_FOUND");
  });
});

test("读历史修订时同样给出失效判定", async () => {
  await withService({}, async ({ service }) => {
    await service.saveAssembly(PROJECT_ID, { steps: [STEP] });
    const first = await service.getRevision(PROJECT_ID, 1);
    assert.equal(first.assembly.revision, 1);
    assert.equal(typeof first.invalidation.stale, "boolean");
  });
});

test("只有一个部件时不需要任何步骤，它自己就是底座", async () => {
  await withService({
    plan: { ...PLAN, parts: [PLAN.parts[0]] },
    tasks: [task("body", BODY_JOB)]
  }, async ({ service }) => {
    const { assembly } = await service.saveAssembly(PROJECT_ID, { steps: [] });
    assert.equal(assembly.basePartId, "body");
    assert.deepEqual(assembly.steps, []);
  });
});
