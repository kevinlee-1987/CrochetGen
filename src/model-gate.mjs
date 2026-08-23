// 可钩织性门禁（C-07）：把既有 preflight 的检查结果翻译成 V2-FR-07 的五档分类。
//
// AI 部件走的门禁和手工上传完全相同——同一个 preflight、同一套规则。
// 这里不新增任何几何判断，只做两件事：把英文诊断翻译成用户能据以行动的中文原因，
// 以及补上一条 preflight 看不到的检查——模型比例和部件计划对不对得上。
//
// 本阶段只分类不修复。自动修复会在没有实物验证依据的情况下改变外形（ADR-004）。

import { preflightStlBuffer } from "./stl-preflight.mjs";

export const PREFLIGHT_VERSION = "1.1.0";

// 比例偏差阈值：各轴除以最长边之后，与计划的差超过这个值就算「严重不符」。
// 这是研究基线，不是经过实物验证的阈值——它的作用是拦住明显拿错的模型，
// 不是替用户判断造型好不好看。
export const MAX_ASPECT_DEVIATION = 0.25;

// preflight 抛出的英文诊断 → 五档分类 + 一句用户能据以行动的中文。
// 顺序即优先级：先命中的先算数。
const FAILURE_RULES = [
  {
    match: /connected component/,
    outcome: "resplit",
    reason: (message) => {
      const count = /found (\d+) connected component/.exec(message)?.[1];
      return `这个对象里有 ${count ?? "多"} 个互不相连的连通体，需要在部件计划里拆成多个部件，或在建模软件里合并成一个整体。`;
    }
  },
  {
    match: /through-hole|Euler characteristic/,
    outcome: "unsupported",
    reason: () => "这个部件带有贯通孔洞，当前的连续螺旋短针引擎表达不了这种拓扑。"
  },
  {
    match: /open edge|watertight/,
    outcome: "repair-and-recheck",
    reason: (message) => {
      const count = /found (\d+) open edge/.exec(message)?.[1];
      return `网格没有闭合，有 ${count ?? "若干"} 条开放边。请在建模软件里补成封闭实体后重新上传。`;
    }
  },
  {
    match: /non-manifold/,
    outcome: "repair-and-recheck",
    reason: () => "网格存在非流形边：同一条边被两个以上的面共用。请在建模软件里修复后重新上传。"
  },
  {
    match: /inconsistent face winding|orientation/,
    outcome: "repair-and-recheck",
    reason: () => "面的朝向不一致，部分法向朝内。请在建模软件里统一法向后重新上传。"
  },
  {
    match: /self-intersection/,
    outcome: "repair-and-recheck",
    reason: () => "网格自相交。请在建模软件里分开相交的部分后重新上传。"
  },
  {
    match: /degenerate triangle/,
    outcome: "repair-and-recheck",
    reason: () => "网格里有面积为零或极度狭长的三角形。请在建模软件里清理后重新上传。"
  },
  {
    match: /triangle limit|file limit/,
    outcome: "unsupported",
    reason: () => "模型超过当前支持的面数或文件大小上限，请先减面后重新上传。"
  }
];

const FALLBACK_REASON = "这个部件没有通过可钩织性检查，当前引擎无法处理它的几何。";

/** 只翻译，不透传：preflight 的英文诊断里带着数量和内部术语，只留在服务端日志。 */
export function classifyPreflightFailure(message) {
  const text = String(message ?? "");
  for (const rule of FAILURE_RULES) {
    if (rule.match.test(text)) return { outcome: rule.outcome, reason: rule.reason(text) };
  }
  return { outcome: "unsupported", reason: FALLBACK_REASON };
}

function aspectRatios(dimensions) {
  const axes = ["x", "y", "z"].map((axis) => dimensions?.[axis]);
  if (axes.some((value) => typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
    return null;
  }
  const longest = Math.max(...axes);
  return axes.map((value) => value / longest);
}

/**
 * 判定一个标准化部件。
 *
 * `planPart` 是部件计划里对应的部件；映射不出来时传 null——
 * 那是语义问题，不该在这里冒充成几何问题。
 */
export function gatePart({ stl, part, planPart = null }) {
  const done = (outcome, reasons) => ({ outcome, reasons, preflightVersion: PREFLIGHT_VERSION });

  try {
    preflightStlBuffer(stl);
  } catch (error) {
    // 结构不行的时候，比例对不对已经不重要了，所以拓扑问题优先返回。
    const { outcome, reason } = classifyPreflightFailure(error?.message);
    return done(outcome, [reason]);
  }

  // preflight 不知道这个部件本该长什么样，比例检查只能在这一层做。
  const planned = aspectRatios(planPart?.targetDimensionsMm);
  const actual = aspectRatios(part?.boundingBoxMm);
  if (planned && actual) {
    const deviation = Math.max(...planned.map((value, index) => Math.abs(value - actual[index])));
    if (deviation > MAX_ASPECT_DEVIATION) {
      const format = (ratios) => ratios.map((value) => value.toFixed(2)).join(" : ");
      return done("regenerate", [
        `模型比例与部件计划相差过大：计划是 ${format(planned)}，模型是 ${format(actual)}。`
        + "尺寸会在生成图解时按目标尺寸重新缩放，但比例不会，请确认拿的是同一个部件的模型。"
      ]);
    }
  }

  return done("generatable", []);
}
