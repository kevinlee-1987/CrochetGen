// 模型资产编排（C-06）：上传 → 嗅探格式 → 解析 → 标准化 → 语义提取 → 落盘。
//
// 这一层不做几何也不做映射，只负责把前面几层串起来，并守住两个前置条件：
// 模型必须挂在一份已确认的部件计划上（否则不知道它该拆成哪些部件），
// 源单位必须由用户显式指定（单位猜错会让整套尺寸和 gauge 一起失真）。

import { randomUUID } from "node:crypto";

import { GltfImportError, parseGltf } from "./gltf-import.mjs";
import { gatePart } from "./model-gate.mjs";
import { SOURCE_UNITS, isReadyForPattern } from "./model-asset.mjs";
import { modelPartInvalidation } from "./invalidation.mjs";
import { ModelAssetStoreError, sniffModelFormat } from "./model-asset-store.mjs";
import { ModelNormalizeError, normalizeModel } from "./model-normalizer.mjs";
import { assignPartManually, extractSemantics } from "./model-semantics.mjs";

export class ModelAssetServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "ModelAssetServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

const STORE_STATUS_CODES = {
  INVALID_PROJECT_ID: 400,
  INVALID_MODEL_ASSET_ID: 400,
  MODEL_ASSET_NOT_FOUND: 404,
  MODEL_PART_NOT_FOUND: 404,
  MODEL_ASSET_ALREADY_EXISTS: 409,
  MODEL_ASSET_CORRUPTED: 500,
  MODEL_ASSET_TOO_LARGE: 413,
  MISSING_PART_BINARY: 500,
  INVALID_MODEL_ASSET: 500,
  SYMLINK_NOT_ALLOWED: 500,
  PATH_OUTSIDE_STORE: 500,
  INVALID_STORE_DIRECTORY: 500,
  INVALID_MODEL_FORMAT: 415,
  INVALID_MODEL_BINARY: 422
};

/**
 * 仓储层那几个 code 的**对外**中文文案。
 *
 * 仓储自己抛的是英文诊断，那一份只留在服务端。导出这张表是因为仓储的错误
 * 并不总是经过这一层，而 HTTP 出口要说出同一句话——在那边另抄一份，两处迟早会不一样。
 */
export const MODEL_ASSET_PUBLIC_MESSAGES = {
  INVALID_PROJECT_ID: "项目 ID 不合法。",
  INVALID_MODEL_ASSET_ID: "模型资产 ID 不合法。",
  MODEL_ASSET_NOT_FOUND: "模型资产不存在。",
  MODEL_PART_NOT_FOUND: "该部件的标准化产物不存在。",
  MODEL_ASSET_ALREADY_EXISTS: "模型资产已存在。",
  MODEL_ASSET_CORRUPTED: "模型资产数据已损坏。",
  MODEL_ASSET_TOO_LARGE: "模型文件超过允许的大小。",
  MISSING_PART_BINARY: "标准化产物缺失。",
  INVALID_MODEL_ASSET: "模型资产数据不合法。",
  SYMLINK_NOT_ALLOWED: "模型资产目录不可用。",
  PATH_OUTSIDE_STORE: "模型资产目录不可用。",
  INVALID_STORE_DIRECTORY: "模型资产目录不可用。",
  INVALID_MODEL_FORMAT: "不支持的模型格式。",
  INVALID_MODEL_BINARY: "模型内容为空。"
};

function rethrowStoreError(error) {
  const statusCode = STORE_STATUS_CODES[error?.code];
  if (!statusCode) throw error;
  // 仓储层的英文诊断只留在服务端；对外一律换成不含路径的中文说明。
  throw new ModelAssetServiceError(error.code, MODEL_ASSET_PUBLIC_MESSAGES[error.code], { statusCode });
}

// 用户显式指定的单位。unknown 不在其中：它是一个可以被存储的状态，
// 但不是一个可以被指定的输入——指定"我不知道"等于没指定。
const SELECTABLE_UNITS = SOURCE_UNITS.filter((unit) => unit !== "unknown");

const ORIGINAL_MEDIA_TYPES = {
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  obj: "text/plain",
  stl: "model/stl"
};

export function createModelAssetService({
  store,
  projectStore,
  partPlanService,
  now = () => new Date().toISOString(),
  idFactory = randomUUID
}) {
  if (!store) throw new TypeError("store is required");
  if (!projectStore) throw new TypeError("projectStore is required");
  if (!partPlanService) throw new TypeError("partPlanService is required");

  // 模型是照着部件计划拆的，所以必须先有一份已确认的计划。
  const requireConfirmedPlan = async (projectId) => {
    const project = await projectStore.readProject(projectId);
    if (project.status === "archived") {
      throw new ModelAssetServiceError("INVALID_STATE_TRANSITION", "归档项目不能再上传模型。", {
        statusCode: 409
      });
    }
    const plan = await partPlanService.getLatestConfirmed(projectId);
    if (!plan) {
      throw new ModelAssetServiceError("PART_PLAN_NOT_CONFIRMED", "请先确认一版部件计划，再上传模型。", {
        statusCode: 409
      });
    }
    const design = project.confirmedDesignRevision === null
      ? null
      : await projectStore.readDesignRevision(projectId, project.confirmedDesignRevision);
    return { project, plan, palette: design?.palette ?? [] };
  };

  // readyForPattern 是推导出来的展示字段，和 B-11 的 invalidation 同一类：
  // 它永远等于当前状态，不需要落盘也不会漂移。
  const decorate = (asset) => ({
    ...asset,
    readyForPattern: asset.parts.every((part) => isReadyForPattern(asset, part.objectName))
  });

  /**
   * 给每个部件挂上失效判定。逐件独立：改一个部件不牵连同一份模型里的其他部件。
   * 和 B-11 一样是读时推导，不落盘。
   */
  const decorateWithInvalidation = async (projectId, asset) => {
    const confirmed = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    const sourcePlan = await partPlanService
      .getRevision(projectId, asset.partPlanRevision)
      .catch(() => null);
    const currentParts = new Map((confirmed?.parts ?? []).map((part) => [part.id, part]));
    const sourceParts = new Map((sourcePlan?.parts ?? []).map((part) => [part.id, part]));

    const parts = asset.parts.map((part) => ({
      ...part,
      invalidation: modelPartInvalidation(part, {
        assetPartPlanRevision: asset.partPlanRevision,
        confirmedPartPlanRevision: confirmed?.revision ?? null,
        partPlanStale: Boolean(confirmed?.invalidation?.stale),
        currentPart: currentParts.get(part.partId) ?? null,
        sourcePart: sourceParts.get(part.partId) ?? null
      })
    }));
    const decorated = decorate({ ...asset, parts });
    return {
      ...decorated,
      // 任何一个部件过期，整份资产就不再可整体信任。
      stale: parts.some((part) => part.invalidation.stale),
      readyForPattern: decorated.readyForPattern && !parts.some((part) => part.invalidation.stale)
    };
  };

  const rebuildNormalization = async (projectId, asset) => {
    const original = await store.readOriginal(projectId, asset.id);
    const document = parseGltf(original, { fileName: `x.${asset.originalFormat}` });
    const normalized = normalizeModel(document, {
      sourceUnit: asset.manifest.sourceUnit,
      // 清单记的就是源文件的朝向轴，所以从这里能原样复现当初的标准化。
      upAxis: asset.manifest.upAxis
    });
    return { document, normalized };
  };

  /**
   * 语义映射 → 门禁 → 落盘。上传与生成两条路共用**同一份**实现。
   *
   * 抽出来不是为了少写几行：复制出来的第二条摄取路径，
   * 迟早会有一条忘了跑门禁，而那时它看起来一切正常。
   */
  const persistNormalized = async ({
    projectId,
    plan,
    palette,
    normalized,
    binary,
    source,
    shapeRevision,
    format,
    originalName
  }) => {
    const semantics = extractSemantics(normalized, { parts: plan.parts, palette });
    const assigned = new Map(semantics.partAssignments.map((entry) => [entry.objectName, entry.partId]));

    try {
      const asset = await store.writeAssetWithId(projectId, idFactory(), {
        partPlanRevision: plan.revision,
        source,
        shapeRevision,
        originalFormat: format,
        originalName,
        normalizer: normalized.normalizer,
        manifest: semantics.manifest,
        parts: normalized.parts.map((part) => ({
          objectName: part.objectName,
          partId: assigned.get(part.objectName) ?? null,
          normalizedSha256: part.sha256,
          triangleCount: part.triangleCount,
          boundingBoxMm: part.boundingBoxMm,
          worldTransform: part.worldTransform,
          // 门禁在摄取时就跑完，不留一个「待判定」的中间态：
          // 未经检查的部件绝不能以任何形式看起来可用。
          gate: gatePart({
            stl: part.stl,
            part,
            planPart: plan.parts.find((entry) => entry.id === assigned.get(part.objectName)) ?? null
          })
        })),
        createdAt: now()
      }, {
        original: binary,
        partBinaries: Object.fromEntries(normalized.parts.map((part) => [part.objectName, part.stl]))
      });
      return { ...decorate(asset), diagnostics: semantics.diagnostics };
    } catch (error) {
      return rethrowStoreError(error);
    }
  };

  return {
    /**
     * 上传并标准化一个模型。
     * 整个过程要么全部成功，要么什么都不留下——中途失败时既没有元数据也没有产物。
     */
    async uploadModel(projectId, { binary, originalName, sourceUnit, upAxis = "y" }) {
      const { plan, palette } = await requireConfirmedPlan(projectId);

      if (!SELECTABLE_UNITS.includes(sourceUnit)) {
        throw new ModelAssetServiceError("INVALID_PROJECT_INPUT", "请先指定模型的长度单位。", {
          fieldErrors: [{
            path: "sourceUnit",
            message: `长度单位必须是 ${SELECTABLE_UNITS.join("、")} 之一。单位不确定时不能生成图解。`
          }]
        });
      }
      if (!["y", "z"].includes(upAxis)) {
        throw new ModelAssetServiceError("INVALID_PROJECT_INPUT", "上方向轴不在支持范围内。", {
          fieldErrors: [{ path: "upAxis", message: "上方向轴必须是 y 或 z。" }]
        });
      }

      // 格式只按内容判断，文件名说了不算。
      const format = sniffModelFormat(binary);
      if (format === null) {
        throw new ModelAssetServiceError(
          "UNSUPPORTED_MODEL_FORMAT",
          "无法识别这个文件的格式。当前支持 GLB、glTF、OBJ 和 STL。",
          { statusCode: 415 }
        );
      }
      if (format !== "glb" && format !== "gltf") {
        // OBJ 与 STL 已有既有的导入路径，不从这里进。
        throw new ModelAssetServiceError(
          "UNSUPPORTED_MODEL_FORMAT",
          `${format.toUpperCase()} 请走「导入已有模型」流程；这里只接 GLB 与 glTF。`,
          { statusCode: 415 }
        );
      }

      let normalized;
      try {
        const document = parseGltf(binary, { fileName: originalName });
        normalized = normalizeModel(document, { sourceUnit, upAxis });
      } catch (error) {
        // 解析和标准化的错误码本身就是给用户看的诊断，原样传出去；
        // 但只带 code 和 message，不带任何堆栈或路径。
        if (error instanceof GltfImportError || error instanceof ModelNormalizeError) {
          throw new ModelAssetServiceError(error.code, error.message, { statusCode: 422 });
        }
        throw error;
      }

      return persistNormalized({
        projectId,
        plan,
        palette,
        normalized,
        binary,
        source: "user-upload",
        shapeRevision: null,
        format,
        originalName
      });
    },

    /**
     * 收下一个**本机生成**的 GLB（F-11）。
     *
     * 它走的是和上传**完全同一条**摄取路径——同一个标准化、同一套语义映射、
     * 同一道门禁。生成的模型「必过门禁」是构造保证（ADR-007），
     * 但**保证要被验证过才算数**：让它真的去过一遍，那句话才有意义。
     *
     * 与上传的唯一区别是不问单位——生成器写的就是米，不存在「不知道单位」这回事。
     */
    async ingestGeneratedModel(projectId, { binary, shapeRevision, originalName }) {
      const { plan, palette } = await requireConfirmedPlan(projectId);
      if (!Number.isInteger(shapeRevision) || shapeRevision < 1) {
        throw new ModelAssetServiceError(
          "INVALID_PROJECT_INPUT",
          "生成的模型必须指明它是哪一版轮廓出来的。",
          { fieldErrors: [{ path: "shapeRevision", message: "轮廓修订号必须是不小于 1 的整数。" }] }
        );
      }

      let normalized;
      try {
        const document = parseGltf(binary, { fileName: originalName });
        normalized = normalizeModel(document, { sourceUnit: "meter", upAxis: "y" });
      } catch (error) {
        if (error instanceof GltfImportError || error instanceof ModelNormalizeError) {
          throw new ModelAssetServiceError(error.code, error.message, { statusCode: 422 });
        }
        throw error;
      }

      return persistNormalized({
        projectId,
        plan,
        palette,
        normalized,
        binary,
        source: "generated-shape",
        shapeRevision,
        format: "glb",
        originalName
      });
    },

    async listAssets(projectId) {
      await projectStore.readProject(projectId);
      let listed;
      try {
        listed = await store.listAssets(projectId);
      } catch (error) {
        return rethrowStoreError(error);
      }
      const items = [];
      for (const asset of listed.items) items.push(await decorateWithInvalidation(projectId, asset));
      return { ...listed, items };
    },

    async getAsset(projectId, assetId) {
      await projectStore.readProject(projectId);
      let asset;
      try {
        asset = await store.readAsset(projectId, assetId);
      } catch (error) {
        return rethrowStoreError(error);
      }
      return decorateWithInvalidation(projectId, asset);
    },

    async getOriginal(projectId, assetId) {
      await projectStore.readProject(projectId);
      try {
        const asset = await store.readAsset(projectId, assetId);
        return {
          asset,
          mediaType: ORIGINAL_MEDIA_TYPES[asset.originalFormat] ?? "application/octet-stream",
          binary: await store.readOriginal(projectId, assetId)
        };
      } catch (error) {
        return rethrowStoreError(error);
      }
    },

    async getPartStl(projectId, assetId, objectName) {
      await projectStore.readProject(projectId);
      try {
        const asset = await store.readAsset(projectId, assetId);
        if (!asset.parts.some((part) => part.objectName === objectName)) {
          throw new ModelAssetServiceError("MODEL_PART_NOT_FOUND", "该模型里没有这个部件。", {
            statusCode: 404
          });
        }
        return { asset, binary: await store.readPartStl(projectId, assetId, objectName) };
      } catch (error) {
        if (error instanceof ModelAssetServiceError) throw error;
        return rethrowStoreError(error);
      }
    },

    /**
     * 标准化前后对照。从永久保留的原文件重新算一遍，而不是把结果存起来：
     * 标准化是确定性的，所以重算永远和当初一致，也就不存在两份真相。
     */
    async getComparison(projectId, assetId) {
      await projectStore.readProject(projectId);
      let asset;
      try {
        asset = await store.readAsset(projectId, assetId);
      } catch (error) {
        return rethrowStoreError(error);
      }

      const { document, normalized } = await rebuildNormalization(projectId, asset);
      const sourceCounts = new Map(document.objects.map((object, index) => [
        object.name ?? `object-${index}`,
        object.primitives.reduce((total, primitive) => total + (
          primitive.mode === 4
            ? Math.floor(primitive.indices.length / 3)
            : Math.max(0, primitive.indices.length - 2)
        ), 0)
      ]));

      return {
        sourceUnit: normalized.sourceUnit,
        unitScaleToMm: normalized.unitScaleToMm,
        sourceUpAxis: normalized.sourceUpAxis,
        upAxis: normalized.upAxis,
        axisConverted: normalized.sourceUpAxis !== normalized.upAxis,
        objects: normalized.parts.map((part) => ({
          objectName: part.objectName,
          sourceTriangleCount: sourceCounts.get(part.objectName) ?? null,
          normalizedTriangleCount: part.triangleCount,
          // 被丢弃的退化三角形是转换真正改变了的东西，必须让用户看见。
          droppedDegenerateTriangles: part.droppedDegenerateTriangles,
          shellCount: part.shellCount,
          boundingBoxMm: part.boundingBoxMm
        }))
      };
    },

    async assignPart(projectId, assetId, { objectName, partId }) {
      const { plan } = await requireConfirmedPlan(projectId);
      let asset;
      try {
        asset = await store.readAsset(projectId, assetId);
      } catch (error) {
        return rethrowStoreError(error);
      }
      if (asset.confirmedAt !== null) {
        throw new ModelAssetServiceError("INVALID_STATE_TRANSITION", "已确认的模型不能再改映射。", {
          statusCode: 409
        });
      }

      let updated;
      try {
        updated = assignPartManually(
          { manifest: asset.manifest, partAssignments: asset.parts.map((part) => ({
            objectName: part.objectName,
            partId: part.partId
          })), diagnostics: [] },
          { objectName, partId: partId ?? null, parts: plan.parts }
        );
      } catch (error) {
        throw new ModelAssetServiceError("INVALID_PROJECT_INPUT", error.message, {
          fieldErrors: [{ path: "partId", message: error.message }]
        });
      }

      const assigned = new Map(updated.partAssignments.map((entry) => [entry.objectName, entry.partId]));
      try {
        return decorate(await store.recordAssignments(projectId, assetId, {
          manifest: updated.manifest,
          parts: asset.parts.map((part) => ({ ...part, partId: assigned.get(part.objectName) ?? null }))
        }));
      } catch (error) {
        return rethrowStoreError(error);
      }
    },

    /** 人工确认「标准化产物就是我要的东西」。确认之后映射就锁定了。 */
    async confirmAsset(projectId, assetId) {
      await requireConfirmedPlan(projectId);
      let asset;
      try {
        asset = await store.readAsset(projectId, assetId);
      } catch (error) {
        return rethrowStoreError(error);
      }
      if (asset.confirmedAt !== null) {
        throw new ModelAssetServiceError("INVALID_STATE_TRANSITION", "该模型已经确认过了。", {
          statusCode: 409
        });
      }
      if (asset.manifest.unmapped.objects.length > 0) {
        throw new ModelAssetServiceError(
          "MODEL_HAS_UNMAPPED_OBJECTS",
          `还有 ${asset.manifest.unmapped.objects.length} 个对象没有指定属于哪个部件，请先处理再确认。`,
          { statusCode: 409 }
        );
      }
      try {
        return decorate(await store.recordConfirmation(projectId, assetId, { confirmedAt: now() }));
      } catch (error) {
        return rethrowStoreError(error);
      }
    }
  };
}
