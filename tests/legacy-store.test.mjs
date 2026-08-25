// Phase 0 老数据的收口层。
//
// 这三类数据（试钩档案、多部件项目、生成任务）的路径原本内联在 web-server.mjs 里，
// 散在十来处。加租户之前先把它们收进一个 store：不是为了好看，是因为
// **散着的路径没法在结构上强制过滤**——每加一处路由就多一次「记得带 ownerId」的机会，
// 而漏一次就是跨租户泄漏。收口之后，「列全部」这个调用方式在类型上就不存在了。
//
// 这一步只搬家，不改行为：排序、ENOENT 返回空、坏 JSON 当作不存在、
// 列表只回前 50 条，全部照 web-server.mjs 原样。

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LegacyStoreError, createLegacyStore } from "../src/legacy-store.mjs";
import { LOCAL_OWNER_ID, sameOwner } from "../src/ownership.mjs";

async function temporaryDataDir() {
  return mkdtemp(path.join(os.tmpdir(), "legacy-store-"));
}

async function store(mode = "single") {
  const dataDir = await temporaryDataDir();
  return { dataDir, store: createLegacyStore({ dataDir, mode }) };
}

const PROFILE_FIELDS = {
  name: "白棉线 3.0",
  testerName: "Kevin",
  yarnName: "milk cotton",
  hookSizeMm: 3,
  stitchesPer10cm: 24,
  roundsPer10cm: 28,
  stuffingLevel: "standard",
  materialSpec: null
};

/** 直接往盘上放一份记录，用来造「老数据」和「别人的数据」这两种前置条件。 */
async function seedJson(filePath, record) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

test("**列表缺 ownerId 就抛**——四处枚举入口都没有「不过滤」这个调用方式", async () => {
  const { store: legacy } = await store();
  for (const call of [
    () => legacy.listTrialProfiles({}),
    () => legacy.listTrialProfiles({ ownerId: "" }),
    () => legacy.listMultiPartProjects({}),
    () => legacy.listJobs({ resolveJob: async () => null })
  ]) {
    await assert.rejects(call, (error) => error.code === "OWNER_ID_REQUIRED");
  }
});

test("写入缺 ownerId 也要抛——新记录绝不能一落盘就是「老数据」", async () => {
  const { store: legacy } = await store();
  await assert.rejects(
    () => legacy.createTrialProfile({ fields: PROFILE_FIELDS }),
    (error) => error.code === "OWNER_ID_REQUIRED"
  );
  await assert.rejects(
    () => legacy.writeMultiPartProject({ id: "p", updatedAt: "2026-01-01T00:00:00.000Z" }),
    (error) => error.code === "OWNER_ID_REQUIRED"
  );
  await assert.rejects(
    () => legacy.writeJobRecord("11111111-1111-4111-8111-111111111111", { id: "x" }),
    (error) => error.code === "OWNER_ID_REQUIRED"
  );
});

test("「不知道」和「不适用」是两种缺失，行为必须不同——不能归一成同一个 null", async () => {
  const unknownId = "11111111-1111-4111-8111-111111111111";
  const noneId = "22222222-2222-4222-8222-222222222222";
  for (const mode of ["single", "multi"]) {
    const { dataDir, store: legacy } = await store(mode);
    // 字段缺失＝不知道（老数据）；显式 null＝写记录时就断定它不属于任何人。
    await seedJson(path.join(dataDir, "trial-profiles", `${unknownId}.json`), { id: unknownId, updatedAt: "2026-02-01T00:00:00.000Z" });
    await seedJson(path.join(dataDir, "trial-profiles", `${noneId}.json`), { id: noneId, ownerId: null, updatedAt: "2026-01-01T00:00:00.000Z" });

    const listed = await legacy.listTrialProfiles({ ownerId: LOCAL_OWNER_ID });
    // 「不适用」在哪种模式下都不属于任何人；它也不该进 diagnostics 让人去指派归属。
    assert.equal(listed.items.some(({ id }) => id === noneId), false, `${mode} 模式下「不适用」不该归给任何人`);
    assert.equal(listed.diagnostics.some(({ id }) => id === noneId), false);
    if (mode === "single") {
      assert.deepEqual(listed.items.map(({ id }) => id), [unknownId], "本机模式下老数据照常可用");
      assert.equal(listed.diagnostics.length, 0);
    } else {
      assert.equal(listed.items.length, 0);
      assert.deepEqual(listed.diagnostics.map(({ id }) => id), [unknownId], "只有「不知道」需要人工指派");
    }
  }
});

test("老数据（没有 ownerId 字段）：单用户模式照常可用", async () => {
  const { dataDir, store: legacy } = await store("single");
  await seedJson(
    path.join(dataDir, "trial-profiles", "11111111-1111-4111-8111-111111111111.json"),
    { id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-01-01T00:00:00.000Z" }
  );
  const listed = await legacy.listTrialProfiles({ ownerId: LOCAL_OWNER_ID });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.diagnostics.length, 0);
  assert.ok(await legacy.readTrialProfile("11111111-1111-4111-8111-111111111111", LOCAL_OWNER_ID));
});

test("老数据在多租户模式下一律拒绝，且在 diagnostics 里指名报缺——不静默跳过、不默认归给任何人", async () => {
  const { dataDir, store: legacy } = await store("multi");
  await seedJson(
    path.join(dataDir, "trial-profiles", "11111111-1111-4111-8111-111111111111.json"),
    { id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-01-01T00:00:00.000Z" }
  );
  const listed = await legacy.listTrialProfiles({ ownerId: "alice" });
  assert.equal(listed.items.length, 0);
  assert.equal(listed.total, 0);
  assert.equal(listed.diagnostics.length, 1);
  assert.equal(listed.diagnostics[0].code, "OWNER_MISSING");
  assert.equal(listed.diagnostics[0].id, "11111111-1111-4111-8111-111111111111");
  assert.equal(listed.diagnostics[0].scope, "trial-profiles");
});

test("写坏的 ownerId 要吵——不能静默当成「不知道」，那会让它悄悄变成公开数据", async () => {
  const { dataDir, store: legacy } = await store("single");
  const id = "11111111-1111-4111-8111-111111111111";
  await seedJson(path.join(dataDir, "projects", `${id}.json`), { id, ownerId: 42, updatedAt: "2026-01-01T00:00:00.000Z" });
  const listed = await legacy.listMultiPartProjects({ ownerId: LOCAL_OWNER_ID });
  assert.equal(listed.items.length, 0);
  assert.equal(listed.diagnostics[0].code, "OWNER_ID_INVALID");
  assert.equal(listed.diagnostics[0].id, id);
});

test("**跨 owner 读一律返回 null**——由调用方回 404，403 会泄漏「这个 id 存在」", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const id = "11111111-1111-4111-8111-111111111111";
  await seedJson(path.join(dataDir, "trial-profiles", `${id}.json`), { id, ownerId: "alice" });
  await seedJson(path.join(dataDir, "projects", `${id}.json`), { id, ownerId: "alice" });
  await seedJson(path.join(dataDir, "jobs", id, "job.json"), { id, ownerId: "alice" });

  assert.equal(await legacy.readTrialProfile(id, "bob"), null);
  assert.equal(await legacy.readMultiPartProject(id, "bob"), null);
  // 不存在的 id 走同一条返回路径，两者对调用方完全不可区分。
  assert.equal(await legacy.readTrialProfile("22222222-2222-4222-8222-222222222222", "bob"), null);
  assert.equal(await legacy.owns({ id, ownerId: "alice" }, "bob"), false);
  assert.equal(await legacy.owns({ id, ownerId: "alice" }, "alice"), true);
});

test("试钩档案：创建时写入 ownerId，改版时显式保留它，不会被 input 覆盖", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const created = await legacy.createTrialProfile({ fields: PROFILE_FIELDS, ownerId: "alice" });
  assert.equal(created.ownerId, "alice");
  assert.equal(created.revision, 1);

  const updated = await legacy.updateTrialProfile({
    id: created.id,
    // 客户端谎报归属，必须无效：ownerId 只能由服务端会话决定。
    fields: { ...PROFILE_FIELDS, name: "白棉线 3.5", ownerId: "mallory" },
    ownerId: "alice"
  });
  assert.equal(updated.ownerId, "alice");
  assert.equal(updated.revision, 2);
  assert.equal(updated.createdAt, created.createdAt);

  const onDisk = JSON.parse(await readFile(path.join(dataDir, "trial-profiles", `${created.id}.json`), "utf8"));
  assert.equal(onDisk.ownerId, "alice", "改一次版就把归属抹掉是这类「从零重建」写法的经典坑");
  assert.equal(onDisk.name, "白棉线 3.5");

  // 别人改不动，且失败方式与「不存在」一致。
  assert.equal(await legacy.updateTrialProfile({ id: created.id, fields: PROFILE_FIELDS, ownerId: "bob" }), null);
});

test("试钩档案：packagingComplete 是读时推导的展示字段，不落盘", async () => {
  const { dataDir, store: legacy } = await store();
  const created = await legacy.createTrialProfile({ fields: PROFILE_FIELDS, ownerId: LOCAL_OWNER_ID });
  assert.equal(created.packagingComplete, false);
  const onDisk = JSON.parse(await readFile(path.join(dataDir, "trial-profiles", `${created.id}.json`), "utf8"));
  assert.equal("packagingComplete" in onDisk, false);
});

test("列表按 updatedAt 倒序，且目录不存在时回空而不是抛——照 web-server 原样", async () => {
  const { dataDir, store: legacy } = await store();
  assert.deepEqual(await legacy.listTrialProfiles({ ownerId: LOCAL_OWNER_ID }), { items: [], total: 0, diagnostics: [] });
  assert.deepEqual(await legacy.listMultiPartProjects({ ownerId: LOCAL_OWNER_ID }), { items: [], total: 0, diagnostics: [] });

  const older = "11111111-1111-4111-8111-111111111111";
  const newer = "22222222-2222-4222-8222-222222222222";
  await seedJson(path.join(dataDir, "projects", `${older}.json`), { id: older, ownerId: LOCAL_OWNER_ID, updatedAt: "2026-01-01T00:00:00.000Z" });
  await seedJson(path.join(dataDir, "projects", `${newer}.json`), { id: newer, ownerId: LOCAL_OWNER_ID, updatedAt: "2026-02-01T00:00:00.000Z" });
  const listed = await legacy.listMultiPartProjects({ ownerId: LOCAL_OWNER_ID });
  assert.deepEqual(listed.items.map(({ id }) => id), [newer, older]);
  assert.equal(listed.total, 2);
});

test("列表只认 36 位 id 的文件名，其它文件一概不读——照 web-server 原样", async () => {
  const { dataDir, store: legacy } = await store();
  await seedJson(path.join(dataDir, "trial-profiles", "notes.json"), { id: "notes" });
  await writeFile(path.join(dataDir, "trial-profiles", "README.md"), "x", "utf8");
  const listed = await legacy.listTrialProfiles({ ownerId: LOCAL_OWNER_ID });
  assert.equal(listed.items.length, 0);
});

test("生成任务：job.json 与各个路径由 store 拼，不再散在路由里", async () => {
  const { dataDir, store: legacy } = await store();
  const id = "11111111-1111-4111-8111-111111111111";
  const paths = legacy.jobPaths(id);
  assert.equal(paths.jobDir, path.join(path.resolve(dataDir), "jobs", id));
  assert.equal(paths.inputPath, path.join(paths.jobDir, "input.stl"));
  assert.equal(paths.sourcePath, paths.inputPath, "非 obj 的源文件就是 input.stl");
  assert.equal(legacy.jobPaths(id, { format: "obj" }).sourcePath, path.join(paths.jobDir, "source.obj"));
  assert.equal(paths.configPath, path.join(paths.jobDir, "config.json"));
  assert.equal(paths.resultPath, path.join(paths.jobDir, "result"));
  assert.equal(paths.recordPath, path.join(paths.jobDir, "job.json"));
});

test("生成任务：ownerId 必须真的落到 job.json 上，读回来还在", async () => {
  const { store: legacy } = await store("multi");
  const id = "11111111-1111-4111-8111-111111111111";
  // publicJob 是一份固定字段白名单，落盘走它就会把 ownerId 静默丢掉；
  // 这条测试守的正是「写进去再读出来必须还在」。
  await legacy.writeJobRecord(id, { id, status: "succeeded", createdAt: "2026-01-01T00:00:00.000Z" }, "alice");
  const record = await legacy.readJobRecord(id);
  assert.equal(record.ownerId, "alice");
  assert.equal(record.status, "succeeded");
  assert.equal(await legacy.readJobRecord("22222222-2222-4222-8222-222222222222"), null);
});

test("生成任务列表：按 createdAt 倒序、最多 50 条、按 owner 过滤，解析失败的那条跳过而不整体炸", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const ids = [];
  for (let index = 0; index < 55; index += 1) {
    const id = `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`;
    ids.push(id);
    await seedJson(path.join(dataDir, "jobs", id, "job.json"), {
      id,
      ownerId: "alice",
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
    });
  }
  const bobId = "99999999-9999-4999-8999-999999999999";
  await seedJson(path.join(dataDir, "jobs", bobId, "job.json"), {
    id: bobId,
    ownerId: "bob",
    createdAt: "2027-01-01T00:00:00.000Z"
  });
  const brokenId = "88888888-8888-4888-8888-888888888888";
  await mkdir(path.join(dataDir, "jobs", brokenId), { recursive: true });
  await writeFile(path.join(dataDir, "jobs", brokenId, "job.json"), "{ not json", "utf8");

  const resolveJob = async (id) => {
    const record = await legacy.readJobRecord(id);
    if (!record) throw new Error(`无法解析 ${id}`);
    return record;
  };
  const listed = await legacy.listJobs({ ownerId: "alice", resolveJob });
  assert.equal(listed.total, 55, "total 是本 owner 的总数，不是全库");
  assert.equal(listed.items.length, 50);
  assert.equal(listed.items[0].id, ids.at(-1), "最新的排在最前");
  assert.equal(listed.items.some(({ ownerId }) => ownerId === "bob"), false);

  // present 是对外形状的转换（接线时传 publicJob），默认原样返回。
  const presented = await legacy.listJobs({
    ownerId: "alice",
    resolveJob,
    present: (job) => ({ id: job.id })
  });
  assert.deepEqual(Object.keys(presented.items[0]), ["id"]);
});

test("dataDir 缺失就抛，且抛的是本模块的错误类型", async () => {
  assert.throws(() => createLegacyStore({ dataDir: "" }), LegacyStoreError);
  assert.throws(() => createLegacyStore({ dataDir: "/tmp/x", mode: "tenant" }), LegacyStoreError);
});

test("列表里的坏 JSON 必须指名报出来——不能悄悄少一条，让人以为看到的就是全部", async () => {
  const { dataDir, store: legacy } = await store("single");
  const goodId = "11111111-1111-4111-8111-111111111111";
  const corruptId = "22222222-2222-4222-8222-222222222222";
  for (const scope of ["trial-profiles", "projects"]) {
    await seedJson(path.join(dataDir, scope, `${goodId}.json`), { id: goodId, updatedAt: "2026-01-01T00:00:00.000Z" });
    await mkdir(path.join(dataDir, scope), { recursive: true });
    await writeFile(path.join(dataDir, scope, `${corruptId}.json`), "{ 这份文件坏了", "utf8");
  }
  const cases = [
    ["trial-profiles", await legacy.listTrialProfiles({ ownerId: LOCAL_OWNER_ID })],
    ["projects", await legacy.listMultiPartProjects({ ownerId: LOCAL_OWNER_ID })]
  ];
  for (const [scope, listed] of cases) {
    assert.deepEqual(listed.items.map(({ id }) => id), [goodId], `${scope}: 完好的那条照常列出`);
    const reported = listed.diagnostics.filter((entry) => entry.id === corruptId);
    assert.equal(reported.length, 1, `${scope}: 坏 JSON 被当成「不存在」静默吞掉了`);
    assert.equal(reported[0].code, "LEGACY_RECORD_CORRUPT");
    assert.equal(reported[0].scope, scope);
  }
});

test("坏掉的 job.json 同样要指名报出来，而不是从任务列表里消失", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const corruptId = "88888888-8888-4888-8888-888888888888";
  await mkdir(path.join(dataDir, "jobs", corruptId), { recursive: true });
  await writeFile(path.join(dataDir, "jobs", corruptId, "job.json"), "{ not json", "utf8");
  const listed = await legacy.listJobs({
    ownerId: "alice",
    resolveJob: async (id) => legacy.readJobRecord(id)
  });
  assert.equal(listed.items.length, 0);
  assert.deepEqual(
    listed.diagnostics.map(({ id, code, scope }) => ({ id, code, scope })),
    [{ id: corruptId, code: "LEGACY_RECORD_CORRUPT", scope: "jobs" }]
  );
});

test("老任务在多租户下也要被指名报 OWNER_MISSING——不能因为 resolveJob 先过滤了就无声消失", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const legacyId = "11111111-1111-4111-8111-111111111111";
  const bobId = "22222222-2222-4222-8222-222222222222";
  await seedJson(path.join(dataDir, "jobs", legacyId, "job.json"), { id: legacyId, createdAt: "2026-01-01T00:00:00.000Z" });
  await seedJson(path.join(dataDir, "jobs", bobId, "job.json"), { id: bobId, ownerId: "bob", createdAt: "2026-01-02T00:00:00.000Z" });

  // 照 web-server 的 resolveJob 原样注入：它自己就会按归属过滤，别人的任务返回 null。
  // 归属判断如果只靠它，「老数据没记归属」和「这条是别人的」就长得一模一样。
  const resolveJob = async (id) => {
    const record = await legacy.readJobRecord(id);
    if (!record) return null;
    return sameOwner(record, "alice", { mode: "multi" }) ? record : null;
  };
  const listed = await legacy.listJobs({ ownerId: "alice", resolveJob });
  assert.equal(listed.items.length, 0);
  assert.equal(listed.total, 0);
  const missing = listed.diagnostics.filter((entry) => entry.code === "OWNER_MISSING");
  assert.deepEqual(missing.map(({ id, scope }) => ({ id, scope })), [{ id: legacyId, scope: "jobs" }],
    "老任务必须与老的创意项目一样被指名报出，等人工指派");
  assert.equal(listed.diagnostics.some((entry) => entry.id === bobId), false,
    "别人的任务不进 diagnostics：那等于把「这个 id 存在」告诉外人");
});

test("单用户模式跳过归属判断——多租户写下的数据切回本机不该整片消失", async () => {
  const { dataDir, store: legacy } = await store("single");
  const id = "11111111-1111-4111-8111-111111111111";
  const foreign = "6f1c0f2e-6a3d-4e5b-9c8a-1d2e3f4a5b6c";
  await seedJson(path.join(dataDir, "trial-profiles", `${id}.json`), { id, ownerId: foreign, updatedAt: "2026-01-01T00:00:00.000Z" });
  await seedJson(path.join(dataDir, "projects", `${id}.json`), { id, ownerId: foreign, updatedAt: "2026-01-01T00:00:00.000Z" });
  await seedJson(path.join(dataDir, "jobs", id, "job.json"), { id, ownerId: foreign, createdAt: "2026-01-01T00:00:00.000Z" });

  const profiles = await legacy.listTrialProfiles({ ownerId: LOCAL_OWNER_ID });
  assert.deepEqual(profiles.items.map((item) => item.id), [id], "创意项目看得见，试钩档案却消失，是两个 store 规则不一致");
  assert.deepEqual(profiles.diagnostics, []);
  assert.deepEqual((await legacy.listMultiPartProjects({ ownerId: LOCAL_OWNER_ID })).items.map((item) => item.id), [id]);
  const jobs = await legacy.listJobs({ ownerId: LOCAL_OWNER_ID, resolveJob: async (jobId) => legacy.readJobRecord(jobId) });
  assert.deepEqual(jobs.items.map((item) => item.id), [id]);

  assert.ok(await legacy.readTrialProfile(id, LOCAL_OWNER_ID));
  assert.ok(await legacy.readMultiPartProject(id, LOCAL_OWNER_ID));
  // owns 是八处按 id 读的路由共用的判断，单用户模式下也必须给出同样的答案。
  assert.equal(await legacy.owns({ id, ownerId: foreign }, LOCAL_OWNER_ID), true);
});

test("三类老数据里归属未知的那些，要能被指名列出来——迁移工具靠这份清单", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const unknownId = "11111111-1111-4111-8111-111111111111";
  const ownedId = "22222222-2222-4222-8222-222222222222";
  const noneId = "33333333-3333-4333-8333-333333333333";
  const corruptId = "44444444-4444-4444-8444-444444444444";
  const headlessJobId = "55555555-5555-4555-8555-555555555555";
  for (const scope of ["trial-profiles", "projects"]) {
    await seedJson(path.join(dataDir, scope, `${unknownId}.json`), { id: unknownId });
    await seedJson(path.join(dataDir, scope, `${ownedId}.json`), { id: ownedId, ownerId: "alice" });
    await seedJson(path.join(dataDir, scope, `${noneId}.json`), { id: noneId, ownerId: null });
    await writeFile(path.join(dataDir, scope, `${corruptId}.json`), "{坏了", "utf8");
  }
  await seedJson(path.join(dataDir, "jobs", unknownId, "job.json"), { id: unknownId });
  await mkdir(path.join(dataDir, "jobs", headlessJobId), { recursive: true });

  const pending = await legacy.listUnattributed();

  // 有主的不在清单里（不需要人处理），「不属于任何人」也不在（那是不适用，不是不知道）。
  assert.deepEqual(pending.ownerMissing, [
    { scope: "jobs", id: unknownId },
    { scope: "projects", id: unknownId },
    { scope: "trial-profiles", id: unknownId }
  ]);
  // 每条自带 scope：一条只有 id 的记录，指派工具没法判断该往哪一类里写。
  assert.deepEqual(pending.unreadable, [
    // 任务目录在、job.json 不在：这是「读不到这条记录」，不是「不知道它归谁」。
    { scope: "jobs", id: headlessJobId, code: "LEGACY_RECORD_MISSING" },
    { scope: "projects", id: corruptId, code: "LEGACY_RECORD_CORRUPT" },
    { scope: "trial-profiles", id: corruptId, code: "LEGACY_RECORD_CORRUPT" }
  ]);
});

test("给归属未知的老数据指派 ownerId：只补归属，别的字段一个都不动", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const id = "11111111-1111-4111-8111-111111111111";
  const before = { id, revision: 3, name: "老档案", updatedAt: "2026-01-01T00:00:00.000Z" };
  await seedJson(path.join(dataDir, "trial-profiles", `${id}.json`), before);
  await seedJson(path.join(dataDir, "projects", `${id}.json`), before);
  await seedJson(path.join(dataDir, "jobs", id, "job.json"), before);

  for (const scope of ["trial-profiles", "projects", "jobs"]) {
    const assigned = await legacy.assignOwner(scope, id, "alice");
    assert.equal(assigned.ownerId, "alice");
    // 指派不是一次内容改动：改了 updatedAt，这条老记录就会跳到列表最前面，
    // 看起来像有人刚动过它的内容。
    assert.deepEqual({ ...assigned, ownerId: undefined }, { ...before, ownerId: undefined });
  }
  assert.equal((await legacy.readTrialProfile(id, "alice"))?.name, "老档案");
  assert.equal(await legacy.readTrialProfile(id, "bob"), null);
  assert.deepEqual(await legacy.listUnattributed(), { ownerMissing: [], unreadable: [] });
});

test("已经有主、不属于任何人、写坏、不存在——四种拒绝指派不能揉成同一种", async () => {
  const { dataDir, store: legacy } = await store("multi");
  const ownedId = "11111111-1111-4111-8111-111111111111";
  const noneId = "22222222-2222-4222-8222-222222222222";
  const corruptId = "33333333-3333-4333-8333-333333333333";
  const badOwnerId = "44444444-4444-4444-8444-444444444444";
  const missingId = "55555555-5555-4555-8555-555555555555";
  await seedJson(path.join(dataDir, "trial-profiles", `${ownedId}.json`), { id: ownedId, ownerId: "alice" });
  await seedJson(path.join(dataDir, "trial-profiles", `${noneId}.json`), { id: noneId, ownerId: null });
  await seedJson(path.join(dataDir, "trial-profiles", `${badOwnerId}.json`), { id: badOwnerId, ownerId: 42 });
  await writeFile(path.join(dataDir, "trial-profiles", `${corruptId}.json`), "{坏了", "utf8");

  const codeOf = (id, ownerId = "bob") => legacy
    .assignOwner("trial-profiles", id, ownerId)
    .then(() => null, (error) => error.code);

  // 已经有主的记录被「指派」等于悄悄换主，那是越权，不是补数据。
  assert.equal(await codeOf(ownedId), "LEGACY_OWNER_ALREADY_SET");
  assert.equal(await codeOf(noneId), "LEGACY_OWNER_NOT_APPLICABLE");
  assert.equal(await codeOf(corruptId), "LEGACY_RECORD_CORRUPT");
  assert.equal(await codeOf(badOwnerId), "LEGACY_OWNER_UNREADABLE");
  assert.equal(await codeOf(missingId), "LEGACY_RECORD_NOT_FOUND");
  assert.equal(await codeOf(missingId, " bob"), "OWNER_ID_INVALID");
  // 指派工具的 id 来自命令行，不是路由正则匹配出来的：不校验就能写到目录外面去。
  assert.equal(await codeOf("../../evil"), "INVALID_RECORD_ID");
  assert.equal(
    await legacy.assignOwner("无此类", ownedId, "bob").then(() => null, (error) => error.code),
    "INVALID_SCOPE"
  );
});

test("落盘前现读盘：调用方带来的陈旧快照不许抹掉盘上已有的归属", async () => {
  // 这条守的是一个**不可逆、且重启前看不出来**的洞。
  //
  // 任务的归属快照是 web-server 的常驻 jobs Map 在第一次读盘时 memo 住的，之后不再刷新。
  // 于是服务运行期间用 assign-owner 指派好的归属，会在下一次回写时被那份旧快照抹掉，
  // 没有任何报错。另外三类记录天然免疫，因为它们每次写前都重读一遍盘。
  //
  // 修法是把「现读」放进 store，而不是要求每个调用方记得刷新自己的缓存——
  // 靠调用方记得的规矩，迟早有一个调用方不记得。
  const dataDir = await temporaryDataDir();
  const store = createLegacyStore({ dataDir, mode: "single" });
  const jobId = "66666666-6666-4666-8666-666666666666";
  const assigned = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";

  // 盘上是一条**已经被指派过归属**的记录。
  await mkdir(path.join(dataDir, "jobs", jobId), { recursive: true });
  await writeFile(
    path.join(dataDir, "jobs", jobId, "job.json"),
    JSON.stringify({ id: jobId, status: "failed", ownerId: assigned }),
    "utf8"
  );

  // 调用方手上是指派**之前**读到的那一份：它没有 ownerId 这个字段。
  await store.writeJobRecord(jobId, { id: jobId, status: "succeeded" }, LOCAL_OWNER_ID);

  const stored = JSON.parse(await readFile(path.join(dataDir, "jobs", jobId, "job.json"), "utf8"));
  // 先确认这一遍真的写进去了，否则这条测试会因为「压根没写」而假绿。
  assert.equal(stored.status, "succeeded", "这次回写应当真的发生了");
  assert.equal(stored.ownerId, assigned, "刚指派好的归属不许被陈旧快照抹掉");
});

test("多租户模式下，写入方给的 ownerId 说了算——现读盘不能变成「归属永远改不了」", async () => {
  // 上一条的反面：现读盘是为了不**抹掉**归属，不是为了把归属钉死。
  // 多租户模式下 ownerStampFor 用的就是传进来的那个 ownerId，指派才可能生效。
  const dataDir = await temporaryDataDir();
  const store = createLegacyStore({ dataDir, mode: "multi" });
  const jobId = "88888888-8888-4888-8888-888888888888";
  const before = "11111111-1111-4111-8111-111111111111";
  const after = "22222222-2222-4222-8222-222222222222";

  await mkdir(path.join(dataDir, "jobs", jobId), { recursive: true });
  await writeFile(
    path.join(dataDir, "jobs", jobId, "job.json"),
    JSON.stringify({ id: jobId, status: "failed", ownerId: before }),
    "utf8"
  );

  await store.writeJobRecord(jobId, { id: jobId, status: "failed" }, after);
  const stored = JSON.parse(await readFile(path.join(dataDir, "jobs", jobId, "job.json"), "utf8"));
  assert.equal(stored.ownerId, after, "多租户下归属由写入方决定");
});
