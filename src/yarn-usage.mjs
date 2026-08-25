// 线材用量引擎（D-05）：把针法计数、系数表和颜色映射乘起来。
//
// 在占位系数表下，这一层一个数字都给不出来——那正是它做对了的样子。
// 所以代码里绝大部分是「算不出来时该说什么」，真正的算术只有中间那十几行。
//
// 关于 PRD 13.2 里的「gauge 修正」与「钩针与材料档案修正」：
// 这两项没法在不知道系数是在什么条件下测出来的情况下实现——修正规则本身
// （线性？按针密度？）是领域决策。所以这里不静默按 1 处理，而是要求系数表
// 写明 referenceConditions；本次条件与之不同时如实说算不了。
// 悄悄按 1 处理会得到一个看起来正常、实际差着一截的克数。

import { assessAvailability } from "./bom-coefficients.mjs";
import { isUsableSource, resolveCoefficient } from "./bom.mjs";

const YARN_STITCH_KEYS = ["mr", "sc", "inc", "dec"];

function blockedItem({ paletteId, colorCode, materialProfileId, partIds, missing }) {
  return {
    kind: "yarn",
    paletteId,
    materialProfileId,
    colorCode,
    partIds: [...partIds].sort(),
    baseMetres: null,
    seamAllowanceMetres: null,
    wasteMetres: null,
    totalMetres: null,
    estimatedGrams: null,
    purchaseUnits: null,
    confidence: "D",
    missing
  };
}

/**
 * 检查系数的测量条件与本次是否一致。
 * 不一致时返回缺失说明而不是一个修正系数——那个系数现在还不存在。
 */
function checkConditions(table, projectGauge) {
  const reference = table?.referenceConditions;
  if (!reference || !isUsableSource(reference.source)) {
    return "系数表没有写明这些系数是在什么 gauge 与钩针下测得的，无法判断能否用于本次。";
  }
  const mismatched = [
    ["stitchesPer10cm", "每 10 cm 针数"],
    ["roundsPer10cm", "每 10 cm 圈数"],
    ["hookSizeMm", "钩针尺寸"]
  ].filter(([key]) => reference[key] !== projectGauge?.[key]);

  if (mismatched.length === 0) return null;
  const detail = mismatched.map(([key, label]) => `${label} ${reference[key]} → ${projectGauge?.[key]}`).join("，");
  return `耗线系数是在另一组条件下测得的（${detail}），换算规则尚未确定，无法据此计算。`;
}

/**
 * 计算线材条目。
 *
 * `contributions` 是每个部件对某个设计色的用量贡献：
 * { partId, paletteId, usage }，usage 来自 summariseStitches（已按数量倍乘）。
 *
 * 汇总键是材料档案 id：同一份档案跨部件合并，不同档案即使色号看着一样也分开——
 * 不同批次的线放在一起钩会看出色差，合并会让用户少买一团（PRD 13.2）。
 */
export function computeYarnItems({
  contributions = [],
  table,
  palette,
  profilesById = new Map(),
  projectGauge
}) {
  if (contributions.length === 0) return [];

  // 先判一次「系数齐不齐」——这一层与材料无关，整类线材共用。
  const availability = assessAvailability(table, "yarn");
  const conditionProblem = availability.usable ? checkConditions(table, projectGauge) : null;
  const entriesById = new Map((palette?.entries ?? []).map((entry) => [entry.designPaletteId, entry]));

  // 先按「归到哪一项」分组。未映射的颜色各自成组，用设计色 id 当键——
  // 它们本来就还不知道要用哪团线，不能和别人合并。
  const groups = new Map();
  for (const contribution of contributions) {
    const entry = entriesById.get(contribution.paletteId) ?? null;
    const profileId = entry?.materialProfileId ?? null;
    const key = profileId ?? `unmapped:${contribution.paletteId}`;
    if (!groups.has(key)) {
      groups.set(key, {
        paletteId: contribution.paletteId,
        materialProfileId: profileId,
        colorCode: entry?.colorCode ?? null,
        partIds: new Set(),
        counts: Object.fromEntries(YARN_STITCH_KEYS.map((stitch) => [stitch, 0])),
        // 缝合与藏线余量是每个部件都要留的，不能整组只算一份。
        partCount: 0
      });
    }
    const group = groups.get(key);
    group.partIds.add(contribution.partId);
    group.partCount += 1;
    for (const stitch of YARN_STITCH_KEYS) {
      group.counts[stitch] += contribution.usage?.counts?.[stitch] ?? 0;
    }
  }

  return [...groups.values()].map((group) => {
    const missing = [];
    if (group.materialProfileId === null) {
      missing.push(`设计色「${group.paletteId}」还没有映射到线材，无法确定用哪团线。`);
    }
    if (!availability.usable) missing.push(...availability.missing);
    if (conditionProblem) missing.push(conditionProblem);

    const profile = group.materialProfileId ? profilesById.get(group.materialProfileId) ?? null : null;
    if (group.materialProfileId !== null && !profile) {
      missing.push("映射到的材料档案已经不存在。");
    }

    if (missing.length > 0) {
      return blockedItem({ ...group, missing });
    }

    // 到这里三样依据都齐了：系数有来源、测量条件对得上、颜色已映射。
    const baseMetres = YARN_STITCH_KEYS.reduce(
      (total, stitch) => total + group.counts[stitch] * resolveCoefficient(table, stitch).value,
      0
    );
    const seamAllowanceMetres = resolveCoefficient(table, "seamAllowanceMetres").value * group.partCount;
    const wasteMetres = baseMetres * resolveCoefficient(table, "wasteRate").value;
    const totalMetres = baseMetres + seamAllowanceMetres + wasteMetres;

    // 克数与团数另外依赖包装规格。米数已经算得出，但没有每团克数米数就换不成重量——
    // 这时如实只给米数，并说明缺的是包装规格。
    const { skeinGrams, skeinMetres } = profile.materialSpec ?? {};
    if (!(skeinGrams > 0) || !(skeinMetres > 0)) {
      return blockedItem({
        ...group,
        missing: ["材料档案缺少每团克数或每团米数，无法换算重量与购买团数。"]
      });
    }
    const estimatedGrams = totalMetres / (skeinMetres / skeinGrams);

    return {
      kind: "yarn",
      paletteId: group.paletteId,
      materialProfileId: group.materialProfileId,
      colorCode: group.colorCode,
      partIds: [...group.partIds].sort(),
      // 中间值一律不取整：取整误差会一路累积到最后的团数上。
      baseMetres,
      seamAllowanceMetres,
      wasteMetres,
      totalMetres,
      estimatedGrams,
      // 只有购买包装向上取整——买线只能整团买。
      purchaseUnits: Math.ceil(estimatedGrams / skeinGrams),
      // **置信按组判**：材料是逐组不同的。整类线材共用一个置信等级，
      // 等于让一团线的实测样片替另一团线背书（PRD 13.5 的 B 要求同材料）。
      confidence: assessAvailability(table, "yarn", {
        materialProfileIds: [group.materialProfileId]
      }).confidence,
      missing: []
    };
  });
}
