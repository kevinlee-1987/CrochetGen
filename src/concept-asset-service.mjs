import { randomUUID } from "node:crypto";

import { CONCEPT_ROLES, MAX_UNCLEAR_REGIONS, MAX_UNCLEAR_REGION_LENGTH } from "./concept-asset.mjs";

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
  INVALID_CONCEPT_ASSET_ID: 400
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
    INVALID_CONCEPT_ASSET_ID: "概念图 ID 不合法。"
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

  return {
    async listAssets(projectId) {
      const project = await projectStore.readProject(projectId);
      try {
        return await store.listAssets(projectId, { designRevision: project.confirmedDesignRevision });
      } catch (error) {
        return rethrowStoreError(error);
      }
    },

    async getAsset(projectId, assetId) {
      try {
        return await store.readAsset(projectId, assetId);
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
