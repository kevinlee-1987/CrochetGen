import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { validateAssemblyVersion } from "./assembly.mjs";
import { validateBomRevision } from "./bom.mjs";
import { validatePartShapeRevision } from "./part-shape.mjs";
import { validateTrialWeighing } from "./trial-weighing.mjs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class CreativeProjectStoreError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "CreativeProjectStoreError";
    this.code = code;
  }
}

function assertProjectId(id) {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new CreativeProjectStoreError("INVALID_PROJECT_ID", "project id must be a valid UUID");
  }
}

function assertConversationId(id) {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new CreativeProjectStoreError("INVALID_CONVERSATION_ID", "conversation id must be a valid UUID");
  }
}

async function atomicWriteJson(targetPath, value) {
  const temporaryPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, targetPath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

async function immutableWriteJson(targetPath, value) {
  const temporaryPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await link(temporaryPath, targetPath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

export function createCreativeProjectStore({ dataDir }) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new TypeError("dataDir is required");
  }
  const projectsRoot = path.join(path.resolve(dataDir), "creative-projects");
  const writeTails = new Map();
  const withWriteLock = async (key, operation) => {
    const previous = writeTails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    writeTails.set(key, current);
    try {
      return await current;
    } finally {
      if (writeTails.get(key) === current) writeTails.delete(key);
    }
  };
  const projectPath = (id) => {
    assertProjectId(id);
    return path.join(projectsRoot, id);
  };
  const assertSafeDirectory = async (directory) => {
    const stats = await lstat(directory);
    if (stats.isSymbolicLink()) {
      throw new CreativeProjectStoreError("SYMLINK_NOT_ALLOWED", "linked directories are not allowed in the creative project store");
    }
    if (!stats.isDirectory()) {
      throw new CreativeProjectStoreError("INVALID_STORE_DIRECTORY", "creative project path is not a directory");
    }
    const [resolvedRoot, resolvedDirectory] = await Promise.all([
      realpath(projectsRoot),
      realpath(directory)
    ]);
    const relative = path.relative(resolvedRoot, resolvedDirectory);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new CreativeProjectStoreError("PATH_OUTSIDE_STORE", "creative project path resolves outside the store root");
    }
  };
  const assertSafeProjectDirectory = async (projectId) => {
    const directory = projectPath(projectId);
    await assertSafeDirectory(directory);
    return directory;
  };
  const revisionFileName = (revision) => {
    if (!Number.isInteger(revision) || revision < 1 || revision > 999999) {
      throw new CreativeProjectStoreError("INVALID_DESIGN_REVISION", "design revision must be an integer from 1 to 999999");
    }
    return `${String(revision).padStart(6, "0")}.json`;
  };
  const revisionPath = (projectId, revision) => path.join(
    projectPath(projectId),
    "design-revisions",
    revisionFileName(revision)
  );
  const conversationPath = (projectId, conversationId) => {
    assertConversationId(conversationId);
    return path.join(projectPath(projectId), "conversations", `${conversationId}.json`);
  };

  return {
    async createProject(project) {
      assertProjectId(project?.id);
      await mkdir(projectsRoot, { recursive: true });
      const directory = projectPath(project.id);
      try {
        await mkdir(directory);
      } catch (error) {
        if (error?.code === "EEXIST") {
          await assertSafeDirectory(directory);
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_EXISTS", "creative project already exists", { cause: error });
        }
        throw error;
      }
      await Promise.all([
        mkdir(path.join(directory, "conversations")),
        mkdir(path.join(directory, "design-revisions"))
      ]);
      await atomicWriteJson(path.join(directory, "project.json"), project);
      return structuredClone(project);
    },

    async readProject(id) {
      try {
        const directory = await assertSafeProjectDirectory(id);
        return await readJson(path.join(directory, "project.json"));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_CORRUPT", "creative project metadata is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async updateProject(project) {
      assertProjectId(project?.id);
      const targetPath = path.join(projectPath(project.id), "project.json");
      return withWriteLock(targetPath, async () => {
        await assertSafeProjectDirectory(project.id).catch((error) => {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
          }
          throw error;
        });
        try {
          await readFile(targetPath, "utf8");
        } catch (error) {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
          }
          throw error;
        }
        await atomicWriteJson(targetPath, project);
        return structuredClone(project);
      });
    },

    async listProjects() {
      let entries;
      try {
        entries = await readdir(projectsRoot, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], total: 0, diagnostics: [] };
        throw error;
      }
      const items = [];
      const diagnostics = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) continue;
        try {
          items.push(await this.readProject(entry.name));
        } catch (error) {
          diagnostics.push({ projectId: entry.name, code: error?.code ?? "CREATIVE_PROJECT_READ_FAILED" });
        }
      }
      items.sort((left, right) => (
        String(right.updatedAt).localeCompare(String(left.updatedAt)) || left.id.localeCompare(right.id)
      ));
      return { items, total: items.length, diagnostics };
    },

    async writePartTask(projectId, partTask) {
      assertProjectId(projectId);
      if (partTask?.projectId !== projectId) {
        throw new CreativeProjectStoreError("PART_TASK_PROJECT_MISMATCH", "part task belongs to another project");
      }
      if (typeof partTask?.id !== "string" || !UUID_PATTERN.test(partTask.id)) {
        throw new CreativeProjectStoreError("INVALID_PART_TASK_ID", "part task id must be a valid UUID");
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      const tasksDirectory = path.join(directory, "part-tasks");
      await mkdir(tasksDirectory, { recursive: true });
      await assertSafeDirectory(tasksDirectory);
      // 任务状态会反复变化，因此用原子覆盖写而不是不可变发布；
      // 不可变的是设计修订和部件计划，任务只是它们的执行记录。
      await atomicWriteJson(path.join(tasksDirectory, `${partTask.id}.json`), partTask);
      return partTask;
    },

    async readPartTask(projectId, taskId) {
      if (typeof taskId !== "string" || !UUID_PATTERN.test(taskId)) {
        throw new CreativeProjectStoreError("INVALID_PART_TASK_ID", "part task id must be a valid UUID");
      }
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const tasksDirectory = path.join(directory, "part-tasks");
        await assertSafeDirectory(tasksDirectory);
        return await readJson(path.join(tasksDirectory, `${taskId}.json`));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PART_TASK_NOT_FOUND", "part task does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PART_TASK_CORRUPT", "part task is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listPartTasks(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const tasksDirectory = path.join(directory, "part-tasks");
        await assertSafeDirectory(tasksDirectory);
        entries = await readdir(tasksDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], total: 0, diagnostics: [] };
        throw error;
      }
      const items = [];
      const diagnostics = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const taskId = entry.name.slice(0, -5);
        if (!UUID_PATTERN.test(taskId)) continue;
        try {
          items.push(await this.readPartTask(projectId, taskId));
        } catch (error) {
          diagnostics.push({ taskId, code: error?.code ?? "PART_TASK_READ_FAILED" });
        }
      }
      items.sort((left, right) => (
        left.partPlanRevision - right.partPlanRevision || left.partId.localeCompare(right.partId)
      ));
      return { items, total: items.length, diagnostics };
    },

    async writePartPlan(projectId, partPlan) {
      assertProjectId(projectId);
      revisionFileName(partPlan?.revision);
      if (partPlan?.projectId !== projectId) {
        throw new CreativeProjectStoreError("PART_PLAN_PROJECT_MISMATCH", "part plan belongs to another project");
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      const plansDirectory = path.join(directory, "part-plans");
      await mkdir(plansDirectory, { recursive: true });
      await assertSafeDirectory(plansDirectory);
      const targetPath = path.join(plansDirectory, revisionFileName(partPlan.revision));
      try {
        await immutableWriteJson(targetPath, partPlan);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("PART_PLAN_REVISION_EXISTS", "part plan revision already exists", { cause: error });
        }
        throw error;
      }
      return partPlan;
    },

    async readPartPlan(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const plansDirectory = path.join(directory, "part-plans");
        await assertSafeDirectory(plansDirectory);
        return await readJson(path.join(plansDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PART_PLAN_NOT_FOUND", "part plan revision does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PART_PLAN_CORRUPT", "part plan is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listPartPlanRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const plansDirectory = path.join(directory, "part-plans");
        await assertSafeDirectory(plansDirectory);
        entries = await readdir(plansDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    /**
     * BOM 修订。与部件计划、调色板同构，但多一道落盘前校验——
     * BOM 是这条链上唯一一个用户会照着花钱的产物，一份不合契约的 BOM
     * （比如置信 D 却带着克数）一旦落盘，就会变成一个有免责声明的数字。
     */
    async writeAssemblyVersion(projectId, assembly) {
      assertProjectId(projectId);
      revisionFileName(assembly?.revision);
      if (assembly?.projectId !== projectId) {
        throw new CreativeProjectStoreError("ASSEMBLY_PROJECT_MISMATCH", "assembly version belongs to another project");
      }
      // 和 BOM 同一条：校验在写盘之前。一份装不起来的说明落了盘，
      // 就会跟着项目包一起交到照着做的人手里，而那时已经钩完了。
      const validation = validateAssemblyVersion(assembly);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "ASSEMBLY_VERSION_INVALID",
          `assembly version failed validation: ${validation.errors.map((error) => error.path).join(", ")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      const assemblyDirectory = path.join(directory, "assembly");
      await mkdir(assemblyDirectory, { recursive: true });
      await assertSafeDirectory(assemblyDirectory);
      try {
        await immutableWriteJson(
          path.join(assemblyDirectory, revisionFileName(assembly.revision)),
          validation.value
        );
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("ASSEMBLY_VERSION_EXISTS", "assembly version already exists", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readAssemblyVersion(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const assemblyDirectory = path.join(directory, "assembly");
        await assertSafeDirectory(assemblyDirectory);
        return await readJson(path.join(assemblyDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("ASSEMBLY_NOT_FOUND", "assembly version does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("ASSEMBLY_CORRUPT", "assembly version is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listAssemblyVersions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const assemblyDirectory = path.join(directory, "assembly");
        await assertSafeDirectory(assemblyDirectory);
        entries = await readdir(assemblyDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writePartShapeRevision(projectId, shapes) {
      assertProjectId(projectId);
      revisionFileName(shapes?.revision);
      if (shapes?.projectId !== projectId) {
        throw new CreativeProjectStoreError(
          "PART_SHAPE_PROJECT_MISMATCH",
          "part shape revision belongs to another project"
        );
      }
      // 只校验轮廓自身：与目标尺寸的比对要拿到部件计划，那是服务层的事。
      // 但**自身不合法的绝不落盘**——生成器对水密性的保证正建立在这上面。
      const validation = validatePartShapeRevision(shapes);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "PART_SHAPE_INVALID",
          `part shape revision failed validation: ${validation.errors.map((error) => error.path).join(", ")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      const shapeDirectory = path.join(directory, "part-shapes");
      await mkdir(shapeDirectory, { recursive: true });
      await assertSafeDirectory(shapeDirectory);
      try {
        await immutableWriteJson(
          path.join(shapeDirectory, revisionFileName(shapes.revision)),
          validation.value
        );
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("PART_SHAPE_EXISTS", "part shape revision already exists", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readPartShapeRevision(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const shapeDirectory = path.join(directory, "part-shapes");
        await assertSafeDirectory(shapeDirectory);
        return await readJson(path.join(shapeDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PART_SHAPE_NOT_FOUND", "part shape revision does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PART_SHAPE_CORRUPT", "part shape revision is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listPartShapeRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const shapeDirectory = path.join(directory, "part-shapes");
        await assertSafeDirectory(shapeDirectory);
        entries = await readdir(shapeDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writeTrialWeighing(projectId, weighing) {
      assertProjectId(projectId);
      revisionFileName(weighing?.revision);
      if (weighing?.projectId !== projectId) {
        throw new CreativeProjectStoreError(
          "TRIAL_WEIGHING_PROJECT_MISMATCH",
          "trial weighing belongs to another project"
        );
      }
      // 校验在写盘之前，理由和 BOM 一样，但这里还多一层：一条记错的称重
      // 长得和记对的一模一样，落盘之后再没有任何东西能发现它。
      const validation = validateTrialWeighing(weighing);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "TRIAL_WEIGHING_INVALID",
          `trial weighing failed validation: ${validation.errors.map((error) => error.path).join(", ")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      const weighingDirectory = path.join(directory, "trial-weighings");
      await mkdir(weighingDirectory, { recursive: true });
      await assertSafeDirectory(weighingDirectory);
      try {
        await immutableWriteJson(
          path.join(weighingDirectory, revisionFileName(weighing.revision)),
          validation.value
        );
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("TRIAL_WEIGHING_EXISTS", "trial weighing already exists", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readTrialWeighing(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const weighingDirectory = path.join(directory, "trial-weighings");
        await assertSafeDirectory(weighingDirectory);
        return await readJson(path.join(weighingDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("TRIAL_WEIGHING_NOT_FOUND", "trial weighing does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("TRIAL_WEIGHING_CORRUPT", "trial weighing is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listTrialWeighings(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const weighingDirectory = path.join(directory, "trial-weighings");
        await assertSafeDirectory(weighingDirectory);
        entries = await readdir(weighingDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writeBomRevision(projectId, bom) {
      assertProjectId(projectId);
      revisionFileName(bom?.revision);
      if (bom?.projectId !== projectId) {
        throw new CreativeProjectStoreError("BOM_PROJECT_MISMATCH", "bom revision belongs to another project");
      }
      const validation = validateBomRevision(bom);
      if (!validation.ok) {
        throw new CreativeProjectStoreError(
          "BOM_REVISION_INVALID",
          `bom revision failed validation: ${validation.errors.map((error) => error.path).join(", ")}`
        );
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      const bomDirectory = path.join(directory, "bom");
      await mkdir(bomDirectory, { recursive: true });
      await assertSafeDirectory(bomDirectory);
      try {
        await immutableWriteJson(path.join(bomDirectory, revisionFileName(bom.revision)), validation.value);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("BOM_REVISION_EXISTS", "bom revision already exists", { cause: error });
        }
        throw error;
      }
      return validation.value;
    },

    async readBomRevision(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const bomDirectory = path.join(directory, "bom");
        await assertSafeDirectory(bomDirectory);
        return await readJson(path.join(bomDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("BOM_NOT_FOUND", "bom revision does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("BOM_CORRUPT", "bom revision is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listBomRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const bomDirectory = path.join(directory, "bom");
        await assertSafeDirectory(bomDirectory);
        entries = await readdir(bomDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    // 调色板与部件计划同构：每个修订一个不可变文件，当前状态是修订号最大的那个。
    // 映射是用户一次一次点出来的，历史必须留着——他要能看出自己改过什么。
    async writeProjectPalette(projectId, palette) {
      assertProjectId(projectId);
      revisionFileName(palette?.revision);
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      const paletteDirectory = path.join(directory, "palette");
      await mkdir(paletteDirectory, { recursive: true });
      await assertSafeDirectory(paletteDirectory);
      try {
        await immutableWriteJson(path.join(paletteDirectory, revisionFileName(palette.revision)), palette);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("PALETTE_REVISION_EXISTS", "palette revision already exists", { cause: error });
        }
        throw error;
      }
      return palette;
    },

    async readProjectPalette(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const paletteDirectory = path.join(directory, "palette");
        await assertSafeDirectory(paletteDirectory);
        return await readJson(path.join(paletteDirectory, revisionFileName(revision)));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("PALETTE_NOT_FOUND", "palette revision does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("PALETTE_CORRUPT", "palette is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listProjectPaletteRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const paletteDirectory = path.join(directory, "palette");
        await assertSafeDirectory(paletteDirectory);
        entries = await readdir(paletteDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
    },

    async writeDesignRevision(projectId, designSpec) {
      assertProjectId(projectId);
      revisionFileName(designSpec?.revision);
      if (designSpec?.projectId !== projectId) {
        throw new CreativeProjectStoreError("DESIGN_PROJECT_MISMATCH", "design revision belongs to another project");
      }
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      await assertSafeDirectory(path.join(directory, "design-revisions"));
      const targetPath = revisionPath(projectId, designSpec?.revision);
      try {
        await immutableWriteJson(targetPath, designSpec);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CreativeProjectStoreError("DESIGN_REVISION_EXISTS", "design revision already exists", { cause: error });
        }
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      }
      return structuredClone(designSpec);
    },

    async readDesignRevision(projectId, revision) {
      revisionFileName(revision);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        await assertSafeDirectory(path.join(directory, "design-revisions"));
        return await readJson(revisionPath(projectId, revision));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("DESIGN_REVISION_NOT_FOUND", "design revision does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("DESIGN_REVISION_CORRUPT", "design revision is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async listDesignRevisions(projectId) {
      let entries;
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        const revisionsDirectory = path.join(directory, "design-revisions");
        await assertSafeDirectory(revisionsDirectory);
        entries = await readdir(revisionsDirectory, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      }
      const revisions = entries
        .filter((entry) => entry.isFile() && /^\d{6}\.json$/.test(entry.name))
        .map((entry) => Number(entry.name.slice(0, 6)))
        .sort((left, right) => left - right);
      return Promise.all(revisions.map((revision) => this.readDesignRevision(projectId, revision)));
    },

    async createConversation(projectId, { createdAt }) {
      const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      });
      await assertSafeDirectory(path.join(directory, "conversations"));
      const conversation = {
        schemaVersion: "2.0.0",
        id: randomUUID(),
        projectId,
        messages: [],
        createdAt,
        updatedAt: createdAt
      };
      try {
        await immutableWriteJson(conversationPath(projectId, conversation.id), conversation);
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CREATIVE_PROJECT_NOT_FOUND", "creative project does not exist", { cause: error });
        }
        throw error;
      }
      return structuredClone(conversation);
    },

    async readConversation(projectId, conversationId) {
      assertConversationId(conversationId);
      try {
        const directory = await assertSafeProjectDirectory(projectId);
        await assertSafeDirectory(path.join(directory, "conversations"));
        return await readJson(conversationPath(projectId, conversationId));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new CreativeProjectStoreError("CONVERSATION_NOT_FOUND", "conversation does not exist", { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new CreativeProjectStoreError("CONVERSATION_CORRUPT", "conversation is not valid JSON", { cause: error });
        }
        throw error;
      }
    },

    async appendMessage(projectId, conversationId, message) {
      assertConversationId(conversationId);
      const targetPath = conversationPath(projectId, conversationId);
      return withWriteLock(targetPath, async () => {
        const directory = await assertSafeProjectDirectory(projectId).catch((error) => {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CONVERSATION_NOT_FOUND", "conversation does not exist", { cause: error });
          }
          throw error;
        });
        await assertSafeDirectory(path.join(directory, "conversations"));
        let conversation;
        try {
          conversation = await readJson(targetPath);
        } catch (error) {
          if (error?.code === "ENOENT") {
            throw new CreativeProjectStoreError("CONVERSATION_NOT_FOUND", "conversation does not exist", { cause: error });
          }
          if (error instanceof SyntaxError) {
            throw new CreativeProjectStoreError("CONVERSATION_CORRUPT", "conversation is not valid JSON", { cause: error });
          }
          throw error;
        }
        const messages = [...conversation.messages, structuredClone(message)].sort((left, right) => (
          String(left.createdAt).localeCompare(String(right.createdAt)) || String(left.id).localeCompare(String(right.id))
        ));
        const updated = {
          ...conversation,
          messages,
          updatedAt: String(message.createdAt).localeCompare(String(conversation.updatedAt)) > 0
            ? message.createdAt
            : conversation.updatedAt
        };
        await atomicWriteJson(targetPath, updated);
        return structuredClone(updated);
      });
    }
  };
}
