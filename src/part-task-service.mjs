import { randomUUID } from "node:crypto";

import { buildPartTask, canTransition, deriveIdempotencyKey, validatePartTask } from "./part-task.mjs";
import { modelPartInvalidation, partTaskInvalidation } from "./invalidation.mjs";
import { isReadyForPattern } from "./model-asset.mjs";
import { absentTo } from "./absence.mjs";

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
  modelAssetStore = null,
  submitPatternJob = null,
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

  // 仓储层的错误只说「哪一类」，不带 HTTP 语义，message 里还带着数据目录的绝对路径。
  // 服务对外抛的每一条错误都自带 statusCode，这两条不能例外：
  // 漏出去就会在 web 层落到 500，把一次正常的「找不到」说成服务器故障，
  // 还让「别人项目里的任务 id」和「随手编的 id」得到同一个错误码之外的额外线索。
  // 只翻译这两条已知含义的：PART_TASK_CORRUPT 那类确实是服务器的问题，原样上抛。
  const readTask = async (projectId, taskId) => {
    try {
      return await store.readPartTask(projectId, taskId);
    } catch (error) {
      if (error?.code === "PART_TASK_NOT_FOUND") {
        throw new PartTaskServiceError("PART_TASK_NOT_FOUND", "找不到这个部件任务。", { statusCode: 404 });
      }
      if (error?.code === "INVALID_PART_TASK_ID") {
        throw new PartTaskServiceError("INVALID_PART_TASK_ID", "部件任务 ID 不是合法的 ID。", {
          statusCode: 400
        });
      }
      throw error;
    }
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

    // 走标准化那条路的任务还要看它绑的那个模型部件现在怎么样了。
    // 只读一次已确认资产列表，逐个任务查表。
    // 「还没有模型资产」是空清单；「元数据坏了」是故障，必须让它抛出去。
    // 咽下去的后果不是「传不动」，是**给出一个编出来的结论**：
    // 失效传播会由一份空清单推出「每条任务都没过期」，而真相是无从判断。
    const confirmedAssets = modelAssetStore
      ? (await modelAssetStore.listAssets(projectId).catch(absentTo({ items: [] })))
        .items.filter((asset) => asset.confirmedAt !== null)
      : [];

    const annotated = [];
    for (const task of tasks) {
      const sourcePlan = await readPlan(task.partPlanRevision);
      const boundAsset = confirmedAssets.find((asset) => asset.id === task.modelAssetId) ?? null;
      const boundPart = boundAsset?.parts?.find(
        (part) => part.objectName === task.modelPartObjectName
      ) ?? null;
      // 仓储层给的是原始资产，没有推导字段，所以这里用同一个纯函数就地算，
      // 而不是绕回模型服务——两处结论必须出自同一套规则。
      const boundPartStale = boundPart && boundAsset
        ? modelPartInvalidation(boundPart, {
          assetPartPlanRevision: boundAsset.partPlanRevision,
          confirmedPartPlanRevision: confirmed?.revision ?? null,
          partPlanStale: Boolean(confirmed?.invalidation?.stale),
          currentPart: currentParts.get(boundPart.partId) ?? null,
          sourcePart: (await readPlan(boundAsset.partPlanRevision))?.parts
            ?.find((part) => part.id === boundPart.partId) ?? null
        }).stale
        : false;
      // 同一部件出现了更新的已确认模型，说明这份图解是照旧模型生成的。
      const newerAsset = task.modelAssetId
        ? confirmedAssets.some((asset) => asset.id !== task.modelAssetId
          && asset.parts.some((part) => part.partId === task.partId)
          && Date.parse(asset.confirmedAt) > Date.parse(boundAsset?.confirmedAt ?? 0))
        : false;

      annotated.push({
        ...task,
        invalidation: partTaskInvalidation(task, {
          confirmedPartPlanRevision: confirmed?.revision ?? null,
          partPlanStale: Boolean(confirmed?.invalidation?.stale),
          currentPart: currentParts.get(task.partId) ?? null,
          sourcePart: sourcePlan?.parts?.find((part) => part.id === task.partId) ?? null,
          modelPartStale: boundPartStale,
          modelSuperseded: newerAsset
        })
      });
    }
    return annotated;
  };

  // 实测 gauge 是用户手里线材和钩针的实测值，系统没有任何依据替他填。
  const requireGauge = (input) => {
    const fieldErrors = [];
    const gauge = {};
    for (const field of ["stitchesPer10cm", "roundsPer10cm"]) {
      const value = input?.[field];
      if (!Number.isFinite(value) || value < 1 || value > 1000) {
        fieldErrors.push({
          path: field,
          message: `${field} 必须是 1 至 1000 之间的实测值，不能由系统代填。`
        });
      } else {
        gauge[field] = value;
      }
    }
    if (fieldErrors.length) {
      throw new PartTaskServiceError("INVALID_PROJECT_INPUT", "请填写本次线材与钩针的实测 gauge。", {
        fieldErrors
      });
    }
    return gauge;
  };

  const annotateOne = async (projectId, task) => {
    const [annotated] = await annotateTasks(projectId, [task]);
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
      const task = await readTask(projectId, taskId);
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
        const current = await readTask(projectId, taskId);
        // 两条来源互斥。校验器最后也会拦住，但那时报的是"字段无效"，
        // 用户读不出真正的原因，所以在这里就说清楚。
        if (current.modelAssetId) {
          throw new PartTaskServiceError(
            "AMBIGUOUS_MODEL_SOURCE",
            "这个部件任务的模型来自标准化产物，不能再手工绑定另一个结果。",
            { statusCode: 409 }
          );
        }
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

    /**
     * 把一个通过门禁的标准化部件送进既有图解流程。
     *
     * 走的是和手工上传完全相同的那条路：同一个 createJob、同一套参数。
     * 目标尺寸和方向来自部件计划，实测 gauge 必须由用户提供——
     * 那是他手里线材和钩针的实测值，系统没有任何依据替他填。
     */
    async submitPattern(projectId, taskId, input) {
      return withProjectWriteLock(projectId, async () => {
        await requireWritableProject(projectId);
        if (typeof submitPatternJob !== "function" || !modelAssetStore) {
          throw new PartTaskServiceError("PATTERN_SUBMISSION_UNAVAILABLE", "当前无法提交图解任务。", {
            statusCode: 503
          });
        }
        const current = await readTask(projectId, taskId);

        // 已经提交过就重放，不排第二个任务：一次重复点击不该多跑一遍引擎。
        if (current.patternJobId) {
          return { task: await annotateOne(projectId, current), created: false };
        }
        if (current.modelJobId) {
          throw new PartTaskServiceError(
            "AMBIGUOUS_MODEL_SOURCE",
            "这个部件任务已经手工绑定了本机结果，不能再走标准化这条路。",
            { statusCode: 409 }
          );
        }
        if (!canTransition(current.status, "running")) {
          throw new PartTaskServiceError(
            "INVALID_TASK_TRANSITION",
            `部件任务处于「${current.status}」，不能提交图解。`,
            { statusCode: 409 }
          );
        }

        const gauge = requireGauge(input);

        let asset;
        try {
          asset = await modelAssetStore.readAsset(projectId, input?.modelAssetId);
        } catch {
          throw new PartTaskServiceError("MODEL_ASSET_NOT_FOUND", "模型资产不存在。", { statusCode: 404 });
        }
        const modelPart = asset.parts.find((part) => part.objectName === input?.objectName);
        if (!modelPart) {
          throw new PartTaskServiceError("MODEL_PART_NOT_FOUND", "该模型里没有这个部件。", { statusCode: 404 });
        }
        if (modelPart.partId !== current.partId) {
          throw new PartTaskServiceError(
            "MODEL_PART_MISMATCH",
            "这个模型部件对应的不是当前任务的部件。",
            { statusCode: 409 }
          );
        }
        // 单位已定、门禁通过、人工确认，三者缺一不可。
        if (!isReadyForPattern(asset, modelPart.objectName)) {
          const reason = asset.confirmedAt === null
            ? "这个模型还没有人工确认。"
            : modelPart.gate.reasons[0] ?? "这个部件没有通过可钩织性检查。";
          throw new PartTaskServiceError("MODEL_NOT_READY_FOR_PATTERN", reason, { statusCode: 409 });
        }

        const plan = await requireConfirmedPlan(projectId);
        const planPart = plan.parts.find((part) => part.id === current.partId);
        const dimensions = ["x", "y", "z"]
          .map((axis) => planPart?.targetDimensionsMm?.[axis])
          .filter((value) => Number.isFinite(value));
        const targetLongestMm = Number.isFinite(input?.targetLongestMm)
          ? input.targetLongestMm
          : (dimensions.length ? Math.max(...dimensions) : null);
        if (!Number.isFinite(targetLongestMm) || targetLongestMm < 50 || targetLongestMm > 500) {
          throw new PartTaskServiceError("INVALID_PROJECT_INPUT", "目标尺寸不在可生成范围内。", {
            fieldErrors: [{
              path: "targetLongestMm",
              message: "目标最长边必须在 50 至 500 毫米之间，请在部件计划里调整或在这里显式指定。"
            }]
          });
        }

        const stl = await modelAssetStore.readPartStl(projectId, asset.id, modelPart.objectName);
        const job = await submitPatternJob({
          stl,
          fileName: `${current.partId}.stl`,
          parameters: {
            targetLongestMm,
            ...gauge,
            mainAxis: planPart?.mainAxis ?? "y",
            startSide: planPart?.startSide ?? "negative",
            // 标准化产物一律是毫米，这一点由 C-03 保证。
            sourceUnit: "mm",
            yarnName: input?.yarnName ?? "",
            yarnWeight: input?.yarnWeight ?? "",
            fiber: input?.fiber ?? "",
            hookSizeMm: input?.hookSizeMm ?? null
          }
        });

        const task = await persist(projectId, {
          ...current,
          status: "running",
          modelAssetId: asset.id,
          modelPartObjectName: modelPart.objectName,
          patternJobId: job.id,
          error: null,
          updatedAt: now()
        });
        return { task: await annotateOne(projectId, task), created: true };
      });
    },

    /**
     * 为所有已就绪的部件一次提交图解。
     *
     * 逐件独立判定：一个部件不合格、状态不对或找不到模型，都只跳过它自己，
     * 不打断整批，也不改变项目状态。每个被跳过的部件都必须带上可读的原因。
     */
    async submitPatternBatch(projectId, input) {
      await requireWritableProject(projectId);
      // gauge 在进入循环之前就校验：缺了就整批都不提交，
      // 不能排出半批任务再告诉用户参数不对。
      const gauge = requireGauge(input);

      const listed = await store.listPartTasks(projectId);
      const assets = modelAssetStore
        ? (await modelAssetStore.listAssets(projectId)).items.filter((asset) => asset.confirmedAt !== null)
        : [];
      const explicit = input?.modelAssetId
        ? assets.filter((asset) => asset.id === input.modelAssetId)
        : null;

      const items = [];
      for (const task of listed.items) {
        const record = (outcome, reason = null, patternJobId = null) => items.push({
          taskId: task.id,
          partId: task.partId,
          outcome,
          patternJobId,
          reason
        });

        if (task.patternJobId) {
          record("replayed", null, task.patternJobId);
          continue;
        }
        if (task.modelJobId) {
          record("skipped", "这个部件任务已经手工绑定了本机结果。");
          continue;
        }
        if (!canTransition(task.status, "running")) {
          record("skipped", `部件任务处于「${task.status}」，不能提交图解。`);
          continue;
        }

        // 找出哪些已确认模型提供了这个部件。多于一个就交给用户挑，绝不替他选。
        const candidates = (explicit ?? assets).filter((asset) => asset.parts.some(
          (part) => part.partId === task.partId
        ));
        if (candidates.length === 0) {
          record("skipped", "没有已确认的模型提供这个部件，请先上传并确认模型。");
          continue;
        }
        if (candidates.length > 1) {
          record("skipped", "有多份已确认模型都提供了这个部件，请指定用哪一份。");
          continue;
        }
        const asset = candidates[0];
        const modelPart = asset.parts.find((part) => part.partId === task.partId);

        try {
          const { task: updated } = await this.submitPattern(projectId, task.id, {
            ...input,
            ...gauge,
            modelAssetId: asset.id,
            objectName: modelPart.objectName
          });
          record("submitted", null, updated.patternJobId);
        } catch (error) {
          // 单件提交失败只记在它自己头上，其他部件照常往下走。
          if (error instanceof PartTaskServiceError) {
            record("skipped", error.message);
            continue;
          }
          throw error;
        }
      }

      return {
        submitted: items.filter((item) => item.outcome === "submitted").length,
        replayed: items.filter((item) => item.outcome === "replayed").length,
        skipped: items.filter((item) => item.outcome === "skipped").length,
        items
      };
    },

    /** 一次把所有已提交任务的结果同步回来。 */
    async syncPatternBatch(projectId) {
      await requireWritableProject(projectId);
      const listed = await store.listPartTasks(projectId);
      const items = [];
      for (const task of listed.items) {
        if (!task.patternJobId) continue;
        const synced = await this.syncPattern(projectId, task.id);
        items.push({ taskId: synced.id, partId: synced.partId, status: synced.status });
      }
      return {
        succeeded: items.filter((item) => item.status === "succeeded").length,
        failed: items.filter((item) => item.status === "failed").length,
        // 还没跑完就如实说还没跑完。
        pending: items.filter((item) => !["succeeded", "failed"].includes(item.status)).length,
        items
      };
    },

    /** 把图解任务的结果同步回部件任务。任务是异步的，所以这一步必须单独存在。 */
    async syncPattern(projectId, taskId) {
      return withProjectWriteLock(projectId, async () => {
        await requireWritableProject(projectId);
        const current = await readTask(projectId, taskId);
        if (!current.patternJobId) {
          throw new PartTaskServiceError("PATTERN_NOT_SUBMITTED", "这个部件任务还没有提交图解。", {
            statusCode: 409
          });
        }
        if (typeof lookupJob !== "function") {
          throw new PartTaskServiceError("PATTERN_SUBMISSION_UNAVAILABLE", "当前无法读取图解结果。", {
            statusCode: 503
          });
        }
        const job = await lookupJob(current.patternJobId);
        if (!job) {
          throw new PartTaskServiceError("MODEL_JOB_NOT_FOUND", "找不到该图解任务。", { statusCode: 404 });
        }
        if (!["succeeded", "failed"].includes(job.status)) {
          // 还没跑完就如实说还没跑完，不猜一个结果。
          return annotateOne(projectId, current);
        }
        if (job.status === current.status) return annotateOne(projectId, current);

        const next = job.status === "succeeded"
          ? { status: "succeeded", error: null }
          : {
            status: "failed",
            error: {
              code: "PATTERN_GENERATION_FAILED",
              message: String(job.error ?? "图解生成失败。").slice(0, 300)
            }
          };
        if (!canTransition(current.status, next.status)) return annotateOne(projectId, current);
        return annotateOne(projectId, await persist(projectId, {
          ...current,
          ...next,
          updatedAt: now()
        }));
      });
    },

    // 状态迁移一律走状态机；非法迁移返回 409，不静默修正。
    async transition(projectId, taskId, { status, error = null, modelJobId }) {
      return withProjectWriteLock(projectId, async () => {
        await requireWritableProject(projectId);
        const current = await readTask(projectId, taskId);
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
