// Phase 0 老数据的收口层：试钩档案、多部件项目、生成任务。
//
// 为什么要有这个文件：创意侧的数据有 creative-project-store 挡着，路径只在一处；
// 这三类没有，路径字面量散在 web-server.mjs 十来个地方。加租户时，散着的路径意味着
// 「每一处都要记得带 ownerId」——那是纪律，不是结构，漏一处就是跨租户泄漏。
// 收进这里之后，列表函数在缺 ownerId 时直接抛，「列全部」这个调用方式就不存在了。
//
// 这一步只搬家：排序、ENOENT 回空、列表只回前 50 条，全部照 web-server.mjs 现有行为原样搬。
//
// 唯一一处**故意没有照搬**的是列表路径上的坏 JSON。搬家前它会让整份列表抛 500，
// 搬家后一度变成「当作不存在、悄悄少一条」——那不是原样，是把一个吵闹的故障
// 换成了一个用户无从察觉的错误答案。现在它既不抛也不消失：损坏的那条指名进 diagnostics，
// 与老数据的 OWNER_MISSING 同等待遇，剩下的照常列出（与创意侧 listProjects 一致）。
//
// 后来加的一样东西不属于「搬家」：文件末尾那两个管理入口
// （listUnattributed / assignOwner）。它们不看当前会话是谁，
// 是给迁移与指派工具用的，不是给路由用的。放进 store 而不是让工具自己拼路径，
// 理由和上面一样：路径与归属规则只能有一份。

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { hasCompletePackaging } from "./project-palette.mjs";

// 老数据的文件名一律是 36 位 id；这个宽松的 pattern 是原样搬的，
// 不要收紧成严格 UUID——盘上已经有的记录必须还能被列出来。
const LEGACY_ID_PATTERN = /^[0-9a-f-]{36}$/;
const LEGACY_JSON_NAME_PATTERN = /^[0-9a-f-]{36}\.json$/;

// 列表只回前 50 条，是 Phase 0 就定下的行为，搬家时不改。
const JOB_LIST_LIMIT = 50;

export class LegacyStoreError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "LegacyStoreError";
    this.code = code;
  }
}

/** 包装是否齐全是读时推导的展示字段，和 readyForPattern 同一类：不落盘也不会漂移。 */
function decorateTrialProfile(profile) {
  return {
    ...profile,
    packagingComplete: hasCompletePackaging(profile?.materialSpec)
  };
}

/**
 * 读一条记录，并把「文件不在」和「文件坏了」分开回答。
 *
 * 这两种缺失不能共用一个 null：前者是这条记录真的不存在，后者是明明有一条记录、
 * 只是读不懂。后者若被当成不存在，列表就会悄悄少一条，而用户看到的仍是一份
 * 看起来完整的列表——错误答案比故障更难发现。
 *
 * @returns {Promise<{kind:"record",record:unknown}|{kind:"missing"}|{kind:"corrupt",message:string}>}
 */
async function readJsonRecord(filePath) {
  try {
    return { kind: "record", record: JSON.parse(await readFile(filePath, "utf8")) };
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing" };
    if (error instanceof SyntaxError) return { kind: "corrupt", message: error.message };
    throw error;
  }
}

/**
 * 按 id 读的路径上，两种缺失确实要归一：调用方只能回 404，
 * 区分开反而会把「这个 id 存在（只是坏了）」泄漏出去。
 * 需要区分的是列表路径，它走 readJsonRecord。
 */
async function readJsonOrNull(filePath) {
  const read = await readJsonRecord(filePath);
  return read.kind === "record" ? read.record : null;
}

async function writeJsonFile(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * @param {object} options
 * @param {string} options.dataDir 数据根目录。
 * @param {"single"|"multi"} [options.mode] 单用户还是多租户。默认单用户——
 *   不设租户配置时行为必须与现在完全一致，所以默认值只能是 single。
 * @param {object} [options.ownership] src/ownership.mjs 的实现。不传就在首次使用时动态载入，
 *   这样本模块可以先于 ownership.mjs 独立跑通（测试里注入假实现）。
 */
export function createLegacyStore({ dataDir, mode = "single", ownership = null }) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new LegacyStoreError("INVALID_DATA_DIR", "dataDir is required");
  }
  if (mode !== "single" && mode !== "multi") {
    throw new LegacyStoreError("INVALID_MODE", 'mode must be "single" or "multi"');
  }
  const root = path.resolve(dataDir);
  const profilesRoot = path.join(root, "trial-profiles");
  const projectsRoot = path.join(root, "projects");
  const jobsRoot = path.join(root, "jobs");

  // 动态载入而不是顶层 import：ownership.mjs 由另一个模块提供，
  // 缺它时本模块仍应能被注入实现后独立测试，而不是在 import 阶段就整个炸掉。
  let ownershipModule = ownership;
  async function useOwnership() {
    if (!ownershipModule) ownershipModule = await import("./ownership.mjs");
    return ownershipModule;
  }

  /** 门槛第 1 条的落点：ownerId 缺了就抛，不给「不过滤」留任何退路。 */
  async function requireOwnerId(ownerId) {
    const { assertOwnerId } = await useOwnership();
    assertOwnerId(ownerId);
    return ownerId;
  }

  /**
   * 落盘时该不该写 ownerId。
   *
   * 单用户模式**不写**：这台机器上没有「谁」这个维度，写一个占位归属等于制造一份
   * 将来分不清真假的数据，也会让「不设租户环境变量时行为与现在完全一致」这条不成立
   * （每一份响应都会凭空多出一个字段）。没有 ownerId 字段＝归属未知，正是单用户
   * 记录在多租户视角下的真实状态：需要人工指派，不该被默认归给谁。
   *
   * 但单用户模式也**绝不抹掉**盘上已有的归属——多租户写下的记录被单用户模式改一次版
   * 就变成无主数据，那是不可逆的数据损坏。
   */
  function ownerStampFor(existing, ownerId) {
    if (mode === "multi") return { ownerId };
    return Object.hasOwn(existing ?? {}, "ownerId") ? { ownerId: existing.ownerId } : {};
  }

  /** 请求体里带的 ownerId 一律无效：谁拥有这条记录只由服务端会话决定。 */
  function withoutClientOwner(fields) {
    const copy = { ...fields };
    delete copy.ownerId;
    return copy;
  }

  /**
   * 这条记录是不是 ownerId 的。判断本身全部交给 ownership.mjs——
   * 归属规则一旦在这里复制一份，迟早会有一份写得不一样，而那一份就是泄漏口。
   *
   * 读不出归属时返回 false 而不是抛：列表要能跳过这一条继续列，
   * 但**必须在 diagnostics 里指名报出来**，不静默丢掉（老数据要人工指派，
   * 写坏的记录要有人去修；两者都不能变成「查无此记录」）。
   */
  async function belongsTo(record, ownerId, scope, id, diagnostics) {
    const { ownerOf, classifyOwnership, OwnershipError } = await useOwnership();
    try {
      if (mode === "single") {
        // 单用户模式没有「谁」这个维度：本机的数据就是这台机器使用者的，记录里写着谁都照读。
        // 拿记录里的 ownerId 去跟 LOCAL_OWNER_ID 比，会让多租户时期写下的数据在切回本机后
        // 整片消失——同一份数据于是在两个 store 里一半可见一半不见。
        // 归属规则必须两个 store 一致：创意侧 listProjects 的单用户分支判的就是这三条，
        // 一条不差。
        // 只有「不属于任何人」仍然读不到：那不是「归给谁」的问题，是写记录时就断定的不适用。
        // ownerId 写坏的记录也读不到，但会被指名进 diagnostics（catch 里那一段）。
        return classifyOwnership(record).kind !== "none";
      }
      return ownerOf(record, { mode }) === ownerId;
    } catch (error) {
      if (!(error instanceof OwnershipError)) throw error;
      // 「不属于任何人」是写记录时就断定的，不是缺信息，没什么可报给人去补的。
      if (error.code !== "OWNER_NOT_APPLICABLE") {
        diagnostics?.push({ scope, id, code: error.code, message: error.message });
      }
      return false;
    }
  }

  /** 三类根级记录的列表长得一样，抽出来是为了让「漏一处过滤」在结构上更难发生。 */
  async function listOwnedJsonFiles(directory, scope, ownerId) {
    await requireOwnerId(ownerId);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return { items: [], total: 0, diagnostics: [] };
      throw error;
    }
    const names = entries
      .filter((entry) => entry.isFile() && LEGACY_JSON_NAME_PATTERN.test(entry.name))
      .map((entry) => entry.name);
    const diagnostics = [];
    const items = [];
    for (const name of names) {
      const id = name.slice(0, -".json".length);
      const read = await readJsonRecord(path.join(directory, name));
      if (read.kind === "corrupt") {
        // 坏 JSON 与老数据同等待遇：指名报出来。不报就等于告诉用户「这条从来不存在」。
        diagnostics.push({
          scope,
          id,
          code: "LEGACY_RECORD_CORRUPT",
          message: `记录 ${id} 的 JSON 解析失败，已从列表中略过：${read.message}`
        });
        continue;
      }
      // 只有真的读到 ENOENT 才静默略过：文件在 readdir 与读取之间被删掉了，那确实是「没有」。
      if (read.kind !== "record") continue;
      if (await belongsTo(read.record, ownerId, scope, id, diagnostics)) items.push(read.record);
    }
    items.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    return { items, total: items.length, diagnostics };
  }

  // 管理入口（迁移／指派工具）用的三类数据。字面量与 diagnostics 里的 scope 是同一套词，
  // 多造一套「scope 的另一种叫法」只会让两处迟早对不上。
  const SCOPES = ["trial-profiles", "projects", "jobs"];

  /** 记录文件的位置。任务是一条记录一个目录，另外两类是一条记录一个文件。 */
  function recordPathFor(scope, id) {
    if (!SCOPES.includes(scope)) {
      throw new LegacyStoreError("INVALID_SCOPE", `未知的数据类别 ${JSON.stringify(scope)}，只能是 ${SCOPES.join(" / ")}。`);
    }
    // 路由上的 id 是正则匹配出来的，指派工具的 id 却直接来自命令行：
    // 不在这里校验，一个 ../ 就能把归属写到 store 目录外面去。
    if (typeof id !== "string" || !LEGACY_ID_PATTERN.test(id)) {
      throw new LegacyStoreError("INVALID_RECORD_ID", `记录 id 不合法：${JSON.stringify(id ?? null)}。`);
    }
    if (scope === "jobs") return path.join(jobsRoot, id, "job.json");
    return path.join(scope === "projects" ? projectsRoot : profilesRoot, `${id}.json`);
  }

  /** 一类数据下的全部记录 id。目录不存在就是没有记录，不是故障。 */
  async function listRecordIds(scope) {
    const directory = scope === "jobs"
      ? jobsRoot
      : (scope === "projects" ? projectsRoot : profilesRoot);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    if (scope === "jobs") {
      return entries
        .filter((entry) => entry.isDirectory() && LEGACY_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name);
    }
    return entries
      .filter((entry) => entry.isFile() && LEGACY_JSON_NAME_PATTERN.test(entry.name))
      .map((entry) => entry.name.slice(0, -".json".length));
  }

  return {
    mode,

    /** 单条记录的归属判断，八处按 id 读的路由共用它，跨 owner 一律当作不存在。 */
    async owns(record, ownerId) {
      await requireOwnerId(ownerId);
      return belongsTo(record, ownerId, null, null, null);
    },

    // ---- 试钩档案（线材档案）----

    trialProfilePath(id) {
      return path.join(profilesRoot, `${id}.json`);
    },

    async listTrialProfiles({ ownerId } = {}) {
      const listed = await listOwnedJsonFiles(profilesRoot, "trial-profiles", ownerId);
      return { ...listed, items: listed.items.map(decorateTrialProfile) };
    },

    /** 跨 owner 与不存在返回同一个 null：调用方只能回 404，没法把存在性泄漏出去。 */
    async readTrialProfile(id, ownerId) {
      await requireOwnerId(ownerId);
      const record = await readJsonOrNull(this.trialProfilePath(id));
      if (!record) return null;
      return (await belongsTo(record, ownerId, null, null, null)) ? record : null;
    },

    async createTrialProfile({ fields, ownerId } = {}) {
      await requireOwnerId(ownerId);
      const now = new Date().toISOString();
      const profile = {
        schemaVersion: "1.0.0",
        id: randomUUID(),
        revision: 1,
        ...withoutClientOwner(fields),
        ...ownerStampFor(null, ownerId),
        createdAt: now,
        updatedAt: now
      };
      await writeJsonFile(this.trialProfilePath(profile.id), profile);
      return decorateTrialProfile(profile);
    },

    /**
     * 改版是「从零重建」记录，只捞回 createdAt——这正是 ownerId 最容易被静默抹掉的地方。
     * 这里显式写回归属，且写的是**校验通过的请求者**，不是盘上那份的原值：
     * 拿盘上的值兜底会掩盖上游没传 ownerId 的 bug。
     */
    async updateTrialProfile({ id, fields, ownerId } = {}) {
      await requireOwnerId(ownerId);
      const current = await this.readTrialProfile(id, ownerId);
      if (!current) return null;
      const updated = {
        schemaVersion: "1.0.0",
        id,
        revision: current.revision + 1,
        ...withoutClientOwner(fields),
        ...ownerStampFor(current, ownerId),
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString()
      };
      await writeJsonFile(this.trialProfilePath(id), updated);
      return decorateTrialProfile(updated);
    },

    // ---- 多部件项目（Phase 0 既有闭环）----

    multiPartProjectPath(id) {
      return path.join(projectsRoot, `${id}.json`);
    },

    async listMultiPartProjects({ ownerId } = {}) {
      return listOwnedJsonFiles(projectsRoot, "projects", ownerId);
    },

    async readMultiPartProject(id, ownerId) {
      await requireOwnerId(ownerId);
      const record = await readJsonOrNull(this.multiPartProjectPath(id));
      if (!record) return null;
      return (await belongsTo(record, ownerId, null, null, null)) ? record : null;
    },

    /** 整份覆盖写。要求调用方显式给出 ownerId，装配计划那类 `{...project}` 回写也不例外。 */
    async writeMultiPartProject(project, ownerId) {
      await requireOwnerId(ownerId);
      const record = { ...project, ...ownerStampFor(project, ownerId) };
      await writeJsonFile(this.multiPartProjectPath(record.id), record);
      return record;
    },

    // ---- 生成任务 ----

    /**
     * 任务目录下的全部路径都从这里拿，路由里不再拼字符串。
     * format 只影响源文件名：obj 会额外留一份 source.obj，其它格式源文件就是 input.stl。
     */
    jobPaths(id, { format = null } = {}) {
      const jobDir = path.join(jobsRoot, id);
      const inputPath = path.join(jobDir, "input.stl");
      return {
        jobDir,
        inputPath,
        sourcePath: format === "obj" ? path.join(jobDir, "source.obj") : inputPath,
        configPath: path.join(jobDir, "config.json"),
        resultPath: path.join(jobDir, "result"),
        recordPath: path.join(jobDir, "job.json")
      };
    },

    async readJobRecord(id) {
      return readJsonOrNull(this.jobPaths(id).recordPath);
    },

    /**
     * 落盘形态与对外响应形态是两件事：对外那份（publicJob）是一张固定字段白名单，
     * 直接拿它落盘会把 ownerId 静默丢掉，重启后所有任务退化成无归属老数据。
     * 所以这里要求调用方把 ownerId 单独交出来，由 store 钉进记录。
     */
    async writeJobRecord(id, record, ownerId) {
      await requireOwnerId(ownerId);
      const recordPath = this.jobPaths(id).recordPath;
      // 盘上那份归属在**写的时候现读**，不采信调用方带来的那一份。
      //
      // 理由是一个真实的洞：任务这一类的调用方（web-server 的常驻 jobs Map）
      // 会把「盘上写没写 ownerId」memo 在内存里，服务起来之后再也不刷新。
      // 于是运行期间用 assign-owner 指派好的归属，会在下一次回写时被那份旧快照抹掉，
      // 而且没有任何报错——重启前谁都看不出来。
      //
      // 另外三类记录天然免疫，因为它们每次写前都重读一遍盘。这里对齐它们：
      // 把「现读」放进 store，而不是要求每个调用方记得自己刷新——
      // 靠调用方记得的规矩，迟早有一个调用方不记得。
      const onDisk = await readJsonOrNull(recordPath);
      const existing = onDisk ?? record;
      const stored = { ...record, ...ownerStampFor(existing, ownerId) };
      await writeJsonFile(recordPath, stored);
      return stored;
    },

    /**
     * 任务列表。resolveJob 由调用方注入，因为它牵着内存态 Map、重启后的状态修复
     * 和 provenance 补齐——那些是生成流程的事，不该搬进 store。
     * 但「谁能看到哪些」是 store 的事，所以过滤在这里做，注入方无法绕过。
     */
    async listJobs({ ownerId, resolveJob, present = (job) => job } = {}) {
      await requireOwnerId(ownerId);
      if (typeof resolveJob !== "function") {
        throw new LegacyStoreError("RESOLVE_JOB_REQUIRED", "listJobs requires a resolveJob function");
      }
      let entries;
      try {
        entries = await readdir(jobsRoot, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], total: 0, diagnostics: [] };
        throw error;
      }
      const ids = entries
        .filter((entry) => entry.isDirectory() && LEGACY_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name);
      const diagnostics = [];
      const owned = [];
      for (const id of ids) {
        const stored = await readJsonRecord(this.jobPaths(id).recordPath);
        if (stored.kind === "corrupt") {
          diagnostics.push({
            scope: "jobs",
            id,
            code: "LEGACY_RECORD_CORRUPT",
            message: `任务 ${id} 的 job.json 解析失败，已从列表中略过：${stored.message}`
          });
          continue;
        }
        let job = null;
        let resolveFailure = null;
        try {
          job = await resolveJob(id);
        } catch (error) {
          // 单条读不出来不该让整个列表挂掉——原样保留 Phase 0 的这条行为，但要留下痕迹。
          resolveFailure = error;
        }
        // 归属认盘上那份记录，读不到才退回 resolveJob 的结果（任务刚建、job.json 还没落盘）。
        // 只信 resolveJob 是发不出 OWNER_MISSING 的：它自己已经按归属过滤过，
        // 「这条没记归属」和「这条是别人的」在它的返回值里都是 null，
        // 于是老的创意项目会被指名报出等人工指派，老的任务却无声消失。两者必须一致。
        const record = stored.kind === "record" ? stored.record : job;
        if (record === null || record === undefined) continue;
        if (!(await belongsTo(record, ownerId, "jobs", id, diagnostics))) continue;
        if (!job) {
          // 归属判下来是自己的，却拿不到任务本体：这是「不知道」，不是「没有」，要说出来。
          diagnostics.push({
            scope: "jobs",
            id,
            code: "JOB_RESOLVE_FAILED",
            message: `任务 ${id} 属于当前用户但无法还原，已从列表中略过：${
              resolveFailure instanceof Error ? resolveFailure.message : "resolveJob 返回了空值"
            }`
          });
          continue;
        }
        owned.push(job);
      }
      owned.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
      return {
        items: owned.slice(0, JOB_LIST_LIMIT).map(present),
        total: owned.length,
        diagnostics
      };
    },

    // ---- 管理入口：等人工指派的记录 ----

    /**
     * 把三类数据里需要人手介入的记录**指名**列出来，给迁移／指派工具用。
     *
     * 和 listTrialProfiles 那一批分开，是因为它们回答的是两个不同的问题：
     * 列表回答「我能看到什么」，答案取决于是谁在问；这里回答「哪些记录卡住了要人处理」，
     * 答案跟问的人无关——所以它不收 ownerId，也**绝不能挂到普通会话的路由上**：
     * 谁有资格调由调用方把关，store 不假装自己判断得了。
     *
     * ownerMissing 与 unreadable 分成两栏不是啰嗦：前者指派一下就能救，后者得先修数据。
     * 用一栏兼表两者，就是把「不知道归属」和「读不到记录」揉进同一个格子。
     *
     * 每条都自带 scope，用词与 diagnostics 里那个 scope 完全一致——
     * 同一件事在同一个文件里有两种叫法，调用方迟早会把它们对错。
     *
     * @returns {Promise<{ownerMissing: Array<{scope: string, id: string}>,
     *   unreadable: Array<{scope: string, id: string, code: string}>}>}
     */
    async listUnattributed() {
      const { classifyOwnership, OwnershipError } = await useOwnership();
      const ownerMissing = [];
      const unreadable = [];
      for (const scope of SCOPES) {
        for (const id of await listRecordIds(scope)) {
          const read = await readJsonRecord(recordPathFor(scope, id));
          if (read.kind === "corrupt") {
            unreadable.push({ scope, id, code: "LEGACY_RECORD_CORRUPT" });
            continue;
          }
          if (read.kind === "missing") {
            // 任务目录在、job.json 不在：这条记录确实存在过，只是读不到，要有人去看。
            // 另外两类的「文件不在」只可能是 readdir 之后被删掉了，那是真的没有。
            if (scope === "jobs") unreadable.push({ scope, id, code: "LEGACY_RECORD_MISSING" });
            continue;
          }
          try {
            if (classifyOwnership(read.record).kind === "unknown") ownerMissing.push({ scope, id });
          } catch (error) {
            if (!(error instanceof OwnershipError)) throw error;
            // ownerId 写坏了不是「不知道归谁」，是这条记录先得修。
            unreadable.push({ scope, id, code: error.code });
          }
        }
      }
      const order = (record) => `${record.scope} ${record.id}`;
      ownerMissing.sort((left, right) => order(left).localeCompare(order(right)));
      unreadable.sort((left, right) => order(left).localeCompare(order(right)));
      return { ownerMissing, unreadable };
    },

    /**
     * 给一条归属未知的老记录指派 ownerId。
     *
     * 只补归属，别的字段（含 updatedAt）一个都不动：指派是补一条缺失的元数据，
     * 不是一次内容改动；动了 updatedAt，这条老记录就会跳到列表最前面，像是有人刚改过它。
     *
     * 只接受「归属未知」这一种状态。已经有主的记录被「指派」等于悄悄换主；
     * 「不属于任何人」是写记录时就断定的不适用，不是待办；读不出的记录得先修数据。
     * 三者各有各的错误码——揉成一个「指派失败」，工具就没法告诉人下一步该做什么。
     *
     * 写盘走的是三类记录本来就在用的那条路径（writeJsonFile），不另造一套。
     */
    async assignOwner(scope, id, ownerId) {
      const { assertOwnerId, classifyOwnership, OwnershipError } = await useOwnership();
      assertOwnerId(ownerId);
      const filePath = recordPathFor(scope, id);
      const read = await readJsonRecord(filePath);
      if (read.kind === "missing") {
        throw new LegacyStoreError("LEGACY_RECORD_NOT_FOUND", `${scope} 里没有 ${id} 这条记录。`);
      }
      if (read.kind === "corrupt") {
        throw new LegacyStoreError(
          "LEGACY_RECORD_CORRUPT",
          `记录 ${id} 的 JSON 解析失败，指派归属之前要先把它修好：${read.message}`
        );
      }
      let classified;
      try {
        classified = classifyOwnership(read.record);
      } catch (error) {
        if (!(error instanceof OwnershipError)) throw error;
        throw new LegacyStoreError(
          "LEGACY_OWNER_UNREADABLE",
          `记录 ${id} 的 ownerId 写坏了，先修数据再指派：${error.message}`,
          { cause: error }
        );
      }
      if (classified.kind === "owner") {
        throw new LegacyStoreError(
          "LEGACY_OWNER_ALREADY_SET",
          `记录 ${id} 已经有归属了，指派只用于补齐归属未知的老数据，不用于换主。`
        );
      }
      if (classified.kind === "none") {
        throw new LegacyStoreError(
          "LEGACY_OWNER_NOT_APPLICABLE",
          `记录 ${id} 写的是「不属于任何人」，那是写记录时就断定的，不是等人指派。`
        );
      }
      const assigned = { ...read.record, ownerId };
      await writeJsonFile(filePath, assigned);
      return assigned;
    }
  };
}
