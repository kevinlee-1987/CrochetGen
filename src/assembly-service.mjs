// 装配说明服务（D-10）：把既有多部件装配说明版本化到创意项目这条线上。
//
// 和 BOM 服务同一套骨架，但有两处刻意的不同：
//
// 1. **不推导装配关系**。部件计划里的 `parentPartId` 是用户的设计决定，
//    Phase B 就定了推导时一律留空、不猜。这里沿用：只把用户已经填过的父子关系
//    整理成待填的步骤骨架，没填的如实列成缺口，绝不按「头通常缝在身体上」去补。
//    猜错一次，用户会照着把耳朵缝在肚子上，而那时已经钩完了。
//
// 2. **没有草稿态**。一份装配说明要么完整到照着能做出来，要么就还不存在；
//    「装了一半」的说明摆在那里，读的人分不清是没写完还是本来就这样。
//    迭代的办法是写一版新的，旧的原样留着——和 BomRevision 同一条纪律。

import { assemblyInvalidation } from "./invalidation.mjs";

export class AssemblyServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "AssemblyServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

export function createAssemblyService({
  store,
  partPlanService,
  partTaskService,
  readPatternJob,
  newId = () => globalThis.crypto.randomUUID(),
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");

  const crochetParts = (plan) => (plan.parts ?? []).filter((part) => part.construction !== "accessory");

  const requireConfirmedPlan = async (projectId) => {
    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    if (!plan) {
      throw new AssemblyServiceError(
        "PART_PLAN_NOT_CONFIRMED",
        "还没有已确认的部件计划，无法确定这个项目由哪些部件组成。",
        { statusCode: 409 }
      );
    }
    return plan;
  };

  /**
   * 收集每个钩织部件那份图解，连同它的圈数。
   *
   * 圈数是装配特有的一项：没有它，「缝在第几圈」就没有任何东西可以校验。
   * 缺一个部件就整份拒绝——一份少了一个部件的装配说明，照着做的人会在最后
   * 拿着一只多出来的耳朵不知道往哪儿放。
   */
  const collectPatterns = async (projectId, plan) => {
    const tasks = await partTaskService.listTasks(projectId).catch(() => ({ items: [] }));
    const byPart = new Map((tasks.items ?? []).map((task) => [task.partId, task]));

    const missing = [];
    const stale = [];
    const patterns = [];
    for (const part of crochetParts(plan)) {
      const task = byPart.get(part.id) ?? null;
      if (!task || task.status !== "succeeded" || !task.patternJobId) {
        missing.push(part.id);
        continue;
      }
      if (task.invalidation?.stale) {
        stale.push(part.id);
        continue;
      }
      const job = await readPatternJob(task.patternJobId).catch(() => null);
      if (!job?.pattern?.rounds?.length) {
        missing.push(part.id);
        continue;
      }
      patterns.push({
        partId: part.id,
        jobId: task.patternJobId,
        patternSha256: job.patternSha256,
        roundCount: job.pattern.rounds.length
      });
    }

    if (missing.length) {
      throw new AssemblyServiceError(
        "PATTERNS_INCOMPLETE",
        `这些部件还没有可用的图解：${missing.sort().join("、")}。`
        + "装配说明要指到具体某一圈，缺了图解就无从写起。",
        { statusCode: 409 }
      );
    }
    if (stale.length) {
      throw new AssemblyServiceError(
        "PATTERNS_STALE",
        `这些部件的图解已经过期：${stale.sort().join("、")}。`
        + "照着已被替换的图解写下的圈号可能指向不存在的位置，请先重新生成图解。",
        { statusCode: 409 }
      );
    }
    patterns.sort((left, right) => (left.partId < right.partId ? -1 : 1));
    return patterns;
  };

  const lockedInputsFor = (plan, patterns) => ({
    partPlanRevision: plan.revision,
    patterns
  });

  const currentInputs = async (projectId) => {
    const plan = await partPlanService.getLatestConfirmed(projectId).catch(() => null);
    const patterns = plan ? await collectPatterns(projectId, plan).catch(() => []) : [];
    return { partPlanRevision: plan?.revision ?? null, patterns };
  };

  const decorate = async (projectId, assembly) => ({
    assembly,
    invalidation: assemblyInvalidation(assembly, await currentInputs(projectId))
  });

  const nextRevision = async (projectId) => {
    const revisions = await store.listAssemblyVersions(projectId);
    return revisions.length ? revisions[revisions.length - 1] + 1 : 1;
  };

  return {
    /**
     * 给出一份待填的步骤骨架。
     *
     * 只用部件计划里用户已经填过的 `parentPartId`；没填的列成 `unplanned`，
     * 由用户补。父子关系一个都不填时 `basePartId` 为 null——
     * 这时系统真的不知道哪个是底座，说不知道比挑一个像的要好。
     */
    async getSuggestion(projectId) {
      await store.readProject(projectId);
      const plan = await requireConfirmedPlan(projectId);
      const patterns = await collectPatterns(projectId, plan);
      const partIds = new Set(patterns.map((entry) => entry.partId));
      const partsById = new Map(crochetParts(plan).map((part) => [part.id, part]));

      const attached = [];
      const rootParts = [];
      for (const partId of [...partIds].sort()) {
        const parentId = partsById.get(partId)?.parentPartId ?? null;
        // 父部件被排除在装配之外（比如它是辅料件）时，这条关系用不上。
        if (parentId && partIds.has(parentId)) attached.push({ partId, targetPartId: parentId });
        else rootParts.push(partId);
      }

      const basePartId = rootParts.length === 1 ? rootParts[0] : null;
      return {
        lockedInputs: lockedInputsFor(plan, patterns),
        basePartId,
        // 步骤只带出「装在哪个部件上」，圈号、位置、做法一律留空由用户填——
        // 那三样系统没有任何依据可以代填。
        steps: attached.map((entry, index) => ({
          order: index + 1,
          partId: entry.partId,
          targetPartId: entry.targetPartId,
          targetRound: null,
          position: "",
          orientation: null,
          method: null,
          instructions: ""
        })),
        // 还不知道装在哪儿的部件。底座算不出来时它自己也在里面。
        unplanned: rootParts.filter((partId) => partId !== basePartId).sort()
      };
    },

    /**
     * 保存一版装配说明。id、order、锁定输入和底座都由服务端算，不接受客户端传。
     * 底座是「唯一没有被装到别处去的那个部件」，这是从步骤里推出来的事实，
     * 让调用方自己声明只会多出一处可以和步骤对不上的地方。
     */
    async saveAssembly(projectId, input) {
      const project = await store.readProject(projectId);
      if (project.status === "archived") {
        throw new AssemblyServiceError("INVALID_STATE_TRANSITION", "归档项目不能再修改装配说明。", {
          statusCode: 409
        });
      }
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new AssemblyServiceError("INVALID_ASSEMBLY_INPUT", "装配说明必须是结构化对象。", {
          statusCode: 400
        });
      }
      if (!Array.isArray(input.steps)) {
        throw new AssemblyServiceError("INVALID_ASSEMBLY_INPUT", "装配步骤必须是列表。", {
          statusCode: 400,
          fieldErrors: [{ path: "steps", message: "装配步骤必须是列表。" }]
        });
      }

      const plan = await requireConfirmedPlan(projectId);
      const patterns = await collectPatterns(projectId, plan);

      const steps = input.steps.map((step, index) => ({
        id: newId(),
        order: index + 1,
        partId: step?.partId,
        targetPartId: step?.targetPartId,
        targetRound: step?.targetRound,
        position: step?.position ?? "",
        orientation: step?.orientation,
        method: step?.method,
        instructions: step?.instructions ?? ""
      }));

      const attached = new Set(steps.map((step) => step.partId));
      const roots = patterns.map((entry) => entry.partId).filter((partId) => !attached.has(partId));

      const assembly = {
        schemaVersion: "2.0.0",
        id: newId(),
        projectId,
        revision: await nextRevision(projectId),
        lockedInputs: lockedInputsFor(plan, patterns),
        // 恰好一个根部件时它就是底座；不是一个时留空，让契约层报出真正的问题
        // （没装上的部件、或者装配成了环），而不是在这里换一个模糊的错。
        basePartId: roots.length === 1 ? roots[0] : (roots[0] ?? ""),
        steps,
        finishingNotes: typeof input.finishingNotes === "string" ? input.finishingNotes : "",
        createdAt: now()
      };

      try {
        await store.writeAssemblyVersion(projectId, assembly);
      } catch (error) {
        if (error?.code === "ASSEMBLY_VERSION_INVALID") {
          throw new AssemblyServiceError("ASSEMBLY_INVALID", "装配说明不完整或自相矛盾。", {
            fieldErrors: [{ path: "steps", message: error.message }]
          });
        }
        throw error;
      }
      return decorate(projectId, assembly);
    },

    async getLatest(projectId) {
      await store.readProject(projectId);
      const revisions = await store.listAssemblyVersions(projectId);
      if (!revisions.length) {
        throw new AssemblyServiceError("ASSEMBLY_NOT_FOUND", "这个项目还没有装配说明。", {
          statusCode: 404
        });
      }
      return decorate(
        projectId,
        await store.readAssemblyVersion(projectId, revisions[revisions.length - 1])
      );
    },

    async getRevision(projectId, revision) {
      await store.readProject(projectId);
      let assembly;
      try {
        assembly = await store.readAssemblyVersion(projectId, revision);
      } catch (error) {
        // 仓储层的错误码是对的，但它不知道 HTTP。500 的意思是「我们出错了」，
        // 不是「你要的东西不存在」。
        if (error?.code === "ASSEMBLY_NOT_FOUND") {
          throw new AssemblyServiceError("ASSEMBLY_NOT_FOUND", `这个项目没有第 ${revision} 版装配说明。`, {
            statusCode: 404
          });
        }
        throw error;
      }
      return decorate(projectId, assembly);
    },

    async listRevisions(projectId) {
      await store.readProject(projectId);
      return { items: await store.listAssemblyVersions(projectId) };
    },

    currentInputs
  };
}
