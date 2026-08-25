// 项目包服务（D-11）：把落盘的各份修订取齐，交给 buildProjectPackage 摆成一份包。
//
// 这一层只做「取」，不做「算」。所有数字都已经在 D-05 至 D-10 算过并落了盘；
// 这里多算一次，就等于给了 PDF/JSON/页面第二份真相。
//
// 与 BOM、装配两个服务不同的是，这里对缺口**不拒绝**：计划的退出门槛第 14 条
// 明说未规划装配时可以导出草稿。缺什么由包自己醒目标出来，
// 而不是让用户拿不到任何东西。唯一的硬前提是已确认的部件计划与设计规格——
// 没有它们，这份包连「这个项目由哪些部件组成」都答不出来。

import { buildProjectPackage, packageEntries } from "./project-package.mjs";
import { createStoreZip } from "./zip-store.mjs";
import { absentTo } from "./absence.mjs";

export class ProjectPackageServiceError extends Error {
  constructor(code, message, { statusCode = 422 } = {}) {
    super(message);
    this.name = "ProjectPackageServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function createProjectPackageService({
  store,
  partPlanService,
  partTaskService,
  paletteService,
  assemblyService,
  bomService,
  // 已采信的称重及其比较结果，加一份校准建议（E-10，V2-FR-11）。
  // 从外面给：项目包不该知道称重是怎么存的。
  listTrialWeighings = async () => [],
  readCalibrationSuggestion = async () => null,
  readPatternJob,
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");

  const crochetParts = (plan) => (plan.parts ?? []).filter((part) => part.construction !== "accessory");

  /**
   * 取每个部件那份图解。
   *
   * 过期的不放进包里，但要单独记下来——过期和没有是两回事：
   * 过期的那份还在，只是它照着的模型已经变了。说成「还没有图解」，
   * 用户会去重跑一个其实已经跑过的任务。
   */
  const collectPatterns = async (projectId, plan) => {
    // 读不出来不是「还没有图解」。上面那段注释已经写明白说错话的代价：
    // 用户会去重跑一个其实已经跑过的任务。这里同样——记录坏了要说出来，
    // 而不是让这份包安静地少几件东西。
    const tasks = await partTaskService.listTasks(projectId).catch(absentTo({ items: [] }));
    const byPart = new Map((tasks.items ?? []).map((task) => [task.partId, task]));

    const patterns = [];
    const stalePartIds = [];
    for (const part of crochetParts(plan)) {
      const task = byPart.get(part.id) ?? null;
      if (!task || task.status !== "succeeded" || !task.patternJobId) continue;
      if (task.invalidation?.stale) {
        stalePartIds.push(part.id);
        continue;
      }
      const job = await readPatternJob(task.patternJobId).catch(() => null);
      if (!job?.pattern) continue;
      patterns.push({
        partId: part.id,
        jobId: task.patternJobId,
        patternSha256: job.patternSha256,
        pattern: job.pattern,
        // 生成参数一起带上：一份没有 gauge 的图解包不是「可独立使用」的，
        // 换一组 gauge 钩出来的尺寸完全不同。
        parameters: job.parameters ?? {}
      });
    }
    return { patterns, stalePartIds };
  };

  const buildPackage = async (projectId) => {
    const project = await store.readProject(projectId);

    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    if (!plan) {
      throw new ProjectPackageServiceError(
        "PART_PLAN_NOT_CONFIRMED",
        "还没有已确认的部件计划，这份包连「项目由哪些部件组成」都答不出来。",
        { statusCode: 409 }
      );
    }
    // 读不到设计规格分两种：抛错，或者返回空。两种都必须收在同一个出口——
    // 漏掉后者的话，一份没有设计的包会一路往下走，直到某处崩在一个 TypeError 上。
    let designSpec = null;
    try {
      designSpec = await store.readDesignRevision(projectId, plan.designRevision);
    } catch {
      designSpec = null;
    }
    if (!designSpec) {
      throw new ProjectPackageServiceError(
        "DESIGN_NOT_FOUND",
        `部件计划照着的第 ${plan.designRevision} 版设计规格已经读不到了。`,
        { statusCode: 409 }
      );
    }

    const { patterns, stalePartIds } = await collectPatterns(projectId, plan);
    // 同一条规矩：还没有配色 / 还没有装配 / 还没有 BOM 都是空，
    // 但它们**存在却读不出来**时不能也被读成「还没有」——
    // 那会让这份包安静地少掉一整块，而缺口清单里一个字都不提。
    const palette = await paletteService.getPalette(projectId).catch(absentTo(null));
    const assemblyReport = await assemblyService.getLatest(projectId).catch(absentTo(null));
    const bomReport = await bomService.getLatest(projectId).catch(absentTo(null));

    return buildProjectPackage({
      project,
      designSpec,
      partPlan: plan,
      palette,
      patterns,
      stalePatternPartIds: stalePartIds,
      assembly: assemblyReport?.assembly ?? null,
      assemblyStale: Boolean(assemblyReport?.invalidation?.stale),
      bom: bomReport?.bom ?? null,
      bomStale: Boolean(bomReport?.invalidation?.stale),
      bomCoefficientsNotice: bomReport?.invalidation?.coefficientsNotice ?? null,
      bomMissingSummary: bomReport?.missingSummary ?? [],
      bomNotes: bomReport?.notes ?? [],
      // 一条读不出来的已采信称重，咽下去之后在包里表现为「这个项目没做过试钩」——
      // 而用户正拿着这份包照着钩。这是所有被吞掉的失败里代价最重的一处。
      trialWeighings: await listTrialWeighings(projectId).catch(absentTo([])),
      calibrationSuggestion: await readCalibrationSuggestion(projectId).catch(absentTo(null)),
      generatedAt: now()
    });
  };

  /**
   * 下载名要能一眼看出这是哪个项目的哪一版，但不能把项目名抄进去——
   * 项目名可以随便改，抄进文件名之后两份同名文件其实是不同版本。
   */
  const fileName = (pkg) => `crochetgen-${pkg.project.id.slice(0, 8)}`
    + `-d${pkg.design.revision}-p${pkg.partPlan.revision}.zip`;

  return {
    getPackage: buildPackage,

    async getZip(projectId) {
      const pkg = await buildPackage(projectId);
      return {
        fileName: fileName(pkg),
        // ZIP 里的时间戳就是这份包的生成时间：同一份包重导一次，
        // 除了生成时间以外应当逐字节相同。
        bytes: createStoreZip(packageEntries(pkg), { modifiedAt: pkg.generatedAt }),
        package: pkg
      };
    }
  };
}
