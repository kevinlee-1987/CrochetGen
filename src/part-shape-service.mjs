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
import { requestShapeSuggestion } from "./shape-provider.mjs";
import { MAX_REFERENCE_IMAGES, validateReferenceImages } from "./reference-image.mjs";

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
  shapeProvider = null,
  shapeProviderTimeoutMs = 30_000,
  /** 读一张参考图（F-10）。没有注入就是这个部署不读图，附了图会明确报错。 */
  readReferenceImage = null,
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

  /**
   * 把 `referenceAssetIds` 换成要发给模型的那几张图（F-10）。
   *
   * **图给的是形状，不是尺寸。** 一张图没有比例尺，所以最大半径仍然由
   * targetDimensionsMm 倒推——这条写在提示词里，也由「轮廓必须与目标尺寸对得上」
   * 在数据层兜住：模型真从图上估了一个数，这份建议连保存都保存不了。
   */
  const collectReferences = async (projectId, referenceAssetIds) => {
    if (referenceAssetIds === undefined || referenceAssetIds === null) return [];
    if (!Array.isArray(referenceAssetIds)) {
      throw new PartShapeServiceError("INVALID_SHAPE_INPUT", "referenceAssetIds 必须是列表。", {
        statusCode: 400
      });
    }
    if (referenceAssetIds.length === 0) return [];
    if (referenceAssetIds.length > MAX_REFERENCE_IMAGES) {
      throw new PartShapeServiceError("TOO_MANY_REFERENCES", `一次最多附 ${MAX_REFERENCE_IMAGES} 张参考图。`, {
        statusCode: 400
      });
    }
    if (typeof readReferenceImage !== "function") {
      throw new PartShapeServiceError(
        "REFERENCE_IMAGES_UNAVAILABLE",
        "这个部署没有接读参考图的能力，附上的图不会被读取。",
        { statusCode: 409 }
      );
    }
    const references = [];
    for (const assetId of referenceAssetIds) {
      try {
        references.push(await readReferenceImage(projectId, assetId));
      } catch (error) {
        // 「这张图不存在」和「磁盘读不出来」是两件事，后者不能咽下去当 404。
        if (error?.code !== "CONCEPT_ASSET_NOT_FOUND" && error?.code !== "INVALID_CONCEPT_ASSET_ID") throw error;
        throw new PartShapeServiceError(
          "REFERENCE_IMAGE_NOT_FOUND",
          `读不到参考图 ${typeof assetId === "string" ? assetId : "（ID 不合法）"}。`,
          { statusCode: 404 }
        );
      }
    }
    const validation = validateReferenceImages(references, "referenceAssetIds");
    if (!validation.ok) {
      throw new PartShapeServiceError("INVALID_REFERENCES", "参考图不能这样附。", {
        statusCode: 400,
        fieldErrors: validation.errors
      });
    }
    return references;
  };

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

    /**
     * 让模型建议一份轮廓（F-09），并写成一版 `ai-suggested` 的修订。
     *
     * 走的是和创意建议**同一条**「建议 → 人确认」的路：建议即一版草稿修订，
     * 人改完再存一版 `user-confirmed`。`generateModel` 早就在拒绝 `ai-suggested`，
     * 确认门是现成的，这里不新开一道。
     *
     * 三件事在这里守住：
     *
     * - **来源由服务端盖章**。模型自报的那一份在适配器里已经被抹掉，
     *   这里盖上 `ai-suggested`——它没有资格陈述「这份数据怎么来的」。
     * - **谱系落进修订本身**。创意那条路把它挂在助手消息上，轮廓这条路没有对话，
     *   落在别处就等于答不出「这一版轮廓是哪一版提示词出来的」。
     * - **对不上目标尺寸就整份拒绝，不落盘**，并把差多少报出来。绝不拿模型给的
     *   轮廓去覆盖设计里的尺寸——那是自动纠正，会把模型的系统性偏差掩盖掉。
     */
    async suggestShapes(projectId, rawInput = {}) {
      if (!shapeProvider) {
        throw new PartShapeServiceError(
          "SHAPE_PROVIDER_UNAVAILABLE",
          "没有配置轮廓建议服务。",
          { statusCode: 503 }
        );
      }
      const project = await store.readProject(projectId);
      if (project.status === "archived") {
        throw new PartShapeServiceError("INVALID_STATE_TRANSITION", "归档项目不能再改轮廓。", {
          statusCode: 409
        });
      }
      const requestId = typeof rawInput?.requestId === "string" ? rawInput.requestId.trim() : "";
      if (!requestId || requestId.length > 120) {
        throw new PartShapeServiceError("INVALID_SHAPE_INPUT", "请求 ID 必须是 1 至 120 个字符的文本。", {
          statusCode: 400
        });
      }

      const plan = await requireConfirmedPlan(projectId);
      const parts = (plan.parts ?? [])
        .filter((part) => part.construction !== "accessory")
        .map((part) => ({
          partId: part.id,
          name: part.name,
          mainAxis: part.mainAxis ?? null,
          targetDimensionsMm: part.targetDimensionsMm ?? null
        }));
      if (parts.length === 0) {
        throw new PartShapeServiceError(
          "EMPTY_SHAPE_REQUEST_PARTS",
          "这份部件计划里没有钩织部件，没有东西可以描述轮廓。",
          { statusCode: 409 }
        );
      }

      const design = await store.readDesignRevision(projectId, plan.designRevision).catch(() => null);
      // 归属判定（上面的 readProject）之后再读图——反过来就是一次不会显形的跨租户泄漏。
      const references = await collectReferences(projectId, rawInput?.referenceAssetIds);

      let suggestion;
      try {
        suggestion = await requestShapeSuggestion({
          provider: shapeProvider,
          timeoutMs: shapeProviderTimeoutMs,
          input: {
            project: { id: projectId },
            design: design
              ? { name: design.name ?? null, promptSummary: design.promptSummary ?? null }
              : null,
            parts,
            references,
            locale: "zh-CN",
            requestId
          }
        });
      } catch (error) {
        throw new PartShapeServiceError(
          error?.code ?? "SHAPE_PROVIDER_FAILED",
          error?.message ?? "轮廓服务暂时不可用，请稍后重试。",
          { statusCode: error?.statusCode ?? 502, fieldErrors: error?.fieldErrors ?? [] }
        );
      }

      if (suggestion.shapes.length === 0) {
        // 一条都给不出来时不写一版空修订：EMPTY_SHAPES 在契约里就是不合法的，
        // 而「模型说不知道」是一个要让人看见的答复，不是一次失败的落盘。
        throw Object.assign(
          new PartShapeServiceError(
            "SHAPE_SUGGESTION_EMPTY",
            `模型没能给出任何轮廓：${suggestion.missingInformation.join("；") || "没有说明原因"}。`
            + "这些部件走手工填写那条路。",
            { statusCode: 422 }
          ),
          {
            missingInformation: suggestion.missingInformation,
            providerCall: { calledProvider: true, usage: suggestion.usage ?? null }
          }
        );
      }

      const revision = {
        schemaVersion: "1.0.0",
        id: newId(),
        projectId,
        revision: await nextRevision(projectId),
        designRevision: plan.designRevision,
        shapes: suggestion.shapes.map((shape) => ({ ...shape, source: "ai-suggested" })),
        suggestedBy: {
          provider: suggestion.provider,
          model: suggestion.model,
          promptVersion: suggestion.promptVersion,
          // 版本号是给人看的，指纹是给失效判定用的：改了提示词却忘了改版本号
          // 一定会发生，而那时下游完全看不见（系数表在 D-02 已经踩过）。
          promptSha256: suggestion.promptSha256 ?? null
        },
        createdAt: now()
      };

      const validation = validatePartShapeRevision(revision, {
        targetDimensions: dimensionsFromPlan(plan)
      });
      if (!validation.ok) {
        // 厂商已经调过了，这一笔账必须记上——「建议出错了」不等于「没花钱」。
        throw Object.assign(
          new PartShapeServiceError("PART_SHAPE_INVALID", "模型给出的轮廓不合法，没有保存。", {
            fieldErrors: validation.errors.map((entry) => ({
              path: entry.path,
              code: entry.code,
              message: entry.message
            }))
          }),
          { providerCall: { calledProvider: true, usage: suggestion.usage ?? null } }
        );
      }

      try {
        await store.writePartShapeRevision(projectId, validation.value);
      } catch (error) {
        throw Object.assign(error, {
          providerCall: { calledProvider: true, usage: suggestion.usage ?? null }
        });
      }
      return {
        shapes: validation.value,
        checkedDimensions: validation.checkedDimensions,
        // 模型给不出轮廓的部件如实列出来，它们走手工填写那条路。
        missingInformation: suggestion.missingInformation,
        providerCall: { calledProvider: true, usage: suggestion.usage ?? null }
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

      // 这条路是**人填的那条**。写 ai-suggested 等于替模型陈述来源，
      // 而这一版根本没有谱系可以落——「哪一版提示词出的」事后就答不出来了。
      // AI 建议只能由 suggestShapes 那条路产生（F-09）。
      const claimingAi = input.shapes
        .filter((shape) => shape?.source === "ai-suggested")
        .map((shape) => shape?.partId)
        .filter((partId) => typeof partId === "string")
        .sort();
      if (claimingAi.length > 0) {
        throw new PartShapeServiceError(
          "SHAPE_SOURCE_NOT_ALLOWED",
          `这些轮廓自称是 AI 建议的：${claimingAi.join("、") || "（未命名）"}。`
          + "AI 建议只能由建议那条路产生；人手保存的轮廓请写 user-entered 或 user-confirmed。",
          { statusCode: 400 }
        );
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
