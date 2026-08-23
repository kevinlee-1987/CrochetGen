import { derivePartPlan, validatePartPlan } from "./part-plan.mjs";
import { partPlanInvalidation, selectedConceptAssetId } from "./invalidation.mjs";

export class PartPlanServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [], currentRevision } = {}) {
    super(message);
    this.name = "PartPlanServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
    if (currentRevision !== undefined) this.currentRevision = currentRevision;
  }
}

function validationError(code, message, errors) {
  return new PartPlanServiceError(code, message, {
    fieldErrors: errors.map((error) => ({ path: error.path, message: error.message, code: error.code }))
  });
}

// gauge 阈值：低于这个尺寸的部件，当前针法密度基本表达不出结构。
// 这是警告不是阻断，用户仍可确认。
const MINIMUM_EXPRESSIBLE_MM = 20;

export function annotateGaugeWarnings(parts) {
  return parts.map((part) => {
    if (part.construction !== "crochet") return { ...part, gaugeWarning: null };
    const dimensions = ["x", "y", "z"]
      .map((axis) => part.targetDimensionsMm?.[axis])
      .filter((value) => typeof value === "number");
    const smallest = dimensions.length ? Math.min(...dimensions) : null;
    if (smallest === null || smallest >= MINIMUM_EXPRESSIBLE_MM) return { ...part, gaugeWarning: null };
    return {
      ...part,
      gaugeWarning: `最小边 ${smallest} 毫米低于当前可表达阈值 ${MINIMUM_EXPRESSIBLE_MM} 毫米，实物可能钩不出结构。`
    };
  });
}

export function createPartPlanService({
  store,
  conceptStore,
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");
  if (!conceptStore) throw new TypeError("conceptStore is required");

  const writeTails = new Map();
  const withProjectWriteLock = async (projectId, operation) => {
    const previous = writeTails.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    writeTails.set(projectId, current);
    try {
      return await current;
    } finally {
      if (writeTails.get(projectId) === current) writeTails.delete(projectId);
    }
  };

  const requireConfirmedDesign = async (projectId) => {
    const project = await store.readProject(projectId);
    if (project.status === "archived") {
      throw new PartPlanServiceError("INVALID_STATE_TRANSITION", "归档项目不能再修改部件计划。", { statusCode: 409 });
    }
    if (project.confirmedDesignRevision === null) {
      throw new PartPlanServiceError("DESIGN_NOT_CONFIRMED", "请先确认一版设计规格，再规划部件。", { statusCode: 409 });
    }
    return project;
  };

  const latestRevision = async (projectId) => {
    const revisions = await store.listPartPlanRevisions(projectId);
    return revisions.length ? revisions[revisions.length - 1] : null;
  };

  // 失效判断需要「当前活动设计修订」和「计划自己那一版设计下当前选中的图」。
  // 后者必须和 confirmPlan 挑图的规则一致，否则会造出假过期。
  const annotate = async (projectId, plan, project = null) => {
    const current = project ?? await store.readProject(projectId);
    const assets = await conceptStore.listAssets(projectId, { designRevision: plan.designRevision });
    return {
      ...plan,
      invalidation: partPlanInvalidation(plan, {
        activeDesignRevision: current.activeDesignRevision,
        selectedConceptAssetId: selectedConceptAssetId(assets.items, {
          designRevision: plan.designRevision
        })
      })
    };
  };

  const persist = async (projectId, candidate) => {
    const validation = validatePartPlan(candidate);
    if (!validation.ok) {
      throw validationError("PART_PLAN_INVALID", "部件计划包含无效字段。", validation.errors);
    }
    await store.writePartPlan(projectId, validation.value);
    return validation.value;
  };

  return {
    async getLatest(projectId) {
      await store.readProject(projectId);
      const revision = await latestRevision(projectId);
      if (revision === null) {
        throw new PartPlanServiceError("PART_PLAN_NOT_FOUND", "还没有部件计划。", { statusCode: 404 });
      }
      return annotate(projectId, await store.readPartPlan(projectId, revision));
    },

    // 部件任务照着最新的「已确认」计划比对，草稿计划还没承诺任何事。
    async getLatestConfirmed(projectId) {
      const project = await store.readProject(projectId);
      const revisions = await store.listPartPlanRevisions(projectId);
      for (let index = revisions.length - 1; index >= 0; index -= 1) {
        const plan = await store.readPartPlan(projectId, revisions[index]);
        if (plan.status === "confirmed") return annotate(projectId, plan, project);
      }
      return null;
    },

    async getRevision(projectId, revision) {
      await store.readProject(projectId);
      return annotate(projectId, await store.readPartPlan(projectId, revision));
    },

    async listRevisions(projectId) {
      const project = await store.readProject(projectId);
      const revisions = await store.listPartPlanRevisions(projectId);
      const items = [];
      for (const revision of revisions) {
        const plan = await store.readPartPlan(projectId, revision);
        const annotated = await annotate(projectId, plan, project);
        items.push({
          revision: plan.revision,
          status: plan.status,
          designRevision: plan.designRevision,
          partCount: plan.parts.length,
          createdAt: plan.createdAt,
          confirmedAt: plan.confirmedAt,
          invalidation: annotated.invalidation
        });
      }
      return { items, total: items.length };
    },

    // 从已确认设计推导一份新的草稿计划。推导只在这里发生一次，
    // 之后计划独立演进，不与 DesignSpec 双向同步。
    async deriveFromDesign(projectId) {
      return withProjectWriteLock(projectId, async () => {
        const project = await requireConfirmedDesign(projectId);
        const design = await store.readDesignRevision(projectId, project.confirmedDesignRevision);
        const previous = await latestRevision(projectId);
        const derived = derivePartPlan(design, {
          revision: (previous ?? 0) + 1,
          createdAt: now()
        });
        derived.parts = annotateGaugeWarnings(derived.parts);
        return annotate(projectId, await persist(projectId, derived), project);
      });
    },

    async savePlan(projectId, rawInput) {
      return withProjectWriteLock(projectId, async () => {
        const project = await requireConfirmedDesign(projectId);
        const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : null;
        if (!input || !Object.hasOwn(input, "baseRevision") || !Object.hasOwn(input, "partPlan")) {
          throw new PartPlanServiceError("INVALID_PROJECT_INPUT", "保存部件计划必须包含 baseRevision 和 partPlan。", {
            fieldErrors: [
              ...(!input || !Object.hasOwn(input, "baseRevision") ? [{ path: "baseRevision", message: "缺少当前修订号。" }] : []),
              ...(!input || !Object.hasOwn(input, "partPlan") ? [{ path: "partPlan", message: "缺少部件计划。" }] : [])
            ]
          });
        }
        const current = await latestRevision(projectId);
        if (input.baseRevision !== current) {
          throw new PartPlanServiceError("PART_PLAN_CONFLICT", "部件计划已在其他页面更新，请刷新后比较两个版本。", {
            statusCode: 409,
            currentRevision: current
          });
        }
        const revision = (current ?? 0) + 1;
        const candidate = {
          ...structuredClone(input.partPlan),
          schemaVersion: "2.0.0",
          projectId,
          revision,
          designRevision: project.confirmedDesignRevision,
          status: "draft",
          createdAt: now(),
          confirmedAt: null
        };
        // invalidation 是读取时推导出来的展示字段，界面会原样带回来；
        // 它不属于计划本身，存回去之前必须去掉。
        delete candidate.invalidation;
        candidate.parts = annotateGaugeWarnings(candidate.parts ?? []);
        return annotate(projectId, await persist(projectId, candidate), project);
      });
    },

    // 确认部件计划前必须先选定一张概念图：部件树是照着它拆的。
    async confirmPlan(projectId, revision) {
      return withProjectWriteLock(projectId, async () => {
        const project = await requireConfirmedDesign(projectId);
        const current = await latestRevision(projectId);
        if (current !== revision) {
          throw new PartPlanServiceError("PART_PLAN_CONFLICT", "只能确认最新的部件计划修订。", {
            statusCode: 409,
            currentRevision: current
          });
        }
        const source = await store.readPartPlan(projectId, revision);
        if (source.status !== "draft") {
          throw new PartPlanServiceError("INVALID_STATE_TRANSITION", "只有草稿部件计划可以确认。", { statusCode: 409 });
        }
        if (!source.parts.length) {
          throw new PartPlanServiceError("PART_PLAN_INCOMPLETE", "确认前至少需要一个部件。", {
            fieldErrors: [{ path: "parts", message: "确认前至少需要一个部件。" }]
          });
        }

        const assets = await conceptStore.listAssets(projectId, {
          designRevision: project.confirmedDesignRevision
        });
        const selected = assets.items.find((asset) => asset.status === "selected");
        if (!selected) {
          throw new PartPlanServiceError("CONCEPT_NOT_SELECTED", "请先选定一张概念图，再确认部件计划。", {
            statusCode: 409
          });
        }

        const timestamp = now();
        const confirmed = {
          ...source,
          revision: revision + 1,
          conceptAssetId: selected.id,
          status: "confirmed",
          createdAt: timestamp,
          confirmedAt: timestamp
        };
        return annotate(projectId, await persist(projectId, confirmed), project);
      });
    }
  };
}
