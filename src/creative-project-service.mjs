import { randomUUID } from "node:crypto";
import { validateDesignSpec } from "./design-spec.mjs";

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

export function createCreativeProjectService({
  store,
  now = () => new Date().toISOString(),
  idFactory = randomUUID
}) {
  if (!store) throw new TypeError("store is required");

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
        await store.appendMessage(project.id, conversation.id, {
          id: idFactory(),
          role: "user",
          content: initialIdea,
          status: "completed",
          createdAt: timestamp
        });
      }
      const saved = {
        ...project,
        activeConversationId: conversation.id
      };
      return store.updateProject(saved);
    },

    async listProjects() {
      return store.listProjects();
    },

    async getProject(projectId) {
      return readProjectAggregate(projectId);
    },

    async getMessages(projectId) {
      const project = await store.readProject(projectId);
      if (!project.activeConversationId) return { messages: [] };
      return store.readConversation(projectId, project.activeConversationId);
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
      return store.readDesignRevision(projectId, revision);
    }
  };
}
