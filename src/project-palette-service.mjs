// 项目调色板（D-04）：把设计里的颜色和手里那团线对应起来。
//
// 这一层唯一不能让步的一条：**绑定必须是用户按下的**。
// 设计稿上的「主体橙」和手里那团线的橙不是同一个橙——前者是屏幕上的一个色值，
// 后者是一团有批次、有色号、有实物的线。只有拿着线的人能确认它们是同一件事。
//
// 系统能做的到此为止：按名称给候选提示，并且哪怕只有一个候选也绝不替他按下。
// 猜错一次颜色，用户会照着 BOM 买错一整团线。

import { validateProjectPalette } from "./project-palette.mjs";

export class ProjectPaletteServiceError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "ProjectPaletteServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

// 导出工具常给重名对象加数字后缀，它不携带语义。与 model-semantics 同一套规矩。
const COPY_SUFFIX = /[._-]\d+$/;

function tokenize(text) {
  return String(text ?? "")
    .replace(COPY_SUFFIX, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function normalizeLabel(text) {
  return String(text ?? "").replace(COPY_SUFFIX, "").trim().toLowerCase();
}

/**
 * 给一个设计色找候选线材。
 *
 * 只按名称整词匹配。**不按颜色匹配**——材料档案记的是色号（「橙 402」这样的文本），
 * 不是色值，拿设计稿的 hex 去和一段文本比对是无中生有。
 * 子串不算命中，理由和 C-04 的部件映射一样：命中一个偏旁式的巧合，
 * 比认不出来更糟，因为它看起来像是系统真的认出来了。
 */
export function suggestMaterialCandidates(entry, profiles = []) {
  const keys = [normalizeLabel(entry?.designPaletteId), normalizeLabel(entry?.designLabel)]
    .filter(Boolean);
  if (!keys.length) return [];

  return profiles.filter((profile) => {
    const tokens = new Set([
      ...tokenize(profile?.name),
      ...tokenize(profile?.materialSpec?.colorCode),
      ...tokenize(profile?.yarnName)
    ]);
    return keys.some((key) => tokens.has(key));
  });
}

export function createProjectPaletteService({
  store,
  listMaterialProfiles,
  readMaterialProfile,
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");

  const requireWritableProject = async (projectId) => {
    const project = await store.readProject(projectId);
    if (project.status === "archived") {
      throw new ProjectPaletteServiceError("INVALID_STATE_TRANSITION", "归档项目不能再修改调色板。", {
        statusCode: 409
      });
    }
    return project;
  };

  const latestRevision = async (projectId) => {
    const revisions = await store.listProjectPaletteRevisions(projectId);
    return revisions.length ? revisions[revisions.length - 1] : null;
  };

  const readLatest = async (projectId) => {
    const revision = await latestRevision(projectId);
    if (revision === null) {
      throw new ProjectPaletteServiceError("PALETTE_NOT_FOUND", "还没有项目调色板。", { statusCode: 404 });
    }
    return store.readProjectPalette(projectId, revision);
  };

  const persist = async (projectId, palette) => {
    const validation = validateProjectPalette(palette);
    if (!validation.ok) {
      throw new ProjectPaletteServiceError("PALETTE_INVALID", "项目调色板包含无效字段。", {
        fieldErrors: validation.errors.map((error) => ({
          path: error.path,
          message: error.message,
          code: error.code
        }))
      });
    }
    await store.writeProjectPalette(projectId, validation.value);
    return validation.value;
  };

  const buildEntry = (designEntry, previous = null, profile = null) => {
    const mapped = profile !== null;
    return {
      designPaletteId: designEntry.id,
      designHex: designEntry.hex,
      materialProfileId: mapped ? profile.id : null,
      // 色号从材料档案带过来，用户不用再抄一遍——抄写是引入错误的地方。
      colorCode: mapped ? (profile.materialSpec?.colorCode ?? null) : null,
      mappedBy: "user",
      mappedAt: mapped ? (previous?.mappedAt ?? now()) : null
    };
  };

  return {
    /**
     * 从已确认设计推导调色板。
     * 已有的人工映射会被保留——重新推导不该让用户把活儿再干一遍；
     * 但设计里已经删掉的颜色会随之消失，它的映射也一并作废。
     */
    async derivePalette(projectId) {
      const project = await requireWritableProject(projectId);
      if (project.confirmedDesignRevision === null) {
        throw new ProjectPaletteServiceError("DESIGN_NOT_CONFIRMED", "请先确认一版设计规格，再规划颜色。", {
          statusCode: 409
        });
      }
      const design = await store.readDesignRevision(projectId, project.confirmedDesignRevision);
      const designPalette = design.palette ?? [];
      if (!designPalette.length) {
        throw new ProjectPaletteServiceError("DESIGN_HAS_NO_PALETTE", "已确认设计里没有任何颜色。", {
          statusCode: 409
        });
      }

      const current = await latestRevision(projectId);
      const previous = current === null ? null : await store.readProjectPalette(projectId, current);
      const previousById = new Map((previous?.entries ?? []).map((entry) => [entry.designPaletteId, entry]));

      const entries = [];
      for (const designEntry of designPalette) {
        const before = previousById.get(designEntry.id) ?? null;
        // 保留旧映射之前先确认那份材料档案还在：档案被删掉了，映射就不再成立。
        const profile = before?.materialProfileId
          ? await readMaterialProfile(before.materialProfileId)
          : null;
        entries.push(buildEntry(designEntry, before, profile));
      }

      return persist(projectId, {
        revision: (current ?? 0) + 1,
        entries,
        unmapped: entries.filter((entry) => entry.materialProfileId === null)
          .map((entry) => entry.designPaletteId)
      });
    },

    async getPalette(projectId) {
      await store.readProject(projectId);
      return readLatest(projectId);
    },

    async getRevision(projectId, revision) {
      await store.readProject(projectId);
      return store.readProjectPalette(projectId, revision);
    },

    /** 人工把一个设计色绑到一份材料档案，或撤回绑定。绑定只能从这里发生。 */
    async mapColor(projectId, { designPaletteId, materialProfileId }) {
      await requireWritableProject(projectId);
      const palette = await readLatest(projectId);

      const target = palette.entries.find((entry) => entry.designPaletteId === designPaletteId);
      if (!target) {
        throw new ProjectPaletteServiceError("PALETTE_COLOR_NOT_FOUND", "设计里没有这个颜色。", {
          fieldErrors: [{ path: "designPaletteId", message: "设计里没有这个颜色。" }]
        });
      }

      let profile = null;
      if (materialProfileId !== null && materialProfileId !== undefined) {
        profile = await readMaterialProfile(materialProfileId);
        if (!profile) {
          throw new ProjectPaletteServiceError("MATERIAL_PROFILE_NOT_FOUND", "找不到这份材料档案。", {
            statusCode: 404
          });
        }
      }

      const entries = palette.entries.map((entry) => (
        entry.designPaletteId === designPaletteId
          ? buildEntry({ id: entry.designPaletteId, hex: entry.designHex }, null, profile)
          : { ...entry }
      ));
      return persist(projectId, {
        revision: palette.revision + 1,
        entries,
        unmapped: entries.filter((entry) => entry.materialProfileId === null)
          .map((entry) => entry.designPaletteId)
      });
    },

    /**
     * 给每个未映射的设计色列出候选。这只是提示：即使只有一个候选，
     * 也不会被自动绑定——那一步必须由拿着线的人按下。
     */
    async listCandidates(projectId) {
      await store.readProject(projectId);
      const palette = await readLatest(projectId);
      const design = await store.readDesignRevision(
        projectId,
        (await store.readProject(projectId)).confirmedDesignRevision
      );
      const labelById = new Map((design.palette ?? []).map((entry) => [entry.id, entry.label]));
      // 这一次列档案同样会跳过判不出归属、读不出来的那几条。
      // 跳过了几条必须跟着候选一起交出去：否则候选线材少一条，
      // 正在挑线的人看到的和「本来就没有那一条」一模一样。
      // 说不说得出口由 web 层按模式定（五处列表同一个口径，它自己就是第五处），这里只负责不把它弄丢。
      const listedProfiles = await listMaterialProfiles();
      const profiles = listedProfiles.items ?? [];

      const items = palette.entries.map((entry) => {
        const candidates = suggestMaterialCandidates(
          { designPaletteId: entry.designPaletteId, designLabel: labelById.get(entry.designPaletteId) },
          profiles
        );
        return {
          designPaletteId: entry.designPaletteId,
          designHex: entry.designHex,
          mapped: entry.materialProfileId !== null,
          candidates: candidates.map((profile) => ({
            id: profile.id,
            name: profile.name,
            colorCode: profile.materialSpec?.colorCode ?? null,
            packagingComplete: Boolean(profile.packagingComplete)
          })),
          // 没有候选时要说清楚为什么，否则用户会以为系统还没算完。
          reason: candidates.length
            ? null
            : "没有名称对得上的材料档案。颜色只能由你确认——系统不按色值猜，材料档案记的是色号不是色值。"
        };
      });
      return { items, total: items.length, diagnostics: listedProfiles.diagnostics ?? [] };
    }
  };
}
