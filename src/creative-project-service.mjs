import { randomUUID } from "node:crypto";
import { validateDesignSpec } from "./design-spec.mjs";
import { requestCreativeSuggestion } from "./creative-provider.mjs";
import { MAX_REFERENCE_IMAGES, referenceLineage, validateReferenceImages } from "./reference-image.mjs";

export class CreativeProjectServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [], currentRevision } = {}) {
    super(message);
    this.name = "CreativeProjectServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
    if (currentRevision !== undefined) this.currentRevision = currentRevision;
  }
}

function requireObject(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "项目内容必须是 JSON 对象。", {
      statusCode: 400
    });
  }
  return input;
}

function optionalText(input, field, maximumLength) {
  const value = input[field];
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", `${field} 必须是文本。`, {
      fieldErrors: [{ path: field, message: `${field} 必须是文本。` }]
    });
  }
  const normalized = value.trim();
  if (normalized.length > maximumLength) {
    throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", `${field} 超出长度限制。`, {
      fieldErrors: [{ path: field, message: `${field} 最多 ${maximumLength} 个字符。` }]
    });
  }
  return normalized;
}

// Phase A 只真正产出 concept 阶段。上游设计改变时，已经产出过的下游阶段标记为
// stale（Phase A 不删除任何下游数据），从未产出过的阶段保持 not-started，
// 避免界面出现"模型已通过""图解已验证"这类尚未发生的表述。
function nextDownstreamState(previous, { hasDraft, confirmedRevision, activeRevision }) {
  const concept = !hasDraft
    ? "not-started"
    : confirmedRevision === null
      ? "in-progress"
      : confirmedRevision === activeRevision
        ? "ready"
        : "stale";
  const invalidated = concept === "stale";
  const next = { ...initialDownstreamState(), ...previous, concept };
  if (invalidated) {
    for (const stage of Object.keys(next)) {
      if (stage !== "concept" && next[stage] !== "not-started") next[stage] = "stale";
    }
  }
  return next;
}

function initialDownstreamState() {
  return {
    concept: "not-started",
    partPlan: "not-started",
    models: "not-started",
    patterns: "not-started",
    assembly: "not-started",
    bom: "not-started"
  };
}

const WORKSPACES = new Set(["creative", "design", "parts"]);

function validationError(code, message, errors) {
  return new CreativeProjectServiceError(code, message, {
    fieldErrors: errors.map((error) => ({
      path: error.path,
      message: error.message,
      code: error.code
    }))
  });
}

function publicMessage(message) {
  const value = structuredClone(message);
  delete value.diagnostic;
  return value;
}

function publicConversation(conversation) {
  return {
    ...conversation,
    messages: conversation.messages.map(publicMessage)
  };
}

function timestampAfter(candidate, earlier) {
  if (Date.parse(candidate) > Date.parse(earlier)) return candidate;
  return new Date(Date.parse(earlier) + 1).toISOString();
}

export function createCreativeProjectService({
  store,
  provider,
  providerTimeoutMs = 10_000,
  /**
   * 读一张参考图（F-10）。**没有注入就是这个部署不读图**——
   * 附了图会明确报错，而不是安静地把图丢掉再返回一份看起来正常的建议。
   */
  readReferenceImage = null,
  now = () => new Date().toISOString(),
  // 删除留痕要有地方去。默认写 stderr；测试注入一个数组来断言它真的写了。
  log = (line) => process.stderr.write(`${line}
`),
  idFactory = randomUUID
}) {
  if (!store) throw new TypeError("store is required");

  const writeTails = new Map();

  /**
   * 把 `referenceAssetIds` 换成真正要发给模型的那几张图（F-10）。
   *
   * 空清单与不给是同一个意思：这次不附图，绝大多数请求都是这样。
   * **读不出来就整次失败**，不是跳过那一张——少发一张图，模型给出的建议
   * 会是一份看起来完全正常、却不是用户要的东西，而没有任何地方说得出少了什么。
   */
  const collectReferences = async (projectId, referenceAssetIds) => {
    if (referenceAssetIds === undefined || referenceAssetIds === null) return [];
    if (!Array.isArray(referenceAssetIds)) {
      throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "referenceAssetIds 必须是列表。", {
        fieldErrors: [{ path: "referenceAssetIds", message: "参考图 ID 必须是列表。" }]
      });
    }
    if (referenceAssetIds.length === 0) return [];
    if (referenceAssetIds.length > MAX_REFERENCE_IMAGES) {
      throw new CreativeProjectServiceError(
        "TOO_MANY_REFERENCES",
        `一次最多附 ${MAX_REFERENCE_IMAGES} 张参考图。`,
        { statusCode: 400 }
      );
    }
    if (typeof readReferenceImage !== "function") {
      throw new CreativeProjectServiceError(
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
        // 「这张图不存在」和「磁盘读不出来」是两件事。后者咽下去当 404，
        // 会让一次真正的故障看起来像用户填错了 id，而那时没人会去查磁盘。
        if (error?.code !== "CONCEPT_ASSET_NOT_FOUND" && error?.code !== "INVALID_CONCEPT_ASSET_ID") throw error;
        throw new CreativeProjectServiceError(
          "REFERENCE_IMAGE_NOT_FOUND",
          `读不到参考图 ${typeof assetId === "string" ? assetId : "（ID 不合法）"}。`,
          { statusCode: 404 }
        );
      }
    }
    const validation = validateReferenceImages(references, "referenceAssetIds");
    if (!validation.ok) {
      throw new CreativeProjectServiceError("INVALID_REFERENCES", "参考图不能这样附。", {
        statusCode: 400,
        fieldErrors: validation.errors
      });
    }
    return references;
  };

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

  const readProjectAggregate = async (projectId) => {
    const project = await store.readProject(projectId);
    const activeDesign = project.activeDesignRevision === null
      ? null
      : await store.readDesignRevision(projectId, project.activeDesignRevision);
    const confirmedDesign = project.confirmedDesignRevision === null
      ? null
      : project.confirmedDesignRevision === project.activeDesignRevision
        ? activeDesign
        : await store.readDesignRevision(projectId, project.confirmedDesignRevision);
    return { ...project, activeDesign, confirmedDesign };
  };

  return {
    async createProject(rawInput) {
      const input = requireObject(rawInput);
      const name = optionalText(input, "name", 100);
      const initialIdea = optionalText(input, "initialIdea", 5000);
      if (!name && !initialIdea) {
        throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "请输入项目名称或初始创意。", {
          fieldErrors: [
            { path: "name", message: "项目名称和初始创意不能同时为空。" },
            { path: "initialIdea", message: "项目名称和初始创意不能同时为空。" }
          ]
        });
      }

      const timestamp = now();
      const project = {
        schemaVersion: "2.0.0",
        id: idFactory(),
        name: name || initialIdea.slice(0, 40),
        status: initialIdea ? "designing" : "draft",
        activeWorkspace: "creative",
        activeConversationId: null,
        activeDesignRevision: null,
        confirmedDesignRevision: null,
        downstreamState: initialDownstreamState(),
        createdAt: timestamp,
        updatedAt: timestamp
      };
      await store.createProject(project);
      const conversation = await store.createConversation(project.id, { createdAt: timestamp });
      if (initialIdea) {
        // 初始创意也带上 requestId，让前端可以复用它补跑 Provider，而不是追加一条重复的用户消息。
        await store.appendMessage(project.id, conversation.id, {
          id: idFactory(),
          role: "user",
          content: initialIdea,
          status: "completed",
          requestId: idFactory(),
          baseDesignRevision: null,
          createdAt: timestamp
        });
      }
      const saved = {
        ...project,
        activeConversationId: conversation.id
      };
      return store.updateProject(saved);
    },

    /** ownerId 原样透传给 store：这一层不该有「不过滤」的重载，缺了就让 store 抛。 */
    async listProjects(options) {
      return store.listProjects(options);
    },

    async getProject(projectId) {
      return readProjectAggregate(projectId);
    },

    async getMessages(projectId) {
      const project = await store.readProject(projectId);
      if (!project.activeConversationId) return { messages: [] };
      return publicConversation(await store.readConversation(projectId, project.activeConversationId));
    },

    async updateProject(projectId, rawInput) {
      return withProjectWriteLock(projectId, async () => {
        const input = requireObject(rawInput);
        const unknownFields = Object.keys(input).filter((field) => !["name", "activeWorkspace"].includes(field));
        if (unknownFields.length > 0) {
          throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "项目更新包含不支持的字段。", {
            fieldErrors: unknownFields.map((field) => ({ path: field, message: "不支持更新此字段。" }))
          });
        }
        const project = await store.readProject(projectId);
        const updated = { ...project };
        if (Object.hasOwn(input, "name")) {
          const name = optionalText(input, "name", 100);
          if (!name) {
            throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "项目名称不能为空。", {
              fieldErrors: [{ path: "name", message: "项目名称不能为空。" }]
            });
          }
          updated.name = name;
        }
        if (Object.hasOwn(input, "activeWorkspace")) {
          if (typeof input.activeWorkspace !== "string" || !WORKSPACES.has(input.activeWorkspace)) {
            throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "工作区无效。", {
              fieldErrors: [{ path: "activeWorkspace", message: "工作区必须是 creative、design 或 parts。" }]
            });
          }
          updated.activeWorkspace = input.activeWorkspace;
        }
        updated.updatedAt = now();
        return store.updateProject(updated);
      });
    },

    async archiveProject(projectId) {
      return withProjectWriteLock(projectId, async () => {
        const project = await store.readProject(projectId);
        if (project.status === "archived") return project;
        return store.updateProject({ ...project, status: "archived", updatedAt: now() });
      });
    },

    /** 删之前先看会删掉什么。不改任何东西。 */
    async previewDeletion(projectId) {
      const project = await store.readProject(projectId);
      const inventory = await store.inventoryForDeletion(projectId);
      return { project: { id: project.id, name: project.name }, ...inventory };
    },

    /**
     * 删除项目及其全部数据。
     *
     * **要求把项目名原样打一遍**，不是一个「确定吗」的弹窗。
     * 删除不可撤销，而一个只需要点一下的按钮迟早会被误点——
     * 打名字这件事逼人真的看一眼自己删的是哪个项目。
     */
    async deleteProject(projectId, rawInput) {
      return withProjectWriteLock(projectId, async () => {
        const project = await store.readProject(projectId);
        const input = requireObject(rawInput);
        if (input.confirmName !== project.name) {
          throw new CreativeProjectServiceError(
            "DELETE_CONFIRMATION_MISMATCH",
            `删除不可撤销。请把项目名「${project.name}」原样输入一遍来确认。`,
            { statusCode: 400, fieldErrors: [{ path: "confirmName", message: "项目名不一致。" }] }
          );
        }
        const result = await store.deleteProject(projectId);
        // 删除留痕：删了什么、什么时候。**不含被删的内容**——
        // 留痕是为了出事时答得出发生过什么，不是为了把数据换个地方存着。
        log(`[deletion] ${now()} 删除项目 ${projectId}：`
          + `${Object.entries(result.deletedKinds).map(([kind, count]) => `${kind} ${count}`).join("、") || "没有子数据"}`
          + `；生成任务删除 ${result.deletedJobs} 个、因被别处引用保留 ${result.keptJobs} 个`);
        return result;
      });
    },

    async saveDesignSpec(projectId, rawInput) {
      return withProjectWriteLock(projectId, async () => {
        const input = requireObject(rawInput);
        if (!Object.hasOwn(input, "baseRevision") || !Object.hasOwn(input, "designSpec")) {
          throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "保存设计必须包含 baseRevision 和 designSpec。", {
            fieldErrors: [
              ...(!Object.hasOwn(input, "baseRevision") ? [{ path: "baseRevision", message: "缺少当前修订号。" }] : []),
              ...(!Object.hasOwn(input, "designSpec") ? [{ path: "designSpec", message: "缺少设计规格。" }] : [])
            ]
          });
        }
        if (input.baseRevision !== null && (!Number.isInteger(input.baseRevision) || input.baseRevision < 1)) {
          throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "baseRevision 必须为空或正整数。", {
            fieldErrors: [{ path: "baseRevision", message: "修订号必须为空或正整数。" }]
          });
        }
        const project = await store.readProject(projectId);
        if (project.status === "archived") {
          throw new CreativeProjectServiceError("INVALID_STATE_TRANSITION", "归档项目不能再修改设计。", {
            statusCode: 409
          });
        }
        if (input.baseRevision !== project.activeDesignRevision) {
          throw new CreativeProjectServiceError(
            "DESIGN_REVISION_CONFLICT",
            "设计已在其他页面更新，请刷新后比较两个版本。",
            { statusCode: 409, currentRevision: project.activeDesignRevision }
          );
        }
        if (!input.designSpec || typeof input.designSpec !== "object" || Array.isArray(input.designSpec)) {
          throw new CreativeProjectServiceError("DESIGN_SPEC_INVALID", "设计规格必须是 JSON 对象。", {
            fieldErrors: [{ path: "designSpec", message: "设计规格必须是 JSON 对象。" }]
          });
        }
        const timestamp = now();
        const revision = (project.activeDesignRevision ?? 0) + 1;
        const candidate = {
          ...structuredClone(input.designSpec),
          schemaVersion: "2.0.0",
          projectId,
          revision,
          status: "draft",
          createdAt: timestamp,
          confirmedAt: null
        };
        const draftValidation = validateDesignSpec(candidate, { level: "draft" });
        if (!draftValidation.ok) {
          throw validationError("DESIGN_SPEC_INVALID", "设计规格包含无效字段。", draftValidation.errors);
        }
        await store.writeDesignRevision(projectId, draftValidation.value);
        const confirmationProbe = validateDesignSpec({
          ...draftValidation.value,
          status: "confirmed",
          confirmedAt: timestamp
        }, { level: "confirmation" });
        await store.updateProject({
          ...project,
          status: confirmationProbe.ok ? "design_ready" : "designing",
          activeDesignRevision: revision,
          downstreamState: nextDownstreamState(project.downstreamState, {
            hasDraft: true,
            confirmedRevision: project.confirmedDesignRevision,
            activeRevision: revision
          }),
          updatedAt: timestamp
        });
        return draftValidation.value;
      });
    },

    async confirmDesignRevision(projectId, revision) {
      return withProjectWriteLock(projectId, async () => {
        const project = await store.readProject(projectId);
        if (project.status === "archived") {
          throw new CreativeProjectServiceError("INVALID_STATE_TRANSITION", "归档项目不能确认设计。", {
            statusCode: 409
          });
        }
        if (revision !== project.activeDesignRevision) {
          throw new CreativeProjectServiceError(
            "DESIGN_REVISION_CONFLICT",
            "只能确认当前活动设计，请刷新后重试。",
            { statusCode: 409, currentRevision: project.activeDesignRevision }
          );
        }
        const source = await store.readDesignRevision(projectId, revision);
        if (source.status !== "draft") {
          throw new CreativeProjectServiceError("INVALID_STATE_TRANSITION", "只有草稿设计可以确认。", {
            statusCode: 409
          });
        }
        const timestamp = now();
        const confirmed = {
          ...source,
          revision: revision + 1,
          status: "confirmed",
          createdAt: timestamp,
          confirmedAt: timestamp
        };
        const validation = validateDesignSpec(confirmed, { level: "confirmation" });
        if (!validation.ok) {
          throw validationError("DESIGN_SPEC_INCOMPLETE", "设计信息不完整，暂时不能确认。", validation.errors);
        }
        await store.writeDesignRevision(projectId, validation.value);
        await store.updateProject({
          ...project,
          status: "design_confirmed",
          activeDesignRevision: validation.value.revision,
          confirmedDesignRevision: validation.value.revision,
          downstreamState: nextDownstreamState(project.downstreamState, {
            hasDraft: true,
            confirmedRevision: validation.value.revision,
            activeRevision: validation.value.revision
          }),
          updatedAt: timestamp
        });
        return validation.value;
      });
    },

    async listDesignRevisions(projectId) {
      const revisions = await store.listDesignRevisions(projectId);
      return {
        items: revisions.map(({ revision, status, name, createdAt, confirmedAt }) => ({
          revision,
          status,
          name,
          createdAt,
          confirmedAt
        })),
        total: revisions.length
      };
    },

    async getDesignRevision(projectId, revision) {
      // 多租户下先读一遍项目，理由不是「顺手校验一下」：readDesignRevision 会把项目目录
      // 不存在的 ENOENT 一并改写成 DESIGN_REVISION_NOT_FOUND，而别人的项目走的是
      // CREATIVE_PROJECT_NOT_FOUND——两种 404 的 code 一旦不同，这个接口就是一台
      // 「这个 id 是不是真的存在」的预言机，任何登录用户都能拿它枚举全站项目 id。
      // 先读项目让两种情况都在同一步、以同一个错误结束。其余子资源（BOM、装配、
      // 称重、配色、部件形状、部件任务）本来就是这么做的，这里是漏掉的一处。
      //
      // 但预言机只在有「谁」这个维度时才成立：单用户模式那台机器上没有别人可枚举，
      // 这次读盘剩下的唯一效果就是把改造前的 DESIGN_REVISION_NOT_FOUND 换成
      // CREATIVE_PROJECT_NOT_FOUND——为一个不存在的威胁改掉接口行为。
      // store 那边的归属校验也是这么分的（多租户才读 project.json）。
      if (store.mode === "multi") await store.readProject(projectId);
      return store.readDesignRevision(projectId, revision);
    },

    async suggestDesign(projectId, rawInput) {
      if (!provider) throw new TypeError("provider is required for design suggestions");
      return withProjectWriteLock(projectId, async () => {
        const input = requireObject(rawInput);
        const content = optionalText(input, "content", 5000);
        const requestId = optionalText(input, "requestId", 120);
        if (!content) {
          throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "创意消息不能为空。", {
            fieldErrors: [{ path: "content", message: "请输入 1 至 5,000 个字符的创意消息。" }]
          });
        }
        if (!requestId) {
          throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "请求 ID 不能为空。", {
            fieldErrors: [{ path: "requestId", message: "请求 ID 必须是 1 至 120 个字符的文本。" }]
          });
        }
        if (!Object.hasOwn(input, "baseDesignRevision")
          || (input.baseDesignRevision !== null
            && (!Number.isInteger(input.baseDesignRevision) || input.baseDesignRevision < 1))) {
          throw new CreativeProjectServiceError("INVALID_PROJECT_INPUT", "baseDesignRevision 必须为空或正整数。", {
            fieldErrors: [{ path: "baseDesignRevision", message: "请提供当前设计修订号；首次设计使用 null。" }]
          });
        }

        const project = await store.readProject(projectId);
        // **归属判定之后再去读参考图。** 反过来的话，一个不属于自己的项目 id
        // 也能在 404 之前把那个项目的概念图字节读出来——那是一次跨租户泄漏，
        // 而它不会在任何一条响应里显形。
        const references = await collectReferences(projectId, input.referenceAssetIds);
        const conversation = await store.readConversation(projectId, project.activeConversationId);
        const previousUserMessage = conversation.messages.find((message) => (
          message.role === "user" && message.requestId === requestId
        ));
        const previousAssistantMessage = conversation.messages.find((message) => (
          message.role === "assistant" && message.requestId === requestId
        ));
        if (previousAssistantMessage?.status === "completed") {
          return {
            requestId,
            userMessage: publicMessage(previousUserMessage),
            assistantMessage: publicMessage(previousAssistantMessage),
            designRevision: await store.readDesignRevision(projectId, previousAssistantMessage.designRevision),
            // 重放：这一次一个字都没发给厂商，所以不是「用量不知道」，是**不适用**。
            providerCall: { calledProvider: false, usage: null }
          };
        }
        if (previousAssistantMessage?.status === "failed") {
          throw new CreativeProjectServiceError(
            previousAssistantMessage.error.code,
            previousAssistantMessage.error.message,
            { statusCode: previousAssistantMessage.error.statusCode }
          );
        }
        if (project.status === "archived") {
          throw new CreativeProjectServiceError("INVALID_STATE_TRANSITION", "归档项目不能继续生成设计建议。", {
            statusCode: 409
          });
        }
        if (input.baseDesignRevision !== project.activeDesignRevision) {
          throw new CreativeProjectServiceError(
            "DESIGN_REVISION_CONFLICT",
            "设计已在其他页面更新，请刷新后比较两个版本。",
            { statusCode: 409, currentRevision: project.activeDesignRevision }
          );
        }

        const userCreatedAt = previousUserMessage?.createdAt ?? now();
        const userMessage = previousUserMessage ?? {
          id: idFactory(),
          role: "user",
          content,
          status: "completed",
          requestId,
          baseDesignRevision: input.baseDesignRevision,
          createdAt: userCreatedAt
        };
        let currentConversation = conversation;
        if (!previousUserMessage) {
          currentConversation = await store.appendMessage(
            projectId,
            project.activeConversationId,
            userMessage
          );
        }
        const currentDesign = project.activeDesignRevision === null
          ? null
          : await store.readDesignRevision(projectId, project.activeDesignRevision);

        let providerResult;
        let designRevision;
        try {
          providerResult = await requestCreativeSuggestion({
            provider,
            timeoutMs: providerTimeoutMs,
            input: {
              project,
              messages: publicConversation(currentConversation).messages,
              currentDesign,
              references,
              locale: "zh-CN",
              requestId
            }
          });
          const timestamp = timestampAfter(now(), userCreatedAt);
          const revision = (project.activeDesignRevision ?? 0) + 1;
          const sourceFields = [
            "name",
            "promptSummary",
            "targetDimensionsMm",
            "style",
            "pose",
            "difficulty",
            "palette",
            "parts",
            "accessories"
          ];
          const candidate = {
            ...providerResult.suggestion,
            fieldSources: Object.fromEntries(sourceFields.map((field) => [field, "ai-suggested"])),
            schemaVersion: "2.0.0",
            projectId,
            revision,
            status: "draft",
            createdAt: timestamp,
            confirmedAt: null
          };
          const validation = validateDesignSpec(candidate, { level: "draft" });
          if (!validation.ok) {
            throw validationError("DESIGN_SPEC_INVALID", "创意建议无法形成有效设计。", validation.errors);
          }
          designRevision = validation.value;
          await store.writeDesignRevision(projectId, designRevision);
          const confirmationProbe = validateDesignSpec({
            ...designRevision,
            status: "confirmed",
            confirmedAt: timestamp
          }, { level: "confirmation" });
          await store.updateProject({
            ...project,
            status: confirmationProbe.ok ? "design_ready" : "designing",
            activeDesignRevision: revision,
            downstreamState: nextDownstreamState(project.downstreamState, {
              hasDraft: true,
              confirmedRevision: project.confirmedDesignRevision,
              activeRevision: revision
            }),
            updatedAt: timestamp
          });
        } catch (error) {
          const diagnosticCode = error?.code ?? "CREATIVE_PROVIDER_FAILED";
          const safeCode = diagnosticCode === "CREATIVE_PROVIDER_INVALID_OUTPUT"
            ? "CREATIVE_PROVIDER_FAILED"
            : diagnosticCode;
          const safeStatusCode = error?.statusCode ?? 502;
          const safeMessage = error instanceof CreativeProjectServiceError
            ? error.message
            : error?.code
              ? error.message
              : "创意服务暂时不可用，请稍后重试。";
          const failedAt = timestampAfter(now(), userCreatedAt);
          await store.appendMessage(projectId, project.activeConversationId, {
            id: idFactory(),
            role: "assistant",
            content: safeMessage,
            status: "failed",
            requestId,
            designRevision: null,
            missingInformation: [],
            error: { code: safeCode, message: safeMessage, statusCode: safeStatusCode },
            diagnostic: { providerError: { code: diagnosticCode } },
            createdAt: failedAt
          });
          // 调用方（成本上限）要能分清这次失败到底有没有真的打到厂商：
          // 打过就该记一笔账（厂商多半已经计费），而 usage 是**不知道**，不是 0。
          // 参数校验那几种失败抛在这个 try 之外，身上没有这个字段，也就不会被记账。
          throw Object.assign(
            new CreativeProjectServiceError(safeCode, safeMessage, { statusCode: safeStatusCode }),
            { providerCall: { calledProvider: true, usage: providerResult?.usage ?? null } }
          );
        }

        const assistantMessage = {
          id: idFactory(),
          role: "assistant",
          content: `已生成“${designRevision.name}”的结构化设计建议。`,
          status: "completed",
          requestId,
          designRevision: designRevision.revision,
          missingInformation: providerResult.missingInformation.slice(0, 3),
          provider: {
            name: providerResult.provider,
            model: providerResult.model,
            promptVersion: providerResult.promptVersion,
            // 版本号是给人看的，指纹是给失效判定用的：改了提示词却忘了改版本号
            // 是一定会发生的，而那时下游完全看不见——系数表已经踩过这个洞（D-02）。
            promptSha256: providerResult.promptSha256 ?? null
          },
          // 照哪几张图出的（F-10）。**只留 id 与指纹，不留字节**——
          // 图本身在概念图仓储里，那才是它该待的地方；要答的问题是
          // 「这份规格是照哪一张图、哪一个版本出来的」，id 加指纹正好答得出。
          references: referenceLineage(references),
          diagnostic: { providerResponse: providerResult },
          createdAt: timestampAfter(now(), designRevision.createdAt)
        };
        await store.appendMessage(projectId, project.activeConversationId, assistantMessage);
        return {
          requestId,
          userMessage: publicMessage(userMessage),
          assistantMessage: publicMessage(assistantMessage),
          designRevision,
          /**
           * 这次调用的厂商用量，交给成本上限用（门槛 5 的 maxTokensPerDay）。
           *
           * 三种情况必须分得开：`calledProvider: false` 是重放，压根没调厂商（不适用）；
           * `calledProvider: true, usage: null` 是真调了但**厂商没报用量**（不知道）；
           * `usage` 里的数字才是厂商自己报的。这里绝不拿 0 去填第二种——
           * 补出来的 0 会被当成事实用在账上，而账面会永远比真实便宜。
           */
          providerCall: { calledProvider: true, usage: providerResult.usage ?? null }
        };
      });
    }
  };
}
