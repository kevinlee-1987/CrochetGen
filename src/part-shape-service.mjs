// 轮廓服务（F-11）：收下一份轮廓，并把它生成成一个模型资产。
//
// 这一层唯一的架构主张是：**生成的模型走和上传完全同一道门。**
//
// 也就是说，生成出来的 GLB 不会被直接塞进部件任务，而是交给
// `modelAssetService`，走完标准化 → 语义映射 → 门禁那一整套。理由不是形式主义：
//
// - 门禁是「不通过就不产出可试钩图解」这条规矩的唯一实现处。开第二条通路，
//   就等于开了一个可以绕过它的口子，而那个口子迟早会被走。
// - 生成的模型「必过门禁」是构造保证（ADR-007），但**保证要被验证过才算数**——
//   让它真的去过一遍，保证才有意义。
//
// 所以这里只做三件事：校验轮廓、落盘、把 GLB 交出去。

import { buildShapeGlb } from "./shape-mesh.mjs";
import { validatePartShapeRevision } from "./part-shape.mjs";

export class PartShapeServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "PartShapeServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

export function createPartShapeService({
  store,
  partPlanService,
  modelAssetService,
  newId = () => globalThis.crypto.randomUUID(),
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");

  const requireConfirmedPlan = async (projectId) => {
    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    if (!plan) {
      throw new PartShapeServiceError(
        "PART_PLAN_NOT_CONFIRMED",
        "还没有已确认的部件计划，无从判断这些轮廓描述的是哪些部件。",
        { statusCode: 409 }
      );
    }
    return plan;
  };

  /** 部件计划里每个部件的目标尺寸——轮廓要和它对得上（ADR-007 第 3 条）。 */
  const dimensionsFromPlan = (plan) => Object.fromEntries(
    (plan.parts ?? [])
      .filter((part) => part.construction !== "accessory")
      .map((part) => [part.id, part.targetDimensionsMm ?? null])
  );

  const nextRevision = async (projectId) => {
    const revisions = await store.listPartShapeRevisions(projectId);
    return revisions.length ? revisions[revisions.length - 1] + 1 : 1;
  };

  return {
    /**
     * 给出一份待填的轮廓骨架：每个钩织部件一行，尺寸从部件计划带过来。
     * **轮廓本身一律留空**——那是造型，系统没有依据可以代填（ADR-007 第 5 条）。
     */
    async getSuggestion(projectId) {
      await store.readProject(projectId);
      const plan = await requireConfirmedPlan(projectId);
      return {
        designRevision: plan.designRevision,
        partPlanRevision: plan.revision,
        parts: (plan.parts ?? [])
          .filter((part) => part.construction !== "accessory")
          .map((part) => ({
            partId: part.id,
            name: part.name,
            mainAxis: part.mainAxis ?? null,
            targetDimensionsMm: part.targetDimensionsMm ?? null,
            // 这三样只有决定造型的人知道。
            lengthMm: null,
            crossSection: null,
            profile: null,
            caps: null
          }))
      };
    },

    /** 收下一份轮廓，写成新修订。不合法就拒绝，并指到具体是哪一条哪一点。 */
    async saveShapes(projectId, input) {
      const project = await store.readProject(projectId);
      if (project.status === "archived") {
        throw new PartShapeServiceError("INVALID_STATE_TRANSITION", "归档项目不能再改轮廓。", {
          statusCode: 409
        });
      }
      if (!input || typeof input !== "object" || Array.isArray(input) || !Array.isArray(input.shapes)) {
        throw new PartShapeServiceError("INVALID_SHAPE_INPUT", "轮廓必须是结构化对象，且带 shapes 列表。", {
          statusCode: 400
        });
      }

      const plan = await requireConfirmedPlan(projectId);
      const revision = {
        schemaVersion: "1.0.0",
        id: newId(),
        projectId,
        revision: await nextRevision(projectId),
        designRevision: plan.designRevision,
        shapes: input.shapes,
        createdAt: now()
      };

      // 与目标尺寸的比对在这里做——store 拿不到部件计划。
      const validation = validatePartShapeRevision(revision, {
        targetDimensions: dimensionsFromPlan(plan)
      });
      if (!validation.ok) {
        throw new PartShapeServiceError("PART_SHAPE_INVALID", "轮廓不合法。", {
          fieldErrors: validation.errors.map((entry) => ({
            path: entry.path,
            code: entry.code,
            message: entry.message
          }))
        });
      }

      await store.writePartShapeRevision(projectId, validation.value);
      return { shapes: validation.value, checkedDimensions: validation.checkedDimensions };
    },

    /**
     * 从一版轮廓生成模型资产。
     *
     * **交给 modelAssetService，走和上传完全同一道门。** 生成的 GLB 也会原样落盘，
     * 所以人拿得到它、改得动它、也验得了它——不是一个只存在于内存里的中间物。
     */
    async generateModel(projectId, revisionNumber) {
      const project = await store.readProject(projectId);
      if (project.status === "archived") {
        throw new PartShapeServiceError("INVALID_STATE_TRANSITION", "归档项目不能再生成模型。", {
          statusCode: 409
        });
      }

      let shapes;
      try {
        shapes = await store.readPartShapeRevision(projectId, revisionNumber);
      } catch (error) {
        if (error?.code === "PART_SHAPE_NOT_FOUND") {
          throw new PartShapeServiceError(
            "PART_SHAPE_NOT_FOUND",
            `这个项目没有第 ${revisionNumber} 版轮廓。`,
            { statusCode: 404 }
          );
        }
        throw error;
      }

      // 只用人确认过的轮廓生成模型。AI 建议的在确认之前进不了这一步——
      // 它决定的是要钩多大的东西（ADR-007 第 5 条）。
      const unconfirmed = shapes.shapes
        .filter((shape) => shape.source !== "user-confirmed" && shape.source !== "user-entered")
        .map((shape) => shape.partId)
        .sort();
      if (unconfirmed.length > 0) {
        throw new PartShapeServiceError(
          "SHAPES_NOT_CONFIRMED",
          `这些部件的轮廓还是 AI 建议、没有人确认过：${unconfirmed.join("、")}。`
          + "轮廓决定要钩多大的东西，确认之前不能拿去生成模型。",
          { statusCode: 409 }
        );
      }

      const glb = buildShapeGlb(shapes.shapes);
      return modelAssetService.ingestGeneratedModel(projectId, {
        binary: glb,
        shapeRevision: shapes.revision,
        originalName: `generated-shapes-r${shapes.revision}.glb`
      });
    },

    async getRevision(projectId, revisionNumber) {
      await store.readProject(projectId);
      try {
        return await store.readPartShapeRevision(projectId, revisionNumber);
      } catch (error) {
        if (error?.code === "PART_SHAPE_NOT_FOUND") {
          throw new PartShapeServiceError(
            "PART_SHAPE_NOT_FOUND",
            `这个项目没有第 ${revisionNumber} 版轮廓。`,
            { statusCode: 404 }
          );
        }
        throw error;
      }
    },

    async getLatest(projectId) {
      await store.readProject(projectId);
      const revisions = await store.listPartShapeRevisions(projectId);
      if (!revisions.length) {
        throw new PartShapeServiceError("PART_SHAPE_NOT_FOUND", "这个项目还没有轮廓。", {
          statusCode: 404
        });
      }
      return store.readPartShapeRevision(projectId, revisions[revisions.length - 1]);
    },

    async listRevisions(projectId) {
      await store.readProject(projectId);
      return { items: await store.listPartShapeRevisions(projectId) };
    }
  };
}
