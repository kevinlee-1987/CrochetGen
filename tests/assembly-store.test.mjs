// D-10：AssemblyVersion 落盘。
//
// 和 BomRevision 同一道纪律：校验在写盘之前。一份装不起来的说明落了盘，
// 就会跟着项目包一起交到照着做的人手里，而那时已经钩完了。

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCreativeProjectStore } from "../src/creative-project-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function assemblyVersion(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    id: "22222222-2222-4222-8222-222222222222",
    projectId: PROJECT_ID,
    revision: 1,
    lockedInputs: {
      partPlanRevision: 6,
      patterns: [
        { partId: "body", jobId: "44444444-4444-4444-8444-444444444444", patternSha256: "a".repeat(64), roundCount: 20 },
        { partId: "head", jobId: "55555555-5555-4555-8555-555555555555", patternSha256: "b".repeat(64), roundCount: 12 }
      ]
    },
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
      instructions: "把头对准身体顶端，用主体色线沿一圈藏针缝合。"
    }],
    finishingNotes: "缝合后整形，藏好所有线头。",
    createdAt: "2026-08-24T10:00:00.000Z",
    ...overrides
  };
}

async function withStore(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-assembly-store-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "装配存储",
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
}

test("写入后能原样读回来", async () => {
  await withStore(async ({ store }) => {
    const written = await store.writeAssemblyVersion(PROJECT_ID, assemblyVersion());
    assert.deepEqual(written, assemblyVersion());
    assert.deepEqual(await store.readAssemblyVersion(PROJECT_ID, 1), assemblyVersion());
  });
});

test("同一个修订号不能写两次", async () => {
  await withStore(async ({ store }) => {
    await store.writeAssemblyVersion(PROJECT_ID, assemblyVersion());
    await expectRejection(
      () => store.writeAssemblyVersion(PROJECT_ID, assemblyVersion({ finishingNotes: "改了一句。" })),
      "ASSEMBLY_VERSION_EXISTS"
    );
    assert.equal(
      (await store.readAssemblyVersion(PROJECT_ID, 1)).finishingNotes,
      "缝合后整形，藏好所有线头。"
    );
  });
});

test("不合法的装配说明拒绝写入，不落一份半对的数据", async () => {
  await withStore(async ({ store, dataDir }) => {
    // 圈号超出 body 的 20 圈——照着做的人翻遍图解也找不到那一圈。
    await expectRejection(
      () => store.writeAssemblyVersion(PROJECT_ID, assemblyVersion({
        steps: [{ ...assemblyVersion().steps[0], targetRound: 21 }]
      })),
      "ASSEMBLY_VERSION_INVALID"
    );
    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "assembly");
    assert.deepEqual(await readdir(directory).catch(() => []), [], "校验失败不能留下文件");
  });
});

test("装配说明必须属于它所在的项目", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(
      () => store.writeAssemblyVersion(PROJECT_ID, assemblyVersion({
        projectId: "99999999-9999-4999-8999-999999999999"
      })),
      "ASSEMBLY_PROJECT_MISMATCH"
    );
  });
});

test("不存在的修订给出明确错误，不是空值", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(() => store.readAssemblyVersion(PROJECT_ID, 3), "ASSEMBLY_NOT_FOUND");
    assert.deepEqual(await store.listAssemblyVersions(PROJECT_ID), []);
  });
});

test("数据损坏时报出来，不静默当成空", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeAssemblyVersion(PROJECT_ID, assemblyVersion());
    const file = path.join(dataDir, "creative-projects", PROJECT_ID, "assembly", "000001.json");
    await writeFile(file, "{ broken", "utf8");
    await expectRejection(() => store.readAssemblyVersion(PROJECT_ID, 1), "ASSEMBLY_CORRUPT");
  });
});

test("换一个 store 实例仍然能完整恢复", async () => {
  await withStore(async ({ store, dataDir }) => {
    await store.writeAssemblyVersion(PROJECT_ID, assemblyVersion());
    await store.writeAssemblyVersion(PROJECT_ID, assemblyVersion({ revision: 2 }));
    const restarted = createCreativeProjectStore({ dataDir });
    assert.deepEqual(await restarted.readAssemblyVersion(PROJECT_ID, 1), assemblyVersion());
    assert.deepEqual(await restarted.listAssemblyVersions(PROJECT_ID), [1, 2]);
  });
});

test("装配与 BOM 各存各的，互不覆盖", async () => {
  await withStore(async ({ store }) => {
    await store.writeAssemblyVersion(PROJECT_ID, assemblyVersion());
    assert.deepEqual(await store.listBomRevisions(PROJECT_ID), [], "BOM 目录不该被装配写进去");
    assert.deepEqual(await store.listAssemblyVersions(PROJECT_ID), [1]);
  });
});
