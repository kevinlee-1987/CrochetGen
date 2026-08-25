// 归属指派工具的守则测试。
//
// 这个工具存在的理由只有一条：门槛 3 承诺「老数据不会丢，等人工指派」，
// 界面上也照这句话写了，但产品里一直没有任何指派入口——多租户下那些记录
// 是永久不可达，不是「等人处理」。承诺一件做不到的事，比一开始就说做不到更糟。
//
// 所以下面每一条测的都是「这个承诺兑不兑得了」以及「兑不了的时候它有没有说实话」，
// 而不是「函数返回了什么形状」。

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createDefaultStores, runAssignOwner } from "../scripts/assign-owner.mjs";
import { createAuthStore } from "../src/auth-store.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const scriptPath = path.join(projectRoot, "scripts", "assign-owner.mjs");

function sink() {
  const chunks = [];
  return {
    write(text) {
      chunks.push(String(text));
      return true;
    },
    get text() {
      return chunks.join("");
    }
  };
}

async function temporaryDataDir() {
  return mkdtemp(path.join(os.tmpdir(), "assign-owner-"));
}

/** 直接造一条合规的用户记录：这里只需要「这个用户存在」，不需要真口令。 */
async function seedUser(authStore, username) {
  const record = {
    schemaVersion: "1.0.0",
    id: randomUUID(),
    username,
    passwordHash: "not-a-real-hash",
    createdAt: "2026-08-01T00:00:00.000Z"
  };
  await authStore.createUser(record);
  return record;
}

/**
 * 假的创意项目 store。
 * withAssign=false 用来造「store 还没提供指派接口」这个真实存在的中间态。
 */
function fakeCreativeStore({ ownerMissing = [], unreadable = [], withAssign = true, onAssign = null } = {}) {
  const assigned = [];
  const store = {
    assigned,
    async listUnattributedProjects() {
      return { ownerMissing, unreadable };
    }
  };
  if (withAssign) {
    store.assignProjectOwner = async (projectId, ownerId) => {
      assigned.push({ projectId, ownerId });
      if (onAssign) await onAssign(projectId, ownerId);
      return { id: projectId, ownerId };
    };
  }
  return store;
}

function fakeLegacyStore({ ownerMissing = [], unreadable = [], withList = true, withAssign = true, listing = null } = {}) {
  const assigned = [];
  const store = { assigned };
  if (withList) {
    store.listUnattributed = async () => listing ?? { ownerMissing, unreadable };
  }
  if (withAssign) {
    store.assignOwner = async (kind, id, ownerId) => {
      assigned.push({ kind, id, ownerId });
      return { kind, id, ownerId };
    };
  }
  return store;
}

/** 用户名单默认给一个空目录以外的确定答案，避免测试之间互相牵连。 */
function fakeStores({ creative, legacy, authStore, listUserRecords }) {
  return {
    creativeProjectStore: creative ?? fakeCreativeStore(),
    legacyStore: legacy ?? fakeLegacyStore(),
    authStore: authStore ?? { async readUserById() { return null; }, async readUserByUsername() { return null; } },
    listUserRecords: listUserRecords ?? (async () => ({ items: [], diagnostics: [] }))
  };
}

test("列出待指派记录——四类记录都要指名列出，并带上能认出它是什么的信息", async () => {
  const creative = fakeCreativeStore({
    ownerMissing: [{ projectId: "p-1", name: "小熊挂件", createdAt: "2026-01-01T00:00:00.000Z" }]
  });
  const legacy = fakeLegacyStore({
    ownerMissing: [
      { kind: "jobs", id: "j-1", name: "兔子.stl", createdAt: "2026-02-02T00:00:00.000Z" },
      { kind: "projects", id: "m-1", name: "多部件玩偶", createdAt: "2026-03-03T00:00:00.000Z" },
      { kind: "trial-profiles", id: "t-1", name: "白棉线 3.0", createdAt: "2026-04-04T00:00:00.000Z" }
    ]
  });
  const out = sink();
  const err = sink();
  const code = await runAssignOwner({ argv: ["list"], stdout: out, stderr: err, stores: fakeStores({ creative, legacy }) });

  assert.equal(code, 0, err.text);
  for (const token of ["creative-project:p-1", "jobs:j-1", "projects:m-1", "trial-profiles:t-1"]) {
    assert.ok(out.text.includes(token), `清单里缺少 ${token}：${out.text}`);
  }
  for (const label of ["创意项目", "生成任务", "多部件项目", "试钩档案"]) {
    assert.ok(out.text.includes(label), `清单里缺少中文类型 ${label}`);
  }
  assert.ok(out.text.includes("小熊挂件"), "缺少能认出它是什么的名字");
  assert.ok(out.text.includes("2026-04-04T00:00:00.000Z"), "缺少创建时间");
});

test("store 只给得出 id 时要写「未知」——不许替它编一个名字出来", async () => {
  const creative = fakeCreativeStore({ ownerMissing: ["p-only"] });
  const out = sink();
  const code = await runAssignOwner({
    argv: ["list"],
    stdout: out,
    stderr: sink(),
    stores: fakeStores({ creative })
  });

  assert.equal(code, 0);
  assert.ok(out.text.includes("creative-project:p-only"));
  assert.ok(out.text.includes("未知"), `名称与创建时间该写「未知」：${out.text}`);
});

test("「不知道」和「记录里没有」不能混成同一句话", async () => {
  // name 这个键根本没给＝不知道；createdAt 明确是 null＝记录里就是没有。
  const creative = fakeCreativeStore({ ownerMissing: [{ projectId: "p-1", createdAt: null }] });
  const out = sink();
  await runAssignOwner({ argv: ["list"], stdout: out, stderr: sink(), stores: fakeStores({ creative }) });

  assert.ok(out.text.includes("未知"), "缺键要报「未知」");
  assert.ok(out.text.includes("无（记录里没有）"), `null 要报「无」，不能跟「未知」共用一句：${out.text}`);
});

test("指派成功——按用户名指派，落盘的 ownerId 是用户 uuid 而不是用户名", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  const user = await seedUser(authStore, "kevin");
  const creative = fakeCreativeStore({ ownerMissing: [{ projectId: "p-1", name: "小熊挂件" }] });
  const out = sink();
  const err = sink();

  const code = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "creative-project:p-1", "--yes"],
    stdout: out,
    stderr: err,
    stores: fakeStores({ creative, authStore })
  });

  assert.equal(code, 0, err.text);
  assert.deepEqual(creative.assigned, [{ projectId: "p-1", ownerId: user.id }]);
  assert.ok(out.text.includes(user.id), "输出里要说清写下去的 ownerId 到底是什么");
});

test("指派老数据任务时，kind 原样回传给 store——不在这里翻译一遍类型名", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  const user = await seedUser(authStore, "kevin");
  const legacy = fakeLegacyStore({ ownerMissing: [{ kind: "jobs", id: "j-1", name: "兔子.stl" }] });

  const code = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "jobs:j-1", "--yes"],
    stdout: sink(),
    stderr: sink(),
    stores: fakeStores({ legacy, authStore })
  });

  assert.equal(code, 0);
  assert.deepEqual(legacy.assigned, [{ kind: "jobs", id: "j-1", ownerId: user.id }]);
});

test("指派到不存在的用户被拒——一次写入都不许发生", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  await seedUser(authStore, "kevin");
  const creative = fakeCreativeStore({ ownerMissing: ["p-1"] });
  const err = sink();

  const code = await runAssignOwner({
    argv: ["assign", "--owner", "someone-else", "--id", "creative-project:p-1", "--yes"],
    stdout: sink(),
    stderr: err,
    stores: fakeStores({ creative, authStore })
  });

  assert.notEqual(code, 0);
  assert.deepEqual(creative.assigned, [], "用户都不存在，绝不能已经写下去了");
  assert.ok(err.text.includes("someone-else"), "要指名说是哪个用户不存在");
});

test("指派一条已经有主人的记录被拒——不在待指派清单里就一个字节都不动", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  await seedUser(authStore, "kevin");
  // 清单是空的：p-1 要么已经有主人，要么根本不存在——本工具分不出这两者，
  // 但无论哪一种，它都不该被改。
  const creative = fakeCreativeStore({ ownerMissing: [] });
  const err = sink();

  const code = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "creative-project:p-1", "--yes"],
    stdout: sink(),
    stderr: err,
    stores: fakeStores({ creative, authStore })
  });

  assert.notEqual(code, 0);
  assert.deepEqual(creative.assigned, [], "手滑改别人的数据，是这个工具最贵的错误");
  assert.ok(err.text.includes("creative-project:p-1"));
  assert.ok(err.text.includes("待指派"), `要说清它不在待指派清单里：${err.text}`);
});

test("读不出来的记录不许指派——指派救不了坏数据，得先修数据", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  await seedUser(authStore, "kevin");
  const creative = fakeCreativeStore({
    ownerMissing: [],
    unreadable: [{ projectId: "p-broken", code: "CREATIVE_PROJECT_CORRUPT" }]
  });
  const err = sink();

  const code = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "creative-project:p-broken", "--yes"],
    stdout: sink(),
    stderr: err,
    stores: fakeStores({ creative, authStore })
  });

  assert.notEqual(code, 0);
  assert.deepEqual(creative.assigned, []);
  assert.ok(err.text.includes("CREATIVE_PROJECT_CORRUPT"), `要说清它是读不出来，而不是不在清单里：${err.text}`);
});

test("默认试运行——不加 --yes 一个字节都不写", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  await seedUser(authStore, "kevin");
  const witness = path.join(dataDir, "assign-happened.json");
  const creative = fakeCreativeStore({
    ownerMissing: [{ projectId: "p-1", name: "小熊挂件" }],
    // 让「写盘」真的可观测：试运行下这个文件不该出现。
    onAssign: async () => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(witness, "{}", "utf8");
    }
  });
  const out = sink();

  const dryCode = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "creative-project:p-1"],
    stdout: out,
    stderr: sink(),
    stores: fakeStores({ creative, authStore })
  });

  assert.equal(dryCode, 0);
  assert.deepEqual(creative.assigned, [], "默认必须是试运行");
  await assert.rejects(() => stat(witness), (error) => error.code === "ENOENT");
  assert.ok(out.text.includes("--yes"), "试运行要告诉人下一步怎么真的执行");

  const realCode = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "creative-project:p-1", "--yes"],
    stdout: sink(),
    stderr: sink(),
    stores: fakeStores({ creative, authStore })
  });
  assert.equal(realCode, 0);
  assert.equal(creative.assigned.length, 1);
  assert.ok((await stat(witness)).isFile(), "加了 --yes 就该真的走 store 的写路径");
});

test("store 还没提供指派接口时要吵——不能假装指派成功了", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  await seedUser(authStore, "kevin");
  const creative = fakeCreativeStore({ ownerMissing: ["p-1"], withAssign: false });
  const err = sink();

  const code = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "creative-project:p-1", "--yes"],
    stdout: sink(),
    stderr: err,
    stores: fakeStores({ creative, authStore })
  });

  assert.notEqual(code, 0);
  assert.ok(err.text.includes("assignProjectOwner"), `要指名说缺的是哪个接口：${err.text}`);
});

test("试运行也要先查接口在不在——一份「将会成功」的计划不能是假的", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  await seedUser(authStore, "kevin");
  const creative = fakeCreativeStore({ ownerMissing: ["p-1"], withAssign: false });
  const err = sink();

  const code = await runAssignOwner({
    argv: ["assign", "--owner", "kevin", "--id", "creative-project:p-1"],
    stdout: sink(),
    stderr: err,
    stores: fakeStores({ creative, authStore })
  });

  assert.notEqual(code, 0);
  assert.ok(err.text.includes("assignProjectOwner"));
});

test("清单列不全时要说自己不全——半份清单不能长得像整份", async () => {
  const legacy = fakeLegacyStore({ withList: false });
  const out = sink();
  const err = sink();

  const code = await runAssignOwner({
    argv: ["list"],
    stdout: out,
    stderr: err,
    stores: fakeStores({ legacy })
  });

  assert.notEqual(code, 0, "列不全就不能用退出码 0 说「都在这儿了」");
  assert.ok(err.text.includes("listUnattributed"), `要指名说缺的是哪个接口：${err.text}`);
});

test("认不出的 store 返回形状要抛——不猜它是什么意思", async () => {
  const legacy = fakeLegacyStore({ listing: [] });
  const err = sink();

  const code = await runAssignOwner({
    argv: ["list"],
    stdout: sink(),
    stderr: err,
    stores: fakeStores({ legacy })
  });

  assert.notEqual(code, 0);
  assert.ok(err.text.includes("legacy-store"), `要说清是谁返回了认不出的形状：${err.text}`);
});

test("老数据条目没说自己是哪一类时要抛——类型靠猜就会指派到错的地方", async () => {
  const legacy = fakeLegacyStore({ ownerMissing: [{ id: "x-1" }] });
  const err = sink();

  const code = await runAssignOwner({
    argv: ["list"],
    stdout: sink(),
    stderr: err,
    stores: fakeStores({ legacy })
  });

  assert.notEqual(code, 0);
  assert.ok(err.text.includes("x-1"), `要指名是哪一条说不清类型：${err.text}`);
});

test("列出用户——从真的 auth store 里读，能知道可以指给谁", async () => {
  const dataDir = await temporaryDataDir();
  const authStore = createAuthStore({ dataDir });
  const kevin = await seedUser(authStore, "kevin");
  const mia = await seedUser(authStore, "mia");
  const stores = createDefaultStores({ dataDir });
  const out = sink();

  const code = await runAssignOwner({ argv: ["users"], stdout: out, stderr: sink(), stores });

  assert.equal(code, 0);
  for (const user of [kevin, mia]) {
    assert.ok(out.text.includes(user.username), `名单里缺少 ${user.username}`);
    assert.ok(out.text.includes(user.id), `名单里缺少 ${user.username} 的 id`);
  }
  assert.ok(!out.text.includes("not-a-real-hash"), "口令散列绝不能出现在名单里");
});

test("一个用户都没有时要说清是「还没有用户」，不是空着不说话", async () => {
  const dataDir = await temporaryDataDir();
  const stores = createDefaultStores({ dataDir });
  const out = sink();

  const code = await runAssignOwner({ argv: ["users"], stdout: out, stderr: sink(), stores });

  assert.equal(code, 0);
  assert.ok(out.text.includes("没有"), `空名单也要有一句话：${out.text}`);
});

test("指派入口必须真的挂得上——package.json 有它，且依赖仍然为空", async () => {
  const manifest = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  const entries = Object.entries(manifest.scripts ?? {})
    .filter(([, command]) => String(command).includes("scripts/assign-owner.mjs"));

  assert.ok(entries.length > 0, "门槛 3 承诺的指派入口没有挂进 package.json");
  assert.deepEqual(manifest.dependencies ?? {}, {}, "零 runtime 依赖");
  assert.deepEqual(manifest.devDependencies ?? {}, {}, "零 runtime 依赖");
});

test("命令行跑得起来——node scripts/assign-owner.mjs --help 说得出三个动作", () => {
  const result = spawnSync(process.execPath, [scriptPath, "--help"], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  for (const action of ["list", "assign", "users"]) {
    assert.ok(result.stdout.includes(action), `用法里没说 ${action}`);
  }
});

test("认不出的动作不许静默什么都不做", () => {
  const result = spawnSync(process.execPath, [scriptPath, "nope"], { encoding: "utf8" });

  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes("nope"));
});
