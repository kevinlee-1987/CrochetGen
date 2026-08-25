import { randomUUID } from "node:crypto";

import { CONCEPT_ROLES, MAX_UNCLEAR_REGIONS, MAX_UNCLEAR_REGION_LENGTH } from "./concept-asset.mjs";
import { conceptAssetInvalidation } from "./invalidation.mjs";
import { requestConceptImages } from "./concept-provider.mjs";
import { USAGE_NOT_APPLICABLE } from "./usage-quota.mjs";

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
  CONCEPT_ASSET_TOO_MANY_PIXELS: 413,
  CONCEPT_ASSET_DIMENSIONS_UNREADABLE: 415,
  TOO_MANY_CONCEPT_ASSETS: 409,
  CONCEPT_ASSET_NOT_FOUND: 404,
  CONCEPT_ASSET_ALREADY_EXISTS: 409,
  CONCEPT_ASSET_CORRUPTED: 500,
  INVALID_PROJECT_ID: 400,
  INVALID_CONCEPT_ASSET_ID: 400,
  CONCEPT_GENERATION_ALREADY_EXISTS: 409,
  CONCEPT_GENERATION_NOT_FOUND: 404
};

/**
 * 仓储层那几个 code 的**对外**中文文案。
 *
 * 仓储自己抛的是英文诊断（"concept asset metadata is not valid JSON"），那一份只留在服务端。
 * 这张表导出去，是因为 HTTP 出口也要说出「概念图数据已损坏」这句话，
 * 而在那边另抄一句，两处迟早会写得不一样。
 *
 * 早先这里写的理由是「part-plan-service 直接调 conceptStore.listAssets，
 * 抛出来的 CONCEPT_ASSET_CORRUPTED 会一路走到 HTTP 出口」——**那句是假的**：
 * store 的 listAssets 把读坏的那几条收进 diagnostics，一个都不抛。
 * 真正存在这种逃逸的是 part-task-service.submitPatternBatch 直调
 * modelAssetStore.listAssets（无 catch），那是模型资产那一侧的事。
 * 概念图这几个码今天只经服务层出去，但导出这份文案不建立在
 * 「今天没有别的调用方」这件事上——那不是个能长期成立的前提。
 */
export const CONCEPT_ASSET_PUBLIC_MESSAGES = {
  UNSUPPORTED_IMAGE_TYPE: "概念图必须是 PNG、JPEG 或 WebP 图片。",
  CONCEPT_ASSET_TOO_LARGE: "概念图超过允许的大小。",
  // 说清是**像素**超了而不是文件超了：一张几百 KB 的图照样可能是几亿像素，
  // 只说「太大了」会让人去压缩文件大小，而那一点用都没有。
  CONCEPT_ASSET_TOO_MANY_PIXELS: "概念图的像素太多（宽高超出上限）。请缩小图片尺寸后再上传，压缩文件体积没有用。",
  CONCEPT_ASSET_DIMENSIONS_UNREADABLE: "读不出这张图片的宽高，它可能不是一张完整的图片。",
  TOO_MANY_CONCEPT_ASSETS: "该设计修订下的概念图数量已达上限。",
  CONCEPT_ASSET_NOT_FOUND: "概念图不存在。",
  CONCEPT_ASSET_ALREADY_EXISTS: "概念图已存在。",
  CONCEPT_ASSET_CORRUPTED: "概念图数据已损坏。",
  INVALID_PROJECT_ID: "项目 ID 不合法。",
  INVALID_CONCEPT_ASSET_ID: "概念图 ID 不合法。",
  CONCEPT_GENERATION_ALREADY_EXISTS: "同一请求正在处理中，请稍候。",
  CONCEPT_GENERATION_NOT_FOUND: "生成记录不存在。"
};

function rethrowStoreError(error) {
  const statusCode = STORE_STATUS_CODES[error?.code];
  if (!statusCode) throw error;
  throw new ConceptAssetServiceError(error.code, CONCEPT_ASSET_PUBLIC_MESSAGES[error.code], { statusCode });
}

/**
 * 把「这一笔厂商调用」挂到错误身上带出去。
 *
 * 上层的成本上限只认 `error.providerCall.calledProvider`：没有这个字段就当成
 * 「没打到厂商」，一笔都不记。所以厂商返回**之后**的任何失败都必须经过这里，
 * 否则就成了「图出了、钱花了、账上一片空白」。
 */
function attachProviderCall(error, providerCall) {
  if (error && typeof error === "object" && !Object.isFrozen(error)) {
    return Object.assign(error, { providerCall });
  }
  // 连挂个字段都挂不上的抛出物（原始值、冻结对象）也不能把这笔账吞掉，包一层带出去。
  return Object.assign(
    new ConceptAssetServiceError("CONCEPT_ASSET_PERSIST_FAILED", "概念图已生成但保存失败。", {
      statusCode: 500
    }),
    { providerCall, cause: error }
  );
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

  /**
   * 参考图哈希 → 真正的字节。
   *
   * 资产是按 id 存的，哈希只在元数据里，所以要列一遍再对。
   * 数量上限本来就很小（PRD 说最多 6 张），这一遍不值得再建一张索引。
   *
   * 对不上的哈希**抛**而不是跳过：用户明确选了这几张参考图，
   * 少发一张而照常出图，等于给了他一个基于错误输入的结果，而他不会知道。
   */
  const resolveReferenceBinaries = async (projectId, referenceHashes) => {
    if (referenceHashes.length === 0) return [];
    const listed = await store.listAssets(projectId);
    const byHash = new Map((listed.items ?? []).map((asset) => [asset.sha256, asset]));
    const binaries = [];
    for (const hash of referenceHashes) {
      const asset = byHash.get(hash);
      if (asset === undefined) {
        throw new ConceptAssetServiceError(
          "REFERENCE_IMAGE_NOT_FOUND",
          `找不到参考图 ${hash.slice(0, 12)}…，它可能已经被删除。请重新选择参考图。`,
          { statusCode: 422 }
        );
      }
      binaries.push({
        mediaType: asset.mediaType,
        binary: await store.readAssetBinary(projectId, asset.id)
      });
    }
    return binaries;
  };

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
      // 同文件的 listAssets / getAsset 都先读项目，只有这里没读——而项目正是归属的把关点。
      // 少这一句，概念图的二进制就绕过了整个创意侧的归属校验。
      await projectStore.readProject(projectId);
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
        // 重放：这一次一个字都没发给厂商，所以不是「用量不知道」，是**不适用**——
        // 账本里这两件事有各自的写法，这里就照实说哪一种，不拿 null 兼着表示。
        return {
          requestId,
          images: items,
          providerCall: { calledProvider: false, usage: USAGE_NOT_APPLICABLE }
        };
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
            // 参考图**要真的发给厂商**。只传哈希的话，厂商那边什么都收不到，
            // 而用户以为自己上传的图起了作用——「收下了却不发」是一种沉默的谎。
            // 哈希解不出字节的那几张会被指名报出来，不静默丢掉。
            referenceBinaries: await resolveReferenceBinaries(projectId, referenceHashes),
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
        // 打到厂商才算一次花钱的调用。
        //
        // 注意 requestConceptImages 的入参校验（CONCEPT_PROVIDER_INVALID_REQUEST）
        // 抛在**这个 try 里面**——它发生在真正调用厂商之前，一分钱都没花。
        // 早先这里的注释说它「抛在 try 之外」，那是假话，后果是用户能拿格式错误的
        // 请求把自己当天的配额吃光。判据只能是「厂商到底被调用了没有」，
        // 不能是「有没有抛错」。
        // 真打过厂商的那几支拿不到 result，所以用量是**不知道**（null），不是 0。
        const calledProvider = safeCode !== "CONCEPT_PROVIDER_INVALID_REQUEST";
        throw attachProviderCall(
          new ConceptAssetServiceError(safeCode, safeMessage, { statusCode: safeStatusCode }),
          { calledProvider, usage: null }
        );
      }

      // 厂商已经返回，这一笔钱就已经花掉了。**从这里往下的每一条失败路径都必须
      // 带着 providerCall 出去**：落盘、完成生成这些是我们自己的问题，
      // 记不记这笔账却与它们无关。
      // usage 是厂商自己报的那一份（concept-provider 的 resultFields 里有 usage，
      // 并且原样透传回来）；厂商没报才是 null＝不知道，绝不拿 0 去填。
      //
      // 一次调用出几张图，这份用量就是**这几张一共**用了多少，不是每张各用了这么多。
      // 所以调用方要按「共用一份用量」的写法记账（账本里那种 count=N 的条目），
      // 既不复制 N 份也不除以 N——两种都是往账上添厂商没说过的数。
      const providerCall = { calledProvider: true, usage: result.usage ?? null };
      try {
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
        return { requestId, images: created, providerCall };
      } catch (error) {
        throw attachProviderCall(error, providerCall);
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
