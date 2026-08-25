// 比例预览的渲染。布局在 src/proportion-preview.mjs 里算好（纯函数、有测试），
// 这里只负责把毫米坐标画成 SVG。
//
// **它不是装配预览。** 项目不推导装配关系，画一张「组装好的玩偶」等于凭空发明几何。
// 页面上那句图注是这块界面的一部分，不是装饰——去掉它，这张图就会被当成
// 「设计预览」，而有人会据此判断造型对不对。

import { buildProportionPreview } from "/proportion-preview-core.js";

const container = document.querySelector("#proportion-preview");
const excludedLine = document.querySelector("#proportion-excluded");

const EXCLUDED_REASONS = {
  accessory: "非钩织辅料，不参与比例",
  "no-dimensions": "**还没有目标尺寸**，画不出来"
};

const escape = (text) => String(text)
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;");

/** 部件颜色跟着调色板走；没配色就用中性色，不随便挑一个。 */
const fillFor = (paletteId, palette) => {
  const entry = (palette ?? []).find((color) => color.id === paletteId);
  return entry?.hex ?? "#c9c4b5";
};

export function renderProportionPreview({ parts = [], targetDimensionsMm = null, palette = [] } = {}) {
  if (!container) return null;
  const layout = buildProportionPreview({ parts, targetDimensionsMm });

  if (layout.boxes.length === 0) {
    // 空着不画一张空图：说清楚为什么是空的。
    container.innerHTML = '<p class="proportion-empty">还没有可以画出比例的钩织部件——'
      + '部件需要填上目标尺寸才画得出来。</p>';
  } else {
    container.innerHTML = svgFor(layout, palette);
  }

  if (excludedLine) {
    // 被排除的部件**要指名说出来**。少画一个而不说，人会以为部件计划里就没有它。
    excludedLine.textContent = layout.excluded.length === 0
      ? ""
      : `这几个没有画进来：${layout.excluded
        .map((entry) => `${entry.name}（${(EXCLUDED_REASONS[entry.reason] ?? entry.reason).replaceAll("**", "")}）`)
        .join("；")}。`;
  }
  return layout;
}

function svgFor(layout, palette) {
  const boxes = layout.boxes;
  const minX = Math.min(...boxes.map((box) => box.x));
  const maxX = Math.max(...boxes.map((box) => box.x + box.widthMm));
  const minY = Math.min(...boxes.map((box) => box.y));
  const maxY = Math.max(...boxes.map((box) => box.y + box.heightMm));

  // 参照框和部件画在同一坐标系里——两者比不比得上，正是这张图第二有用的地方。
  const reference = layout.reference;
  const refX = reference ? -reference.widthMm / 2 : 0;
  const refY = reference ? -reference.heightMm : 0;
  const left = Math.min(minX, reference ? refX : minX);
  const right = Math.max(maxX, reference ? refX + reference.widthMm : maxX);
  const top = Math.min(minY, reference ? refY : minY);
  const bottom = Math.max(maxY, reference ? 0 : maxY);

  const pad = Math.max(12, (right - left) * 0.06);
  const viewBox = [left - pad, top - pad, (right - left) + pad * 2, (bottom - top) + pad * 2];
  const fontSize = Math.max(8, (right - left) / 28);

  const parts = boxes.map((box) => {
    const cx = box.x + box.widthMm / 2;
    const cy = box.y + box.heightMm / 2;
    const label = box.quantity > 1 ? `${box.name} ×${box.quantity}` : box.name;
    return `<g>`
      + `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}"`
      + ` rx="${(box.widthMm / 2).toFixed(1)}" ry="${(box.heightMm / 2).toFixed(1)}"`
      + ` fill="${escape(fillFor(box.paletteId, palette))}" stroke="#20231f" stroke-width="1"`
      + ` opacity="0.85"></ellipse>`
      + `<text x="${cx.toFixed(1)}" y="${(cy + fontSize / 3).toFixed(1)}" text-anchor="middle"`
      + ` font-size="${fontSize.toFixed(1)}" fill="#20231f">${escape(label)}</text>`
      + `</g>`;
  }).join("");

  const referenceBox = reference
    ? `<rect x="${refX.toFixed(1)}" y="${refY.toFixed(1)}"`
      + ` width="${reference.widthMm.toFixed(1)}" height="${reference.heightMm.toFixed(1)}"`
      + ` fill="none" stroke="#5e6057" stroke-width="1" stroke-dasharray="6 4"></rect>`
      + `<text x="${(refX + reference.widthMm).toFixed(1)}" y="${(refY - fontSize / 2).toFixed(1)}"`
      + ` text-anchor="end" font-size="${fontSize.toFixed(1)}" fill="#5e6057">`
      + `整体目标 ${reference.widthMm}×${reference.heightMm} 毫米</text>`
    : "";

  // 图本身也要能被读屏软件读出来：一张纯装饰的 SVG 对用不了眼睛的人等于不存在。
  const summary = boxes
    .map((box) => `${box.name}${box.quantity > 1 ? ` 共 ${box.quantity} 个` : ""}，`
      + `宽 ${Math.round(box.widthMm)} 毫米、高 ${Math.round(box.heightMm)} 毫米`)
    .join("；");
  const referenceText = reference
    ? `整体目标尺寸 ${reference.widthMm} 乘 ${reference.heightMm} 毫米。`
    : "设计规格上还没有整体目标尺寸。";

  return `<svg viewBox="${viewBox.map((value) => value.toFixed(1)).join(" ")}"`
    + ` role="img" aria-label="部件尺寸比例示意：${escape(summary)}。${escape(referenceText)}`
    + `这不是装配预览，也不表示部件的真实形状。">`
    + referenceBox + parts
    + `</svg>`;
}

// 部件草稿一变就重画。走 document 事件而不是被 import——
// creative-workspace.js 的纯函数要能在 Node 测试里直接载入，
// 而这个文件在模块顶层就 querySelector。
document.addEventListener("crochetgen:parts-changed", (event) => {
  renderProportionPreview(event.detail ?? {});
});
