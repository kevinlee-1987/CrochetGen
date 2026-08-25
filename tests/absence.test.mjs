// 「这东西还不存在」和「这东西存在但坏了」必须分得开。
//
// 这一组守的是一个反复出现的坑：读一份可能还没有的记录时随手挂一句
// `.catch(() => null)`，于是**记录坏了**也被读成**记录不存在**，
// 下游据此给出一个看起来完全正常、其实是编出来的答案。
//
// 最贵的一处是项目包：一条读不出来的已采信称重，会让包里写着
// 「这个项目没做过试钩」——而用户正拿着这份包照着钩。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { absentTo, isAbsence } from "../src/absence.mjs";
import { createCreativeProjectStore } from "../src/creative-project-store.mjs";
import { createProjectPackageService } from "../src/project-package-service.mjs";

const failing = (code) => async () => {
  const error = new Error(code);
  error.code = code;
  throw error;
};

test("判据是仓库既有的命名约定：只有 *_NOT_FOUND 才是「还没有」", () => {
  for (const code of ["TRIAL_WEIGHING_NOT_FOUND", "BOM_NOT_FOUND", "MODEL_ASSET_NOT_FOUND"]) {
    assert.equal(isAbsence({ code }), true, code);
  }
  for (const code of ["TRIAL_WEIGHING_CORRUPT", "MODEL_ASSET_CORRUPTED", "INVALID_STORE_DIRECTORY"]) {
    assert.equal(isAbsence({ code }), false, code);
  }
  // 没有 code 的普通异常（EACCES 之类被包了一层的、或者干脆是个 TypeError）
  // 一律不是「还没有」——**不认识就不能当成不存在**，那正是要防的方向。
  assert.equal(isAbsence(new TypeError("boom")), false);
  assert.equal(isAbsence(undefined), false);
});

test("absentTo 只接住「还没有」，其余原样抛出去", async () => {
  assert.equal(await Promise.reject(Object.assign(new Error("x"), { code: "BOM_NOT_FOUND" }))
    .catch(absentTo(null)), null);
  const kept = await Promise.reject(Object.assign(new Error("x"), { code: "BOM_CORRUPT" }))
    .catch(absentTo(null))
    .then(() => null, (error) => error);
  assert.equal(kept?.code, "BOM_CORRUPT", "坏了必须抛出去，不能变成 null");
});

// ---- 代价最重的那一处 ----

async function packageService(overrides) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-absence-"));
  const store = createCreativeProjectStore({ dataDir });
  const projectId = "11111111-1111-4111-8111-111111111111";
  await store.createProject({
    schemaVersion: "2.0.0",
    id: projectId,
    name: "小狐狸",
    status: "designing",
    activeWorkspace: "creative",
    activeConversationId: null,
    activeDesignRevision: 1,
    confirmedDesignRevision: 1,
    downstreamState: {},
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z"
  });
  return {
    dataDir,
    projectId,
    service: createProjectPackageService({
      store: { ...store, readDesignRevision: async () => ({ revision: 1, name: "小狐狸", palette: [] }) },
      partPlanService: {
        getLatestConfirmed: async () => ({
          revision: 1,
          designRevision: 1,
          conceptAssetId: "99999999-9999-4999-8999-999999999999",
          parts: [{
            id: "body", name: "身体", quantity: 1,
            construction: "crochet", paletteId: "orange", parentPartId: null
          }]
        })
      },
      partTaskService: { listTasks: async () => ({ items: [] }) },
      paletteService: { getPalette: failing("PALETTE_NOT_FOUND") },
      assemblyService: { getLatest: failing("ASSEMBLY_NOT_FOUND") },
      bomService: { getLatest: failing("BOM_NOT_FOUND") },
      readPatternJob: async () => null,
      now: () => "2026-08-25T00:00:00.000Z",
      ...overrides
    })
  };
}

test("**一条读不出来的称重不许变成「这个项目没做过试钩」**——用户正拿着这份包照着钩", async () => {
  const { dataDir, projectId, service } = await packageService({
    listTrialWeighings: failing("TRIAL_WEIGHING_CORRUPT")
  });
  try {
    const error = await service.getPackage(projectId).then(() => null, (caught) => caught);
    assert.ok(error, "读不出来必须说出来，不能安静地给一份看起来完整的包");
    assert.equal(error.code, "TRIAL_WEIGHING_CORRUPT");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("而「还没有做过试钩」照常是空清单——这一条不能被上面那条误伤", async () => {
  const { dataDir, projectId, service } = await packageService({
    listTrialWeighings: failing("TRIAL_WEIGHING_NOT_FOUND")
  });
  try {
    const result = await service.getPackage(projectId);
    // 断言的是「不报错」本身：上面那条修复不能把「还没做过试钩」也变成故障。
    assert.ok(result, "没做过试钩是正常状态，不该报错");
    assert.equal(JSON.stringify(result).includes("TRIAL_WEIGHING"), false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
