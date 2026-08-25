import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CREATIVE_PROJECT_NOT_FOUND_MESSAGE,
  createCreativeProjectStore
} from "../src/creative-project-store.mjs";
import { createCreativeProjectService } from "../src/creative-project-service.mjs";

const ALICE = "alice";
const BOB = "bob";
const ALICE_PROJECT = "11111111-1111-4111-8111-111111111111";
const LEGACY_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const LEGACY_B = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";
const CORRUPT_ID = "cccccccc-1111-4111-8111-cccccccccccc";
const HEADLESS_ID = "dddddddd-1111-4111-8111-dddddddddddd";
const MISSING_ID = "eeeeeeee-1111-4111-8111-eeeeeeeeeeee";

function project(id, overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    id,
    name: `项目 ${id.slice(0, 4)}`,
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
    createdAt: "2026-08-23T01:00:00.000Z",
    updatedAt: "2026-08-23T01:00:00.000Z",
    ...overrides
  };
}

// 直接把记录摆到盘上，绕开 store 的写入路径：迁移前的老数据、写坏的数据
// 本来就不是 store 写出来的，用 store 造反而造不出来。
async function seed(dataDir, id, contents) {
  const directory = path.join(dataDir, "creative-projects", id);
  await mkdir(directory, { recursive: true });
  if (contents !== undefined) {
    await writeFile(path.join(directory, "project.json"), contents, "utf8");
  }
  return directory;
}

async function withDataDir(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-tenancy-"));
  try {
    return await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function multiStore(dataDir, owner) {
  const current = { id: owner };
  const store = createCreativeProjectStore({
    dataDir,
    mode: "multi",
    currentOwnerId: () => current.id
  });
  return { store, current };
}

test("取别人的设计修订与取一个根本不存在的项目，必须给出同一个错误码", async () => {
  await withDataDir(async (dataDir) => {
    const { store, current } = multiStore(dataDir, ALICE);
    const service = createCreativeProjectService({ store });
    await store.createProject(project(ALICE_PROJECT));

    current.id = BOB;
    const forOthers = await service.getDesignRevision(ALICE_PROJECT, 1).then(
      () => null,
      (error) => ({ code: error.code, message: error.message })
    );
    const forMissing = await service.getDesignRevision(MISSING_ID, 1).then(
      () => null,
      (error) => ({ code: error.code, message: error.message })
    );

    assert.ok(forOthers, "别人的项目不该读得出来");
    assert.ok(forMissing, "不存在的项目不该读得出来");
    // 逐字段相同：只要两条 404 有任何一处不一样，这个接口就是一台
    // 「这个 id 是不是真的存在」的预言机，随便一个登录用户都能拿它枚举全站项目。
    assert.deepEqual(forOthers, forMissing);
    assert.equal(forOthers.code, "CREATIVE_PROJECT_NOT_FOUND");
  });
});

test("列出别人的设计修订，同样不能泄漏「这个项目存在」", async () => {
  await withDataDir(async (dataDir) => {
    const { store, current } = multiStore(dataDir, ALICE);
    const service = createCreativeProjectService({ store });
    await store.createProject(project(ALICE_PROJECT));

    current.id = BOB;
    const forOthers = await service.listDesignRevisions(ALICE_PROJECT).then(
      () => null,
      (error) => ({ code: error.code, message: error.message })
    );
    const forMissing = await service.listDesignRevisions(MISSING_ID).then(
      () => null,
      (error) => ({ code: error.code, message: error.message })
    );
    assert.deepEqual(forOthers, forMissing);
  });
});

test("归属未知的老数据只报一个待指派的计数，不把 id 摊给当前登录者", async () => {
  await withDataDir(async (dataDir) => {
    const { store } = multiStore(dataDir, ALICE);
    await seed(dataDir, LEGACY_A, JSON.stringify(project(LEGACY_A)));
    await seed(dataDir, LEGACY_B, JSON.stringify(project(LEGACY_B)));

    const listed = await store.listProjects({ ownerId: ALICE });

    assert.deepEqual(listed.items, []);
    assert.equal(listed.total, 0);
    // 老数据不静默消失（有计数），但也不指名（没有 id）——
    // 报 id 就等于告诉一个陌生人「全站有这几个项目」。
    assert.deepEqual(listed.diagnostics, []);
    assert.equal(listed.unattributed.ownerMissing, 2);
    assert.equal(listed.unattributed.unreadable, 0);
    assert.equal(JSON.stringify(listed).includes(LEGACY_A), false, "整份响应里不能出现老数据的 id");
    assert.equal(JSON.stringify(listed).includes(LEGACY_B), false, "整份响应里不能出现老数据的 id");
  });
});

test("读不出归属的记录既不指名也不混进老数据的计数，单独算一类", async () => {
  await withDataDir(async (dataDir) => {
    const { store } = multiStore(dataDir, ALICE);
    await store.createProject(project(ALICE_PROJECT));
    await seed(dataDir, CORRUPT_ID, `{"id":"${CORRUPT_ID}","ownerId":"${BOB}"`);
    await seed(dataDir, HEADLESS_ID, undefined);
    await seed(dataDir, LEGACY_A, JSON.stringify(project(LEGACY_A)));

    const listed = await store.listProjects({ ownerId: ALICE });

    assert.deepEqual(listed.items.map(({ id }) => id), [ALICE_PROJECT]);
    assert.deepEqual(listed.diagnostics, []);
    // 「没记归属」和「读不出」不是一回事：前者人工指派就能救，后者要先修数据。
    // 用一个数兼表两者，等于把「不知道」和「不适用」揉进同一个格子。
    assert.equal(listed.unattributed.ownerMissing, 1);
    assert.equal(listed.unattributed.unreadable, 2);
    const serialized = JSON.stringify(listed);
    for (const leaked of [CORRUPT_ID, HEADLESS_ID, LEGACY_A]) {
      assert.equal(serialized.includes(leaked), false, `不能泄漏 ${leaked}`);
    }
  });
});

test("别人的项目就算 project.json 是坏的，也只能回「不存在」", async () => {
  await withDataDir(async (dataDir) => {
    const { store } = multiStore(dataDir, ALICE);
    await seed(dataDir, CORRUPT_ID, `{"id":"${CORRUPT_ID}","ownerId":"${BOB}"`);

    const forCorrupt = await store.readProject(CORRUPT_ID).then(
      () => null,
      (error) => ({ code: error.code, message: error.message })
    );
    const forMissing = await store.readProject(MISSING_ID).then(
      () => null,
      (error) => ({ code: error.code, message: error.message })
    );
    // 归属读不出来就判不了这条记录是谁的，也就判不了能不能承认它存在。
    // 不知道时说不知道：一律回「不存在」。
    assert.deepEqual(forCorrupt, forMissing);
  });
});

test("单用户模式下没有归属这个维度，列表里连待指派的格子都不该出现", async () => {
  await withDataDir(async (dataDir) => {
    const store = createCreativeProjectStore({ dataDir });
    await store.createProject(project(ALICE_PROJECT));
    await seed(dataDir, CORRUPT_ID, "{broken");

    const listed = await store.listProjects({ ownerId: "__local__" });

    // 缺这个字段＝「不适用」，值为 0 ＝「有这个维度，眼下没有待处理的」。
    // 两者不能用同一个表示，所以单用户模式下这个字段根本不存在。
    assert.equal(Object.hasOwn(listed, "unattributed"), false);
    assert.deepEqual(listed.items.map(({ id }) => id), [ALICE_PROJECT]);
    // 单用户模式下这台机器只有一个使用者，坏记录必然是他的，指名报出来才修得了。
    assert.deepEqual(listed.diagnostics, [{ projectId: CORRUPT_ID, code: "CREATIVE_PROJECT_CORRUPT" }]);
  });
});

test("待指派与读不出的记录有一个指名的管理入口，数据不会静默消失", async () => {
  await withDataDir(async (dataDir) => {
    const { store } = multiStore(dataDir, ALICE);
    await store.createProject(project(ALICE_PROJECT));
    await seed(dataDir, LEGACY_A, JSON.stringify(project(LEGACY_A)));
    await seed(dataDir, CORRUPT_ID, "{broken");

    const pending = await store.listUnattributedProjects();

    assert.deepEqual(pending.ownerMissing, [LEGACY_A]);
    assert.deepEqual(pending.unreadable, [{ projectId: CORRUPT_ID, code: "CREATIVE_PROJECT_CORRUPT" }]);
    // 已经有主的项目不在这份清单里：它不需要人工处理。
    assert.equal(JSON.stringify(pending).includes(ALICE_PROJECT), false);
  });
});

test("单用户模式下读一个不存在项目的设计修订，错误码仍是 DESIGN_REVISION_NOT_FOUND", async () => {
  await withDataDir(async (dataDir) => {
    const store = createCreativeProjectStore({ dataDir });
    const service = createCreativeProjectService({ store });
    await store.createProject(project(ALICE_PROJECT));

    // 多租户下那道额外的读是为了堵「这个项目 id 存不存在」的预言机；
    // 单用户模式这台机器上根本没有别人可枚举，预言机也就无从谈起。
    // 为一个不存在的威胁改错误码，等于凭空改掉改造前的接口行为。
    const forMissing = await service.getDesignRevision(MISSING_ID, 1).then(
      () => null,
      (error) => error.code
    );
    const forExisting = await service.getDesignRevision(ALICE_PROJECT, 1).then(
      () => null,
      (error) => error.code
    );
    assert.equal(forMissing, "DESIGN_REVISION_NOT_FOUND");
    assert.equal(forExisting, "DESIGN_REVISION_NOT_FOUND");
  });
});

test("store 与 web 兜底的「找不到」必须是同一句中文，一字不差", async () => {
  await withDataDir(async (dataDir) => {
    const store = createCreativeProjectStore({ dataDir });
    const message = await store.readProject(MISSING_ID).then(() => null, (error) => error.message);
    // 这句话是唯一的一句：同一个 404 由 store 抛出还是由 web 层兜底，用户看到的必须一样，
    // 不然「哪一句」就成了另一台预言机（还顺带把英文漏给了中文界面）。
    assert.equal(message, "创意项目或请求的项目资源不存在。");
    assert.equal(CREATIVE_PROJECT_NOT_FOUND_MESSAGE, message);
    const webServer = await readFile(new URL("../src/web-server.mjs", import.meta.url), "utf8");
    assert.ok(
      webServer.includes(`"${message}"`) || webServer.includes("CREATIVE_PROJECT_NOT_FOUND_MESSAGE"),
      "web 层的兜底文案与 store 的已经不是同一句了"
    );
  });
});

test("store 抛给用户看的「找不到」一律是中文，不留英文", async () => {
  await withDataDir(async (dataDir) => {
    const store = createCreativeProjectStore({ dataDir });
    await store.createProject(project(ALICE_PROJECT));
    const messages = await Promise.all([
      store.readDesignRevision(ALICE_PROJECT, 1).then(() => "", (error) => error.message),
      store.readProject("not-a-uuid").then(() => "", (error) => error.message),
      store.readConversation(ALICE_PROJECT, MISSING_ID).then(() => "", (error) => error.message)
    ]);
    for (const message of messages) {
      assert.ok(message.length > 0);
      assert.ok(/[一-龥]/.test(message), `这句还是英文：${message}`);
    }
  });
});

test("归属未知的项目可以被指派 ownerId，指派后就归到那个人名下", async () => {
  await withDataDir(async (dataDir) => {
    const { store } = multiStore(dataDir, ALICE);
    const before = project(LEGACY_A);
    await seed(dataDir, LEGACY_A, JSON.stringify(before));

    assert.deepEqual((await store.listUnattributedProjects()).ownerMissing, [LEGACY_A]);
    const assigned = await store.assignProjectOwner(LEGACY_A, BOB);

    assert.equal(assigned.ownerId, BOB);
    // 指派只补一个归属字段，不是一次内容改动：其余字段（含 updatedAt）一个都不能动，
    // 否则这条老记录会凭空跳到列表最前面，看起来像有人刚改过它。
    assert.deepEqual({ ...assigned, ownerId: undefined }, { ...before, ownerId: undefined });
    assert.deepEqual((await store.listUnattributedProjects()).ownerMissing, []);
    assert.deepEqual((await store.listProjects({ ownerId: ALICE })).items, []);
    assert.deepEqual((await store.listProjects({ ownerId: BOB })).items.map(({ id }) => id), [LEGACY_A]);
  });
});

test("已经有主、不属于任何人、读不出、不存在——四种拒绝不能揉成同一种", async () => {
  await withDataDir(async (dataDir) => {
    const { store } = multiStore(dataDir, ALICE);
    await store.createProject(project(ALICE_PROJECT));
    await seed(dataDir, HEADLESS_ID, JSON.stringify({ ...project(HEADLESS_ID), ownerId: null }));
    await seed(dataDir, CORRUPT_ID, "{broken");

    const codeOf = (promise) => promise.then(() => null, (error) => error.code);
    // 已经有主的记录被「指派」等于悄悄换主，那是越权，不是补数据。
    assert.equal(await codeOf(store.assignProjectOwner(ALICE_PROJECT, BOB)), "CREATIVE_PROJECT_OWNER_ALREADY_SET");
    // 「不属于任何人」是写的时候就断定的不适用，不是「还不知道归谁」。
    assert.equal(await codeOf(store.assignProjectOwner(HEADLESS_ID, BOB)), "CREATIVE_PROJECT_OWNER_NOT_APPLICABLE");
    // 读不出的记录要先修数据，指派它等于往一份读不懂的记录上再写一层。
    assert.equal(await codeOf(store.assignProjectOwner(CORRUPT_ID, BOB)), "CREATIVE_PROJECT_CORRUPT");
    assert.equal(await codeOf(store.assignProjectOwner(MISSING_ID, BOB)), "CREATIVE_PROJECT_NOT_FOUND");
    // ownerId 本身也要过校验，否则指派工具能一把写出一条谁也读不了的记录。
    assert.equal(await codeOf(store.assignProjectOwner(LEGACY_A, " bob")), "OWNER_ID_INVALID");
  });
});

test("单用户模式下攒的记录没有归属，指派清单必须列得出来——迁移工具靠它", async () => {
  await withDataDir(async (dataDir) => {
    const store = createCreativeProjectStore({ dataDir });
    await store.createProject(project(ALICE_PROJECT));
    await seed(dataDir, CORRUPT_ID, "{broken");

    // 单用户模式不给记录盖归属，所以盘上这些记录在多租户视角下全是「待指派」。
    // 清单在单用户模式下回空，等于告诉迁移工具「没什么要处理的」——那是错误答案，不是空答案。
    const pending = await store.listUnattributedProjects();
    assert.deepEqual(pending.ownerMissing, [ALICE_PROJECT]);
    assert.deepEqual(pending.unreadable, [{ projectId: CORRUPT_ID, code: "CREATIVE_PROJECT_CORRUPT" }]);
  });
});

test("单用户模式下多租户时期写下的数据不该消失", async () => {
  await withDataDir(async (dataDir) => {
    const store = createCreativeProjectStore({ dataDir });
    await seed(dataDir, ALICE_PROJECT, JSON.stringify({ ...project(ALICE_PROJECT), ownerId: BOB }));

    const listed = await store.listProjects({ ownerId: "__local__" });
    assert.deepEqual(listed.items.map(({ id }) => id), [ALICE_PROJECT]);
    assert.equal((await store.readProject(ALICE_PROJECT)).ownerId, BOB);
  });
});

test("「不属于任何人」和 ownerId 写坏的记录，两个 store 在单用户模式下必须给同一个答案", async () => {
  await withDataDir(async (dataDir) => {
    const store = createCreativeProjectStore({ dataDir });
    await seed(dataDir, HEADLESS_ID, JSON.stringify({ ...project(HEADLESS_ID), ownerId: null }));
    await seed(dataDir, CORRUPT_ID, JSON.stringify({ ...project(CORRUPT_ID), ownerId: 42 }));

    const listed = await store.listProjects({ ownerId: "__local__" });
    // legacy-store 单用户模式的规则：「不属于任何人」谁也读不到，ownerId 写坏了要吵。
    // 同一份数据在两个 store 里一半可见一半不见，就是归属规则被复制成了两份。
    assert.deepEqual(listed.items, []);
    assert.deepEqual(listed.diagnostics, [{ projectId: CORRUPT_ID, code: "OWNER_ID_INVALID" }]);
  });
});
