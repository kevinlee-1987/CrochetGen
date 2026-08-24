// E-02：称重记录落盘。
//
// 和 BomRevision、AssemblyVersion 同一道纪律：校验在写盘之前。
// 但这一层多一条只属于它的要求——**过期的记录永远保留原文**（ADR-006 第 6 条）。
// 它记的是一次真实发生过的称重；即使它所依据的图解已经变了，
// 那次称重本身仍然是事实。删掉或改写它，等于抹掉一条实验记录。

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCreativeProjectStore } from "../src/creative-project-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PROFILE_ID = "33333333-3333-4333-8333-333333333333";

function weighing(overrides = {}) {
  return {
    schemaVersion: "1.0.0",
    id: "22222222-2222-4222-8222-222222222222",
    projectId: PROJECT_ID,
    revision: 1,
    lockedInputs: {
      bomRevision: 3,
      partPlanRevision: 6,
      paletteRevision: 4,
      patterns: [
        { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64) }
      ],
      materialProfiles: [{ id: PROFILE_ID, revision: 2 }]
    },
    testerName: "王老师",
    weighedAt: "2026-08-24T10:00:00.000Z",
    scale: { precisionGrams: 0.1, model: "某电子秤" },
    colors: [{
      paletteId: "orange",
      materialProfileId: PROFILE_ID,
      startGrams: 100,
      remainingGrams: 42.6,
      consumedGrams: 57.4,
      consumedMetres: null,
      includesSeaming: true,
      reworkGrams: 0
    }],
    stuffing: { consumedGrams: 31.2, stuffingLevel: "standard" },
    outcome: "completed",
    status: "pending-review",
    notes: "",
    createdAt: "2026-08-24T10:00:00.000Z",
    ...overrides
  };
}

async function withStore(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-weighing-store-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "称重存储",
    status: "draft",
    activeWorkspace: "creative",
    activeConversationId: null,
    activeDesignRevision: null,
    confirmedDesignRevision: null,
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
  try {
    await run({ store, dataDir });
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

test("写入后能原样读回来", async () => {
  await withStore(async ({ store }) => {
    const written = await store.writeTrialWeighing(PROJECT_ID, weighing());
    assert.deepEqual(written, weighing());
    assert.deepEqual(await store.readTrialWeighing(PROJECT_ID, 1), weighing());
  });
});

test("同一个修订号不能写两次——一次称重记下来就不再改", async () => {
  await withStore(async ({ store }) => {
    await store.writeTrialWeighing(PROJECT_ID, weighing());
    await expectRejection(
      () => store.writeTrialWeighing(PROJECT_ID, weighing({ testerName: "李老师" })),
      "TRIAL_WEIGHING_EXISTS"
    );
    assert.equal((await store.readTrialWeighing(PROJECT_ID, 1)).testerName, "王老师");
  });
});

test("复核结论写成新修订，原始记录一个字段都不动", async () => {
  await withStore(async ({ store }) => {
    await store.writeTrialWeighing(PROJECT_ID, weighing());
    await store.writeTrialWeighing(PROJECT_ID, weighing({ revision: 2, status: "accepted" }));

    assert.deepEqual(await store.listTrialWeighings(PROJECT_ID), [1, 2]);
    const original = await store.readTrialWeighing(PROJECT_ID, 1);
    assert.equal(original.status, "pending-review", "原始那一版仍然是待复核");
    assert.equal((await store.readTrialWeighing(PROJECT_ID, 2)).status, "accepted");
  });
});

test("不合法的记录拒绝写入，不落一份半对的数据", async () => {
  await withStore(async ({ store, dataDir }) => {
    // 剩余重量抄错一位：自动相减会把它变成一个正常的消耗量，这里必须拦下。
    await expectRejection(
      () => store.writeTrialWeighing(PROJECT_ID, weighing({
        colors: [{ ...weighing().colors[0], remainingGrams: 24.6 }]
      })),
      "TRIAL_WEIGHING_INVALID"
    );
    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "trial-weighings");
    assert.deepEqual(await readdir(directory).catch(() => []), [], "校验失败不能留下文件");
  });
});

test("缺口径声明的记录也拒绝写入", async () => {
  await withStore(async ({ store }) => {
    const { includesSeaming, ...withoutScope } = weighing().colors[0];
    await expectRejection(
      () => store.writeTrialWeighing(PROJECT_ID, weighing({ colors: [withoutScope] })),
      "TRIAL_WEIGHING_INVALID"
    );
  });
});

test("称重记录必须属于它所在的项目", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(
      () => store.writeTrialWeighing(PROJECT_ID, weighing({
        projectId: "99999999-9999-4999-8999-999999999999"
      })),
      "TRIAL_WEIGHING_PROJECT_MISMATCH"
    );
  });
});

test("不存在的修订给出明确错误，不是空值", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(() => store.readTrialWeighing(PROJECT_ID, 5), "TRIAL_WEIGHING_NOT_FOUND");
    assert.deepEqual(await store.listTrialWeighings(PROJECT_ID), []);
  });
});

test("数据损坏时报出来，不静默当成空", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeTrialWeighing(PROJECT_ID, weighing());
    const file = path.join(dataDir, "creative-projects", PROJECT_ID, "trial-weighings", "000001.json");
    await writeFile(file, "{ broken", "utf8");
    await expectRejection(() => store.readTrialWeighing(PROJECT_ID, 1), "TRIAL_WEIGHING_CORRUPT");
  });
});

test("换一个 store 实例仍然能完整恢复", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeTrialWeighing(PROJECT_ID, weighing());
    await store.writeTrialWeighing(PROJECT_ID, weighing({ revision: 2 }));
    const restarted = createCreativeProjectStore({ dataDir });
    assert.deepEqual(await restarted.readTrialWeighing(PROJECT_ID, 1), weighing());
    assert.deepEqual(await restarted.listTrialWeighings(PROJECT_ID), [1, 2]);
  });
});

test("称重、装配与 BOM 各存各的，互不覆盖", async () => {
  await withStore(async ({ store }) => {
    await store.writeTrialWeighing(PROJECT_ID, weighing());
    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), []);
    assert.deepEqual(await store.listAssemblyVersions(PROJECT_ID), []);
    assert.deepEqual(await store.listTrialWeighings(PROJECT_ID), [1]);
  });
});

test("锁定输入原样落盘——这次称重靠它才可复核", async () => {
  await withStore(async ({ store }) => {
    const written = await store.writeTrialWeighing(PROJECT_ID, weighing());
    assert.equal(written.lockedInputs.bomRevision, 3);
    assert.equal(written.lockedInputs.patterns[0].patternSha256, "a".repeat(64));
    assert.deepEqual(written.lockedInputs.materialProfiles, [{ id: PROFILE_ID, revision: 2 }]);
  });
});

test("口径与称的精度原样落盘，一个都不许丢", async () => {
  await withStore(async ({ store }) => {
    const written = await store.writeTrialWeighing(PROJECT_ID, weighing({
      colors: [{ ...weighing().colors[0], includesSeaming: false, reworkGrams: 4.2 }]
    }));
    // 这三个字段决定了这条记录能不能和别的记录放在一起汇总。
    assert.equal(written.colors[0].includesSeaming, false);
    assert.equal(written.colors[0].reworkGrams, 4.2);
    assert.equal(written.scale.precisionGrams, 0.1);
  });
});

test("落盘文件是可读的 JSON，字段顺序稳定", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeTrialWeighing(PROJECT_ID, weighing());
    await store.writeTrialWeighing(PROJECT_ID, weighing({ revision: 2 }));
    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "trial-weighings");
    const first = await readFile(path.join(directory, "000001.json"), "utf8");
    const second = await readFile(path.join(directory, "000002.json"), "utf8");
    // 只有修订号那一行不同，其余必须一模一样——这条记录要能用 diff 复核。
    assert.equal(
      first.replace('"revision": 1', '"revision": N'),
      second.replace('"revision": 2', '"revision": N')
    );
  });
});
