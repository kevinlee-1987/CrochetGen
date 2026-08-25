import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { deleteProjectData, inventoryProject } from "./project-deletion.mjs";
import path from "node:path";

import { validateAssemblyVersion } from "./assembly.mjs";
import { LOCAL_OWNER_ID, assertOwnerId, classifyOwnership, sameOwner } from "./ownership.mjs";
import { validateBomRevision } from "./bom.mjs";
import { validatePartShapeRevision } from "./part-shape.mjs";
import { validateTrialWeighing } from "./trial-weighing.mjs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * 「项目或它下面的某个资源找不到」只有这一句话。
 *
 * 别人的项目、不存在的项目、路由没匹配上的项目子路径，最终都回这一个 404；
 * 只要其中任何一处的措辞不一样，「哪一句」本身就成了另一台
 * 「这个 id 是不是真的存在」的预言机。web 层的兜底文案必须引用这个常量，
 * 别再在那边写一份字面量。
 */
export const CREATIVE_PROJECT_NOT_FOUND_MESSAGE = "创意项目或请求的项目资源不存在。";

export class CreativeProjectStoreError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "CreativeProjectStoreError";
    this.code = code;
  }
}

function assertProjectId(id) {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new CreativeProjectStoreError("INVALID_PROJECT_ID", "项目 id 必须是合法的 UUID。");
  }
}

function assertConversationId(id) {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new CreativeProjectStoreError("INVALID_CONVERSATION_ID", "对话 id 必须是合法的 UUID。");
  }
}

async function atomicWriteJson(targetPath, value) {
  const temporaryPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, targetPath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

async function immutableWriteJson(targetPath, value) {
  const temporaryPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await link(temporaryPath, targetPath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

/**
 * @param {object} options
 * @param {string} options.dataDir 数据根目录。
 * @param {"single"|"multi"} [options.mode] 单用户还是多租户。默认单用户：
 *   不设租户环境变量时，读写路径与改造前一致，不多读一次盘、不比对是谁。
 *   唯一的例外在列表路径（它本来就要扫盘）：显式写着「不属于任何人」的记录谁也读不到，
 *   ownerId 写坏的记录进 diagnostics——两条都与 legacy-store 的单用户分支同一个判法。
 * @param {() => string} [options.currentOwnerId] 当前请求是谁。多租户模式下由
 *   web 层从会话里取；单用户模式下根本不会被调用。
 */
export function createCreativeProjectStore({
  dataDir,
  mode = "single",
  currentOwnerId = () => LOCAL_OWNER_ID
}) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new TypeError("dataDir is required");
  }
  if (mode !== "single" && mode !== "multi") {
    throw new TypeError('mode must be "single" or "multi"');
  }
  const projectsRoot = path.join(path.resolve(dataDir), "creative-projects");
  const writeTails = new Map();
  const withWriteLock = async (key, operation) => {
    const previous = writeTails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    writeTails.set(key, current);
    try {
      return await current;
    } finally {
      if (writeTails.get(key) === current) writeTails.delete(key);
    }
  };
  const projectPath = (id) => {
    assertProjectId(id);
    return path.join(projectsRoot, id);
  };
  const assertSafeDirectory = async (directory) => {
    const stats = await lstat(directory);
    if (stats.isSymbolicLink()) {
      throw new CreativeProjectStoreError("SYMLINK_NOT_ALLOWED", "创意项目存储里不允许链接目录。");
    }
    if (!stats.isDirectory()) {
      throw new CreativeProjectStoreError("INVALID_STORE_DIRECTORY", "创意项目路径不是一个目录。");
    }
    const [resolvedRoot, resolvedDirectory] = await Promise.all([
      realpath(projectsRoot),
      realpath(directory)
    ]);
    const relative = path.relative(resolvedRoot, resolvedDirectory);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new CreativeProjectStoreError("PATH_OUTSIDE_STORE", "创意项目路径解析到了存储根目录之外。");
    }
  };
  const projectNotFound = (cause) => new CreativeProjectStoreError(
    "CREATIVE_PROJECT_NOT_FOUND",
    CREATIVE_PROJECT_NOT_FOUND_MESSAGE,
    cause ? { cause } : {}
  );

  /**
   * 别人的项目与不存在的项目走**同一个**错误对象。
   *
   * 这不是省事：403「你无权访问」等于确认「这个 id 存在」，而项目 id 会出现在
   * 分享链接、导出包和错误报告里。既然拿不到就等于没有，那答案也得是同一句。
   */
  const assertProjectOwnership = async (directory) => {
    // 单用户模式：这台机器上没有「谁」这个维度，一次多余的读盘都不做。
    // 代价说清楚：按 id 读的路径因此连「不属于任何人」也拦不住（列表拦得住，它本来就要扫盘）。
    // 要拦就得在这里也读一次 project.json，而那次读会把项目不存在时下游本来的错误码
    // （例如 DESIGN_REVISION_NOT_FOUND）一并改掉——为一个产品里根本写不出来的记录状态，
    // 换掉改造前的接口行为和每一次单用户读盘的开销，不划算。
    if (mode !== "multi") return;
    let project;
    try {
      project = await readJson(path.join(directory, "project.json"));
    } catch (error) {
      if (error?.code === "ENOENT") throw projectNotFound(error);
      if (error instanceof SyntaxError) {
        // 读不出归属就不能放行，而且连「它坏了」都不能说：
        // CREATIVE_PROJECT_CORRUPT 与「不存在」的 404 不是同一句话，
        // 于是任何人都能拿一个坏掉的项目确认「这个 id 真的存在」。
        // 判不了是谁的，就连它存不存在都不该确认——一律回「不存在」。
        // 数据没有因此消失：坏记录会出现在 listUnattributedProjects 的 unreadable 里。
        throw projectNotFound(error);
      }
      throw error;
    }
    if (!sameOwner(project, currentOwnerId(), { mode })) throw projectNotFound();
  };

  /**
   * 项目目录下的每一类子记录（设计修订、部件任务、概念图、BOM、装配、称重……）
   * 都从这里取路径，所以归属校验挂在这一处就覆盖了全部创意侧读写——
   * 「新加一个子资源忘了加过滤」在结构上不再可能发生。
   */
  const assertSafeProjectDirectory = async (projectId) => {
    const directory = projectPath(projectId);
    await assertSafeDirectory(directory);
    await assertProjectOwnership(directory);
    return directory;
  };

  /** 落盘时该不该写归属：单用户不写、也不抹掉盘上已有的（理由见 legacy-store）。 */
  const ownerStampFor = (existing) => {
    if (mode === "multi") return { ownerId: currentOwnerId() };
    return Object.hasOwn(existing ?? {}, "ownerId") ? { ownerId: existing.ownerId } : {};
  };
  /**
   * 扫一遍项目根目录，逐条给出「这条记录是什么状况」。
   * listProjects（按人过滤的视图）与 listUnattributedProjects（等人工处理的清单）
   * 都从这一处取结果：归属判断一旦复制成两份，迟早有一份写得不一样，
   * 而写得不一样的那一份就是泄漏口。
   *
   * 每条的 kind：
   *   "owner"      读得出归属
   *   "none"       显式写了「不属于任何人」，谁也读不到，也不需要指派
   *   "unknown"    多租户之前的老数据，没记归属，等人工指派
   *   "unreadable" 连 project.json 都读不出（坏 JSON / 缺文件 / 越界链接 / ownerId 写坏），
   *                归属无从判断
   * "unknown" 和 "unreadable" 分成两类不是啰嗦：前者指派一下就能救，后者得先修数据。
   * 用一个格子兼表两者，就是把「不知道归属」和「读不到记录」揉进同一个表示。
   * 目录根本不存在时返回 null，让调用方自己决定空清单长什么样。
   *
   * 单用户模式下也照样分类，不走捷径。这里报的是**盘上的事实**（这条记录写没写归属），
   * 事实与模式无关；「本机模式下看得见什么」是 listProjects 的判断。
   * 一旦在这里就把所有记录当成本机使用者的，listUnattributedProjects 在单用户模式下
   * 就会回一份空清单——而盘上明明全是没记归属、迁移前必须指派的记录。
   * 那不是空答案，是错误答案。
   */
  const scanProjects = async () => {
    let entries;
    try {
      entries = await readdir(projectsRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    const scanned = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) continue;
      let project;
      try {
        const directory = projectPath(entry.name);
        await assertSafeDirectory(directory);
        project = await readJson(path.join(directory, "project.json"));
      } catch (error) {
        // 坏 JSON 有自己的 code：说清是「这份元数据坏了」而不是笼统的读失败，
        // 修的人才知道该去看哪一个文件。
        const code = error instanceof SyntaxError
          ? "CREATIVE_PROJECT_CORRUPT"
          : (error?.code ?? "CREATIVE_PROJECT_READ_FAILED");
        scanned.push({ projectId: entry.name, kind: "unreadable", code, ownerId: null, project: null });
        continue;
      }
      let classified;
      try {
        classified = classifyOwnership(project);
      } catch (error) {
        // ownerId 写坏了不当成「不知道」：那会让一条坏记录悄悄变成公开数据。
        scanned.push({
          projectId: entry.name,
          kind: "unreadable",
          code: error?.code ?? "OWNER_ID_INVALID",
          ownerId: null,
          project: null
        });
        continue;
      }
      scanned.push({ projectId: entry.name, kind: classified.kind, ownerId: classified.ownerId, project });
    }
    return scanned;
  };

  /**
   * 空清单的形状要和有内容时一致。
   * 单用户模式下没有 unattributed 这个字段＝「不适用」（这台机器上没有归属这个维度）；
   * 多租户模式下它是 0＝「有这个维度，眼下没有待处理的」。两者不能用同一个表示。
   */
  const emptyListing = () => (
    mode === "multi"
      ? { items: [], total: 0, diagnostics: [], unattributed: { ownerMissing: 0, unreadable: 0 } }
      : { items: [], total: 0, diagnostics: [] }
  );

  const revisionFileName = (revision) => {
    if (!Number.isInteger(revision) || revision < 1 || revision > 999999) {
      throw new CreativeProjectStoreError("INVALID_DESIGN_REVISION", "设计修订号必须是 1 至 999999 之间的整数。");
    }
    return `${String(revision).padStart(6, "0")}.json`;
  };
  const revisionPath = (projectId, revision) => path.join(
    projectPath(projectId),
    "design-revisions",
    revisionFileName(revision)
  );
  const conversationPath = (projectId, conversationId) => {
    assertConversationId(conversationId);
    return path.join(projectPath(projectId), "conversations", `${conversationId}.json`);
  };

  return {
    // 服务层要看得见模式：有几处「多租户才做」的额外读盘（例如设计修订先读一遍项目，
    // 为的是不让两种 404 的 code 变成存在性预言机），单用户模式下没有别人可枚举，
    // 那次读盘就只剩「把改造前的错误码换掉」这一个效果。
    mode,

    async createProject(project) {
      assertProjectId(project?.id);
      await mkdir(projectsRoot, { recursive: true });
      const directory = projectPath(project.id);
      try {
        await mkdir(directory);
      } catch (error) {
        if (error?.code === "EEXIST") {
          await assertSafeDirectory(directory);
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_EXISTS", "创意项目已存在。", { cause: error });
        }
        throw error;
      }
      await Promise.all([
        mkdir(path.join(directory, "conversations")),
        mkdir(path.join(directory, "design-revisions"))
      ]);
      const owned = { ...project, ...ownerStampFor(null) };
      await atomicWriteJson(path.join(directory, "project.json"), owned);
      return structuredClone(owned);
    },

    async readProject(id) {
      try {
        const directory = await assertSafeProjectDirectory(id);
        return await readJson(path.join(directory, "project.json"));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_CORRUPT", "创意项目的元数据不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async updateProject(project) {
      assertProjectId(project?.id);
      const targetPath = path.join(projectPath(project.id), "project.json");
      return withWriteLock(targetPath, async () => {
        await assertSafeProjectDirectory(project.id).catch((error) => {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
          }
          throw error;
        });
        let current;
        try {
          current = JSON.parse(await readFile(targetPath, "utf8"));
        } catch (error) {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
          }
          throw error;
        }
        // 归属重新盖一遍，而不是指望调用方把它带回来：服务层多处是
        // 「从头造一个对象再写回」（创建流程就是），漏带一次这条记录就变成无主数据。
        // 盖的是**已经通过校验的请求者**，不是盘上那份的原值——
        // 上面的 assertSafeProjectDirectory 已经确认过这个项目属于他。
        const owned = { ...project, ...ownerStampFor(current) };
        await atomicWriteJson(targetPath, owned);
        return structuredClone(owned);
      });
    },

    /**
     * 门槛第 1 条：ownerId 是必填的位置参数，缺了就抛。
     * 这里没有「列全部」这种调用方式——不是靠调用方记得过滤，是根本调不通。
     */
    /**
     * 删除一个项目及其全部数据（PRD §18.3 的删除权）。
     *
     * **归属检查与软链接检查都在 assertSafeProjectDirectory 里**——
     * 这是全仓唯一一次递归删除用户数据，路径必须是检查过的那一个，
     * 而不是调用方拼出来的。
     *
     * 盘点在删之前做：删掉之后就再也数不出来了，而删除留痕要说得出删了什么。
     */
    async deleteProject(projectId) {
      return withWriteLock(projectPath(projectId), async () => {
        const directory = await assertSafeProjectDirectory(projectId);
        const inventory = await inventoryProject({
          dataDir: path.resolve(dataDir),
          projectId,
          projectDirectory: directory
        });
        return deleteProjectData({
          dataDir: path.resolve(dataDir),
          projectId,
          projectDirectory: directory,
          inventory
        });
      });
    },

    /** 只盘点不删——给「确认删除」那一步看的。 */
    async inventoryForDeletion(projectId) {
      const directory = await assertSafeProjectDirectory(projectId);
      return inventoryProject({
        dataDir: path.resolve(dataDir),
        projectId,
        projectDirectory: directory
      });
    },

    /**
     * 产品意见。**不放在项目目录里**——它是提给这个产品的，不是提给某个项目的；
     * 而且项目会被删掉，意见不该跟着一起没了。
     */
    async writeFeedback(record) {
      const directory = path.join(path.resolve(dataDir), "feedback");
      await mkdir(directory, { recursive: true });
      await atomicWriteJson(path.join(directory, `${record.id}.json`), record);
      return record;
    },

    async listFeedback() {
      const directory = path.join(path.resolve(dataDir), "feedback");
      let entries;
      try {
        entries = await readdir(directory);
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], total: 0, diagnostics: [] };
        throw error;
      }
      const items = [];
      const diagnostics = [];
      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        try {
          items.push(await readJson(path.join(directory, entry)));
        } catch (error) {
          // 读不出来的意见**要报出来**：它从名单里消失，不代表没人提过。
          diagnostics.push({ id: entry.replace(/\.json$/, ""), code: error?.code ?? "FEEDBACK_UNREADABLE" });
        }
      }
      items.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
      return { items, total: items.length, diagnostics };
    },

    async listProjects({ ownerId } = {}) {
      assertOwnerId(ownerId);
      const scanned = await scanProjects();
      if (scanned === null) return emptyListing();
      const items = [];
      const diagnostics = [];
      // 判不了归属的记录只进计数、不进 diagnostics。
      // 「全站还有 N 条待人工指派」是使用者该知道的；「这 N 条的 id 是什么」不是——
      // 说出 id 就等于确认这些 id 存在，而整个仓库把越权一律回 404 图的正是不确认这一点。
      // 这条列表以前是唯一一个绕过它的口子，而且是成批地绕。
      let ownerMissing = 0;
      let unreadable = 0;
      for (const record of scanned) {
        if (record.kind === "unreadable") {
          // 单用户模式下这台机器只有一个使用者，坏记录必然是他的，指名报出来他才修得了；
          // 多租户下连它是谁的都判不出来，也就判不了能不能说，于是只报一个数。
          if (mode === "multi") unreadable += 1;
          else diagnostics.push({ projectId: record.projectId, code: record.code });
          continue;
        }
        // 「不属于任何人」是写的时候就断定的，不是待办：哪种模式下都读不到，
        // 也不该被报出来等人指派。legacy-store 的单用户分支判的是同一条规则。
        if (record.kind === "none") continue;
        if (record.kind === "unknown") {
          // 多租户下老数据不默认归给任何人，也不静默消失：这里记一笔计数，
          // 指名的那份在 listUnattributedProjects 里，只给管理入口看。
          if (mode === "multi") {
            ownerMissing += 1;
            continue;
          }
          // 单用户模式下没记归属就是这台机器使用者的——这不是猜，是本机应用的前提。
          items.push(record.project);
          continue;
        }
        // 单用户模式不做归属比对：记录里写着谁都照读，
        // 否则多租户时期写下的数据切回本机就整片消失了。
        if (mode === "multi" && record.ownerId !== ownerId) continue;
        items.push(record.project);
      }
      items.sort((left, right) => (
        String(right.updatedAt).localeCompare(String(left.updatedAt)) || left.id.localeCompare(right.id)
      ));
      const listing = { items, total: items.length, diagnostics };
      if (mode === "multi") listing.unattributed = { ownerMissing, unreadable };
      return listing;
    },

    /**
     * 管理入口：把需要人手介入的记录**指名**列出来。
     *
     * 和 listProjects 分成两个方法，是因为它们回答的是两个不同的问题：
     * listProjects 回答「我能看到什么」，答案取决于是谁在问；
     * 这个回答「哪些记录卡住了要人处理」，答案跟问的人无关——所以它不收 ownerId。
     * 也正因为不收，它**绝不能挂到普通会话的路由上**：谁有资格调由调用方把关，
     * store 不假装自己判断得了。
     */
    async listUnattributedProjects() {
      const scanned = await scanProjects();
      if (scanned === null) return { ownerMissing: [], unreadable: [] };
      const ownerMissing = [];
      const unreadable = [];
      for (const record of scanned) {
        if (record.kind === "unknown") ownerMissing.push(record.projectId);
        else if (record.kind === "unreadable") unreadable.push({ projectId: record.projectId, code: record.code });
      }
      ownerMissing.sort();
      unreadable.sort((left, right) => left.projectId.localeCompare(right.projectId));
      return { ownerMissing, unreadable };
    },

    /**
     * 管理入口：给一个归属未知的项目指派 ownerId。和 listUnattributedProjects 一样
     * 不看当前会话是谁，所以同样**绝不能挂到普通会话的路由上**。
     *
     * 只补归属，别的字段（含 updatedAt）一个都不动：指派是补一条缺失的元数据，
     * 不是一次内容改动；动了 updatedAt，这个老项目就会跳到列表最前面，像是有人刚改过它。
     *
     * 只接受「归属未知」这一种状态：已经有主的记录被「指派」等于悄悄换主；
     * 「不属于任何人」是写记录时就断定的不适用，不是待办；读不出的记录得先修数据。
     * 三者各有各的错误码——揉成一个「指派失败」，工具就没法告诉人下一步该做什么。
     * 这里说得出「它坏了」「它已经有主了」，不像会话路由那样一律回 404：
     * 会话路由怕的是泄漏「这个 id 存在」，而管理入口本来就是拿着 id 清单来的。
     *
     * 走的是 project.json 本来就在用的原子写路径与同一把写锁，不另造一套。
     */
    async assignProjectOwner(projectId, ownerId) {
      assertOwnerId(ownerId);
      const directory = projectPath(projectId);
      const targetPath = path.join(directory, "project.json");
      return withWriteLock(targetPath, async () => {
        let project;
        try {
          await assertSafeDirectory(directory);
          project = await readJson(targetPath);
        } catch (error) {
          if (error?.code === "ENOENT") throw projectNotFound(error);
          if (error instanceof SyntaxError) {
            throw new CreativeProjectStoreError(
              "CREATIVE_PROJECT_CORRUPT",
              "创意项目的元数据不是有效的 JSON，指派归属之前要先把它修好。",
              { cause: error }
            );
          }
          throw error;
        }
        let classified;
        try {
          classified = classifyOwnership(project);
        } catch (error) {
          throw new CreativeProjectStoreError(
            "CREATIVE_PROJECT_CORRUPT",
            "创意项目的 ownerId 写坏了，指派归属之前要先把它修好。",
            { cause: error }
          );
        }
        if (classified.kind === "owner") {
          throw new CreativeProjectStoreError(
            "CREATIVE_PROJECT_OWNER_ALREADY_SET",
            "这个创意项目已经有归属了，指派只用于补齐归属未知的老数据，不用于换主。"
          );
        }
        if (classified.kind === "none") {
          throw new CreativeProjectStoreError(
            "CREATIVE_PROJECT_OWNER_NOT_APPLICABLE",
            "这个创意项目写的是「不属于任何人」，那是写记录时就断定的，不是等人指派。"
          );
        }
        const assigned = { ...project, ownerId };
        await atomicWriteJson(targetPath, assigned);
        return structuredClone(assigned);
      });
    },

    async writePartTask(projectId, partTask) {
      assertProjectId(projectId);
      if (partTask?.projectId !== projectId) {
        throw new CreativeProjectStoreError("PART_TASK_PROJECT_MISMATCH", "部件任务属于另一个项目。");
      }
      if (typeof partTask?.id !== "string" || !UUID_PATTERN.test(partTask.id)) {
        throw new CreativeProjectStoreError("INVALID_PART_TASK_ID", "部件任务 id 必须是合法的 UUID。");
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      const tasksDirectory = path.join(directory, "part-tasks");
      await mkdir(tasksDirectory, { recursive: true });
      await assertSafeDirectory(tasksDirectory);
      // 任务状态会反复变化，因此用原子覆盖写而不是不可变发布；
      // 不可变的是设计修订和部件计划，任务只是它们的执行记录。
      await atomicWriteJson(path.join(tasksDirectory, `${partTask.id}.json`), partTask);
      return partTask;
    },

    async readPartTask(projectId, taskId) {
      if (typeof taskId !== "string" || !UUID_PATTERN.test(taskId)) {
        throw new CreativeProjectStoreError("INVALID_PART_TASK_ID", "部件任务 id 必须是合法的 UUID。");
      }
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const tasksDirectory = path.join(directory, "part-tasks");
        await assertSafeDirectory(tasksDirectory);
        return await readJson(path.join(tasksDirectory, `${taskId}.json`));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PART_TASK_NOT_FOUND", "部件任务不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PART_TASK_CORRUPT", "部件任务不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listPartTasks(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const tasksDirectory = path.join(directory, "part-tasks");
        await assertSafeDirectory(tasksDirectory);
        entries = await readdir(tasksDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], total: 0, diagnostics: [] };
        throw error;
      }
      const items = [];
      const diagnostics = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const taskId = entry.name.slice(0, -5);
        if (!UUID_PATTERN.test(taskId)) continue;
        try {
          items.push(await this.readPartTask(projectId, taskId));
        } catch (error) {
          diagnostics.push({ taskId, code: error?.code ?? "PART_TASK_READ_FAILED" });
        }
      }
      items.sort((left, right) => (
        left.partPlanRevision - right.partPlanRevision || left.partId.localeCompare(right.partId)
      ));
      return { items, total: items.length, diagnostics };
    },

    async writePartPlan(projectId, partPlan) {
      assertProjectId(projectId);
      revisionFileName(partPlan?.revision);
      if (partPlan?.projectId !== projectId) {
        throw new CreativeProjectStoreError("PART_PLAN_PROJECT_MISMATCH", "部件计划属于另一个项目。");
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      const plansDirectory = path.join(directory, "part-plans");
      await mkdir(plansDirectory, { recursive: true });
      await assertSafeDirectory(plansDirectory);
      const targetPath = path.join(plansDirectory, revisionFileName(partPlan.revision));
      try {
        await immutableWriteJson(targetPath, partPlan);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("PART_PLAN_REVISION_EXISTS", "部件计划修订已存在。", { cause: error });
        }
        throw error;
      }
      return partPlan;
    },

    async readPartPlan(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const plansDirectory = path.join(directory, "part-plans");
        await assertSafeDirectory(plansDirectory);
        return await readJson(path.join(plansDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PART_PLAN_NOT_FOUND", "部件计划修订不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PART_PLAN_CORRUPT", "部件计划不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listPartPlanRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const plansDirectory = path.join(directory, "part-plans");
        await assertSafeDirectory(plansDirectory);
        entries = await readdir(plansDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    /**
     * BOM 修订。与部件计划、调色板同构，但多一道落盘前校验——
     * BOM 是这条链上唯一一个用户会照着花钱的产物，一份不合契约的 BOM
     * （比如置信 D 却带着克数）一旦落盘，就会变成一个有免责声明的数字。
     */
    async writeAssemblyVersion(projectId, assembly) {
      assertProjectId(projectId);
      revisionFileName(assembly?.revision);
      if (assembly?.projectId !== projectId) {
        throw new CreativeProjectStoreError("ASSEMBLY_PROJECT_MISMATCH", "装配版本属于另一个项目。");
      }
      // 和 BOM 同一条：校验在写盘之前。一份装不起来的说明落了盘，
      // 就会跟着项目包一起交到照着做的人手里，而那时已经钩完了。
      const validation = validateAssemblyVersion(assembly);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "ASSEMBLY_VERSION_INVALID",
          `装配版本未通过校验：${validation.errors.map((error) => error.path).join("、")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      const assemblyDirectory = path.join(directory, "assembly");
      await mkdir(assemblyDirectory, { recursive: true });
      await assertSafeDirectory(assemblyDirectory);
      try {
        await immutableWriteJson(
          path.join(assemblyDirectory, revisionFileName(assembly.revision)),
          validation.value
        );
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("ASSEMBLY_VERSION_EXISTS", "装配版本已存在。", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readAssemblyVersion(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const assemblyDirectory = path.join(directory, "assembly");
        await assertSafeDirectory(assemblyDirectory);
        return await readJson(path.join(assemblyDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("ASSEMBLY_NOT_FOUND", "装配版本不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("ASSEMBLY_CORRUPT", "装配版本不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listAssemblyVersions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const assemblyDirectory = path.join(directory, "assembly");
        await assertSafeDirectory(assemblyDirectory);
        entries = await readdir(assemblyDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writePartShapeRevision(projectId, shapes) {
      assertProjectId(projectId);
      revisionFileName(shapes?.revision);
      if (shapes?.projectId !== projectId) {
        throw new CreativeProjectStoreError(
          "PART_SHAPE_PROJECT_MISMATCH",
          "部件轮廓修订属于另一个项目。"
        );
      }
      // 只校验轮廓自身：与目标尺寸的比对要拿到部件计划，那是服务层的事。
      // 但**自身不合法的绝不落盘**——生成器对水密性的保证正建立在这上面。
      const validation = validatePartShapeRevision(shapes);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "PART_SHAPE_INVALID",
          `部件轮廓修订未通过校验：${validation.errors.map((error) => error.path).join("、")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      const shapeDirectory = path.join(directory, "part-shapes");
      await mkdir(shapeDirectory, { recursive: true });
      await assertSafeDirectory(shapeDirectory);
      try {
        await immutableWriteJson(
          path.join(shapeDirectory, revisionFileName(shapes.revision)),
          validation.value
        );
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("PART_SHAPE_EXISTS", "部件轮廓修订已存在。", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readPartShapeRevision(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const shapeDirectory = path.join(directory, "part-shapes");
        await assertSafeDirectory(shapeDirectory);
        return await readJson(path.join(shapeDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PART_SHAPE_NOT_FOUND", "部件轮廓修订不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PART_SHAPE_CORRUPT", "部件轮廓修订不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listPartShapeRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const shapeDirectory = path.join(directory, "part-shapes");
        await assertSafeDirectory(shapeDirectory);
        entries = await readdir(shapeDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writeTrialWeighing(projectId, weighing) {
      assertProjectId(projectId);
      revisionFileName(weighing?.revision);
      if (weighing?.projectId !== projectId) {
        throw new CreativeProjectStoreError(
          "TRIAL_WEIGHING_PROJECT_MISMATCH",
          "试钩称重属于另一个项目。"
        );
      }
      // 校验在写盘之前，理由和 BOM 一样，但这里还多一层：一条记错的称重
      // 长得和记对的一模一样，落盘之后再没有任何东西能发现它。
      const validation = validateTrialWeighing(weighing);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "TRIAL_WEIGHING_INVALID",
          `试钩称重未通过校验：${validation.errors.map((error) => error.path).join("、")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      const weighingDirectory = path.join(directory, "trial-weighings");
      await mkdir(weighingDirectory, { recursive: true });
      await assertSafeDirectory(weighingDirectory);
      try {
        await immutableWriteJson(
          path.join(weighingDirectory, revisionFileName(weighing.revision)),
          validation.value
        );
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("TRIAL_WEIGHING_EXISTS", "试钩称重已存在。", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readTrialWeighing(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const weighingDirectory = path.join(directory, "trial-weighings");
        await assertSafeDirectory(weighingDirectory);
        return await readJson(path.join(weighingDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("TRIAL_WEIGHING_NOT_FOUND", "试钩称重不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("TRIAL_WEIGHING_CORRUPT", "试钩称重不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listTrialWeighings(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const weighingDirectory = path.join(directory, "trial-weighings");
        await assertSafeDirectory(weighingDirectory);
        entries = await readdir(weighingDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writeBomRevision(projectId, bom) {
      assertProjectId(projectId);
      revisionFileName(bom?.revision);
      if (bom?.projectId !== projectId) {
        throw new CreativeProjectStoreError("BOM_PROJECT_MISMATCH", "BOM 修订属于另一个项目。");
      }
      const validation = validateBomRevision(bom);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "BOM_REVISION_INVALID",
          `BOM 修订未通过校验：${validation.errors.map((error) => error.path).join("、")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      const bomDirectory = path.join(directory, "bom");
      await mkdir(bomDirectory, { recursive: true });
      await assertSafeDirectory(bomDirectory);
      try {
        await immutableWriteJson(path.join(bomDirectory, revisionFileName(bom.revision)), validation.value);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("BOM_REVISION_EXISTS", "BOM 修订已存在。", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readBomRevision(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const bomDirectory = path.join(directory, "bom");
        await assertSafeDirectory(bomDirectory);
        return await readJson(path.join(bomDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("BOM_NOT_FOUND", "BOM 修订不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("BOM_CORRUPT", "BOM 修订不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listBomRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const bomDirectory = path.join(directory, "bom");
        await assertSafeDirectory(bomDirectory);
        entries = await readdir(bomDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    // 调色板与部件计划同构：每个修订一个不可变文件，当前状态是修订号最大的那个。
    // 映射是用户一次一次点出来的，历史必须留着——他要能看出自己改过什么。
    async writeProjectPalette(projectId, palette) {
      assertProjectId(projectId);
      revisionFileName(palette?.revision);
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      const paletteDirectory = path.join(directory, "palette");
      await mkdir(paletteDirectory, { recursive: true });
      await assertSafeDirectory(paletteDirectory);
      try {
        await immutableWriteJson(path.join(paletteDirectory, revisionFileName(palette.revision)), palette);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("PALETTE_REVISION_EXISTS", "配色修订已存在。", { cause: error });
        }
        throw error;
      }
      return palette;
    },

    async readProjectPalette(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const paletteDirectory = path.join(directory, "palette");
        await assertSafeDirectory(paletteDirectory);
        return await readJson(path.join(paletteDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PALETTE_NOT_FOUND", "配色修订不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PALETTE_CORRUPT", "配色修订不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listProjectPaletteRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const paletteDirectory = path.join(directory, "palette");
        await assertSafeDirectory(paletteDirectory);
        entries = await readdir(paletteDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writeDesignRevision(projectId, designSpec) {
      assertProjectId(projectId);
      revisionFileName(designSpec?.revision);
      if (designSpec?.projectId !== projectId) {
        throw new CreativeProjectStoreError("DESIGN_PROJECT_MISMATCH", "设计修订属于另一个项目。");
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      await assertSafeDirectory(path.join(directory, "design-revisions"));
      const targetPath = revisionPath(projectId, designSpec?.revision);
      try {
        await immutableWriteJson(targetPath, designSpec);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("DESIGN_REVISION_EXISTS", "设计修订已存在。", { cause: error });
        }
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      }
      return structuredClone(designSpec);
    },

    async readDesignRevision(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        await assertSafeDirectory(path.join(directory, "design-revisions"));
        return await readJson(revisionPath(projectId, revision));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("DESIGN_REVISION_NOT_FOUND", "设计修订不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("DESIGN_REVISION_CORRUPT", "设计修订不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async listDesignRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const revisionsDirectory = path.join(directory, "design-revisions");
        await assertSafeDirectory(revisionsDirectory);
        entries = await readdir(revisionsDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      }
      const revisions = entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
      return Promise.all(revisions.map((revision) => this.readDesignRevision(projectId, revision)));
    },

    async createConversation(projectId, { createdAt }) {
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      });
      await assertSafeDirectory(path.join(directory, "conversations"));
      const conversation = {
        schemaVersion: "2.0.0",
        id: randomUUID(),
        projectId,
        messages: [],
        createdAt,
        updatedAt: createdAt
      };
      try {
        await immutableWriteJson(conversationPath(projectId, conversation.id), conversation);
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", CREATIVE_PROJECT_NOT_FOUND_MESSAGE, { cause: error });
        }
        throw error;
      }
      return structuredClone(conversation);
    },

    async readConversation(projectId, conversationId) {
      assertConversationId(conversationId);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        await assertSafeDirectory(path.join(directory, "conversations"));
        return await readJson(conversationPath(projectId, conversationId));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CONVERSATION_NOT_FOUND", "对话不存在。", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("CONVERSATION_CORRUPT", "对话不是有效的 JSON。", { cause: error });
        }
        throw error;
      }
    },

    async appendMessage(projectId, conversationId, message) {
      assertConversationId(conversationId);
      const targetPath = conversationPath(projectId, conversationId);
      return withWriteLock(targetPath, async () => {
        const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CONVERSATION_NOT_FOUND", "对话不存在。", { cause: error });
          }
          throw error;
        });
        await assertSafeDirectory(path.join(directory, "conversations"));
        let conversation;
        try {
          conversation = await readJson(targetPath);
        } catch (error) {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CONVERSATION_NOT_FOUND", "对话不存在。", { cause: error });
          }
          if (error instanceof SyntaxError) {
            throw new CreativeProjectStoreError("CONVERSATION_CORRUPT", "对话不是有效的 JSON。", { cause: error });
          }
          throw error;
        }
        const messages = [...conversation.messages, structuredClone(message)].sort((left, right) => (
          String(left.createdAt).localeCompare(String(right.createdAt)) || String(left.id).localeCompare(String(right.id))
        ));
        const updated = {
          ...conversation,
          messages,
          updatedAt: String(message.createdAt).localeCompare(String(conversation.updatedAt)) > 0
            ? message.createdAt
            : conversation.updatedAt
        };
        await atomicWriteJson(targetPath, updated);
        return structuredClone(updated);
      });
    }
  };
}
