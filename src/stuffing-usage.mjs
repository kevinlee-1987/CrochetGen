// 填充棉与离散辅料（D-06）。
//
// 填充棉这半边和线材同一条纪律：体积只来自通过封闭性检查的网格，
// 密度系数没来源就不给克数。多出来的一条是 PRD 13.3 的硬规定——
// P0 的填充估算始终不高于中置信，哪怕系数是实测样片。填充手感因人而异，
// 同一个人不同天填出来都不一样，这不是靠多测几个样本能收敛掉的。
//
// 辅料这半边几乎不涉及计算：从已确认设计里数个数。真正值得说的是它的边界——
// 设计契约只记 quantity 不记长度，所以按长度买的辅料算不出来。
// 这一点必须直说，不能靠正则去猜规格文本：把「12mm 黑色」里的 mm 当成长度，
// 会把一副安全眼算成 12 毫米铁丝。

import { isUsableSource, resolveCoefficient } from "./bom.mjs";
import { preflightStlBuffer } from "./stl-preflight.mjs";

const CUBIC_MM_PER_CUBIC_CM = 1000;

/**
 * 从一份 ASCII STL 算封闭体积（立方厘米）。
 *
 * 先跑一遍既有门禁：不闭合的网格没有体积可言，这时报错而不是返回一个数——
 * 一个从破网格算出来的体积看起来完全正常，却会让填充棉少买一半。
 *
 * `targetLongestMm` 给出时按目标尺寸重新缩放：图解会把模型缩放到目标尺寸，
 * 填充量当然也得跟着缩放，而体积按边长的三次方变化。
 */
export function meshVolumeCm3(stl, { targetLongestMm = null } = {}) {
  let inspected;
  try {
    inspected = preflightStlBuffer(stl);
  } catch (error) {
    throw new Error(`网格没有通过封闭性检查，算不出体积：${error.message}`);
  }

  let volumeMm3 = 0;
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const [a, b, c] of inspected.triangles) {
    volumeMm3 += (
      a[0] * (b[1] * c[2] - b[2] * c[1])
      - a[1] * (b[0] * c[2] - b[2] * c[0])
      + a[2] * (b[0] * c[1] - b[1] * c[0])
    ) / 6;
    for (const vertex of [a, b, c]) {
      for (let axis = 0; axis < 3; axis += 1) {
        bounds.min[axis] = Math.min(bounds.min[axis], vertex[axis]);
        bounds.max[axis] = Math.max(bounds.max[axis], vertex[axis]);
      }
    }
  }
  // 缠绕方向由 C-03 保证朝外，这里取绝对值只是防御。
  volumeMm3 = Math.abs(volumeMm3);

  if (targetLongestMm !== null) {
    const longest = Math.max(...bounds.max.map((value, axis) => value - bounds.min[axis]));
    if (!(longest > 0)) throw new Error("网格的包围盒长度为零，算不出缩放比例。");
    const scale = targetLongestMm / longest;
    volumeMm3 *= scale ** 3;
  }
  return volumeMm3 / CUBIC_MM_PER_CUBIC_CM;
}

function blockedStuffing(partIds, missing) {
  return {
    kind: "stuffing",
    materialProfileId: null,
    partIds: [...partIds].sort(),
    volumeCm3: null,
    estimatedGrams: null,
    purchaseUnits: null,
    confidence: "D",
    missing
  };
}

/**
 * 计算整个项目的填充棉用量。
 *
 * 一个部件算不出体积，整条填充就算不出——给一个少算了一件的克数，
 * 用户会照着买，然后发现不够。宁可整条空着并指名是哪个部件。
 */
export function computeStuffingItem({ parts = [], table, stuffingLevel }) {
  if (parts.length === 0) return null;
  const partIds = parts.map((part) => part.partId);

  const missing = [];
  const density = resolveCoefficient(table, "stuffingDensityGramsPerCm3");
  if (!density.usable) missing.push(density.missing);

  // 与线材的 referenceConditions 同一套办法：系数是在某个填充程度下测的，
  // 换到别的程度需要一条换算规则，而那条规则还不存在。
  const reference = table?.stuffingReference;
  if (!reference || !isUsableSource(reference.source)) {
    missing.push("系数表没有写明填充密度测于什么填充程度，无法判断能否用于本次。");
  } else if (reference.stuffingLevel !== stuffingLevel) {
    missing.push(
      `填充密度系数测于「${reference.stuffingLevel}」填充程度，本次是「${stuffingLevel}」，`
      + "换算规则尚未确定，无法据此计算。"
    );
  }

  let volumeCm3 = 0;
  for (const part of parts) {
    try {
      volumeCm3 += meshVolumeCm3(part.stl, { targetLongestMm: part.targetLongestMm ?? null })
        * (part.quantity ?? 1);
    } catch (error) {
      missing.push(`部件「${part.partId}」${error.message}`);
    }
  }

  if (missing.length > 0) return blockedStuffing(partIds, missing);

  return {
    kind: "stuffing",
    materialProfileId: null,
    partIds: [...partIds].sort(),
    volumeCm3,
    estimatedGrams: volumeCm3 * density.value,
    // 填充棉按包装买，但包装规格属于材料档案；本阶段不替它假设一个袋重。
    purchaseUnits: null,
    // PRD 13.3：P0 的填充估算始终不高于中置信，直至该材料与填充程度有足够实物样本。
    // 所以这里写死 C，不跟随系数来源升到 B——填充手感的个体差异不是多测样本能收敛的。
    confidence: "C",
    missing: []
  };
}

const LENGTH_UNIT_NOTE = "设计规格只记录数量，不记录长度。按长度购买的辅料（铁丝、丝带等）"
  + "需要人工确认单位与用量——系统不去解读规格文本，猜错会把一副安全眼算成一段铁丝。";

/**
 * 从已确认设计汇总离散辅料。不经过任何系数，所以占位系数表下照样算得出。
 *
 * `withNotes` 为真时连同项目级说明一起返回：设计契约的这处缺口不该被静默吞掉，
 * 但也不值得给每一条辅料都挂一句一模一样的话。
 */
export function computeNotionItems({ accessories = [], withNotes = false } = {}) {
  const items = accessories.map((accessory) => {
    if (!Number.isInteger(accessory?.quantity) || accessory.quantity < 1) {
      throw new Error(`辅料「${accessory?.id ?? "未知"}」的数量必须是正整数。`);
    }
    return {
      kind: "notion",
      accessoryId: accessory.id,
      name: accessory.name,
      quantity: accessory.quantity,
      // 规格原样带过去，一个字都不解读。
      specification: accessory.specification ?? "",
      // 数出来的个数是确定的，但它没有经过任何实物核对，所以停在中档。
      confidence: "C",
      missing: []
    };
  });
  return withNotes ? { items, notes: [LENGTH_UNIT_NOTE] } : items;
}
