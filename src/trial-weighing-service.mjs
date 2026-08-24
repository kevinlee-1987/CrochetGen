// 称重记录服务（E-03）：把一次实物称重收下来，并把「收下」和「采信」分开。
//
// V2-FR-10 有一条容易被实现成反面的要求：「不完整或异常记录可以保存，
// 但不得进入自动系数汇总」。做反了的样子是——校验很严，不完整的记录直接拒收，
// 于是钩到一半停下来的那次试钩就什么都没留下。那次试钩恰恰是最该留下的：
// 它记录了一个失败，而失败是研究里最贵的数据。
//
// 所以这一层的分工是：
// - **契约层**（E-01）只拦「内部矛盾」——起止重量和消耗量对不上、口径没声明。
//   那种记录不是不完整，是错的，留着会污染后面的每一次汇总。
// - **这一层**收下所有自洽的记录，然后如实算出它**缺什么**，
//   并且只让「完整且钩完了」的记录能被采信。
//
// 采信的门槛为什么是「完整且钩完」：耗线系数回答的是「钩完一整件用掉多少线」。
// 一次钩到第 12 圈就停下的记录答不了这个问题；一次只称了三种颜色里两种的记录
// 也答不了。它们可以留着当证据，但不能变成样本。

import { validateTrialWeighing } from "./trial-weighing.mjs";
import { buildCalibrationSuggestion } from "./calibration-suggestion.mjs";
import { trialWeighingInvalidation } from "./invalidation.mjs";
import { summariseStitches } from "./stitch-usage.mjs";
import { compareWeighing, summariseErrors } from "./weighing-comparison.mjs";

export class TrialWeighingServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "TrialWeighingServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

// pending-review 是唯一的入口状态：任何新记录都从「还没人看过」开始。
const REVIEWABLE_STATUSES = ["accepted", "rejected"];

export function createTrialWeighingService({
  store,
  partPlanService,
  partTaskService,
  paletteService,
  bomService,
  // 读**未经装饰**的那一版 BOM。不能走 bomService.getRevision：
  // 那条路会去推导置信 A，而置信 A 又要读所有已采信的称重——两边互相调用，
  // 一个请求就能把进程挂死。这里只需要 items 与 revision，读原始的就够。
  readBomRevision,
  readPatternJob,
  newId = () => globalThis.crypto.randomUUID(),
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");

  const crochetParts = (plan) => (plan.parts ?? []).filter((part) => part.construction !== "accessory");

  /**
   * 取当前这一刻的锁定输入。
   *
   * 称重必须绑定一份 BOM：这次称的结果要和某个估算对照，没有估算就无从谈误差。
   */
  const collectLockedInputs = async (projectId) => {
    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    if (!plan) {
      throw new TrialWeighingServiceError(
        "PART_PLAN_NOT_CONFIRMED",
        "还没有已确认的部件计划，无法确定这次称的是哪些部件。",
        { statusCode: 409 }
      );
    }
    const palette = await paletteService.getPalette(projectId).catch(() => null);
    if (!palette) {
      throw new TrialWeighingServiceError(
        "PALETTE_NOT_FOUND",
        "还没有项目调色板。不知道每种设计色对应哪团线，称出来的克数没法归属。",
        { statusCode: 409 }
      );
    }
    const bomReport = await bomService.getLatest(projectId).catch(() => null);
    if (!bomReport) {
      throw new TrialWeighingServiceError(
        "BOM_NOT_FOUND",
        "还没有计算 BOM。称重是拿实物和估算对照，没有估算就无从谈误差。",
        { statusCode: 409 }
      );
    }

    const tasks = await partTaskService.listTasks(projectId).catch(() => ({ items: [] }));
    const byPart = new Map((tasks.items ?? []).map((task) => [task.partId, task]));
    const patterns = [];
    for (const part of crochetParts(plan)) {
      const task = byPart.get(part.id) ?? null;
      if (!task?.patternJobId || task.status !== "succeeded") continue;
      const job = await readPatternJob(task.patternJobId).catch(() => null);
      if (!job) continue;
      patterns.push({
        partId: part.id,
        jobId: task.patternJobId,
        patternSha256: job.patternSha256
      });
    }
    if (patterns.length === 0) {
      throw new TrialWeighingServiceError(
        "PATTERNS_INCOMPLETE",
        "这个项目还没有任何可用的图解，没有可称的东西。",
        { statusCode: 409 }
      );
    }
    patterns.sort((left, right) => (left.partId < right.partId ? -1 : 1));

    const materialProfiles = [...new Set((palette.entries ?? [])
      .map((entry) => entry.materialProfileId)
      .filter(Boolean))]
      .sort()
      .map((id) => ({ id, revision: null }));

    return { plan, palette, bomReport, patterns, materialProfiles };
  };

  /** 把材料档案的当前修订补上——锁定的是「这次称的是哪一版档案」。 */
  const withProfileRevisions = async (materialProfiles) => {
    const resolved = [];
    for (const entry of materialProfiles) {
      const profile = await store.readMaterialProfile?.(entry.id).catch(() => null) ?? null;
      resolved.push({ id: entry.id, revision: profile?.revision ?? 1 });
    }
    return resolved;
  };

  /**
   * 这条记录缺什么。读时推导，不落盘。
   *
   * 「缺」不是「错」：缺东西的记录照样收，只是不能被采信。
   */
  const describeCompleteness = (weighing, { palette }) => {
    const missing = [];

    if (weighing.outcome !== "completed") {
      missing.push("这次试钩没有钩完，用掉的线不代表一整件的用量。");
    }

    const mappedColors = (palette?.entries ?? [])
      .filter((entry) => entry.materialProfileId !== null)
      .map((entry) => entry.designPaletteId);
    const weighed = new Set(weighing.colors.map((entry) => entry.paletteId));
    const notWeighed = mappedColors.filter((paletteId) => !weighed.has(paletteId)).sort();
    if (notWeighed.length) {
      missing.push(`这些设计色没有称：${notWeighed.join("、")}。`);
    }

    if (!weighing.stuffing) {
      missing.push("没有记录填充棉用量。");
    }

    // 口径不一致本身不是缺失，但它决定了这条记录能和谁放在一起汇总，
    // 所以要在这里说出来，而不是等到汇总时才发现凑不够样本。
    const scopes = new Set(weighing.colors.map((entry) => entry.includesSeaming));
    if (scopes.size > 1) {
      missing.push("同一条记录里各颜色的缝合口径不一致，无法作为一个样本使用。");
    }

    return { complete: missing.length === 0, missing };
  };

  /**
   * 取这条记录当初对照的**那一版** BOM。
   *
   * 不是最新那一版：拿最新的比，比出来的误差属于另一次估算。
   * 读的是原始修订而不是装饰过的报告——见 readBomRevision 上的注释。
   */
  const readComparedBom = async (projectId, weighing) => {
    const revision = weighing?.lockedInputs?.bomRevision;
    if (!Number.isInteger(revision)) return null;
    if (typeof readBomRevision === "function") {
      return await readBomRevision(projectId, revision).catch(() => null);
    }
    const report = await bomService.getRevision(projectId, revision).catch(() => null);
    return report?.bom ?? null;
  };

  /** 当前这一刻的各项取值，用来和某条记录锁下的那一组对比。 */
  const currentInputs = async (projectId) => {
    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    const palette = await paletteService.getPalette(projectId).catch(() => null);
    const bomReport = await bomService.getLatest(projectId).catch(() => null);

    const patterns = [];
    if (plan) {
      const tasks = await partTaskService.listTasks(projectId).catch(() => ({ items: [] }));
      const byPart = new Map((tasks.items ?? []).map((task) => [task.partId, task]));
      for (const part of crochetParts(plan)) {
        const task = byPart.get(part.id) ?? null;
        if (!task?.patternJobId || task.status !== "succeeded") continue;
        const job = await readPatternJob(task.patternJobId).catch(() => null);
        if (!job) continue;
        patterns.push({ partId: part.id, jobId: task.patternJobId, patternSha256: job.patternSha256 });
      }
      patterns.sort((left, right) => (left.partId < right.partId ? -1 : 1));
    }

    const profileIds = [...new Set((palette?.entries ?? [])
      .map((entry) => entry.materialProfileId)
      .filter(Boolean))].sort();

    return {
      bomRevision: bomReport?.bom?.revision ?? null,
      partPlanRevision: plan?.revision ?? null,
      paletteRevision: palette?.revision ?? null,
      patterns,
      materialProfiles: await withProfileRevisions(profileIds.map((id) => ({ id })))
    };
  };

  const decorate = async (projectId, weighing) => {
    const palette = await paletteService.getPalette(projectId).catch(() => null);
    return {
      weighing,
      completeness: describeCompleteness(weighing, { palette }),
      // 估算/实际/误差三列读时推导，不落盘——和 missingSummary 同一条纪律。
      comparison: compareWeighing({ weighing, bom: await readComparedBom(projectId, weighing) }),
      // 过期不等于无效：秤上那个数是实物量出来的，图解改版不会让它变得不对。
      // 标出来是为了别让人以为它反映当前状态，不是为了把它作废。
      invalidation: trialWeighingInvalidation(weighing, await currentInputs(projectId))
    };
  };

  const nextRevision = async (projectId) => {
    const revisions = await store.listTrialWeighings(projectId);
    return revisions.length ? revisions[revisions.length - 1] + 1 : 1;
  };

  const persist = async (projectId, weighing) => {
    try {
      return await store.writeTrialWeighing(projectId, weighing);
    } catch (error) {
      if (error?.code === "TRIAL_WEIGHING_INVALID") {
        const validation = validateTrialWeighing(weighing);
        throw new TrialWeighingServiceError("TRIAL_WEIGHING_INVALID", "称重记录不合法。", {
          fieldErrors: validation.errors.map((entry) => ({
            path: entry.path,
            code: entry.code,
            message: entry.message
          }))
        });
      }
      throw error;
    }
  };

  return {
    /**
     * 给出一份待填的称重表骨架：锁定输入已经算好，每个已映射的设计色一行。
     * 重量与口径一律留空——那几样只有拿着秤的人知道。
     */
    async getContext(projectId) {
      await store.readProject(projectId);
      const { plan, palette, bomReport, patterns, materialProfiles } = await collectLockedInputs(projectId);
      return {
        lockedInputs: {
          bomRevision: bomReport.bom.revision,
          partPlanRevision: plan.revision,
          paletteRevision: palette.revision,
          patterns,
          materialProfiles: await withProfileRevisions(materialProfiles)
        },
        colors: (palette.entries ?? [])
          .filter((entry) => entry.materialProfileId !== null)
          .map((entry) => ({
            paletteId: entry.designPaletteId,
            materialProfileId: entry.materialProfileId,
            colorCode: entry.colorCode,
            startGrams: null,
            remainingGrams: null,
            consumedGrams: null,
            consumedMetres: null,
            includesSeaming: null,
            reworkGrams: null
          })),
        // 未映射的设计色称不了：不知道它对应哪团线，称出来的克数没法归属。
        unmappedColors: (palette.entries ?? [])
          .filter((entry) => entry.materialProfileId === null)
          .map((entry) => entry.designPaletteId)
          .sort()
      };
    },

    /** 收下一次称重。锁定输入由服务端算，不接受客户端传。 */
    async recordWeighing(projectId, input) {
      const project = await store.readProject(projectId);
      if (project.status === "archived") {
        throw new TrialWeighingServiceError("INVALID_STATE_TRANSITION", "归档项目不能再记录称重。", {
          statusCode: 409
        });
      }
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new TrialWeighingServiceError("INVALID_INPUT", "称重记录必须是结构化对象。", {
          statusCode: 400
        });
      }

      const { plan, palette, bomReport, patterns, materialProfiles } = await collectLockedInputs(projectId);

      const weighing = {
        schemaVersion: "1.0.0",
        id: newId(),
        projectId,
        revision: await nextRevision(projectId),
        lockedInputs: {
          bomRevision: bomReport.bom.revision,
          partPlanRevision: plan.revision,
          paletteRevision: palette.revision,
          patterns,
          materialProfiles: await withProfileRevisions(materialProfiles)
        },
        testerName: input.testerName,
        weighedAt: input.weighedAt ?? now(),
        scale: input.scale,
        colors: Array.isArray(input.colors) ? input.colors : input.colors,
        stuffing: input.stuffing ?? null,
        outcome: input.outcome,
        // 新记录一律从「还没人看过」开始。采信是一个单独的、显式的动作。
        status: "pending-review",
        notes: typeof input.notes === "string" ? input.notes : "",
        createdAt: now()
      };

      const stored = await persist(projectId, weighing);
      return {
        weighing: stored,
        completeness: describeCompleteness(stored, { palette }),
        comparison: compareWeighing({ weighing: stored, bom: bomReport.bom })
      };
    },

    /**
     * 复核一条记录。写成新修订，原始那一版一个字段都不动（ADR-006 第 6 条）。
     *
     * 不完整的记录不能被采信：耗线系数回答的是「钩完一整件用掉多少线」，
     * 一次钩到一半停下的记录答不了这个问题。它可以留着当证据，但不能变成样本。
     */
    async reviewWeighing(projectId, revision, { status, notes } = {}) {
      const project = await store.readProject(projectId);
      if (project.status === "archived") {
        throw new TrialWeighingServiceError("INVALID_STATE_TRANSITION", "归档项目不能再复核称重。", {
          statusCode: 409
        });
      }
      if (!REVIEWABLE_STATUSES.includes(status)) {
        throw new TrialWeighingServiceError(
          "INVALID_REVIEW_STATUS",
          "复核结论只能是 accepted 或 rejected。",
          { statusCode: 400 }
        );
      }

      let source;
      try {
        source = await store.readTrialWeighing(projectId, revision);
      } catch (error) {
        if (error?.code === "TRIAL_WEIGHING_NOT_FOUND") {
          throw new TrialWeighingServiceError(
            "TRIAL_WEIGHING_NOT_FOUND",
            `这个项目没有第 ${revision} 版称重记录。`,
            { statusCode: 404 }
          );
        }
        throw error;
      }
      if (source.status !== "pending-review") {
        throw new TrialWeighingServiceError(
          "ALREADY_REVIEWED",
          `第 ${revision} 版已经复核过了（${source.status}），复核结论不重写。`,
          { statusCode: 409 }
        );
      }

      const palette = await paletteService.getPalette(projectId).catch(() => null);
      const completeness = describeCompleteness(source, { palette });
      if (status === "accepted" && !completeness.complete) {
        throw new TrialWeighingServiceError(
          "INCOMPLETE_CANNOT_BE_ACCEPTED",
          "这条记录不完整，不能采信为样本——但它会原样保留下来。",
          {
            statusCode: 409,
            fieldErrors: completeness.missing.map((message) => ({ path: "completeness", message }))
          }
        );
      }

      const reviewed = {
        ...source,
        id: newId(),
        revision: await nextRevision(projectId),
        status,
        notes: typeof notes === "string" ? notes : source.notes,
        createdAt: now()
      };
      const stored = await persist(projectId, reviewed);
      return { weighing: stored, completeness, reviewedFrom: revision };
    },

    async getLatest(projectId) {
      await store.readProject(projectId);
      const revisions = await store.listTrialWeighings(projectId);
      if (!revisions.length) {
        throw new TrialWeighingServiceError("TRIAL_WEIGHING_NOT_FOUND", "这个项目还没有称重记录。", {
          statusCode: 404
        });
      }
      return decorate(projectId, await store.readTrialWeighing(projectId, revisions[revisions.length - 1]));
    },

    async getRevision(projectId, revision) {
      await store.readProject(projectId);
      try {
        return await decorate(projectId, await store.readTrialWeighing(projectId, revision));
      } catch (error) {
        if (error?.code === "TRIAL_WEIGHING_NOT_FOUND") {
          throw new TrialWeighingServiceError(
            "TRIAL_WEIGHING_NOT_FOUND",
            `这个项目没有第 ${revision} 版称重记录。`,
            { statusCode: 404 }
          );
        }
        throw error;
      }
    },

    async listWeighings(projectId) {
      await store.readProject(projectId);
      const revisions = await store.listTrialWeighings(projectId);
      const items = [];
      const accepted = [];
      for (const revision of revisions) {
        const weighing = await store.readTrialWeighing(projectId, revision);
        if (weighing.status === "accepted") {
          accepted.push(compareWeighing({
            weighing,
            bom: await readComparedBom(projectId, weighing)
          }));
        }
        items.push({
          revision,
          status: weighing.status,
          outcome: weighing.outcome,
          testerName: weighing.testerName,
          weighedAt: weighing.weighedAt,
          bomRevision: weighing.lockedInputs.bomRevision
        });
      }
      return {
        items,
        // 只有 accepted 能进汇总。这个计数是「现在有几个样本」的唯一口径。
        acceptedCount: items.filter((entry) => entry.status === "accepted").length,
        total: items.length,
        // 误差概览也只收已采信且可比的那些（PRD 第 22 节的「平均绝对误差」）。
        errors: summariseErrors(accepted)
      };
    },

    /**
     * 从已采信的称重推出一份项目级校准建议（E-05）。
     *
     * **只建议不生效**：这里产出的数不被任何引擎读取。要让它生效，
     * 人得把它抄进 configs/bom-coefficients-v1.json 并写上 source。
     * 这一步刻意保留手工——一个自动生效的系数会在某天悄悄改变
     * 所有历史项目的解读方式。
     */
    async getSuggestion(projectId) {
      await store.readProject(projectId);
      const revisions = await store.listTrialWeighings(projectId);

      const samples = [];
      let gauge = null;
      for (const revision of revisions) {
        const weighing = await store.readTrialWeighing(projectId, revision);
        // 只有 accepted 进汇总。保存不等于采信（V2-FR-10）。
        if (weighing.status !== "accepted") continue;

        const bom = await readComparedBom(projectId, weighing);
        const stitches = await countStitchesByProfile(projectId, weighing);
        if (stitches === null) continue;

        gauge = gauge ?? stitches.gauge;
        const estimateByProfile = new Map(
          (bom?.items ?? [])
            .filter((item) => item.kind === "yarn" && item.materialProfileId)
            .map((item) => [item.materialProfileId, item.estimatedGrams])
        );

        for (const entry of weighing.colors) {
          samples.push({
            weighingId: weighing.id,
            materialProfileId: entry.materialProfileId,
            includesSeaming: entry.includesSeaming,
            consumedGrams: entry.consumedGrams,
            totalStitches: stitches.byProfile.get(entry.materialProfileId) ?? 0,
            estimatedGrams: estimateByProfile.get(entry.materialProfileId) ?? null
          });
        }
      }

      return buildCalibrationSuggestion({
        id: newId(),
        projectId,
        revision: 1,
        samples,
        gauge,
        createdAt: now()
      });
    },

    describeCompleteness
  };

  /**
   * 数出这次称重所对应的那一版图解里，每份材料档案各摊到多少针。
   *
   * 用的是**锁定的那一版**部件计划与图解，不是当前版——这条记录称的是当时那件东西。
   * 任何一环取不到就整条跳过：拿一个少算了部件的针数去除克数，
   * 得到的「一针多少克」会系统性偏高，而它看起来完全正常。
   */
  async function countStitchesByProfile(projectId, weighing) {
    const plan = await partPlanService.getRevision(projectId, weighing.lockedInputs.partPlanRevision)
      .catch(() => null);
    if (!plan) return null;

    const palette = await paletteService.getRevision?.(projectId, weighing.lockedInputs.paletteRevision)
      .catch(() => null) ?? null;
    if (!palette) return null;
    const profileByPalette = new Map(
      (palette.entries ?? []).map((entry) => [entry.designPaletteId, entry.materialProfileId])
    );

    const byProfile = new Map();
    let gauge = null;
    for (const locked of weighing.lockedInputs.patterns) {
      const part = (plan.parts ?? []).find((entry) => entry.id === locked.partId);
      if (!part) return null;
      const job = await readPatternJob(locked.jobId).catch(() => null);
      // 内容变了就不能用：这条记录称的是当初那一版图解钩出来的东西。
      if (!job?.pattern || job.patternSha256 !== locked.patternSha256) return null;

      let usage;
      try {
        usage = summariseStitches(job.pattern, { quantity: part.quantity ?? 1 });
      } catch {
        return null;
      }
      gauge = gauge ?? {
        stitchesPer10cm: job.parameters?.stitchesPer10cm ?? null,
        roundsPer10cm: job.parameters?.roundsPer10cm ?? null,
        hookSizeMm: job.parameters?.hookSizeMm ?? null
      };

      const profileId = profileByPalette.get(part.paletteId) ?? null;
      if (!profileId) continue;
      byProfile.set(profileId, (byProfile.get(profileId) ?? 0) + usage.totalStitches);
    }
    return { byProfile, gauge };
  }
}
