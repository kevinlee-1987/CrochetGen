// D-08：BomRevision 落盘。不可变修订、锁定输入、可复算。
//
// 这一层要守住的是「这份 BOM 是怎么来的」——lockedInputs 里的每一项
// 都得能指回一个确定的东西，否则一份 BOM 就只是一堆没法复核的数字。

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCreativeProjectStore } from "../src/creative-project-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function bomRevision(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    id: "22222222-2222-4222-8222-222222222222",
    projectId: PROJECT_ID,
    revision: 1,
    bomFormulaVersion: "1.0.0",
    lockedInputs: {
      partPlanRevision: 6,
      patterns: [{
        partId: "body",
        jobId: "44444444-4444-4444-8444-444444444444",
        patternSha256: "a".repeat(64)
      }],
      materialProfiles: [{ id: "33333333-3333-4333-8333-333333333333", revision: 2 }],
      paletteRevision: 3, coefficientsSha256: "c".repeat(64)
    },
    items: [{
      kind: "yarn",
      paletteId: "orange",
      materialProfileId: "33333333-3333-4333-8333-333333333333",
      colorCode: "橙 402",
      partIds: ["body"],
      baseMetres: null,
      seamAllowanceMetres: null,
      wasteMetres: null,
      totalMetres: null,
      estimatedGrams: null,
      purchaseUnits: null,
      confidence: "D",
      missing: ["短针耗线系数（sc）尚无来源"]
    }],
    confidence: "D",
    status: "spec-incomplete",
    createdAt: "2026-08-24T10:00:00.000Z",
    ...overrides
  };
}

async function withStore(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-bom-store-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "BOM 存储",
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
    const written = await store.writeBomRevision(PROJECT_ID, bomRevision());
    assert.deepEqual(written, bomRevision());
    assert.deepEqual(await store.readBomRevision(PROJECT_ID, 1), bomRevision());
  });
});

test("同一个修订号不能写两次——修订是不可变的", async () => {
  await withStore(async ({ store }) => {
    await store.writeBomRevision(PROJECT_ID, bomRevision());
    // 换一份内容不同但同样合法的 BOM，仍然写不进同一个修订号。
    await expectRejection(
      () => store.writeBomRevision(PROJECT_ID, bomRevision({ createdAt: "2026-08-25T10:00:00.000Z" })),
      "BOM_REVISION_EXISTS"
    );
    // 旧修订原样还在，一个字段都没被改。
    assert.equal((await store.readBomRevision(PROJECT_ID, 1)).createdAt, "2026-08-24T10:00:00.000Z");
  });
});

test("产生校准后写成新修订，旧的仍然可读", async () => {
  await withStore(async ({ store }) => {
    await store.writeBomRevision(PROJECT_ID, bomRevision());
    const calibrated = bomRevision({
      revision: 2,
      confidence: "C",
      status: "uncalibrated",
      items: [{
        ...bomRevision().items[0],
        baseMetres: 1.8,
        seamAllowanceMetres: 0.3,
        wasteMetres: 0.09,
        totalMetres: 2.19,
        estimatedGrams: 1.095,
        purchaseUnits: 1,
        confidence: "C",
        missing: []
      }]
    });
    await store.writeBomRevision(PROJECT_ID, calibrated);

    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), [1, 2]);
    assert.equal((await store.readBomRevision(PROJECT_ID, 1)).confidence, "D", "旧修订不被重写");
    assert.equal((await store.readBomRevision(PROJECT_ID, 2)).confidence, "C");
  });
});

test("不合法的 BOM 拒绝写入，不落一份半对的数据", async () => {
  await withStore(async ({ store, dataDir }) => {
    // 置信 D 却给出了克数——这正是契约要堵的那条。
    await expectRejection(
      () => store.writeBomRevision(PROJECT_ID, bomRevision({
        items: [{ ...bomRevision().items[0], estimatedGrams: 86.4 }]
      })),
      "BOM_REVISION_INVALID"
    );
    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "bom");
    assert.deepEqual(await readdir(directory).catch(() => []), [], "校验失败不能留下文件");
  });
});

test("BOM 必须属于它所在的项目", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(
      () => store.writeBomRevision(PROJECT_ID, bomRevision({
        projectId: "99999999-9999-4999-8999-999999999999"
      })),
      "BOM_PROJECT_MISMATCH"
    );
  });
});

test("不存在的修订给出明确错误，不是空值", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(() => store.readBomRevision(PROJECT_ID, 7), "BOM_NOT_FOUND");
    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), []);
  });
});

test("数据损坏时报出来，不静默当成空", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeBomRevision(PROJECT_ID, bomRevision());
    const file = path.join(dataDir, "creative-projects", PROJECT_ID, "bom", "000001.json");
    await writeFile(file, "{ broken", "utf8");
    await expectRejection(() => store.readBomRevision(PROJECT_ID, 1), "BOM_CORRUPT");
  });
});

test("换一个 store 实例仍然能完整恢复", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeBomRevision(PROJECT_ID, bomRevision());
    const restarted = createCreativeProjectStore({ dataDir });
    assert.deepEqual(await restarted.readBomRevision(PROJECT_ID, 1), bomRevision());
    assert.deepEqual(await restarted.listBomRevisions(PROJECT_ID), [1]);
  });
});

test("锁定输入原样落盘——这份 BOM 靠它才可复核", async () => {
  await withStore(async ({ store }) => {
    const written = await store.writeBomRevision(PROJECT_ID, bomRevision());
    assert.equal(written.lockedInputs.patterns[0].patternSha256, "a".repeat(64));
    assert.equal(written.lockedInputs.partPlanRevision, 6);
    assert.equal(written.lockedInputs.paletteRevision, 3);
    assert.equal(written.bomFormulaVersion, "1.0.0");
  });
});

test("相同输入与公式版本落盘后逐字节相同", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeBomRevision(PROJECT_ID, bomRevision());
    await store.writeBomRevision(PROJECT_ID, bomRevision({ revision: 2 }));

    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "bom");
    const { readFile } = await import("node:fs/promises");
    const first = await readFile(path.join(directory, "000001.json"), "utf8");
    const second = await readFile(path.join(directory, "000002.json"), "utf8");
    // 只有修订号那一行不同，其余必须一模一样。
    assert.equal(
      first.replace('"revision": 1', '"revision": N'),
      second.replace('"revision": 2', '"revision": N')
    );
  });
});
