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

const PROJECT_ORIENTATION_LABELS = {
  forward: "朝前",
  backward: "朝后",
  upward: "朝上",
  downward: "朝下",
  outward: "向外",
  custom: "自定义"
};
const PROJECT_METHOD_LABELS = {
  sew: "缝合",
  "crochet-together": "边钩边连接",
  other: "其他"
};

export function buildMultiPartPdfDocumentModel({ project, patterns }) {
  if (!project?.id || project.assemblyStatus !== "planned" || !project.assemblyPlan?.steps?.length) {
    throw new Error("项目必须先完成连接点与装配方案，才能导出整套 PDF");
  }
  if (!patterns || typeof patterns !== "object") {
    throw new Error("项目缺少部件图纸数据");
  }
  const partsById = new Map(project.parts.map((part) => [part.id, part]));
  const attachedPartIds = new Set(project.assemblyPlan.steps.map((step) => step.partId));
  const basePart = project.parts.find((part) => !attachedPartIds.has(part.id));
  const parts = project.parts.map((part) => {
    const pattern = patterns[part.id];
    if (!pattern?.rounds?.length) {
      throw new Error(`部件“${part.name}”缺少可导出的 Pattern JSON`);
    }
    const material = [
      part.parameters?.yarnName,
      part.parameters?.yarnWeight,
      part.parameters?.fiber
    ].filter(Boolean).join(" · ");
    return {
      id: part.id,
      name: part.name,
      quantity: part.quantity,
      fileName: part.fileName,
      resultVersion: part.resultVersion,
      targetLongestMm: part.parameters?.targetLongestMm,
      stitchesPer10cm: part.parameters?.stitchesPer10cm,
      roundsPer10cm: part.parameters?.roundsPer10cm,
      material: material || "未填写（当前研究版）",
      hook: part.parameters?.hookSizeMm ? `${part.parameters.hookSizeMm} mm` : "未填写（当前研究版）",
      trialProfile: part.trialProfile
        ? `${part.trialProfile.name} · v${part.trialProfile.profileRevision}`
        : "未使用预设",
      terminology: pattern.terminology ?? "US",
      glossary: Object.entries(pattern.glossary ?? {}).map(([term, meaning]) => `${term}: ${meaning}`),
      warnings: (pattern.warnings ?? []).map((warning) => `${warning.code}: ${warning.message}`),
      rounds: pattern.rounds.map((round) => ({
        round: round.round,
        instruction: round.instructionZh,
        startCount: round.startCount,
        endCount: round.endCount,
        symbols: round.tokens.map(symbolText).join("  ")
      })),
      finish: pattern.finish
    };
  });
  const steps = [...project.assemblyPlan.steps]
    .sort((left, right) => left.order - right.order)
    .map((step) => {
      const part = partsById.get(step.partId);
      const targetPart = partsById.get(step.targetPartId);
      if (!part || !targetPart) throw new Error("装配方案引用了不存在的项目部件");
      return {
        order: step.order,
        partName: `${part.name} ×${part.quantity}`,
        targetPartName: `${targetPart.name} ×${targetPart.quantity}`,
        targetRound: step.targetRound,
        position: step.position,
        orientation: PROJECT_ORIENTATION_LABELS[step.orientation] ?? step.orientation,
        method: PROJECT_METHOD_LABELS[step.method] ?? step.method,
        instructions: step.instructions
      };
    });
  return {
    fileName: `crochetgen-project-${project.id.slice(0, 8)}-r${project.revision}.pdf`,
    title: "CrochetGen 整套玩偶项目",
    subtitle: project.name,
    metadata: {
      projectId: project.id,
      projectRevision: project.revision,
      assemblyRevision: project.assemblyPlan.revision,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      distinctPartCount: project.parts.length,
      totalPieces: project.totalPieces,
      basePartName: basePart ? `${basePart.name} ×${basePart.quantity}` : "未识别"
    },
    parts,
    assembly: {
      steps,
      finishingNotes: project.assemblyPlan.finishingNotes || "无额外收尾说明。"
    },
    disclaimer: "本文件汇总部件算法图纸与人工编写的装配方案。每个部件及整套实物装配仍须由钩针老师试钩、测量并确认连接强度、位置和最终形状。"
  };
}

export function buildMultiPartPdfPagePlan(model) {
  const pages = [{ kind: "cover" }];
  for (let index = 0; index < model.parts.length; index += 6) {
    pages.push({ kind: "parts-overview", parts: model.parts.slice(index, index + 6) });
  }
  for (const part of model.parts) {
    for (let index = 0; index < part.rounds.length; index += 9) {
      pages.push({
        kind: "part-rounds",
        part,
        rounds: part.rounds.slice(index, index + 9),
        first: index === 0,
        last: index + 9 >= part.rounds.length
      });
    }
  }
  for (let index = 0; index < model.assembly.steps.length; index += 4) {
    pages.push({
      kind: "assembly",
      steps: model.assembly.steps.slice(index, index + 4),
      first: index === 0,
      last: index + 4 >= model.assembly.steps.length
    });
  }
  return pages;
}

const CONFIDENCE_LABELS = {
  D: "D · 规格不完整",
  C: "C · 未校准",
  B: "B · 档案已校准",
  A: "A · 实物已验证"
};

const BOM_KIND_LABELS = { yarn: "线材", stuffing: "填充棉", notion: "辅料" };

/**
 * 有符号百分比的文字表达。PDF 是要打印的，可能是黑白的——
 * 方向必须在文字里，不能靠颜色。
 */
function formatSignedPercent(value) {
  if (value === null || value === undefined) return "无法比较";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "±";
  const direction = value > 0 ? " 实际偏高" : value < 0 ? " 实际偏低" : " 持平";
  return `${sign}${Math.abs(value).toFixed(2)}%${direction}`;
}

/**
 * 从 `/package.json` 那一份项目包构建整套 PDF 的文档模型（D-11）。
 *
 * **不做任何计算**。所有数字都来自包里落盘的 BomRevision 与 AssemblyVersion，
 * 这正是「三处消费同一份」那条对策的落点：PDF、JSON、ZIP 都从这一份包出发，
 * 没有第二处算法可以和别处算出不同的结果。
 *
 * 缺口原样带到封面上。一份 PDF 打印出来会被当成可以照着开工的东西，
 * 所以「这份包还缺什么」必须印在第一页，而不是藏在某个 JSON 字段里。
 */
export function buildProjectPackagePdfDocumentModel(pkg) {
  if (!pkg?.project?.id || !Array.isArray(pkg.patterns)) {
    throw new Error("项目包数据不完整，无法导出 PDF");
  }
  if (pkg.patterns.length === 0) {
    throw new Error("这个项目还没有任何图解，导不出 PDF");
  }

  const partsById = new Map(pkg.partPlan.parts.map((part) => [part.id, part]));
  const colorByPaletteId = new Map(
    (pkg.palette?.entries ?? []).map((entry) => [entry.designPaletteId, entry.colorCode])
  );

  const parts = pkg.patterns.map((entry) => {
    const parameters = entry.parameters ?? {};
    const material = [parameters.yarnName, parameters.yarnWeight, parameters.fiber]
      .filter(Boolean).join(" · ");
    const planPart = partsById.get(entry.partId);
    return {
      id: entry.partId,
      name: entry.name,
      quantity: entry.quantity,
      // 图解的来源版本用内容哈希标识，不用 jobId：同一份几何重跑一次 jobId 会变，
      // 但那还是同一份图解。
      fileName: `${entry.partId}.json`,
      resultVersion: entry.patternSha256,
      targetLongestMm: parameters.targetLongestMm ?? "未记录",
      stitchesPer10cm: parameters.stitchesPer10cm ?? "未记录",
      roundsPer10cm: parameters.roundsPer10cm ?? "未记录",
      material: material || (planPart?.paletteId
        ? `设计色 ${planPart.paletteId}${colorByPaletteId.get(planPart.paletteId)
          ? ` · ${colorByPaletteId.get(planPart.paletteId)}` : ""}`
        : "未填写（当前研究版）"),
      hook: parameters.hookSizeMm ? `${parameters.hookSizeMm} mm` : "未填写（当前研究版）",
      trialProfile: "—",
      terminology: entry.pattern?.terminology ?? "US",
      glossary: Object.entries(entry.pattern?.glossary ?? {}).map(([term, meaning]) => `${term}: ${meaning}`),
      warnings: (entry.pattern?.warnings ?? []).map((warning) => `${warning.code}: ${warning.message}`),
      rounds: (entry.pattern?.rounds ?? []).map((round) => ({
        round: round.round,
        instruction: round.instructionZh,
        startCount: round.startCount,
        endCount: round.endCount,
        symbols: (round.tokens ?? []).map(symbolText).join("  ")
      })),
      finish: entry.pattern?.finish
    };
  });

  const steps = [...(pkg.assembly?.steps ?? [])]
    .sort((left, right) => left.order - right.order)
    .map((step) => {
      const part = partsById.get(step.partId);
      const targetPart = partsById.get(step.targetPartId);
      return {
        order: step.order,
        partName: part ? `${part.name} ×${part.quantity}` : step.partId,
        targetPartName: targetPart ? `${targetPart.name} ×${targetPart.quantity}` : step.targetPartId,
        targetRound: step.targetRound,
        position: step.position,
        orientation: PROJECT_ORIENTATION_LABELS[step.orientation] ?? step.orientation,
        method: PROJECT_METHOD_LABELS[step.method] ?? step.method,
        instructions: step.instructions
      };
    });

  const basePart = pkg.assembly ? partsById.get(pkg.assembly.basePartId) : null;

  return {
    fileName: `crochetgen-${pkg.project.id.slice(0, 8)}`
      + `-d${pkg.design.revision}-p${pkg.partPlan.revision}.pdf`,
    title: "CrochetGen 完整项目包",
    subtitle: pkg.design.name,
    metadata: {
      projectId: pkg.project.id,
      projectRevision: pkg.design.revision,
      assemblyRevision: pkg.assembly ? pkg.assembly.revision : "—",
      createdAt: pkg.generatedAt,
      updatedAt: pkg.generatedAt,
      distinctPartCount: parts.length,
      totalPieces: parts.reduce((total, part) => total + part.quantity, 0),
      basePartName: basePart ? `${basePart.name} ×${basePart.quantity}` : "未规划"
    },
    parts,
    // 缺口按严重程度分开：blocking 的要印在封面最显眼处。
    blocking: pkg.completeness.missing.filter((gap) => gap.level === "blocking"),
    advisories: pkg.completeness.missing.filter((gap) => gap.level === "advisory"),
    complete: pkg.completeness.complete,
    assembly: pkg.assembly
      ? { steps, finishingNotes: pkg.assembly.finishingNotes || "无额外收尾说明。" }
      : null,
    // 实物试钩摘要（E-10）。**一个数都不重算**：误差百分比直接来自包里那一份，
    // 而包里那一份来自服务层。页面、PDF、JSON 因此读的是同一组数。
    trial: pkg.trial
      ? {
        bomRevision: pkg.trial.bomRevision,
        acceptedCount: pkg.trial.acceptedCount,
        comparableCount: pkg.trial.comparableCount,
        meanAbsoluteErrorPercent: pkg.trial.meanAbsoluteErrorPercent,
        weighings: pkg.trial.weighings.map((entry) => ({
          revision: entry.revision,
          testerName: entry.testerName,
          weighedAt: entry.weighedAt,
          outcomeLabel: entry.outcome === "completed" ? "已钩完" : "中途停下",
          scale: entry.scale?.precisionGrams ? `精度 ${entry.scale.precisionGrams} g` : "精度未记录",
          rows: entry.colors.map((color) => ({
            label: color.colorCode ?? color.paletteId,
            estimated: color.estimatedGrams === null || color.estimatedGrams === undefined
              ? "尚无估算"
              : `${color.estimatedGrams} g`,
            actual: color.actualGrams === null || color.actualGrams === undefined
              ? "未称"
              : `${color.actualGrams} g`,
            // 符号和方向都在文字里，打印成黑白也读得出来。
            error: formatSignedPercent(color.errorPercent)
          })),
          total: entry.total
            ? {
              estimated: entry.total.estimatedGrams === null || entry.total.estimatedGrams === undefined
                ? "尚无估算"
                : `${entry.total.estimatedGrams} g`,
              actual: entry.total.actualGrams === null || entry.total.actualGrams === undefined
                ? "未称"
                : `${entry.total.actualGrams} g`,
              error: formatSignedPercent(entry.total.errorPercent)
            }
            : null
        })),
        suggestion: pkg.trial.suggestion
          ? {
            sampleCount: pkg.trial.suggestion.basedOn?.sampleCount ?? 0,
            groups: pkg.trial.suggestion.groups.map((group) => ({
              scope: group.includesSeaming ? "含缝合用线" : "不含缝合用线",
              sampleCount: group.sampleCount,
              blended: group.blendedGramsPerStitch
                ? `${group.blendedGramsPerStitch.value} 克/针`
                : "样本不足，暂不给出",
              missing: group.missing ?? []
            })),
            cannotSeparate: pkg.trial.suggestion.cannotSeparate
              ? `${pkg.trial.suggestion.cannotSeparate.keys.join("、")}：`
                + pkg.trial.suggestion.cannotSeparate.reason
              : null
          }
          : null
      }
      : null,
    bom: pkg.bom
      ? {
        revision: pkg.bom.revision,
        formulaVersion: pkg.bom.bomFormulaVersion,
        confidence: CONFIDENCE_LABELS[pkg.bom.confidence] ?? pkg.bom.confidence,
        // 条目原样列出。数值为空就印「—」，绝不在这里补一个看起来合理的数字。
        items: pkg.bom.items.map((item) => ({
          kind: BOM_KIND_LABELS[item.kind] ?? item.kind,
          name: item.colorCode ?? item.name ?? item.paletteId ?? "—",
          detail: item.kind === "yarn"
            ? (item.partIds ?? []).join("、")
            : item.kind === "notion"
              ? (item.specification || "—")
              : (item.partIds ?? []).join("、"),
          amount: item.kind === "notion"
            ? `${item.quantity} 个`
            : item.estimatedGrams === null || item.estimatedGrams === undefined
              ? "—"
              : `${item.estimatedGrams} g`,
          units: item.purchaseUnits === null || item.purchaseUnits === undefined
            ? "—"
            : `${item.purchaseUnits} 团`,
          confidence: item.confidence,
          missing: item.missing ?? []
        })),
        missingSummary: pkg.bom.missingSummary ?? []
      }
      : null,
    disclaimer: pkg.disclaimer
  };
}

export function buildProjectPackagePdfPagePlan(model) {
  const pages = [{ kind: "cover" }];
  for (let index = 0; index < model.parts.length; index += 6) {
    pages.push({ kind: "parts-overview", parts: model.parts.slice(index, index + 6) });
  }
  for (const part of model.parts) {
    for (let index = 0; index < part.rounds.length; index += 9) {
      pages.push({
        kind: "part-rounds",
        part,
        rounds: part.rounds.slice(index, index + 9),
        first: index === 0,
        last: index + 9 >= part.rounds.length
      });
    }
  }
  if (model.assembly) {
    for (let index = 0; index < model.assembly.steps.length; index += 4) {
      pages.push({
        kind: "assembly",
        steps: model.assembly.steps.slice(index, index + 4),
        first: index === 0,
        last: index + 4 >= model.assembly.steps.length
      });
    }
  }
  if (model.bom) {
    for (let index = 0; index < model.bom.items.length; index += 8) {
      pages.push({
        kind: "bom",
        items: model.bom.items.slice(index, index + 8),
        first: index === 0,
        last: index + 8 >= model.bom.items.length
      });
    }
  }
  // 试钩摘要排在最后：它是对前面那些数的**回访**，先有估算才谈得上误差。
  if (model.trial) {
    for (let index = 0; index < Math.max(model.trial.weighings.length, 1); index += 2) {
      pages.push({
        kind: "trial",
        weighings: model.trial.weighings.slice(index, index + 2),
        first: index === 0,
        last: index + 2 >= model.trial.weighings.length
      });
    }
  }
  return pages;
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

function drawProjectCover(model, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#65745b";
  context.fillRect(0, 0, 24, PAGE_HEIGHT);
  context.fillStyle = "#252824";
  setFont(context, 53, 700);
  context.fillText(model.title, PAGE_MARGIN, 92);
  context.fillStyle = "#d7654c";
  setFont(context, 34, 700);
  drawWrapped(context, model.subtitle, PAGE_MARGIN, 170, PAGE_WIDTH - (PAGE_MARGIN * 2), 43, 2);
  drawRule(context, 278);

  const { metadata } = model;
  let y = 325;
  const columnWidth = 490;
  y = Math.max(
    drawLabelValue(context, "项目版本", `r${metadata.projectRevision} · 装配 v${metadata.assemblyRevision}`, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "部件规模", `${metadata.distinctPartCount} 种 · ${metadata.totalPieces} 件`, 650, y, columnWidth)
  ) + 38;
  y = Math.max(
    drawLabelValue(context, "主体部件", metadata.basePartName, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "项目状态", "部件图纸与装配方案已就绪", 650, y, columnWidth)
  ) + 38;
  y = Math.max(
    drawLabelValue(context, "创建时间", metadata.createdAt, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "最后更新", metadata.updatedAt, 650, y, columnWidth)
  ) + 54;

  context.fillStyle = "#252824";
  setFont(context, 29, 700);
  context.fillText("本文件包含", PAGE_MARGIN, y);
  y += 53;
  context.fillStyle = "#42463f";
  setFont(context, 24);
  for (const item of [
    "01 · 全部部件的尺寸、材料、gauge 与锁定结果版本",
    "02 · 每种部件的逐圈文字图纸与二维符号序列",
    "03 · 连接目标、目标圈数、位置、朝向与连接方式",
    "04 · 按顺序执行的装配步骤与整体收尾说明"
  ]) {
    context.fillText(item, PAGE_MARGIN, y);
    y += 51;
  }

  context.fillStyle = "rgba(215,101,76,0.10)";
  context.fillRect(PAGE_MARGIN, 1260, PAGE_WIDTH - (PAGE_MARGIN * 2), 280);
  context.fillStyle = "#a54635";
  setFont(context, 25, 700);
  context.fillText("实物验证要求", PAGE_MARGIN + 28, 1290);
  context.fillStyle = "#4f554d";
  setFont(context, 21);
  drawWrapped(context, model.disclaimer, PAGE_MARGIN + 28, 1340, PAGE_WIDTH - (PAGE_MARGIN * 2) - 56, 31, 5);
  drawFooter(context, pageNumber, pageCount, metadata.projectId);
  return canvas;
}

function drawPartsOverviewPage(model, parts, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#252824";
  setFont(context, 38, 700);
  context.fillText("部件与材料清单", PAGE_MARGIN, 72);
  context.fillStyle = "#74786f";
  setFont(context, 20);
  context.fillText(`${model.subtitle} · 尺寸与 gauge 均来自锁定的生成结果`, PAGE_MARGIN, 125);
  drawRule(context, 170);

  let y = 205;
  for (const part of parts) {
    context.fillStyle = "rgba(255,255,255,0.55)";
    context.fillRect(PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), 205);
    context.fillStyle = "#d7654c";
    setFont(context, 28, 700);
    context.fillText(`${part.name} ×${part.quantity}`, PAGE_MARGIN + 22, y + 20);
    context.fillStyle = "#74786f";
    setFont(context, 18);
    context.fillText(`${part.fileName} · 结果 ${part.resultVersion.slice(0, 8)} · ${part.rounds.length} 圈`, PAGE_MARGIN + 22, y + 61);
    context.fillStyle = "#252824";
    setFont(context, 21, 600);
    context.fillText(`目标 ${part.targetLongestMm} mm`, PAGE_MARGIN + 22, y + 101);
    context.fillText(`${part.stitchesPer10cm} 针 / ${part.roundsPer10cm} 圈（每 10 cm）`, 335, y + 101);
    context.fillText(`钩针 ${part.hook}`, 790, y + 101);
    context.fillStyle = "#555a52";
    setFont(context, 19);
    drawWrapped(context, `材料：${part.material}`, PAGE_MARGIN + 22, y + 140, 520, 27, 2);
    drawWrapped(context, `试钩预设：${part.trialProfile}`, 650, y + 140, 480, 27, 2);
    y += 224;
  }
  drawFooter(context, pageNumber, pageCount, model.metadata.projectId);
  return canvas;
}

function drawProjectRoundsPage(model, page, pageNumber, pageCount) {
  const { part, rounds } = page;
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#252824";
  setFont(context, 37, 700);
  context.fillText(`${part.name} ×${part.quantity} · 逐圈图纸`, PAGE_MARGIN, 68);
  context.fillStyle = "#74786f";
  setFont(context, 18);
  context.fillText(
    `${part.targetLongestMm} mm · ${part.stitchesPer10cm} 针 / ${part.roundsPer10cm} 圈（每 10 cm） · ${part.material} · 钩针 ${part.hook}`,
    PAGE_MARGIN,
    120
  );
  context.fillText("○ MR　× sc　∨ inc　∧ dec　· US terminology", PAGE_MARGIN, 151);
  drawRule(context, 188);

  let y = 218;
  for (const round of rounds) {
    context.fillStyle = "#d7654c";
    setFont(context, 27, 700);
    context.fillText(`R${round.round}`, PAGE_MARGIN, y);
    context.fillStyle = "#252824";
    setFont(context, 23, 600);
    const instructionEnd = drawWrapped(context, round.instruction, 175, y, 665, 31, 2);
    context.fillStyle = "#3f443d";
    setFont(context, 25, 700);
    drawWrapped(context, round.symbols, 875, y, 275, 30, 2);
    context.fillStyle = "#74786f";
    setFont(context, 18);
    context.fillText(`${round.startCount} → ${round.endCount} 针`, 875, y + 61);
    y = Math.max(instructionEnd, y + 84) + 17;
    drawRule(context, y);
    y += 17;
  }
  if (page.last) {
    context.fillStyle = "#252824";
    setFont(context, 23, 700);
    context.fillText("部件收尾", PAGE_MARGIN, Math.min(y + 8, 1480));
    context.fillStyle = "#42463f";
    setFont(context, 20);
    drawWrapped(
      context,
      part.finish?.instructionZh ?? "按图纸断线收尾。",
      250,
      Math.min(y + 8, 1480),
      PAGE_WIDTH - 336,
      28,
      3
    );
  }
  drawFooter(context, pageNumber, pageCount, model.metadata.projectId);
  return canvas;
}

function drawAssemblyPage(model, page, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#252824";
  setFont(context, 38, 700);
  context.fillText("连接点与装配顺序", PAGE_MARGIN, 72);
  context.fillStyle = "#74786f";
  setFont(context, 20);
  context.fillText(`主体：${model.metadata.basePartName} · 装配方案 v${model.metadata.assemblyRevision}`, PAGE_MARGIN, 125);
  drawRule(context, 170);

  let y = 205;
  for (const step of page.steps) {
    context.fillStyle = "rgba(101,116,91,0.09)";
    context.fillRect(PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), 270);
    context.fillStyle = "#65745b";
    setFont(context, 25, 700);
    context.fillText(`步骤 ${step.order}`, PAGE_MARGIN + 22, y + 20);
    context.fillStyle = "#252824";
    setFont(context, 28, 700);
    context.fillText(`${step.partName} → ${step.targetPartName}`, PAGE_MARGIN + 150, y + 17);
    context.fillStyle = "#74786f";
    setFont(context, 18, 600);
    context.fillText(`目标 R${step.targetRound} · ${step.orientation} · ${step.method}`, PAGE_MARGIN + 22, y + 68);
    context.fillStyle = "#d7654c";
    setFont(context, 20, 700);
    context.fillText("连接位置", PAGE_MARGIN + 22, y + 111);
    context.fillStyle = "#42463f";
    setFont(context, 21);
    drawWrapped(context, step.position, PAGE_MARGIN + 150, y + 108, 930, 29, 2);
    context.fillStyle = "#d7654c";
    setFont(context, 20, 700);
    context.fillText("操作说明", PAGE_MARGIN + 22, y + 172);
    context.fillStyle = "#42463f";
    setFont(context, 21);
    drawWrapped(context, step.instructions, PAGE_MARGIN + 150, y + 169, 930, 29, 3);
    y += 290;
  }
  if (page.last) {
    y += 15;
    context.fillStyle = "#252824";
    setFont(context, 25, 700);
    context.fillText("整体收尾说明", PAGE_MARGIN, y);
    context.fillStyle = "#42463f";
    setFont(context, 21);
    drawWrapped(context, model.assembly.finishingNotes, PAGE_MARGIN, y + 43, PAGE_WIDTH - (PAGE_MARGIN * 2), 30, 6);
  }
  drawFooter(context, pageNumber, pageCount, model.metadata.projectId);
  return canvas;
}

/**
 * 项目包封面。和多部件项目那张的区别只有一处，但那一处是关键：
 * 缺口印在最显眼的位置。一份 PDF 打印出来会被当成可以照着开工的东西，
 * 把「还缺装配说明」藏在末页，等于赌读的人会翻到最后。
 */
function drawPackageCover(model, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = model.complete ? "#65745b" : "#a54635";
  context.fillRect(0, 0, 24, PAGE_HEIGHT);
  context.fillStyle = "#252824";
  setFont(context, 53, 700);
  context.fillText(model.title, PAGE_MARGIN, 92);
  context.fillStyle = "#d7654c";
  setFont(context, 34, 700);
  drawWrapped(context, model.subtitle, PAGE_MARGIN, 170, PAGE_WIDTH - (PAGE_MARGIN * 2), 43, 2);
  drawRule(context, 278);

  const { metadata } = model;
  let y = 325;
  const columnWidth = 490;
  y = Math.max(
    drawLabelValue(context, "设计版本", `d${metadata.projectRevision} · 装配 v${metadata.assemblyRevision}`, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(context, "部件规模", `${metadata.distinctPartCount} 种 · ${metadata.totalPieces} 件`, 650, y, columnWidth)
  ) + 38;
  y = Math.max(
    drawLabelValue(context, "主体部件", metadata.basePartName, PAGE_MARGIN, y, columnWidth),
    drawLabelValue(
      context,
      "线材包",
      model.bom ? `第 ${model.bom.revision} 版 · ${model.bom.confidence}` : "未计算",
      650,
      y,
      columnWidth
    )
  ) + 38;
  y = drawLabelValue(context, "导出时间", metadata.createdAt, PAGE_MARGIN, y, columnWidth) + 54;

  if (model.blocking.length) {
    const height = 90 + (model.blocking.length * 62);
    context.fillStyle = "rgba(165,70,53,0.12)";
    context.fillRect(PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), height);
    context.fillStyle = "#a54635";
    setFont(context, 27, 700);
    context.fillText("这份项目包并不完整，照着它做不出完整成品", PAGE_MARGIN + 28, y + 28);
    context.fillStyle = "#4f554d";
    setFont(context, 21);
    let gapY = y + 82;
    for (const gap of model.blocking) {
      gapY = drawWrapped(
        context,
        `· ${gap.reason}`,
        PAGE_MARGIN + 28,
        gapY,
        PAGE_WIDTH - (PAGE_MARGIN * 2) - 56,
        29,
        2
      );
      gapY += 6;
    }
    y += height + 34;
  } else {
    context.fillStyle = "#65745b";
    setFont(context, 27, 700);
    context.fillText("内容完整：图解、装配说明与线材包齐全", PAGE_MARGIN, y);
    y += 68;
  }

  if (model.advisories.length) {
    context.fillStyle = "#252824";
    setFont(context, 24, 700);
    context.fillText("需要留意", PAGE_MARGIN, y);
    y += 44;
    context.fillStyle = "#4f554d";
    setFont(context, 20);
    for (const gap of model.advisories) {
      y = drawWrapped(context, `· ${gap.reason}`, PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), 28, 2) + 6;
    }
  }

  context.fillStyle = "rgba(215,101,76,0.10)";
  context.fillRect(PAGE_MARGIN, 1400, PAGE_WIDTH - (PAGE_MARGIN * 2), 220);
  context.fillStyle = "#a54635";
  setFont(context, 25, 700);
  context.fillText("实物验证要求", PAGE_MARGIN + 28, 1430);
  context.fillStyle = "#4f554d";
  setFont(context, 21);
  drawWrapped(context, model.disclaimer, PAGE_MARGIN + 28, 1480, PAGE_WIDTH - (PAGE_MARGIN * 2) - 56, 31, 4);
  drawFooter(context, pageNumber, pageCount, metadata.projectId);
  return canvas;
}

/**
 * 线材包页。数值为空一律印「—」并在旁边写明缺什么——
 * 印一个看起来合理的数字，用户会照着去买。
 */
function drawBomPage(model, page, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#252824";
  setFont(context, 38, 700);
  context.fillText("线材包 BOM", PAGE_MARGIN, 72);
  context.fillStyle = "#74786f";
  setFont(context, 20);
  context.fillText(
    `第 ${model.bom.revision} 版 · 公式 ${model.bom.formulaVersion} · 置信 ${model.bom.confidence}`,
    PAGE_MARGIN,
    125
  );
  drawRule(context, 170);

  let y = 205;
  for (const item of page.items) {
    const height = item.missing.length ? 200 : 140;
    context.fillStyle = "rgba(255,255,255,0.55)";
    context.fillRect(PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), height);
    context.fillStyle = "#d7654c";
    setFont(context, 26, 700);
    context.fillText(`${item.kind} · ${item.name}`, PAGE_MARGIN + 22, y + 20);
    context.fillStyle = "#74786f";
    setFont(context, 18);
    drawWrapped(context, item.detail, PAGE_MARGIN + 22, y + 60, 700, 26, 1);
    context.fillStyle = "#252824";
    setFont(context, 24, 700);
    context.fillText(item.amount, 790, y + 20);
    context.fillText(item.units, 980, y + 20);
    context.fillStyle = "#74786f";
    setFont(context, 18, 600);
    context.fillText(`置信 ${item.confidence}`, 790, y + 62);

    if (item.missing.length) {
      context.fillStyle = "#a54635";
      setFont(context, 19);
      drawWrapped(
        context,
        `缺少依据：${item.missing.join("；")}`,
        PAGE_MARGIN + 22,
        y + 108,
        PAGE_WIDTH - (PAGE_MARGIN * 2) - 44,
        27,
        3
      );
    }
    y += height + 20;
  }

  if (page.last && model.bom.missingSummary.length) {
    y += 15;
    context.fillStyle = "#252824";
    setFont(context, 25, 700);
    context.fillText("还缺什么", PAGE_MARGIN, y);
    y += 46;
    context.fillStyle = "#4f554d";
    setFont(context, 20);
    for (const gap of model.bom.missingSummary) {
      y = drawWrapped(
        context,
        `· ${gap.reason}（影响 ${gap.affectedItems} 条）`,
        PAGE_MARGIN,
        y,
        PAGE_WIDTH - (PAGE_MARGIN * 2),
        28,
        2
      ) + 6;
    }
  }
  drawFooter(context, pageNumber, pageCount, model.metadata.projectId);
  return canvas;
}

/**
 * 实物试钩页。误差的符号与方向都在文字里——这份 PDF 可能被打印成黑白。
 * 「推不出四个针法系数」和数值放在同一页：拿到包的人有权知道
 * 这份数据支撑得起什么、支撑不起什么。
 */
function drawTrialPage(model, page, pageNumber, pageCount) {
  const { canvas, context } = createPageCanvas();
  context.fillStyle = "#252824";
  setFont(context, 38, 700);
  context.fillText("实物试钩与校准", PAGE_MARGIN, 72);
  context.fillStyle = "#74786f";
  setFont(context, 20);
  context.fillText(
    `对照 BOM 第 ${model.trial.bomRevision} 版 · ${model.trial.acceptedCount} 次已采信`
    + `${model.trial.meanAbsoluteErrorPercent === null
      ? " · 尚无可比误差"
      : ` · 平均绝对误差 ${model.trial.meanAbsoluteErrorPercent}%`}`,
    PAGE_MARGIN,
    125
  );
  drawRule(context, 170);

  let y = 205;
  for (const weighing of page.weighings) {
    context.fillStyle = "rgba(255,255,255,0.55)";
    context.fillRect(PAGE_MARGIN, y, PAGE_WIDTH - (PAGE_MARGIN * 2), 90 + (weighing.rows.length * 44));
    context.fillStyle = "#d7654c";
    setFont(context, 25, 700);
    context.fillText(`第 ${weighing.revision} 版 · ${weighing.outcomeLabel}`, PAGE_MARGIN + 22, y + 18);
    context.fillStyle = "#74786f";
    setFont(context, 18);
    context.fillText(`${weighing.testerName} · ${weighing.scale}`, PAGE_MARGIN + 22, y + 56);

    let rowY = y + 96;
    context.fillStyle = "#252824";
    setFont(context, 20, 600);
    for (const row of weighing.rows) {
      context.fillText(row.label, PAGE_MARGIN + 22, rowY);
      context.fillText(row.estimated, 520, rowY);
      context.fillText(row.actual, 700, rowY);
      context.fillText(row.error, 880, rowY);
      rowY += 44;
    }
    if (weighing.total) {
      context.fillStyle = "#42463f";
      setFont(context, 20, 700);
      context.fillText("合计", PAGE_MARGIN + 22, rowY);
      context.fillText(weighing.total.estimated, 520, rowY);
      context.fillText(weighing.total.actual, 700, rowY);
      context.fillText(weighing.total.error, 880, rowY);
      rowY += 44;
    }
    y = rowY + 26;
  }

  if (page.last && model.trial.suggestion) {
    context.fillStyle = "#252824";
    setFont(context, 25, 700);
    context.fillText("校准建议", PAGE_MARGIN, y);
    y += 46;
    context.fillStyle = "#4f554d";
    setFont(context, 20);
    for (const group of model.trial.suggestion.groups) {
      y = drawWrapped(
        context,
        `· ${group.scope}（${group.sampleCount} 个样本）：一针平均 ${group.blended}`,
        PAGE_MARGIN,
        y,
        PAGE_WIDTH - (PAGE_MARGIN * 2),
        28,
        2
      ) + 6;
    }
    if (model.trial.suggestion.cannotSeparate) {
      y += 12;
      context.fillStyle = "#a54635";
      setFont(context, 20, 700);
      context.fillText("推不出的部分", PAGE_MARGIN, y);
      y += 40;
      context.fillStyle = "#4f554d";
      setFont(context, 19);
      drawWrapped(
        context,
        model.trial.suggestion.cannotSeparate,
        PAGE_MARGIN,
        y,
        PAGE_WIDTH - (PAGE_MARGIN * 2),
        27,
        4
      );
    }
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

export async function createMultiPartProjectPdf(input) {
  const model = buildMultiPartPdfDocumentModel(input);
  const pagePlan = buildMultiPartPdfPagePlan(model);
  const canvases = pagePlan.map((page, index) => {
    const pageNumber = index + 1;
    if (page.kind === "cover") return drawProjectCover(model, pageNumber, pagePlan.length);
    if (page.kind === "parts-overview") {
      return drawPartsOverviewPage(model, page.parts, pageNumber, pagePlan.length);
    }
    if (page.kind === "part-rounds") {
      return drawProjectRoundsPage(model, page, pageNumber, pagePlan.length);
    }
    return drawAssemblyPage(model, page, pageNumber, pagePlan.length);
  });
  const imagePages = await Promise.all(canvases.map(canvasJpeg));
  const bytes = buildImagePdf(imagePages);
  return {
    blob: new Blob([bytes], { type: "application/pdf" }),
    pageCount: pagePlan.length,
    fileName: model.fileName
  };
}

export async function downloadMultiPartProjectPdf(input) {
  const result = await createMultiPartProjectPdf(input);
  const url = URL.createObjectURL(result.blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = result.fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return result;
}

/**
 * 从 `/api/creative-projects/:id/package.json` 那一份包生成整套 PDF。
 *
 * 入参就是接口返回的那个对象——PDF 和 ZIP、JSON 消费的是同一份数据，
 * 不存在第二处可以算出不同结果的地方。
 */
export async function createProjectPackagePdf(pkg) {
  const model = buildProjectPackagePdfDocumentModel(pkg);
  const pagePlan = buildProjectPackagePdfPagePlan(model);
  const canvases = pagePlan.map((page, index) => {
    const pageNumber = index + 1;
    if (page.kind === "cover") return drawPackageCover(model, pageNumber, pagePlan.length);
    if (page.kind === "parts-overview") {
      return drawPartsOverviewPage(model, page.parts, pageNumber, pagePlan.length);
    }
    if (page.kind === "part-rounds") {
      return drawProjectRoundsPage(model, page, pageNumber, pagePlan.length);
    }
    if (page.kind === "bom") return drawBomPage(model, page, pageNumber, pagePlan.length);
    if (page.kind === "trial") return drawTrialPage(model, page, pageNumber, pagePlan.length);
    return drawAssemblyPage(model, page, pageNumber, pagePlan.length);
  });
  const imagePages = await Promise.all(canvases.map(canvasJpeg));
  const bytes = buildImagePdf(imagePages);
  return {
    blob: new Blob([bytes], { type: "application/pdf" }),
    pageCount: pagePlan.length,
    fileName: model.fileName
  };
}

export async function downloadProjectPackagePdf(pkg) {
  const result = await createProjectPackagePdf(pkg);
  const url = URL.createObjectURL(result.blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = result.fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return result;
}
