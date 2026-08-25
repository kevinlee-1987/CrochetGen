// 完整项目包（D-11）：一份可独立使用、可追溯的交付物。
//
// 这个文件存在的唯一理由是**只有一份真相**。计划 §9 把「PDF/JSON/页面三处各算一遍
// 导致不一致」列为头号风险，对策是「只有一个引擎，三处都消费同一份 BomRevision」。
// 所以这里不算任何用量、不判任何置信等级——那些在 D-05 至 D-07 已经算过并落了盘，
// 这里只是把落盘的东西摆成一份可读的文档模型。凡是这里出现的数字，
// 都必须能在某一份修订里逐字找到。
//
// 另一半职责是**把缺口说清楚**。计划的退出门槛第 14 条：未规划装配时可以导出草稿，
// 但缺失内容要被醒目标记。一份看起来完整、实际上没有装配说明的项目包，
// 比一份明说「装配说明还没写」的草稿危险得多——前者会被当成可以直接开工的东西。

export const PACKAGE_SCHEMA_VERSION = "1.0.0";

export const DISCLAIMER = "本项目包由 CrochetGen 研究工具生成，尚未经过实物试钩验证。"
  + "所有尺寸、用量与装配说明都需要在动手前自行复核。";

// 缺口的严重程度。draft 是「这份包还不能直接照着做」，note 是「可以做，但有一处要留意」。
export const COMPLETENESS_LEVELS = ["blocking", "advisory"];

function missing(area, level, reason) {
  return { area, level, reason };
}

/**
 * 把落盘的各份修订摆成一份项目包文档模型。
 *
 * 每个入参都是**已经落盘**的东西，或者是 null（还没有）。这里不去取数据、
 * 不去算数、也不判断能不能算——那些都在各自的服务里做过了。
 * `generatedAt` 由调用方传入：同一组修订必须产出逐字节相同的包。
 */
export function buildProjectPackage({
  project,
  designSpec,
  partPlan,
  palette = null,
  patterns = [],
  stalePatternPartIds = [],
  assembly = null,
  assemblyStale = false,
  bom = null,
  bomStale = false,
  bomCoefficientsNotice = null,
  bomMissingSummary = [],
  bomNotes = [],
  // 实物试钩摘要（E-10，V2-FR-11）。传进来的是**已采信**的称重加它们各自的比较结果。
  trialWeighings = [],
  calibrationSuggestion = null,
  generatedAt
}) {
  if (!project?.id) throw new TypeError("项目包必须知道它属于哪个项目。");
  if (!designSpec) throw new TypeError("项目包必须带上已确认的设计规格。");
  if (!partPlan) throw new TypeError("项目包必须带上已确认的部件计划。");
  if (typeof generatedAt !== "string") throw new TypeError("generatedAt 必须由调用方传入。");

  const gaps = [];

  // 图解是这份包的主体。一个部件没有图解，这份包就不是「可独立使用」的。
  const plannedPartIds = (partPlan.parts ?? [])
    .filter((part) => part.construction !== "accessory")
    .map((part) => part.id);
  const patternByPart = new Map(patterns.map((entry) => [entry.partId, entry]));
  const staleParts = new Set(stalePatternPartIds);
  const partsWithoutPattern = plannedPartIds
    .filter((partId) => !patternByPart.has(partId) && !staleParts.has(partId))
    .sort();
  if (partsWithoutPattern.length) {
    gaps.push(missing(
      "patterns",
      "blocking",
      `这些部件还没有图解：${partsWithoutPattern.join("、")}。照着这份包做不出完整成品。`
    ));
  }
  // 过期和没有是两回事：过期的那份还在，只是它照着的模型已经变了。
  // 说成「还没有图解」会让用户去重跑一个其实已经跑过的任务。
  if (staleParts.size) {
    gaps.push(missing(
      "patterns",
      "blocking",
      `这些部件的图解已经过期，没有放进这份包：${[...staleParts].sort().join("、")}。`
    ));
  }

  if (!assembly) {
    gaps.push(missing(
      "assembly",
      // 只有一个部件时没有装配可言，这不是缺口。
      plannedPartIds.length > 1 ? "blocking" : "advisory",
      plannedPartIds.length > 1
        ? "还没有装配说明：各部件怎么拼在一起需要自行决定。"
        : "这个项目只有一个部件，不需要装配说明。"
    ));
  } else if (assemblyStale) {
    gaps.push(missing(
      "assembly",
      "blocking",
      "装配说明已经过期：它锁定的图解已被重新生成，其中的圈号可能指向不存在的位置。"
    ));
  }

  if (!bom) {
    gaps.push(missing("bom", "blocking", "还没有计算 BOM：这份包里没有任何用量与购买数量。"));
  } else if (bomStale) {
    gaps.push(missing("bom", "blocking", "BOM 已经过期：它锁定的输入已经改变，用量需要重算。"));
  } else if (bom.confidence === "D") {
    // D 级不是「算错了」，是「依据不全所以没给数值」。包能导出，但必须一眼看得见。
    gaps.push(missing(
      "bom",
      "blocking",
      "BOM 的置信等级是 D（规格不完整）：缺少依据的条目没有给出克数与购买数量，"
      + "详见 bom.missingSummary。"
    ));
  }

  const unmappedColors = (palette?.entries ?? [])
    .filter((entry) => entry.materialProfileId === null)
    .map((entry) => entry.designPaletteId)
    .sort();
  if (unmappedColors.length) {
    gaps.push(missing(
      "palette",
      "blocking",
      `这些设计色还没有绑定到具体线材：${unmappedColors.join("、")}。`
    ));
  }

  // 系数表变过之后，这份包里的数是「按旧系数算的」。它不拦路——旧数字仍然自洽——
  // 但拿到包的人有权知道现在重算一次可能得到不同的结果。
  if (bom && bomCoefficientsNotice) {
    gaps.push(missing("bom", "advisory", bomCoefficientsNotice));
  }

  // 有称重、但称的是别的版本时要说出来。把对照另一版估算的误差放进这份包，
  // 等于让两份不同的估算在同一份文档里并排——那正是「只有一份真相」要防的事。
  const otherVersionCount = bom
    ? trialWeighings.filter((entry) => entry.weighing?.lockedInputs?.bomRevision !== bom.revision).length
    : trialWeighings.length;
  if (otherVersionCount > 0) {
    gaps.push(missing(
      "trial",
      "advisory",
      `有 ${otherVersionCount} 次已采信的称重对照的是别的版本的估算，没有放进这份包的误差里。`
    ));
  }

  for (const note of bomNotes) {
    gaps.push(missing("bom", "advisory", note));
  }

  // 顺序固定：同一组修订必须产出逐字节相同的包。
  gaps.sort((left, right) => {
    if (left.area !== right.area) return left.area < right.area ? -1 : 1;
    if (left.level !== right.level) return left.level === "blocking" ? -1 : 1;
    return left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0;
  });

  const partsById = new Map((partPlan.parts ?? []).map((part) => [part.id, part]));

  return {
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    generatedAt,
    disclaimer: DISCLAIMER,
    project: {
      id: project.id,
      name: project.name,
      status: project.status
    },
    design: {
      revision: designSpec.revision,
      name: designSpec.name,
      promptSummary: designSpec.promptSummary,
      targetDimensionsMm: designSpec.targetDimensionsMm,
      style: designSpec.style ?? [],
      pose: designSpec.pose ?? null,
      difficulty: designSpec.difficulty ?? null,
      palette: designSpec.palette ?? [],
      accessories: designSpec.accessories ?? []
    },
    partPlan: {
      revision: partPlan.revision,
      conceptAssetId: partPlan.conceptAssetId ?? null,
      parts: (partPlan.parts ?? []).map((part) => ({
        id: part.id,
        name: part.name,
        quantity: part.quantity,
        construction: part.construction,
        paletteId: part.paletteId ?? null,
        parentPartId: part.parentPartId ?? null,
        targetDimensionsMm: part.targetDimensionsMm ?? null
      }))
    },
    // 调色板是「设计色 → 手里那团线」的对照表，照着买线的人要看的就是它。
    palette: palette
      ? {
        revision: palette.revision,
        entries: (palette.entries ?? []).map((entry) => ({
          designPaletteId: entry.designPaletteId,
          designHex: entry.designHex,
          materialProfileId: entry.materialProfileId,
          colorCode: entry.colorCode
        }))
      }
      : null,
    patterns: [...patterns]
      .sort((left, right) => (left.partId < right.partId ? -1 : 1))
      .map((entry) => ({
        partId: entry.partId,
        name: partsById.get(entry.partId)?.name ?? entry.partId,
        quantity: partsById.get(entry.partId)?.quantity ?? 1,
        jobId: entry.jobId,
        patternSha256: entry.patternSha256,
        roundCount: entry.pattern?.rounds?.length ?? 0,
        // gauge、钩针、目标尺寸是照着这份图解钩出正确大小的前提，缺了它图解就不完整。
        parameters: entry.parameters ?? {},
        pattern: entry.pattern
      })),
    assembly: assembly
      ? {
        revision: assembly.revision,
        basePartId: assembly.basePartId,
        steps: assembly.steps,
        finishingNotes: assembly.finishingNotes,
        stale: assemblyStale
      }
      : null,
    // BOM 原样带过来，一个数都不重算——这正是「只有一个引擎」那条对策的落点。
    bom: bom
      ? {
        revision: bom.revision,
        bomFormulaVersion: bom.bomFormulaVersion,
        confidence: bom.confidence,
        status: bom.status,
        items: bom.items,
        lockedInputs: bom.lockedInputs,
        missingSummary: bomMissingSummary,
        stale: bomStale
      }
      : null,
    // 实物试钩摘要（V2-FR-11）。**只放对照这一版 BOM 的那些**——
    // 别的版本的误差属于另一次估算，混进来会让两份估算在同一份文档里并排。
    trial: buildTrialSummary({ bom, trialWeighings, calibrationSuggestion }),
    completeness: {
      // 有任何一条 blocking 就不是一份可以直接开工的包。
      complete: !gaps.some((gap) => gap.level === "blocking"),
      missing: gaps
    }
  };
}

/**
 * 把已采信的称重摆成一份摘要。
 *
 * 三条纪律：
 * 1. **只收对照这一版 BOM 的**。别的版本的误差属于另一次估算。
 * 2. 一个数都不重算：误差百分比直接来自服务层给的 comparison。
 * 3. 校准建议原样带上，包括「推不出四个针法系数」那一条——
 *    拿到包的人有权知道这份数据支撑得起什么、支撑不起什么。
 */
function buildTrialSummary({ bom, trialWeighings, calibrationSuggestion }) {
  const usable = bom
    ? trialWeighings.filter((entry) => entry.weighing?.lockedInputs?.bomRevision === bom.revision)
    : [];

  const comparable = usable.filter((entry) => (
    entry.comparison?.comparable === true
    && Number.isFinite(entry.comparison?.total?.errorPercent)
  ));
  const meanAbsoluteErrorPercent = comparable.length
    ? Math.round((comparable.reduce(
      (sum, entry) => sum + Math.abs(entry.comparison.total.errorPercent),
      0
    ) / comparable.length) * 100) / 100
    : null;

  // 空的建议不算「有试钩数据」：一份 0 样本的建议摆进包里，
  // 打开的人会以为有东西可看。和别处一样，没有就不放这份文件。
  const suggestionHasSamples = (calibrationSuggestion?.basedOn?.sampleCount ?? 0) > 0;
  if (usable.length === 0 && !suggestionHasSamples) return null;

  return {
    bomRevision: bom?.revision ?? null,
    acceptedCount: usable.length,
    comparableCount: comparable.length,
    meanAbsoluteErrorPercent,
    weighings: usable
      .map((entry) => ({
        id: entry.weighing.id,
        revision: entry.weighing.revision,
        testerName: entry.weighing.testerName,
        weighedAt: entry.weighing.weighedAt,
        outcome: entry.weighing.outcome,
        scale: entry.weighing.scale,
        // 三列原样带过来，一个数都不重算。
        colors: entry.comparison?.colors ?? [],
        stuffing: entry.comparison?.stuffing ?? null,
        total: entry.comparison?.total ?? null,
        comparable: Boolean(entry.comparison?.comparable)
      }))
      .sort((left, right) => left.revision - right.revision),
    // 建议原样带上，包括「推不出什么」。
    suggestion: calibrationSuggestion
      ? {
        basedOn: calibrationSuggestion.basedOn,
        groups: calibrationSuggestion.groups,
        cannotSeparate: calibrationSuggestion.cannotSeparate,
        appliesTo: calibrationSuggestion.appliesTo,
        adoptedAt: calibrationSuggestion.adoptedAt
      }
      : null
  };
}

const jsonEntry = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * 把项目包摆成 ZIP 里的一组条目。
 *
 * 顶层 `project-package.json` 是完整模型，也就是 `/package.json` 返回的那一份；
 * 其余文件是从它里面拆出来的，方便不打开整份 JSON 也能拿到某一部分。
 * 拆出来的每一份都必须是模型里的**同一段数据**，不能另行整理——
 * 一旦这里重排一次，ZIP 和 JSON 就有了两份真相。
 */
export function packageEntries(pkg) {
  const entries = [
    { name: "project-package.json", data: jsonEntry(pkg) },
    { name: "README.txt", data: renderReadme(pkg) }
  ];

  for (const entry of pkg.patterns) {
    entries.push({
      name: `patterns/${entry.partId}.json`,
      data: jsonEntry(entry.pattern)
    });
  }
  if (pkg.assembly) {
    entries.push({ name: "assembly.json", data: jsonEntry(pkg.assembly) });
  }
  if (pkg.bom) {
    entries.push({ name: "bom.json", data: jsonEntry(pkg.bom) });
  }
  if (pkg.trial) {
    entries.push({ name: "trial-feedback.json", data: jsonEntry(pkg.trial) });
  }
  return entries;
}

/**
 * 一份纯文本说明，解压后第一眼看到的就是它。
 *
 * 缺口写在最前面。把「这份包还缺什么」放到文件末尾，等于赌读的人会读完。
 */
export function renderReadme(pkg) {
  const lines = [
    `CrochetGen 项目包：${pkg.design.name}`,
    `项目 ID：${pkg.project.id}`,
    `设计修订：${pkg.design.revision}　部件计划修订：${pkg.partPlan.revision}`,
    `生成时间：${pkg.generatedAt}`,
    ""
  ];

  if (pkg.completeness.complete) {
    lines.push("【状态】内容完整。", "");
  } else {
    lines.push("【注意】这份项目包并不完整，照着它做不出完整成品：", "");
    for (const gap of pkg.completeness.missing.filter((entry) => entry.level === "blocking")) {
      lines.push(`  - [${gap.area}] ${gap.reason}`);
    }
    lines.push("");
  }

  const advisories = pkg.completeness.missing.filter((entry) => entry.level === "advisory");
  if (advisories.length) {
    lines.push("【需要留意】");
    for (const gap of advisories) lines.push(`  - [${gap.area}] ${gap.reason}`);
    lines.push("");
  }

  lines.push("【内容】");
  lines.push("  project-package.json  完整项目包，下面每一份都是从它里面拆出来的");
  for (const entry of pkg.patterns) {
    lines.push(`  patterns/${entry.partId}.json　${entry.name}（${entry.quantity} 件，${entry.roundCount} 圈）`);
  }
  if (pkg.assembly) lines.push(`  assembly.json　装配说明第 ${pkg.assembly.revision} 版`);
  if (pkg.bom) {
    lines.push(`  bom.json　线材包 BOM 第 ${pkg.bom.revision} 版（置信等级 ${pkg.bom.confidence}）`);
  }
  if (pkg.trial) {
    lines.push(
      `  trial-feedback.json　实物试钩摘要（${pkg.trial.acceptedCount} 次已采信`
      + `${pkg.trial.meanAbsoluteErrorPercent === null
        ? "，尚无可比误差"
        : `，平均绝对误差 ${pkg.trial.meanAbsoluteErrorPercent}%`}）`
    );
  }
  lines.push("", pkg.disclaimer, "");
  return lines.join("\n");
}
