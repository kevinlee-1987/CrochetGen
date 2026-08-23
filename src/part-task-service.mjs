import { randomUUID } from "node:crypto";

import { buildPartTask, canTransition, deriveIdempotencyKey, validatePartTask } from "./part-task.mjs";
import { partTaskInvalidation } from "./invalidation.mjs";

export class PartTaskServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "PartTaskServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

export function createPartTaskService({
  store,
  partPlanService,
  lookupJob = null,
  now = () => new Date().toISOString(),
  idFactory = randomUUID
}) {
  if (!store) throw new TypeError("store is required");
  if (!partPlanService) throw new TypeError("partPlanService is required");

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

  const requireWritableProject = async (projectId) => {
    const project = await store.readProject(projectId);
    if (project.status === "archived") {
      throw new PartTaskServiceError("INVALID_STATE_TRANSITION", "归档项目不能再修改部件任务。", { statusCode: 409 });
    }
    return project;
  };

  const requireConfirmedPlan = async (projectId) => {
    const plan = await partPlanService.getLatest(projectId);
    if (plan.status !== "confirmed") {
      throw new PartTaskServiceError("PART_PLAN_NOT_CONFIRMED", "请先确认部件计划，再创建部件任务。", {
        statusCode: 409
      });
    }
    return plan;
  };

  // 任务是否过期要和「最新已确认计划里这个部件现在长什么样」比，
  // 所以要读回任务当初那一版计划。同一批任务大多共用一两个修订，缓存一下就够。
  const annotateTasks = async (projectId, tasks) => {
    if (!tasks.length) return tasks;
    const confirmed = await partPlanService.getLatestConfirmed(projectId);
    const currentParts = new Map((confirmed?.parts ?? []).map((part) => [part.id, part]));
    const planCache = new Map();
    const readPlan = async (revision) => {
      if (!planCache.has(revision)) {
        planCache.set(revision, await store.readPartPlan(projectId, revision).catch(() => null));
      }
      return planCache.get(revision);
    };

    const annotated = [];
    for (const task of tasks) {
      const sourcePlan = await readPlan(task.partPlanRevision);
      annotated.push({
        ...task,
        invalidation: partTaskInvalidation(task, {
          confirmedPartPlanRevision: confirmed?.revision ?? null,
          partPlanStale: Boolean(confirmed?.invalidation?.stale),
          currentPart: currentParts.get(task.partId) ?? null,
          sourcePart: sourcePlan?.parts?.find((part) => part.id === task.partId) ?? null
        })
      });
    }
    return annotated;
  };

  const persist = async (projectId, task) => {
    const validation = validatePartTask(task);
    if (!validation.ok) {
      throw new PartTaskServiceError("PART_TASK_INVALID", "部件任务包含无效字段。", {
        fieldErrors: validation.errors.map((error) => ({
          path: error.path,
          message: error.message,
          code: error.code
        }))
      });
    }
    await store.writePartTask(projectId, validation.value);
    return validation.value;
  };

  return {
    async listTasks(projectId) {
      await store.readProject(projectId);
      const listed = await store.listPartTasks(projectId);
      return { ...listed, items: await annotateTasks(projectId, listed.items) };
    },

    async getTask(projectId, taskId) {
      await store.readProject(projectId);
      const task = await store.readPartTask(projectId, taskId);
      const [annotated] = await annotateTasks(projectId, [task]);
      return annotated;
    },

    /**
     * 为已确认部件计划中每个需要模型的部件创建一个任务。
     * 幂等键由计划修订、部件和提供商派生，所以重复提交只会拿回既有任务，
     * 不会产生第二批（将来接入付费提供商时也就不会重复计费）。
     */
    async createBatch(projectId, { provider = "manual-upload" } = {}) {
      return withProjectWriteLock(projectId, async () => {
        await requireWritableProject(projectId);
        const plan = await requireConfirmedPlan(projectId);
        // 非钩织辅料不需要模型任务。
        const modelledParts = plan.parts.filter((part) => part.construction !== "accessory");
        if (!modelledParts.length) {
          throw new PartTaskServiceError("NO_MODELLED_PARTS", "当前部件计划里没有需要生成模型的部件。", {
            statusCode: 409
          });
        }

        const existing = await store.listPartTasks(projectId);
        const byKey = new Map(existing.items.map((task) => [task.idempotencyKey, task]));
        const timestamp = now();
        const tasks = [];
        let created = 0;

        for (const part of modelledParts) {
          const key = deriveIdempotencyKey({
            partPlanRevision: plan.revision,
            partId: part.id,
            provider
          });
          const previous = byKey.get(key);
          if (previous) {
            tasks.push(previous);
            continue;
          }
          tasks.push(await persist(projectId, buildPartTask({
            id: idFactory(),
            projectId,
            partPlanRevision: plan.revision,
            partId: part.id,
            provider,
            createdAt: timestamp
          })));
          created += 1;
        }
        return { partPlanRevision: plan.revision, provider, created, items: tasks };
      });
    },

    /**
     * 手工上传兜底：把部件任务绑定到既有 OBJ/STL 流程产出的 job。
     * Phase B 不调用任何 3D 生成服务，这是唯一真正产出模型的路径。
     */
    async bindModel(projectId, taskId, { modelJobId }) {
      return withProjectWriteLock(projectId, async () => {
        await requireWritableProject(projectId);
        if (typeof lookupJob !== "function") {
          throw new PartTaskServiceError("MANUAL_UPLOAD_UNAVAILABLE", "当前无法读取本机生成结果。", {
            statusCode: 503
          });
        }
        if (typeof modelJobId !== "string" || !/^[0-9a-f-]{36}$/i.test(modelJobId)) {
          throw new PartTaskServiceError("INVALID_PROJECT_INPUT", "请提供一个本机生成结果 ID。", {
            fieldErrors: [{ path: "modelJobId", message: "modelJobId 必须是合法的结果 ID。" }]
          });
        }
        const current = await store.readPartTask(projectId, taskId);
        if (!canTransition(current.status, "succeeded")) {
          throw new PartTaskServiceError(
            "INVALID_TASK_TRANSITION",
            `部件任务处于「${current.status}」，不能直接绑定模型。`,
            { statusCode: 409 }
          );
        }

        const job = await lookupJob(modelJobId);
        if (!job) {
          throw new PartTaskServiceError("MODEL_JOB_NOT_FOUND", "找不到该本机生成结果。", { statusCode: 404 });
        }
        // 只有成功的结果才有可用的模型产物；失败或仍在运行的一律拒绝。
        if (job.status !== "succeeded") {
          throw new PartTaskServiceError(
            "MODEL_JOB_NOT_SUCCEEDED",
            `只能绑定已成功的生成结果，该结果当前为「${job.status}」。`,
            { statusCode: 409 }
          );
        }

        return persist(projectId, {
          ...current,
          status: "succeeded",
          modelJobId,
          error: null,
          updatedAt: now()
        });
      });
    },

    // 状态迁移一律走状态机；非法迁移返回 409，不静默修正。
    async transition(projectId, taskId, { status, error = null, modelJobId }) {
      return withProjectWriteLock(projectId, async () => {
        await requireWritableProject(projectId);
        const current = await store.readPartTask(projectId, taskId);
        if (!canTransition(current.status, status)) {
          throw new PartTaskServiceError(
            "INVALID_TASK_TRANSITION",
            `部件任务不能从「${current.status}」变为「${status}」。`,
            { statusCode: 409 }
          );
        }
        const next = {
          ...current,
          status,
          updatedAt: now()
        };
        if (modelJobId !== undefined) next.modelJobId = modelJobId;
        // 重新开始时清掉上一轮的失败原因，避免界面显示已经不成立的错误。
        next.error = status === "failed" ? error : null;
        if (status === "draft") next.modelJobId = null;
        return persist(projectId, next);
      });
    }
  };
}
