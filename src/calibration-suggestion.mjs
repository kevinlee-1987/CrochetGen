// 项目级校准建议（E-05）：从已采信的称重里能推出什么，以及**推不出什么**。
//
// 这个文件里最重要的一句话是一条算术事实：
//
//   一次整件称重给出的是一个方程（总克数 = Σ 各针法针数 × 各自系数），
//   而未知数有四个（mr、sc、inc、dec）。**一个方程解不出四个未知数。**
//
// 无论采集多少件成品，只要每次称的都是「整件用了多少克」，这个方程组就永远
// 欠定。要分离出四个系数，需要的是每种针法单独做的标准样片——那正是
// PRD 24.1 第 4 条里领域顾问要定的事（「建议先用统一材料制作标准样片并称重」）。
//
// 所以这里**不产出 mr/sc/inc/dec 中的任何一个**，而是明说推不出来，并给出
// 整件称重真正能支撑的两个数：
//
// - `blendedGramsPerStitch`：一针平均多少克。它是四个系数的加权混合，
//   不能替代其中任何一个，但可以回答「下次做类似的件大概要几克线」。
// - `correctionFactor`：实际 ÷ 估算。只有在估算不为空时才有；
//   当前所有 BOM 都是 D 级，所以这一项目前一律为空。
//
// 还有一条纪律贯穿全文件（ADR-005、ADR-006）：**建议不是系数**。
// 这里产出的数不被任何引擎读取。要让它生效，人得把它抄进
// configs/bom-coefficients-v1.json 并写上 source。这一步刻意保留手工——
// 一个自动生效的系数会在某天悄悄改变所有历史项目的解读方式。

import { MIN_MEASURED_SAMPLE_COUNT } from "./bom.mjs";

export const SUGGESTION_SCHEMA_VERSION = "1.0.0";

// 这四个系数无法从整件称重里分离出来。列在这里是为了让「推不出」也是一份产出，
// 而不是一个沉默的缺口。
export const UNSEPARABLE_COEFFICIENT_KEYS = Object.freeze(["mr", "sc", "inc", "dec"]);

export const UNSEPARABLE_REASON = "整件称重只给出一个方程（总克数 = Σ 针数 × 系数），"
  + "而这四个系数是四个未知数，一个方程解不出四个未知数。"
  + "要分离它们，需要每种针法单独制作标准样片并称重（PRD 24.1 第 4 条）。";

const round = (value, digits = 6) => {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

function groupKey(sample) {
  // 口径进分组键：含缝合线和不含缝合线的样本混在一起，算出来的数
  // 不属于其中任何一种口径（ADR-006 第 1 条）。
  return `${sample.materialProfileId}::${sample.includesSeaming ? "with-seaming" : "without-seaming"}`;
}

/**
 * 从一组已采信的称重样本推出项目级建议。
 *
 * 每个 sample：
 * `{ weighingId, materialProfileId, includesSeaming, consumedGrams, totalStitches, estimatedGrams }`
 * `estimatedGrams` 为空表示当时的 BOM 没给出估算（当前所有项目都是这种情况）。
 *
 * 样本按「材料档案 + 口径」分组。组内样本数不足就不产出建议，只报还差几个——
 * 一个样本是一次观测，不是一个系数（ADR-005）。
 */
export function buildCalibrationSuggestion({
  id,
  projectId,
  revision,
  samples = [],
  gauge = null,
  createdAt,
  minSampleCount = MIN_MEASURED_SAMPLE_COUNT
}) {
  if (!id || !projectId) throw new TypeError("校准建议必须知道它属于哪个项目。");
  if (!Number.isInteger(revision) || revision < 1) throw new TypeError("修订号必须是不小于 1 的整数。");
  if (typeof createdAt !== "string") throw new TypeError("createdAt 必须由调用方传入。");

  const grouped = new Map();
  for (const sample of samples) {
    const key = groupKey(sample);
    if (!grouped.has(key)) {
      grouped.set(key, {
        materialProfileId: sample.materialProfileId,
        includesSeaming: Boolean(sample.includesSeaming),
        samples: []
      });
    }
    grouped.get(key).samples.push(sample);
  }

  const groups = [...grouped.values()]
    // 顺序固定：同一组样本必须产出逐字段相同的建议。
    .sort((left, right) => {
      if (left.materialProfileId !== right.materialProfileId) {
        return left.materialProfileId < right.materialProfileId ? -1 : 1;
      }
      return left.includesSeaming === right.includesSeaming ? 0 : (left.includesSeaming ? -1 : 1);
    })
    .map((group) => {
      const missing = [];
      const usable = group.samples.filter((sample) => sample.totalStitches > 0 && sample.consumedGrams > 0);
      const withoutStitches = group.samples.length - usable.length;
      if (withoutStitches > 0) {
        missing.push(`${withoutStitches} 个样本没有可用的针数或消耗量，没有参与计算。`);
      }

      if (usable.length < minSampleCount) {
        missing.push(
          `样本不足：这一组有 ${usable.length} 个可用样本，还差 ${minSampleCount - usable.length} 个。`
          + "一个样本是一次观测，不是一个系数。"
        );
        return {
          materialProfileId: group.materialProfileId,
          includesSeaming: group.includesSeaming,
          sampleCount: usable.length,
          weighings: usable.map((sample) => sample.weighingId).sort(),
          blendedGramsPerStitch: null,
          correctionFactor: null,
            missing
        };
      }

      // 按总量算，不按逐样本平均：每件的针数不同，先算比值再平均会给小件过高的权重。
      const totalGrams = usable.reduce((sum, sample) => sum + sample.consumedGrams, 0);
      const totalStitches = usable.reduce((sum, sample) => sum + sample.totalStitches, 0);

      const withEstimate = usable.filter((sample) => Number.isFinite(sample.estimatedGrams)
        && sample.estimatedGrams > 0);
      let correctionFactor = null;
      if (withEstimate.length < minSampleCount) {
        missing.push(
          withEstimate.length === 0
            ? "这一组没有一个样本有估算值（BOM 是 D 级），算不出修正系数。"
            : `有估算值的样本只有 ${withEstimate.length} 个，不足以给出修正系数。`
        );
      } else {
        const estimatedTotal = withEstimate.reduce((sum, sample) => sum + sample.estimatedGrams, 0);
        const actualTotal = withEstimate.reduce((sum, sample) => sum + sample.consumedGrams, 0);
        const errors = withEstimate.map((sample) => (
          Math.abs((sample.consumedGrams - sample.estimatedGrams) / sample.estimatedGrams) * 100
        ));
        correctionFactor = {
          value: round(actualTotal / estimatedTotal),
          sampleCount: withEstimate.length,
          meanAbsoluteErrorPercent: round(
            errors.reduce((sum, value) => sum + value, 0) / errors.length,
            2
          )
        };
      }

      return {
        materialProfileId: group.materialProfileId,
        includesSeaming: group.includesSeaming,
        sampleCount: usable.length,
        weighings: usable.map((sample) => sample.weighingId).sort(),
        blendedGramsPerStitch: {
          value: round(totalGrams / totalStitches),
          unit: "gram-per-stitch",
          sampleCount: usable.length,
          totalGrams: round(totalGrams, 3),
          totalStitches
        },
        correctionFactor,
        missing
      };
    });

  return {
    schemaVersion: SUGGESTION_SCHEMA_VERSION,
    id,
    projectId,
    revision,
    basedOn: {
      weighings: samples.map((sample) => sample.weighingId).sort(),
      sampleCount: samples.length
    },
    groups,
    // 「推不出什么」也是一份产出。不写出来，读的人会以为是忘了做。
    cannotSeparate: {
      keys: [...UNSEPARABLE_COEFFICIENT_KEYS],
      reason: UNSEPARABLE_REASON
    },
    // 一个系数离开它的测量条件就没有意义，和 D-05 的 referenceConditions 同一条规矩。
    appliesTo: { gauge },
    // 采纳是人的动作：把建议抄进系数表并写上 source。这里只记录他什么时候做了这个决定。
    adoptedAt: null,
    createdAt
  };
}

/**
 * 一份建议里有没有任何可以拿去用的数。
 *
 * 「有几组」不等于「有结论」：所有组都因样本不足而空着时，
 * 这份建议的价值只是告诉用户还差几个样本。
 */
export function hasUsableSuggestion(suggestion) {
  return (suggestion?.groups ?? []).some((group) => group.blendedGramsPerStitch !== null);
}
