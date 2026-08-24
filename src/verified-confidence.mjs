// 置信等级 A 的判定（E-07）：「这一版的估算和实物对上了」。
//
// A 与 B 的差别不是程度，是**在说两件不同的事**：
//
// - B 说的是「算它的那几个系数是拿同样的线量出来的」——一句关于**系数**的话。
// - A 说的是「**这一版**的估算和实物对上了」——一句关于**这份 BOM 与某次称重之间**
//   的话。它是两个东西之间的关系，不是任何一个东西的属性。
//
// 所以 A **不落盘**。BomRevision 里存的置信等级最高只到 B（契约层的
// CONFIDENCE_NOT_DERIVABLE 就是为此），A 在读的时候从「当前这一版 + 已采信的称重」
// 推出来。存一个 A 进去，图解改掉之后它会留在那里继续说「已验证」，
// 而它验证的是另一版东西。
//
// 阈值同样不写在代码里。「误差多少算对上了」是 PRD 24.1 第 5 条，领域顾问还没给；
// 现在定一个数，那个数半年后会被当成既成事实（ADR-005、ADR-006 同一条路子）。
// 没有带来源的阈值时，就如实说「判不了 A」，而不是挑一个看起来合理的 25%。

import { isUsableSource, statusForConfidence } from "./bom.mjs";

/** 两份锁定输入指的是不是同一版东西。 */
function locksSameVersion(bom, weighing) {
  const locked = weighing?.lockedInputs;
  if (!locked || locked.bomRevision !== bom.revision) return false;

  const bomPatterns = new Map(
    (bom.lockedInputs?.patterns ?? []).map((entry) => [entry.partId, entry.patternSha256])
  );
  const weighed = locked.patterns ?? [];
  if (weighed.length !== bomPatterns.size) return false;
  // 按内容哈希比，和别处一致：同一份几何重跑一次产出相同图解，那还是同一版。
  return weighed.every((entry) => bomPatterns.get(entry.partId) === entry.patternSha256);
}

/**
 * 推出这份 BOM 此刻的有效置信等级。
 *
 * `verifications`：`[{ weighing, comparison }]`，只应传已采信（accepted）的那些。
 * `tolerance`：`{ maxMeanAbsoluteErrorPercent, source }`，来自系数表；没有就判不了 A。
 * `referenceMaterialProfileId`：系数表声明它是拿哪一份材料档案量的；没有就只能给出提醒。
 */
export function deriveVerifiedConfidence({
  bom,
  verifications = [],
  tolerance = null,
  referenceMaterialProfileId = null
}) {
  if (!bom) throw new TypeError("没有 BOM 就无从谈这一版对没对上。");

  const reasons = [];
  const caveats = [];

  // B 只说明系数来自实测样片，没说明那是哪一团线量的。
  // PRD 13.5 的 B 要求「同材料」，而系数表目前不一定记得下这一点——
  // 记不下就说出来，不要让 B 声称它证明不了的事。
  if (bom.confidence === "B") {
    const usedProfiles = [...new Set((bom.items ?? [])
      .filter((item) => item.kind === "yarn" && item.materialProfileId)
      .map((item) => item.materialProfileId))].sort();
    if (!referenceMaterialProfileId) {
      caveats.push("系数表没有记录它是拿哪一份材料档案量的，所以 B 只能说明「来自实测样片」，"
        + "不能说明「拿同一团线量的」。");
    } else if (usedProfiles.length && !usedProfiles.includes(referenceMaterialProfileId)) {
      caveats.push("系数是拿另一份材料档案量的，与本项目实际用的线不是同一团。");
    }
  }

  const fallback = () => ({
    level: bom.confidence,
    status: statusForConfidence(bom.confidence),
    reasons,
    caveats,
    evidence: null
  });

  // A 建立在「有估算可以对照」之上。D 级 BOM 一个克数都没给，
  // 没有任何东西可以和实物对上；C 级用的是通用系数，对上了也只是碰巧。
  if (bom.confidence !== "B") {
    reasons.push(`置信 A 要先有 B 级估算才谈得上「对上了」，当前是 ${bom.confidence} 级。`);
    return fallback();
  }

  if (!tolerance || !isUsableSource(tolerance.source)
    || !(tolerance.maxMeanAbsoluteErrorPercent > 0)) {
    reasons.push("还没有带来源的容许误差，判不了「算不算对上了」。"
      + "这是 PRD 24.1 第 5 条，需要领域顾问确认后作为数据补进系数表。");
    return fallback();
  }

  const sameVersion = verifications.filter((entry) => locksSameVersion(bom, entry.weighing));
  if (sameVersion.length === 0) {
    reasons.push(`第 ${bom.revision} 版还没有已采信的称重记录。`
      + "别的版本的称重不算数——那个「对上了」是对另一版说的。");
    return fallback();
  }

  const comparable = sameVersion.filter((entry) => (
    entry.comparison?.comparable === true
    && Number.isFinite(entry.comparison?.total?.errorPercent)
  ));
  const excluded = sameVersion.length - comparable.length;
  if (excluded > 0) {
    reasons.push(`${excluded} 次称重与这一版的估算口径对不上，没有参与判定。`);
  }
  if (comparable.length === 0) {
    reasons.push("这一版没有一次可比的称重，判不了 A。");
    return fallback();
  }

  const meanAbsoluteErrorPercent = Math.round(
    (comparable.reduce((sum, entry) => sum + Math.abs(entry.comparison.total.errorPercent), 0)
      / comparable.length) * 100
  ) / 100;

  const evidence = {
    weighingIds: comparable.map((entry) => entry.weighing.id).sort(),
    sampleCount: comparable.length,
    meanAbsoluteErrorPercent,
    tolerancePercent: tolerance.maxMeanAbsoluteErrorPercent,
    toleranceSource: tolerance.source
  };

  if (meanAbsoluteErrorPercent > tolerance.maxMeanAbsoluteErrorPercent) {
    reasons.push(
      `这一版的平均绝对误差是 ${meanAbsoluteErrorPercent}%，`
      + `超出容许的 ${tolerance.maxMeanAbsoluteErrorPercent}%，还不能算实物已验证。`
    );
    return { ...fallback(), evidence };
  }

  return {
    level: "A",
    status: statusForConfidence("A"),
    reasons: [],
    caveats,
    // A 必须能指出它凭什么。指不出证据的「已验证」和一句口号没有区别。
    evidence
  };
}
