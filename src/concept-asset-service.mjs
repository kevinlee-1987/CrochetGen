import { randomUUID } from "node:crypto";

import { CONCEPT_ROLES, MAX_UNCLEAR_REGIONS, MAX_UNCLEAR_REGION_LENGTH } from "./concept-asset.mjs";
import { conceptAssetInvalidation } from "./invalidation.mjs";
import { requestConceptImages } from "./concept-provider.mjs";

export class ConceptAssetServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "ConceptAssetServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

const STORE_STATUS_CODES = {
  UNSUPPORTED_IMAGE_TYPE: 415,
  CONCEPT_ASSET_TOO_LARGE: 413,
  TOO_MANY_CONCEPT_ASSETS: 409,
  CONCEPT_ASSET_NOT_FOUND: 404,
  CONCEPT_ASSET_ALREADY_EXISTS: 409,
  CONCEPT_ASSET_CORRUPTED: 500,
  INVALID_PROJECT_ID: 400,
  INVALID_CONCEPT_ASSET_ID: 400,
  CONCEPT_GENERATION_ALREADY_EXISTS: 409,
  CONCEPT_GENERATION_NOT_FOUND: 404
};

function rethrowStoreError(error) {
  const statusCode = STORE_STATUS_CODES[error?.code];
  if (!statusCode) throw error;
  const messages = {
    UNSUPPORTED_IMAGE_TYPE: "概念图必须是 PNG、JPEG 或 WebP 图片。",
    CONCEPT_ASSET_TOO_LARGE: "概念图超过允许的大小。",
    TOO_MANY_CONCEPT_ASSETS: "该设计修订下的概念图数量已达上限。",
    CONCEPT_ASSET_NOT_FOUND: "概念图不存在。",
    CONCEPT_ASSET_ALREADY_EXISTS: "概念图已存在。",
    CONCEPT_ASSET_CORRUPTED: "概念图数据已损坏。",
    INVALID_PROJECT_ID: "项目 ID 不合法。",
    INVALID_CONCEPT_ASSET_ID: "概念图 ID 不合法。",
    CONCEPT_GENERATION_ALREADY_EXISTS: "同一请求正在处理中，请稍候。",
    CONCEPT_GENERATION_NOT_FOUND: "生成记录不存在。"
  };
  throw new ConceptAssetServiceError(error.code, messages[error.code], { statusCode });
}

export function parseUnclearRegions(raw) {
  if (raw === undefined || raw === null || raw === "") return [];
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    throw new ConceptAssetServiceError("INVALID_PROJECT_INPUT", "待确认区域必须是 JSON 文本列表。", {
      fieldErrors: [{ path: "unclearRegions", message: "待确认区域必须是 JSON 文本列表。" }]
    });
  }
  if (!Array.isArray(parsed)) {
    throw new ConceptAssetServiceError("INVALID_PROJECT_INPUT", "待确认区域必须是列表。", {
      fieldErrors: [{ path: "unclearRegions", message: "待确认区域必须是列表。" }]
    });
  }
  if (parsed.length > MAX_UNCLEAR_REGIONS) {
    throw new ConceptAssetServiceError("INVALID_PROJECT_INPUT", "待确认区域过多。", {
      fieldErrors: [{ path: "unclearRegions", message: `待确认区域最多 ${MAX_UNCLEAR_REGIONS} 条。` }]
    });
  }
  const regions = parsed.map((region) => String(region ?? "").trim()).filter(Boolean);
  if (regions.some((region) => region.length > MAX_UNCLEAR_REGION_LENGTH)) {
    throw new ConceptAssetServiceError("INVALID_PROJECT_INPUT", "待确认区域过长。", {
      fieldErrors: [{
        path: "unclearRegions",
        message: `每条待确认区域最多 ${MAX_UNCLEAR_REGION_LENGTH} 个字符。`
      }]
    });
  }
  return regions;
}

export function createConceptAssetService({
  store,
  projectStore,
  conceptProvider = null,
  conceptProviderTimeoutMs = 20_000,
  now = () => new Date().toISOString(),
  idFactory = randomUUID
}) {
  if (!store) throw new TypeError("store is required");
  if (!projectStore) throw new TypeError("projectStore is required");

  // 概念图必须挂在一个已确认的设计修订上，否则它描述的是一个还会变的意图。
  const requireConfirmedDesign = async (projectId) => {
    const project = await projectStore.readProject(projectId);
    if (project.status === "archived") {
      throw new ConceptAssetServiceError("INVALID_STATE_TRANSITION", "归档项目不能再修改概念图。", {
        statusCode: 409
      });
    }
    if (project.confirmedDesignRevision === null) {
      throw new ConceptAssetServiceError("DESIGN_NOT_CONFIRMED", "请先确认一版设计规格，再添加概念图。", {
        statusCode: 409
      });
    }
    return project;
  };

  const annotate = (asset, project) => ({
    ...asset,
    invalidation: conceptAssetInvalidation(asset, {
      activeDesignRevision: project.activeDesignRevision
    })
  });

  return {
    // 返回项目下全部概念图，包括属于更早设计修订的。改设计不应让历史概念图消失，
    // 每一张都带上推导出来的 invalidation，界面据此区分"当前"和"已过期"。
    async listAssets(projectId) {
      const project = await projectStore.readProject(projectId);
      try {
        const listed = await store.listAssets(projectId);
        return { ...listed, items: listed.items.map((asset) => annotate(asset, project)) };
      } catch (error) {
        return rethrowStoreError(error);
      }
    },

    async getAsset(projectId, assetId) {
      const project = await projectStore.readProject(projectId);
      try {
        return annotate(await store.readAsset(projectId, assetId), project);
      } catch (error) {
        return rethrowStoreError(error);
      }
    },

    async getAssetBinary(projectId, assetId) {
      try {
        const asset = await store.readAsset(projectId, assetId);
        return { asset, binary: await store.readAssetBinary(projectId, assetId) };
      } catch (error) {
        return rethrowStoreError(error);
      }
    },

    async uploadAsset(projectId, { role, unclearRegions, binary }) {
      const project = await requireConfirmedDesign(projectId);
      if (!CONCEPT_ROLES.includes(role)) {
        throw new ConceptAssetServiceError("INVALID_PROJECT_INPUT", "视图角色不在支持范围内。", {
          fieldErrors: [{ path: "role", message: `视图角色必须是 ${CONCEPT_ROLES.join("、")} 之一。` }]
        });
      }
      try {
        return await store.writeAssetWithId(projectId, idFactory(), {
          projectId,
          designRevision: project.confirmedDesignRevision,
          role,
          source: "user-upload",
          unclearRegions,
          provider: null,
          referenceHashes: [],
          createdAt: now()
        }, binary);
      } catch (error) {
        return rethrowStoreError(error);
      }
    },

    // requestId 幂等：完成过的请求重放原结果，失败过的请求重放原错误，
    // 真正的重试必须换一个 requestId。语义与 Phase A 的创意消息一致。
    async generateAssets(projectId, { requestId, roles = ["primary"], seed, referenceHashes = [] }) {
      if (!conceptProvider) {
        throw new ConceptAssetServiceError("CONCEPT_PROVIDER_UNAVAILABLE", "当前没有可用的概念图服务。", {
          statusCode: 503
        });
      }
      if (typeof requestId !== "string" || requestId.trim().length < 1 || requestId.length > 120) {
        throw new ConceptAssetServiceError("INVALID_PROJECT_INPUT", "请求 ID 不能为空。", {
          fieldErrors: [{ path: "requestId", message: "请求 ID 必须是 1 至 120 个字符的文本。" }]
        });
      }
      const project = await requireConfirmedDesign(projectId);

      const previous = await store.readGeneration(projectId, requestId);
      if (previous?.status === "completed") {
        const items = [];
        for (const assetId of previous.assetIds) items.push(await store.readAsset(projectId, assetId));
        return { requestId, images: items };
      }
      if (previous?.status === "failed") {
        throw new ConceptAssetServiceError(previous.error.code, previous.error.message, {
          statusCode: previous.error.statusCode
        });
      }
      if (previous?.status === "pending") {
        throw new ConceptAssetServiceError("CONCEPT_GENERATION_IN_PROGRESS", "同一请求正在处理中，请稍候。", {
          statusCode: 409
        });
      }

      const design = await projectStore.readDesignRevision(projectId, project.confirmedDesignRevision);
      try {
        await store.reserveGeneration(projectId, {
          requestId,
          designRevision: project.confirmedDesignRevision,
          createdAt: now()
        });
      } catch (error) {
        return rethrowStoreError(error);
      }

      let result;
      try {
        result = await requestConceptImages({
          provider: conceptProvider,
          timeoutMs: conceptProviderTimeoutMs,
          input: {
            project: { id: projectId },
            design,
            roles,
            referenceImages: referenceHashes,
            locale: "zh-CN",
            requestId,
            ...(seed === undefined ? {} : { seed })
          }
        });
      } catch (error) {
        // Provider 失败时一张资产都不落盘，已选择的概念图完全不受影响。
        const safeCode = error?.code === "CONCEPT_PROVIDER_INVALID_OUTPUT"
          ? "CONCEPT_PROVIDER_FAILED"
          : error?.code ?? "CONCEPT_PROVIDER_FAILED";
        const safeMessage = safeCode === "CONCEPT_PROVIDER_TIMEOUT"
          ? "概念图服务响应超时，请稍后重试。"
          : "概念图服务暂时不可用，请稍后重试。";
        const safeStatusCode = error?.statusCode ?? 502;
        await store.completeGeneration(projectId, requestId, {
          status: "failed",
          assetIds: [],
          error: { code: safeCode, message: safeMessage, statusCode: safeStatusCode }
        });
        throw new ConceptAssetServiceError(safeCode, safeMessage, { statusCode: safeStatusCode });
      }

      const created = [];
      for (const image of result.images) {
        created.push(await store.writeAssetWithId(projectId, idFactory(), {
          projectId,
          designRevision: project.confirmedDesignRevision,
          role: image.role,
          source: "provider",
          unclearRegions: image.unclearRegions,
          provider: {
            name: result.provider,
            model: result.model,
            promptVersion: result.promptVersion,
            seed: image.seed
          },
          referenceHashes,
          createdAt: now()
        }, image.binary));
      }
      await store.completeGeneration(projectId, requestId, {
        status: "completed",
        assetIds: created.map((asset) => asset.id)
      });
      return { requestId, images: created };
    },

    // 同一角色下只允许一张已选择的概念图；选中新的会把旧的降回候选。
    async updateSelection(projectId, assetId, status) {
      await requireConfirmedDesign(projectId);
      if (!["candidate", "selected", "rejected"].includes(status)) {
        throw new ConceptAssetServiceError("INVALID_PROJECT_INPUT", "概念图状态不在支持范围内。", {
          fieldErrors: [{ path: "status", message: "状态必须是 candidate、selected 或 rejected。" }]
        });
      }
      try {
        const target = await store.readAsset(projectId, assetId);
        if (status === "selected") {
          const listed = await store.listAssets(projectId, { designRevision: target.designRevision });
          for (const other of listed.items) {
            if (other.id === assetId || other.role !== target.role || other.status !== "selected") continue;
            await store.recordSelection(projectId, other.id, { status: "candidate", selectedAt: null });
          }
        }
        return await store.recordSelection(projectId, assetId, {
          status,
          selectedAt: status === "selected" ? now() : null
        });
      } catch (error) {
        return rethrowStoreError(error);
      }
    }
  };
}
