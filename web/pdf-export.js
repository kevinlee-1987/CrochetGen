import { formatDirection } from "./parameters.js";

const encoder = new TextEncoder();

function ascii(value) {
  return encoder.encode(value);
}

function concatenate(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;

  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }

  return result;
}

export function buildImagePdf(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error("PDF export needs at least one page");
  }

  const objectCount = 2 + (pages.length * 3);
  const chunks = [
    ascii("%PDF-1.4\n"),
    new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])
  ];
  const offsets = new Array(objectCount + 1).fill(0);
  let length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);

  function appendObject(id, parts) {
    offsets[id] = length;
    const objectParts = [ascii(`${id} 0 obj\n`), ...parts, ascii("\nendobj\n")];
    chunks.push(...objectParts);
    length += objectParts.reduce((sum, part) => sum + part.byteLength, 0);
  }

  appendObject(1, [ascii("<< /Type /Catalog /Pages 2 0 R >>")]);
  const kids = pages.map((_, index) => `${3 + (index * 3)} 0 R`).join(" ");
  appendObject(2, [ascii(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`)]);

  pages.forEach((page, index) => {
    if (!(page.jpeg instanceof Uint8Array) || !page.width || !page.height) {
      throw new Error(`Invalid PDF page at index ${index}`);
    }

    const pageId = 3 + (index * 3);
    const imageId = pageId + 1;
    const contentId = pageId + 2;
    const content = ascii("q\n595.28 0 0 841.89 0 0 cm\n/Im0 Do\nQ\n");

    appendObject(pageId, [ascii(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] `
      + `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`
    )]);
    appendObject(imageId, [
      ascii(
        `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} `
        + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.byteLength} >>\nstream\n`
      ),
      page.jpeg,
      ascii("\nendstream")
    ]);
    appendObject(contentId, [
      ascii(`<< /Length ${content.byteLength} >>\nstream\n`),
      content,
      ascii("endstream")
    ]);
  });

  const xrefOffset = length;
  const xref = [
    `xref\n0 ${objectCount + 1}\n`,
    "0000000000 65535 f \n",
    ...offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`),
    `trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\n`,
    `startxref\n${xrefOffset}\n%%EOF\n`
  ].join("");
  chunks.push(ascii(xref));

  return concatenate(chunks);
}

const PAGE_WIDTH = 1240;
const PAGE_HEIGHT = 1754;
const PAGE_MARGIN = 86;
const SYMBOL_GLYPHS = {
  mr: "○",
  sc: "×",
  inc: "∨",
  dec: "∧"
};

function symbolText(token) {
  const glyph = SYMBOL_GLYPHS[token.type] ?? "?";
  if (token.type === "mr") return `${glyph} ${token.count} sc`;
  return token.count > 1 ? `${glyph}×${token.count}` : glyph;
}

export function buildPdfDocumentModel({ job, pattern, preview }) {
  if (!job?.id || !pattern?.rounds?.length) {
    throw new Error("当前任务缺少可导出的图纸数据");
  }
  const geometry = preview?.geometry;
  const yarn = [job.parameters?.yarnName, job.parameters?.yarnWeight, job.parameters?.fiber]
    .filter(Boolean)
    .join(" · ");
  const trialProfile = job.trialProfile;
  const stuffingLabels = { light: "偏松", standard: "标准", firm: "偏紧" };
  const yarnDetails = trialProfile
    ? [
        trialProfile.yarnBrand,
        trialProfile.yarnSpecification,
        trialProfile.yarnLot ? `批次 ${trialProfile.yarnLot}` : ""
      ].filter(Boolean).join(" · ")
    : "";
  const hookDetails = trialProfile
    ? [trialProfile.hookBrand, trialProfile.hookSizeMm ? `${trialProfile.hookSizeMm} mm` : ""]
        .filter(Boolean).join(" · ")
    : "";
  return {
    fileName: `crochetgen-${job.id.slice(0, 8)}-v1.pdf`,
    title: "CrochetGen 可执行钩针图纸",
    subtitle: job.fileName,
    metadata: {
      projectId: job.id,
      createdAt: job.createdAt,
      generatorVersion: job.provenance?.generatorVersion ?? "unknown",
      patternSchemaVersion: job.provenance?.patternSchemaVersion ?? pattern.schemaVersion ?? "unknown",
      inputSha256: job.provenance?.inputSha256 ?? "unknown",
      terminology: pattern.terminology ?? "US",
      targetLongestMm: job.parameters?.targetLongestMm,
      stitchesPer10cm: job.parameters?.stitchesPer10cm,
      roundsPer10cm: job.parameters?.roundsPer10cm,
      direction: formatDirection(job.parameters?.mainAxis, job.parameters?.startSide),
      sourceUnit: job.parameters?.sourceUnit ?? "未记录",
      sourceFormat: job.modelSummary?.format === "obj" ? "OBJ" : "STL",
      yarn: yarn || "未填写（当前研究版）",
      hook: job.parameters?.hookSizeMm ? `${job.parameters.hookSizeMm} mm` : "未填写（当前研究版）",
      trialProfile: trialProfile ? `${trialProfile.name} · v${trialProfile.profileRevision}` : "未使用预设",
      testerName: trialProfile?.testerName ?? "未填写（当前研究版）",
      yarnDetails: yarnDetails || "未填写（当前研究版）",
      hookDetails: hookDetails || "未填写（当前研究版）",
      stuffingLevel: stuffingLabels[trialProfile?.stuffingLevel] ?? "未填写（当前研究版）",
      geometryP95Percent: geometry?.symmetric?.p95Percent ?? null,
      geometryMaxPercent: geometry?.symmetric?.maxPercent ?? null,
      warningThresholdPercent: geometry?.axis?.warningThresholdPercent ?? null,
      warningBinCount: geometry?.axis?.warningBins?.length ?? 0,
      status: pattern.status ?? "ready-for-physical-trial"
    },
    glossary: Object.entries(pattern.glossary ?? {}).map(([term, meaning]) => `${term}: ${meaning}`),
    warnings: (pattern.warnings ?? []).map((warning) => `${warning.code}: ${warning.message}`),
    rounds: pattern.rounds.map((round) => ({
      round: round.round,
      instruction: round.instructionZh,
      startCount: round.startCount,
      endCount: round.endCount,
      symbols: round.tokens.map(symbolText).join("  ")
    })),
    finish: pattern.finish,
    disclaimer: "本图纸为算法生成的研究结果，必须先完成单件实物试钩并核对尺寸、形状和针数；几何预览未完整模拟纱线弹性、填充量、gauge 波动和个人手劲。"
  };
}

function createPageCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = PAGE_WIDTH;
  canvas.height = PAGE_HEIGHT;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("当前浏览器无法创建 PDF 画布");
  context.fillStyle = "#f4efe5";
  context.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);
  context.textBaseline = "top";
  return { canvas, context };
}

function setFont(context, size, weight = 400) {
  context.font = `${weight} ${size}px "Microsoft YaHei", "PingFang SC", sans-serif`;
}

function wrapLines(context, value, maximumWidth) {
  const paragraphs = String(value ?? "").split("\n");
  const lines = [];
  for (const paragraph of paragraphs) {
    if (!paragraph) {
      lines.push("");
      continue;
    }
    let line = "";
    for (const character of paragraph) {
      const candidate = line + character;
      if (line && context.measureText(candidate).width > maximumWidth) {
        lines.push(line);
        line = character;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

function drawWrapped(context, value, x, y, maximumWidth, lineHeight, maximumLines = Infinity) {
  const lines = wrapLines(context, value, maximumWidth).slice(0, maximumLines);
  lines.forEach((line, index) => context.fillText(line, x, y + (index * lineHeight)));
  return y + (lines.length * lineHeight);
}

function drawRule(context, y) {
  context.strokeStyle = "#c9c0b1";
  context.lineWidth = 2;
  context.beginPath();
  context.moveTo(PAGE_MARGIN, y);
  context.lineTo(PAGE_WIDTH - PAGE_MARGIN, y);
  context.stroke();
}

function drawFooter(context, pageNumber, pageCount, projectId) {
  drawRule(context, PAGE_HEIGHT - 84);
  context.fillStyle = "#676b64";
  setFont(context, 20);
  context.fillText(`CrochetGen · ${projectId.slice(0, 8)}`, PAGE_MARGIN, PAGE_HEIGHT - 57);
  context.textAlign = "right";
  context.fillText(`${pageNumber} / ${pageCount}`, PAGE_WIDTH - PAGE_MARGIN, PAGE_HEIGHT - 57);
  context.textAlign = "left";
}

function drawLabelValue(context, label, value, x, y, width) {
  context.fillStyle = "#74786f";
  setFont(context, 19, 600);
  context.fillText(label, x, y);
  context.fillStyle = "#252824";
  setFont(context, 25, 600);
  return drawWrapped(context, value ?? "未填写（当前研究版）", x, y + 31, width, 32, 2);
}

function drawCover(model, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#d7654c";
  context.fillRect(0, 0, 24, PAGE_HEIGHT);
  context.fillStyle = "#252824";
  setFont(context, 56, 700);
  context.fillText(model.title, PAGE_MARGIN, 90);
  context.fillStyle = "#74786f";
  setFont(context, 25);
  context.fillText(model.subtitle, PAGE_MARGIN, 169);
  drawRule(context, 225);

  const { metadata } = model;
  let y = 270;
  const columnWidth = 490;
  y = Math.max(
    drawLabelValue(context, "目标最长尺寸", `${metadata.targetLongestMm} mm`, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "针密度 / 行密度", `${metadata.stitchesPer10cm} 针 / ${metadata.roundsPer10cm} 圈（每 10 cm）`, 650, y, columnWidth)
  ) + 34;
  y = Math.max(
    drawLabelValue(context, "生成方向", metadata.direction, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "模型格式 / 原始单位", `${metadata.sourceFormat} · ${metadata.sourceUnit}`, 650, y, columnWidth)
  ) + 34;
  y = Math.max(
    drawLabelValue(context, "材料", metadata.yarn, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "钩针", metadata.hook, 650, y, columnWidth)
  ) + 34;
  y = Math.max(
    drawLabelValue(context, "试钩预设 / 老师", `${metadata.trialProfile} · ${metadata.testerName}`, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "填充松紧", metadata.stuffingLevel, 650, y, columnWidth)
  ) + 34;
  y = Math.max(
    drawLabelValue(context, "线材追溯", metadata.yarnDetails, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "钩针追溯", metadata.hookDetails, 650, y, columnWidth)
  ) + 34;
  const geometry = metadata.geometryP95Percent === null
    ? "暂无几何误差"
    : `P95 ${metadata.geometryP95Percent}% · 最大 ${metadata.geometryMaxPercent}% · 阈值 ${metadata.warningThresholdPercent}% · 警告区间 ${metadata.warningBinCount}`;
  y = drawLabelValue(context, "近似几何误差", geometry, PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2)) + 44;
  y = drawLabelValue(context, "图纸状态", metadata.status, PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2)) + 36;

  context.fillStyle = "#252824";
  setFont(context, 26, 700);
  context.fillText(`术语与针法 · ${metadata.terminology} terminology`, PAGE_MARGIN, y);
  y += 44;
  context.fillStyle = "#42463f";
  setFont(context, 21);
  for (const entry of model.glossary) {
    y = drawWrapped(context, entry, PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), 29) + 8;
  }

  y += 24;
  context.fillStyle = "#252824";
  setFont(context, 26, 700);
  context.fillText("生成记录", PAGE_MARGIN, y);
  y += 43;
  context.fillStyle = "#555a52";
  setFont(context, 20);
  const provenance = [
    `任务 ID：${metadata.projectId}`,
    `输入 SHA-256：${metadata.inputSha256}`,
    `生成器：${metadata.generatorVersion} · Pattern Schema：${metadata.patternSchemaVersion}`,
    `生成时间：${metadata.createdAt}`
  ];
  for (const line of provenance) {
    y = drawWrapped(context, line, PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), 28) + 6;
  }

  if (model.warnings.length > 0) {
    y += 18;
    context.fillStyle = "#a54635";
    setFont(context, 23, 700);
    context.fillText(`规范化记录（${model.warnings.length}）`, PAGE_MARGIN, y);
    y += 39;
    setFont(context, 19);
    for (const warning of model.warnings) {
      y = drawWrapped(context, `• ${warning}`, PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), 27, 2) + 6;
    }
  }

  context.fillStyle = "#5e625b";
  setFont(context, 20);
  drawWrapped(context, model.disclaimer, PAGE_MARGIN, 1514, PAGE_WIDTH - (PAGE_MARGIN * 2), 29, 4);
  drawFooter(context, pageNumber, pageCount, metadata.projectId);
  return canvas;
}

function drawRoundsPage(model, rounds, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#252824";
  setFont(context, 38, 700);
  context.fillText("逐圈图纸", PAGE_MARGIN, 72);
  context.fillStyle = "#74786f";
  setFont(context, 20);
  context.fillText("○ MR　× sc　∨ inc　∧ dec　· US terminology", PAGE_MARGIN, 125);
  drawRule(context, 170);

  let y = 204;
  for (const round of rounds) {
    context.fillStyle = "#d7654c";
    setFont(context, 27, 700);
    context.fillText(`R${round.round}`, PAGE_MARGIN, y);
    context.fillStyle = "#252824";
    setFont(context, 23, 600);
    const instructionEnd = drawWrapped(context, round.instruction, 175, y, 670, 31, 2);
    context.fillStyle = "#3f443d";
    setFont(context, 27, 700);
    context.fillText(round.symbols, 885, y);
    context.fillStyle = "#74786f";
    setFont(context, 19);
    context.fillText(`${round.startCount} → ${round.endCount} 针`, 885, y + 38);
    y = Math.max(instructionEnd, y + 67) + 21;
    drawRule(context, y);
    y += 21;
  }

  if (pageNumber === pageCount) {
    context.fillStyle = "#252824";
    setFont(context, 25, 700);
    context.fillText("FO 收尾", PAGE_MARGIN, Math.min(y + 12, 1480));
    context.fillStyle = "#42463f";
    setFont(context, 21);
    drawWrapped(
      context,
      `${model.finish?.instructionZh ?? "按图纸断线收尾。"} 填充建议：边钩边均匀少量填充，收口前完成形状调整。`,
      230,
      Math.min(y + 12, 1480),
      PAGE_WIDTH - 316,
      29,
      4
    );
  }
  drawFooter(context, pageNumber, pageCount, model.metadata.projectId);
  return canvas;
}

function canvasJpeg(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) {
        reject(new Error("浏览器无法编码 PDF 页面"));
        return;
      }
      resolve({
        jpeg: new Uint8Array(await blob.arrayBuffer()),
        width: canvas.width,
        height: canvas.height
      });
    }, "image/jpeg", 0.92);
  });
}

export async function createPatternPdf(input) {
  const model = buildPdfDocumentModel(input);
  const roundGroups = [];
  for (let index = 0; index < model.rounds.length; index += 10) {
    roundGroups.push(model.rounds.slice(index, index + 10));
  }
  const pageCount = 1 + roundGroups.length;
  const canvases = [
    drawCover(model, 1, pageCount),
    ...roundGroups.map((rounds, index) => drawRoundsPage(model, rounds, index + 2, pageCount))
  ];
  const imagePages = await Promise.all(canvases.map(canvasJpeg));
  const bytes = buildImagePdf(imagePages);
  return {
    blob: new Blob([bytes], { type: "application/pdf" }),
    pageCount,
    fileName: model.fileName
  };
}

export async function downloadPatternPdf(input) {
  const result = await createPatternPdf(input);
  const url = URL.createObjectURL(result.blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = result.fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return result;
}
