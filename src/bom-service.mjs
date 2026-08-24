// BOM 服务（D-09）：把针数统计、线材、填充棉、辅料四个引擎串起来，
// 落一份可复核的 BomRevision。
//
// 这一层要分清两种「算不出」，它们的处置完全相反：
//
// 1. **依据不全** —— 少一个部件的图解、图解已过期、各部件 gauge 不一致。
//    这时整份拒绝。一份少算了一个部件的 BOM，用户会照着买，
//    然后在钩到一半时发现线不够；给半份比不给更坏。
//
// 2. **系数缺失** —— 耗线系数还没有来源。这时照常产出一份 BOM，
//    结构是齐的（几项线材、几项辅料一目了然），数值一律留空，
//    并逐条说明缺的是哪一项。用户由此知道下一步该去补什么。
//
// 落盘的只有 BomRevision 本身。missingSummary 与 notes 是读时从条目推导的——
// 存一份就会有两份真相，和 invalidation、readyForPattern 同一条纪律。

import { assembleBom } from "./bom-assembly.mjs";
import { coefficientTableSha256 } from "./bom-coefficients.mjs";
import { bomInvalidation } from "./invalidation.mjs";
import { deriveVerifiedConfidence } from "./verified-confidence.mjs";
import { summariseStitches } from "./stitch-usage.mjs";
import { computeNotionItems, computeStuffingItem } from "./stuffing-usage.mjs";
import { computeYarnItems } from "./yarn-usage.mjs";

export class BomServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "BomServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

const GAUGE_FIELDS = ["stitchesPer10cm", "roundsPer10cm", "hookSizeMm"];

export function createBomService({
  store,
  partPlanService,
  partTaskService,
  paletteService,
  readDesignRevision,
  readMaterialProfile,
  readPatternJob,
  readPartStl,
  loadTable,
  // 已采信的称重从外面给：BOM 服务不该知道称重是怎么存的，
  // 但「这一版对没对上」只有把两边放在一起才答得出来。
  listVerifications = async () => [],
  newId = () => globalThis.crypto.randomUUID(),
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");

  const requireConfirmedPlan = async (projectId) => {
    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    if (!plan) {
      throw new BomServiceError(
        "PART_PLAN_NOT_CONFIRMED",
        "还没有已确认的部件计划，无法确定这个项目由哪些部件组成。",
        { statusCode: 409 }
      );
    }
    return plan;
  };

  const requirePalette = async (projectId) => {
    try {
      return await paletteService.getPalette(projectId);
    } catch (error) {
      if (error?.code === "PALETTE_NOT_FOUND") {
        throw new BomServiceError(
          "PALETTE_NOT_FOUND",
          "还没有项目调色板。设计里的颜色没有绑到具体线材之前，用量无从谈起。",
          { statusCode: 409 }
        );
      }
      throw error;
    }
  };

  // 需要图解的部件：钩织件。辅料件不经过引擎，也就没有针数。
  const crochetParts = (plan) => (plan.parts ?? []).filter((part) => part.construction !== "accessory");

  /**
   * 把每个钩织部件配上它那份图解。
   *
   * 缺一个就整份拒绝，并点名是哪个部件——「有部件还没好」不构成一条可执行的提示。
   */
  const collectPatterns = async (projectId, plan) => {
    const tasks = await partTaskService.listTasks(projectId).catch(() => ({ items: [] }));
    const byPart = new Map((tasks.items ?? []).map((task) => [task.partId, task]));

    const missing = [];
    const stale = [];
    const resolved = [];
    for (const part of crochetParts(plan)) {
      const task = byPart.get(part.id) ?? null;
      if (!task || task.status !== "succeeded" || !task.patternJobId) {
        missing.push(part.id);
        continue;
      }
      if (task.invalidation?.stale) {
        stale.push(part.id);
        continue;
      }
      const job = await readPatternJob(task.patternJobId).catch(() => null);
      if (!job?.pattern) {
        missing.push(part.id);
        continue;
      }
      resolved.push({ part, task, job });
    }

    if (missing.length) {
      throw new BomServiceError(
        "PATTERNS_INCOMPLETE",
        `这些部件还没有可用的图解：${missing.join("、")}。少算一个部件的线，`
        + "用户会照着买然后钩到一半发现不够，所以整份 BOM 暂不产出。",
        { statusCode: 409 }
      );
    }
    if (stale.length) {
      throw new BomServiceError(
        "PATTERNS_STALE",
        `这些部件的图解已经过期：${stale.join("、")}。照着已被替换的图解算出来的用量没有意义，`
        + "请先重新生成图解。",
        { statusCode: 409 }
      );
    }
    return resolved;
  };

  /**
   * 取项目级 gauge。
   *
   * 各部件必须是同一组实测值——不同 gauge 下同样的针数吃掉的线不一样，
   * 挑其中一组当作「项目的」就是在替用户做一个他没做过的决定。
   */
  const requireGauge = (resolved) => {
    const first = resolved[0]?.job?.parameters ?? {};
    for (const { part, job } of resolved.slice(1)) {
      const mismatched = GAUGE_FIELDS.filter((field) => job.parameters?.[field] !== first[field]);
      if (mismatched.length) {
        throw new BomServiceError(
          "GAUGE_MISMATCH",
          `部件「${part.id}」的实测 gauge（${mismatched.join("、")}）与其他部件不一致，`
          + "这个项目没有一个统一的 gauge，无法据此计算用量。",
          { statusCode: 409 }
        );
      }
    }
    return Object.fromEntries(GAUGE_FIELDS.map((field) => [field, first[field] ?? null]));
  };

  const loadProfiles = async (palette) => {
    const ids = [...new Set((palette.entries ?? [])
      .map((entry) => entry.materialProfileId)
      .filter(Boolean))].sort();
    const profilesById = new Map();
    for (const id of ids) {
      const profile = await readMaterialProfile(id).catch(() => null);
      if (profile) profilesById.set(id, profile);
    }
    return profilesById;
  };

  /**
   * 填充棉的部件：拿得到标准化网格的那些。
   *
   * 拿不到网格不等于不填充，所以这里不静默跳过——computeStuffingItem 会因为
   * 算不出体积而把整条填充标成缺失并点名部件。
   */
  const collectStuffingParts = async (projectId, resolved) => {
    const parts = [];
    for (const { part, task, job } of resolved) {
      const stl = await readPartStl(projectId, task).catch(() => null);
      if (!stl) continue;
      parts.push({
        partId: part.id,
        stl,
        quantity: part.quantity ?? 1,
        targetLongestMm: job.parameters?.targetLongestMm ?? null
      });
    }
    return parts;
  };

  const nextRevision = async (projectId) => {
    const revisions = await store.listBomRevisions(projectId);
    return revisions.length ? revisions[revisions.length - 1] + 1 : 1;
  };

  /**
   * 当前这一刻各项依据的取值，用来和某份 BOM 锁下的那一组对比。
   *
   * 任何一步取不到就留空——取不到本身就是一种「和当初不一样了」，
   * 让它对比失败并报过期，比假装依据还在要诚实。
   */
  const currentInputs = async (projectId) => {
    const table = await loadTable().catch(() => null);
    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    const palette = await paletteService.getPalette(projectId).catch(() => null);
    const tasks = await partTaskService.listTasks(projectId).catch(() => ({ items: [] }));

    const patterns = [];
    for (const part of plan ? crochetParts(plan) : []) {
      const task = (tasks.items ?? []).find((entry) => entry.partId === part.id);
      if (!task?.patternJobId || task.status !== "succeeded") continue;
      const job = await readPatternJob(task.patternJobId).catch(() => null);
      if (!job) continue;
      patterns.push({
        partId: part.id,
        jobId: task.patternJobId,
        patternSha256: job.patternSha256
      });
    }

    const profilesById = palette ? await loadProfiles(palette) : new Map();
    return {
      partPlanRevision: plan?.revision ?? null,
      paletteRevision: palette?.revision ?? null,
      materialProfiles: [...profilesById.values()]
        .map((profile) => ({ id: profile.id, revision: profile.revision }))
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
      patterns,
      bomFormulaVersion: table?.bomFormulaVersion ?? null,
      coefficientsSha256: table ? coefficientTableSha256(table) : null
    };
  };

  // 落盘的 BomRevision 里没有 missingSummary 和 notes，读的时候照同一套规则重新推导。
  const decorate = async (projectId, bom) => {
    const { missingSummary, notes } = assembleBom({
      id: bom.id,
      projectId: bom.projectId,
      revision: bom.revision,
      bomFormulaVersion: bom.bomFormulaVersion,
      lockedInputs: bom.lockedInputs,
      yarnItems: bom.items.filter((item) => item.kind === "yarn"),
      stuffingItem: bom.items.find((item) => item.kind === "stuffing") ?? null,
      notionItems: bom.items.filter((item) => item.kind === "notion"),
      notes: noteworthy(bom),
      createdAt: bom.createdAt
    });
    const table = await loadTable().catch(() => null);
    return {
      bom,
      missingSummary,
      notes,
      invalidation: bomInvalidation(bom, await currentInputs(projectId)),
      // 置信 A 不落盘：它说的是「这一版的估算和实物对上了」，
      // 是这份 BOM 与某次称重之间的关系，不是任何一方的属性。
      // 存进去的话，图解改掉之后它会留在那里继续说「已验证」。
      verified: deriveVerifiedConfidence({
        bom,
        verifications: await listVerifications(projectId).catch(() => []),
        tolerance: table?.verificationTolerance ?? null,
        referenceMaterialProfileId: table?.referenceConditions?.materialProfileId ?? null
      })
    };
  };

  // 项目级说明可以从落盘内容重新推出来，所以不必存：有辅料就有那条长度单位的提醒。
  const noteworthy = (bom) => (
    bom.items.some((item) => item.kind === "notion")
      ? computeNotionItems({ accessories: [], withNotes: true }).notes
      : []
  );

  return {
    /** 算一份新的 BOM 并落成新修订。 */
    async computeBom(projectId) {
      const project = await store.readProject(projectId);
      if (project.status === "archived") {
        throw new BomServiceError("INVALID_STATE_TRANSITION", "归档项目不能再计算 BOM。", {
          statusCode: 409
        });
      }

      const plan = await requireConfirmedPlan(projectId);
      const palette = await requirePalette(projectId);
      const resolved = await collectPatterns(projectId, plan);
      const projectGauge = requireGauge(resolved);
      const table = await loadTable();
      const profilesById = await loadProfiles(palette);

      const contributions = resolved.map(({ part, job }) => ({
        partId: part.id,
        paletteId: part.paletteId ?? null,
        usage: summariseStitches(job.pattern, { quantity: part.quantity ?? 1 })
      }));

      const yarnItems = computeYarnItems({
        contributions,
        table,
        palette,
        profilesById,
        projectGauge
      });

      const stuffingParts = await collectStuffingParts(projectId, resolved);
      // 填充程度是材料档案上的实测设定，档案之间可能不同；取不到就交给引擎去报缺。
      const stuffingLevel = [...profilesById.values()][0]?.stuffingLevel ?? null;
      const stuffingItem = computeStuffingItem({ parts: stuffingParts, table, stuffingLevel });

      const design = await readDesignRevision(projectId, plan.designRevision).catch(() => null);
      const { items: notionItems, notes } = computeNotionItems({
        accessories: design?.accessories ?? [],
        withNotes: true
      });

      const report = assembleBom({
        id: newId(),
        projectId,
        revision: await nextRevision(projectId),
        bomFormulaVersion: table.bomFormulaVersion,
        lockedInputs: {
          partPlanRevision: plan.revision,
          patterns: resolved
            .map(({ part, task, job }) => ({
              partId: part.id,
              jobId: task.patternJobId,
              patternSha256: job.patternSha256
            }))
            .sort((left, right) => (left.partId < right.partId ? -1 : 1)),
          materialProfiles: [...profilesById.values()]
            .map((profile) => ({ id: profile.id, revision: profile.revision }))
            .sort((left, right) => (left.id < right.id ? -1 : 1)),
          paletteRevision: palette.revision,
          coefficientsSha256: coefficientTableSha256(table)
        },
        yarnItems,
        stuffingItem,
        notionItems,
        notes: notionItems.length ? notes : [],
        createdAt: now()
      });

      await store.writeBomRevision(projectId, report.bom);
      return report;
    },

    async getLatest(projectId) {
      await store.readProject(projectId);
      const revisions = await store.listBomRevisions(projectId);
      if (!revisions.length) {
        throw new BomServiceError("BOM_NOT_FOUND", "这个项目还没有算过 BOM。", { statusCode: 404 });
      }
      return decorate(projectId, await store.readBomRevision(projectId, revisions[revisions.length - 1]));
    },

    async getRevision(projectId, revision) {
      await store.readProject(projectId);
      let bom;
      try {
        bom = await store.readBomRevision(projectId, revision);
      } catch (error) {
        // 仓储层的错误码是对的，但它不知道 HTTP。不翻译的话「没有这一版」会变成 500，
        // 而 500 的意思是「我们出错了」，不是「你要的东西不存在」。
        if (error?.code === "BOM_NOT_FOUND") {
          throw new BomServiceError("BOM_NOT_FOUND", `这个项目没有第 ${revision} 版 BOM。`, {
            statusCode: 404
          });
        }
        throw error;
      }
      return decorate(projectId, bom);
    },

    async listRevisions(projectId) {
      await store.readProject(projectId);
      return { items: await store.listBomRevisions(projectId) };
    },

    currentInputs
  };
}
