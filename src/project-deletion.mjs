// 删除一个创意项目及其全部数据。
//
// PRD §18.3：「用户必须能够删除项目及其对话、图片、模型、图解、BOM 和试钩数据。」
// 商业化之后这不只是产品功能，是删除权（GDPR 第 17 条、个人信息保护法第 47 条）——
// 而**归档不是删除**。
//
// ## 为什么是「先盘点再删」
//
// 我一开始想的是「用一张显式清单逐类删，别用递归删目录」。**那个理由是错的**：
// 递归删目录反而不会漏掉将来新增的子目录，它把目录下的一切都删掉。
//
// 真正的两个风险是别的：
//
// 1. **项目目录之外的数据会被漏掉。** 生成任务落在 `jobs/<id>/`，不在项目目录里；
//    只删项目目录，图解产物、输入模型、诊断日志会全部留下——而那些正是
//    「用户上传的模型」和「生成的图解」。
// 2. **递归删一个可被摆布的路径是灾难。** 所以删之前必须过软链接与越界检查。
//
// 所以做法是：**先盘点（explicit inventory）、再删**。盘点做三件事——
// 给用户看清楚会删掉什么、进删除留痕、以及让测试能断言「每一类数据都被数到了」。
// 将来新增一类数据而没进盘点，测试会红，而不是等到有人问「为什么删了还在」。

import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";

/**
 * 一个创意项目在自己目录下会有的所有子目录。
 *
 * 这张表**不是用来决定删什么**（删的是整个目录），是用来**数**的：
 * 盘点报告要说得出「删掉了 3 份概念图、2 份图解、1 份 BOM」。
 * 有测试断言真实目录里不会冒出这张表以外的东西——
 * 冒出来说明有人加了一类数据而没告诉删除这一侧。
 */
export const PROJECT_DATA_KINDS = Object.freeze({
  "conversations": "对话",
  "design-revisions": "设计修订",
  "concept-assets": "概念图",
  "part-plans": "部件计划",
  "part-shapes": "部件轮廓",
  "model-assets": "模型资产",
  "part-tasks": "部件任务",
  "palette": "调色板",
  "bom": "BOM 修订",
  "assembly": "装配版本",
  "trial-weighings": "试钩称重"
});

export class ProjectDeletionError extends Error {
  constructor(code, message, { statusCode = 422 } = {}) {
    super(message);
    this.name = "ProjectDeletionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const countIn = async (directory) => {
  try {
    return (await readdir(directory)).filter((name) => !name.startsWith(".")).length;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
};

/**
 * 这个项目的部件任务引用了哪些生成任务。
 *
 * 两个字段都要看：`patternJobId`（图解那次生成）与 `modelJobId`（模型那次）。
 * 只看一个，另一类的产物就会留在盘上。
 */
async function referencedJobIds(projectDirectory) {
  const tasksDirectory = path.join(projectDirectory, "part-tasks");
  let entries;
  try {
    entries = await readdir(tasksDirectory);
  } catch (error) {
    if (error?.code === "ENOENT") return new Set();
    throw error;
  }
  const ids = new Set();
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    let task;
    try {
      task = JSON.parse(await readFile(path.join(tasksDirectory, entry), "utf8"));
    } catch {
      // 读不出来的任务记录**不能当成「没有引用」**：那会让它引用的生成任务
      // 被判成无人使用而删掉，而那份数据可能还被别人用着。
      // 这里选择保守：报出来，交给上层决定要不要继续。
      throw new ProjectDeletionError(
        "PART_TASK_UNREADABLE",
        `部件任务 ${entry} 读不出来，无法确认它引用了哪些生成任务。请先修好这份记录再删除。`,
        { statusCode: 409 }
      );
    }
    for (const field of ["patternJobId", "modelJobId"]) {
      if (typeof task?.[field] === "string" && task[field]) ids.add(task[field]);
    }
  }
  return ids;
}

/** 除了这个项目，还有谁在引用这些生成任务。 */
async function jobsStillReferencedElsewhere(dataDir, projectId, jobIds) {
  if (jobIds.size === 0) return new Set();
  const kept = new Set();

  // 1) 别的创意项目的部件任务。
  const creativeRoot = path.join(dataDir, "creative-projects");
  let projects = [];
  try {
    projects = await readdir(creativeRoot);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  for (const other of projects) {
    if (other === projectId) continue;
    const otherIds = await referencedJobIds(path.join(creativeRoot, other)).catch(() => new Set());
    for (const id of otherIds) if (jobIds.has(id)) kept.add(id);
  }

  // 2) Phase 0 的多部件项目——它按 jobId 锁定了每个部件的结果版本。
  //    漏掉这一处，删一个创意项目会把一个老玩偶项目的图解抽掉，
  //    而那个项目看起来一切正常，直到有人去下载。
  const legacyRoot = path.join(dataDir, "projects");
  let legacy = [];
  try {
    legacy = await readdir(legacyRoot);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  for (const entry of legacy) {
    if (!entry.endsWith(".json")) continue;
    let record;
    try {
      record = JSON.parse(await readFile(path.join(legacyRoot, entry), "utf8"));
    } catch {
      // 读不出来的多部件项目：**当作它引用了全部**，宁可留下也不误删。
      // 删错了没法撤销，留下了还能再删一次。
      for (const id of jobIds) kept.add(id);
      continue;
    }
    for (const part of record?.parts ?? []) {
      if (typeof part?.jobId === "string" && jobIds.has(part.jobId)) kept.add(part.jobId);
    }
  }
  return kept;
}

/**
 * 盘点：这次删除会删掉什么。
 *
 * **不改任何东西。** 它有三个用处：给用户看清楚、进删除留痕、以及让测试
 * 能断言「每一类数据都被数到了」。
 */
export async function inventoryProject({ dataDir, projectId, projectDirectory }) {
  const counts = {};
  for (const [directory, label] of Object.entries(PROJECT_DATA_KINDS)) {
    const count = await countIn(path.join(projectDirectory, directory));
    if (count > 0) counts[label] = count;
  }
  const jobIds = await referencedJobIds(projectDirectory);
  const keptJobs = await jobsStillReferencedElsewhere(dataDir, projectId, jobIds);
  const deletableJobs = [...jobIds].filter((id) => !keptJobs.has(id));
  return {
    counts,
    jobs: { total: jobIds.size, deletable: deletableJobs, keptForOthers: [...keptJobs] }
  };
}

/**
 * 未被盘点表覆盖的子目录。
 *
 * 有测试用它断言「跑完整条流程之后，项目目录里不会出现这张表以外的东西」。
 * 将来新增一类数据而忘了告诉这里，测试会红——
 * 而不是等到有人问「为什么删了还在」，或者让删除留痕少数一类。
 */
export async function uncountedDirectories(projectDirectory) {
  let entries;
  try {
    entries = await readdir(projectDirectory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && !Object.hasOwn(PROJECT_DATA_KINDS, entry.name))
    .map((entry) => entry.name);
}

/**
 * 真的删。**调用方必须先做过软链接与越界检查**，把检查过的绝对路径传进来——
 * 递归删一个可被摆布的路径是这里唯一会造成灾难的错误。
 */
export async function deleteProjectData({ dataDir, projectId, projectDirectory, inventory }) {
  await rm(projectDirectory, { recursive: true, force: true });
  for (const jobId of inventory.jobs.deletable) {
    // 逐个删，不用通配：jobId 是从记录里读出来的，但拼路径这件事不该依赖它「一定干净」。
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) continue;
    await rm(path.join(dataDir, "jobs", jobId), { recursive: true, force: true });
  }
  return {
    projectId,
    deletedKinds: inventory.counts,
    deletedJobs: inventory.jobs.deletable.length,
    keptJobs: inventory.jobs.keptForOthers.length
  };
}
