// 置信等级判定与缺失项报告（D-07）：把三个引擎的逐条结论汇成一份 BomRevision。
//
// 这一层的价值全在「怎么把坏消息说清楚」。一份 D 级 BOM 只说「规格不完整」，
// 用户不知道该去补什么；说清楚补哪一项、卡住了几条，他才有下一步可做。
//
// 另一件事是把「说明」和「缺失」分开。设计契约不记辅料长度是一句说明，
// 不该把一份本来算得出的 BOM 拖成 D；缺一个耗线系数才是真的走不下去。

import { CONFIDENCE_LEVELS, statusForConfidence } from "./bom.mjs";

/** 整体置信取最弱的那一档：一项没校准，整体就没校准。 */
export function projectConfidence(items = []) {
  if (!items.length) return "D";
  return items.reduce((weakest, item) => {
    const rank = CONFIDENCE_LEVELS.indexOf(item?.confidence);
    const current = CONFIDENCE_LEVELS.indexOf(weakest);
    return rank !== -1 && rank < current ? item.confidence : weakest;
  }, "A");
}

/**
 * 把逐条的缺失原因汇成项目级清单。
 *
 * 同一条原因在多个条目里出现时只报一次，但要说清楚它卡住了几条、卡住了哪几类——
 * 「缺短针系数」重复五遍不会让人更明白，「缺短针系数，卡住 5 条线材」才会。
 * 按原因排序，让同一份输入永远产出同样的清单。
 */
export function collectMissing(items = []) {
  const byReason = new Map();
  for (const item of items) {
    for (const reason of item?.missing ?? []) {
      if (!byReason.has(reason)) byReason.set(reason, { reason, affectedItems: 0, kinds: new Set() });
      const entry = byReason.get(reason);
      entry.affectedItems += 1;
      entry.kinds.add(item.kind);
    }
  }
  return [...byReason.values()]
    .map((entry) => ({ ...entry, kinds: [...entry.kinds].sort() }))
    // 按码点排序而不是按语言习惯：localeCompare 依赖 ICU，跨 Node 构建不保证一致，
    // 而「相同输入产出逐字节相同的 BOM」要求排序本身是确定的。
    .sort((left, right) => (left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0));
}

/**
 * 组装一份 BomRevision。
 *
 * 引擎不该产出自相矛盾的条目，但组装阶段仍然要挡一道：
 * 一条既报缺失又带着数值的条目，一旦流进可交付的 BOM，
 * 就会变成一个「有免责声明的数字」——而用户只会看见那个数字。
 */
export function assembleBom({
  id,
  projectId,
  revision,
  bomFormulaVersion,
  lockedInputs,
  yarnItems = [],
  stuffingItem = null,
  notionItems = [],
  notes = [],
  createdAt
}) {
  // 顺序固定：线材、填充棉、辅料。相同输入要产出逐字段相同的结果。
  const items = [...yarnItems, ...(stuffingItem ? [stuffingItem] : []), ...notionItems];
  if (items.length === 0) {
    throw new Error("这份 BOM 没有任何条目，无法组装——没有条目说明上游还没算出东西来。");
  }

  for (const item of items) {
    const missingCount = item.missing?.length ?? 0;
    const hasValue = ["baseMetres", "totalMetres", "estimatedGrams", "purchaseUnits", "volumeCm3"]
      .some((field) => item[field] !== null && item[field] !== undefined);
    if (missingCount > 0 && hasValue) {
      throw new Error(`条目「${item.kind}」既给出了数值又声称缺少依据，自相矛盾。`);
    }
    if (missingCount > 0 && item.confidence !== "D") {
      throw new Error(`条目「${item.kind}」在报缺失，置信等级必须是 D。`);
    }
  }

  const confidence = projectConfidence(items);
  return {
    bom: {
      schemaVersion: "2.0.0",
      id,
      projectId,
      revision,
      bomFormulaVersion,
      lockedInputs,
      items,
      confidence,
      // status 由 confidence 推出来，两者不可能各说各的。
      status: statusForConfidence(confidence),
      createdAt
    },
    // 下面两项是从 items 推导出来给人看的，不进落盘契约——
    // 存一份就会有两份真相，和 invalidation、readyForPattern 同一条纪律。
    // 缺失是拦路的，说明不是，所以分开两个字段。
    missingSummary: collectMissing(items),
    notes: [...notes]
  };
}
