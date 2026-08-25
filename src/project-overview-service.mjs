// 项目级状态总览（C-11）：把 V2-FR-12 的版本链摆成一份可读的东西。
//
// 设计版本 → 概念版本 → 部件方案 → 模型版本 → 图解版本 → 装配版本 → BOM 版本。
// 每一环都指明它是照着上一环的哪一版做的；没产出的如实留空，
// 而不是显示成"未开始的下一步"。
//
// 全部读时推导，一个字节都不落盘。downstreamState 也在这里收口：
// B-11 把实体级失效改成了推导，但项目级阶段还留着 Phase A 的粗粒度规则，
// 两套真相并存。现在只剩一套。

import {
  conceptAssetInvalidation,
  deriveDownstreamState,
  selectedConceptAssetId
} from "./invalidation.mjs";
import { absentTo } from "./absence.mjs";

export function createProjectOverviewService({
  projectStore,
  conceptStore,
  partPlanService,
  modelAssetService,
  partTaskService,
  bomService = null,
  assemblyService = null
}) {
  if (!projectStore) throw new TypeError("projectStore is required");

  return {
    async getOverview(projectId) {
      const project = await projectStore.readProject(projectId);

      const assets = await conceptStore.listAssets(projectId).catch(absentTo({ items: [] }));
      const selectedConcept = selectedConceptAssetId(assets.items, {
        designRevision: project.confirmedDesignRevision
      });
      // 仓储层给的是原始资产，没有推导字段。用同一个纯函数就地算，
      // 保证这里和概念图工作区看到的是同一个结论。
      const conceptStale = assets.items.some((asset) => asset.status === "selected"
        && conceptAssetInvalidation(asset, {
          activeDesignRevision: project.activeDesignRevision
        }).stale);

      const partPlan = await partPlanService.getLatest(projectId).catch(() => null);
      const confirmedPlan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
      // 「还没有」和「坏了」分开：读不出来时总览曾经斩钉截铁地报「一个模型都没有」，
      // 而这个数正是人判断「这个项目走到哪一步了」的依据。
      const models = await modelAssetService.listAssets(projectId).catch(absentTo({ items: [] }));
      const tasks = await partTaskService.listTasks(projectId).catch(absentTo({ items: [] }));

      // 逐件展开模型：阶段状态要按每个部件推导，而不是看有没有上传过。
      const modelParts = models.items.flatMap((asset) => asset.parts.map((part) => ({
        assetId: asset.id,
        originalName: asset.originalName,
        objectName: part.objectName,
        partId: part.partId,
        gateOutcome: part.gate?.outcome ?? null,
        confirmed: asset.confirmedAt !== null,
        ready: asset.readyForPattern && part.gate?.outcome === "generatable",
        stale: Boolean(part.invalidation?.stale),
        reasons: part.invalidation?.messages ?? []
      })));

      const patternTasks = tasks.items
        .filter((task) => task.patternJobId || task.modelJobId)
        .map((task) => ({
          taskId: task.id,
          partId: task.partId,
          status: task.status,
          patternJobId: task.patternJobId ?? null,
          modelJobId: task.modelJobId ?? null,
          stale: Boolean(task.invalidation?.stale),
          reasons: task.invalidation?.messages ?? []
        }));

      // BOM 这一环和别的不一样：它锁的是一整组输入，所以过期判定要拿当前那一组去比。
      // 取不到就是「还没算过」，不是「算过但没问题」。
      const assemblyReport = assemblyService
        ? await assemblyService.getLatest(projectId).catch(() => null)
        : null;
      const bomReport = bomService
        ? await bomService.getLatest(projectId).catch(() => null)
        : null;

      return {
        // 完整版本链，从上到下。每一环都指明它是照着上一环的哪一版做的。
        chain: {
          design: {
            activeRevision: project.activeDesignRevision,
            confirmedRevision: project.confirmedDesignRevision,
            status: project.status
          },
          concept: {
            selectedAssetId: selectedConcept,
            designRevision: project.confirmedDesignRevision,
            total: assets.total ?? assets.items.length,
            stale: conceptStale
          },
          partPlan: partPlan
            ? {
              revision: partPlan.revision,
              status: partPlan.status,
              designRevision: partPlan.designRevision,
              conceptAssetId: partPlan.conceptAssetId ?? null,
              stale: Boolean(partPlan.invalidation?.stale),
              reasons: partPlan.invalidation?.messages ?? []
            }
            : null,
          models: {
            total: modelParts.length,
            ready: modelParts.filter((part) => part.ready && !part.stale).length,
            stale: modelParts.filter((part) => part.stale).length,
            items: modelParts
          },
          patterns: {
            total: patternTasks.length,
            succeeded: patternTasks.filter((task) => task.status === "succeeded").length,
            failed: patternTasks.filter((task) => task.status === "failed").length,
            stale: patternTasks.filter((task) => task.stale).length,
            items: patternTasks
          },
          assembly: assemblyReport
            ? {
              revision: assemblyReport.assembly.revision,
              basePartId: assemblyReport.assembly.basePartId,
              steps: assemblyReport.assembly.steps.length,
              stale: assemblyReport.invalidation.stale,
              reasons: assemblyReport.invalidation.messages
            }
            : null,
          bom: bomReport
            ? {
              revision: bomReport.bom.revision,
              confidence: bomReport.bom.confidence,
              status: bomReport.bom.status,
              bomFormulaVersion: bomReport.bom.bomFormulaVersion,
              stale: bomReport.invalidation.stale,
              reasons: bomReport.invalidation.messages,
              // 系数表升版不是失效，是「这份是按旧公式算的」，单独说。
              formulaNotice: bomReport.invalidation.formulaNotice,
              // 采纳一条校准建议之后走的是这一条：公式没变，但系数被填上了值，
              // 也就是说这份 D 级 BOM 现在可能算得出克数了。
              coefficientsNotice: bomReport.invalidation.coefficientsNotice,
              // 有效置信等级：落盘的最高到 B，A 是「这一版对上了」，读时推。
              effectiveConfidence: bomReport.verified?.level ?? bomReport.bom.confidence,
              verifiedReasons: bomReport.verified?.reasons ?? [],
              verifiedCaveats: bomReport.verified?.caveats ?? [],
              missing: bomReport.missingSummary.length
            }
            : null
        },
        downstreamState: deriveDownstreamState({
          hasDesignDraft: project.activeDesignRevision !== null,
          confirmedDesignRevision: project.confirmedDesignRevision,
          activeDesignRevision: project.activeDesignRevision,
          partPlan,
          partPlanStale: Boolean(confirmedPlan?.invalidation?.stale),
          modelParts,
          patternTasks,
          bomRevisions: bomReport ? 1 : 0,
          bomStale: Boolean(bomReport?.invalidation?.stale),
          assemblyVersions: assemblyReport ? 1 : 0,
          assemblyStale: Boolean(assemblyReport?.invalidation?.stale)
        })
      };
    }
  };
}
