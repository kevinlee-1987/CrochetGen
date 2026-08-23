// 语义提取（C-04）：把标准化结果里的对象名和材质槽，映射到部件计划的部件和设计规格的调色板。
//
// 这一层唯一的纪律是：只从明确的线索推断，认不出就说认不出。
// 映射错一个部件，后面整条链——图解、装配、BOM——都会挂在错的部件上，
// 而且看起来完全正常。所以宁可让用户手工指定，也不做"最像的那个"。
//
// 具体表现为三条：子串不算命中（Headphones 里的 head 不是头部）、
// 歧义一律拒绝并列出候选、颜色只认精确相等，绝不做最近色匹配。

import { validateModelManifest } from "./model-asset.mjs";

export const UNMAPPED_REASONS = Object.freeze({
  UNNAMED: "UNNAMED",
  NO_MATCH: "NO_MATCH",
  AMBIGUOUS: "AMBIGUOUS",
  QUANTITY_EXCEEDED: "QUANTITY_EXCEEDED"
});

const REASON_MESSAGES = {
  [UNMAPPED_REASONS.UNNAMED]: "源文件没有给这个对象命名，无法判断它是哪个部件，请手工指定。",
  [UNMAPPED_REASONS.NO_MATCH]: "名称与任何一个部件都对不上，请手工指定它属于哪个部件。",
  [UNMAPPED_REASONS.AMBIGUOUS]: "名称同时指向多个部件，无法确定是哪一个，请手工指定。",
  [UNMAPPED_REASONS.QUANTITY_EXCEEDED]: "指向同一部件的对象超过了该部件的数量，请手工确认对应关系。"
};

export function describeUnmappedReason(reason) {
  return REASON_MESSAGES[reason] ?? null;
}

// 导出工具常给重名对象加 .001 这样的后缀，它不携带语义。
const COPY_SUFFIX = /[._-]\d+$/;

/** 拆成词。分隔符、大小写和数字后缀都不携带语义，统一抹平。 */
function tokenize(text) {
  return String(text ?? "")
    .replace(COPY_SUFFIX, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function normalizeLabel(text) {
  return String(text ?? "").replace(COPY_SUFFIX, "").trim().toLowerCase();
}

/**
 * 把一个对象名映射到部件。
 * 命中规则按可信度从高到低：整名等于部件 id 或部件名 > 部件 id/名作为独立词出现。
 * 子串不算命中，命中多个一律拒绝。
 */
export function mapObjectToPart(objectName, parts = []) {
  if (typeof objectName !== "string" || objectName.trim().length === 0) {
    return { partId: null, reason: UNMAPPED_REASONS.UNNAMED, candidates: [] };
  }
  const whole = normalizeLabel(objectName);
  const tokens = new Set(tokenize(objectName));

  const exact = parts.filter(
    (part) => normalizeLabel(part.id) === whole || normalizeLabel(part.name) === whole
  );
  const matched = exact.length ? exact : parts.filter((part) => {
    // 部件 id 或名称必须作为一个完整的词出现，"Headphones" 里的 head 不算。
    const keys = [normalizeLabel(part.id), normalizeLabel(part.name)].filter(Boolean);
    return keys.some((key) => tokens.has(key));
  });

  if (matched.length === 1) return { partId: matched[0].id, reason: null, candidates: [] };
  if (matched.length > 1) {
    return {
      partId: null,
      reason: UNMAPPED_REASONS.AMBIGUOUS,
      candidates: matched.map((part) => part.id)
    };
  }
  return { partId: null, reason: UNMAPPED_REASONS.NO_MATCH, candidates: [] };
}

/**
 * 把一个材质映射到调色板条目。
 * 颜色只认精确相等：差一个色阶就是另一种线，最近色匹配会把两团线混成一团。
 */
export function mapMaterialToPalette(material, palette = []) {
  const hex = typeof material?.baseColorHex === "string" ? material.baseColorHex.toLowerCase() : null;
  const byColor = hex ? palette.filter((entry) => normalizeLabel(entry.hex) === hex) : [];
  const name = normalizeLabel(material?.name);
  const byName = name
    ? palette.filter((entry) => normalizeLabel(entry.id) === name || normalizeLabel(entry.label) === name)
    : [];

  const matched = byColor.length ? byColor : byName;
  if (matched.length === 1) return { paletteId: matched[0].id, reason: null, candidates: [] };
  if (matched.length > 1) {
    return {
      paletteId: null,
      reason: UNMAPPED_REASONS.AMBIGUOUS,
      candidates: matched.map((entry) => entry.id)
    };
  }
  return { paletteId: null, reason: UNMAPPED_REASONS.NO_MATCH, candidates: [] };
}

function diagnostic(kind, name, reason, candidates = []) {
  return { kind, name, reason, candidates, message: describeUnmappedReason(reason) };
}

function buildManifest(normalized, { materials, partAssignments }) {
  const assigned = new Map(partAssignments.map((entry) => [entry.objectName, entry.partId]));
  return {
    sourceUnit: normalized.sourceUnit,
    unitScaleToMm: normalized.unitScaleToMm,
    // 清单描述的是源文件。标准化产物永远是 Y 轴向上，记它等于什么都没说；
    // 记住源朝向才能从永久保留的原文件复现出同一份产物。
    upAxis: normalized.sourceUpAxis ?? normalized.upAxis,
    // manifest 的对象只保留几何事实；namedInSource 这类过程信息不进契约。
    objects: normalized.objects.map((object) => ({
      name: object.name,
      meshIndex: object.meshIndex,
      primitiveCount: object.primitiveCount,
      materialSlots: [...object.materialSlots],
      triangleCount: object.triangleCount,
      worldTransform: [...object.worldTransform]
    })),
    materials,
    unmapped: {
      objects: normalized.objects
        .map((object) => object.name)
        .filter((name) => assigned.get(name) === null || assigned.get(name) === undefined),
      materials: materials.filter((material) => material.mappedPaletteId === null)
        .map((material) => material.name)
    }
  };
}

/**
 * 从标准化结果提取语义，产出完整的 ModelManifest 和逐对象的部件分配。
 * `parts` 是已确认部件计划里的部件，`palette` 是已确认设计规格里的调色板。
 * 两者为空时一律不映射——没有可对照的东西就不该有结论。
 */
export function extractSemantics(normalized, { parts = [], palette = [] } = {}) {
  const diagnostics = [];

  const materials = normalized.materials.map((material, index) => {
    const mapping = mapMaterialToPalette(material, palette);
    // glTF 材质常常不写 name。契约要求材质必须有名字，所以补一个稳定占位名；
    // 匹配时用的仍然是原始信息，占位名不会被当成线索。
    const name = typeof material.name === "string" && material.name.length
      ? material.name
      : `material-${index}`;
    if (mapping.paletteId === null) {
      diagnostics.push(diagnostic("material", name, mapping.reason, mapping.candidates));
    }
    return {
      name,
      baseColorHex: material.baseColorHex,
      mappedPaletteId: mapping.paletteId
    };
  });

  const provisional = normalized.objects.map((object) => {
    // 系统补出来的名字不是线索，拿它去匹配等于自己跟自己对答案。
    const mapping = object.namedInSource
      ? mapObjectToPart(object.name, parts)
      : { partId: null, reason: UNMAPPED_REASONS.UNNAMED, candidates: [] };
    return { objectName: object.name, partId: mapping.partId, mapping };
  });

  // 一个部件只能有 quantity 个实物。超出就说明对应关系判错了，
  // 与其挑几个留下，不如整组退回让用户确认。
  const byPart = new Map();
  for (const entry of provisional) {
    if (entry.partId === null) continue;
    byPart.set(entry.partId, [...(byPart.get(entry.partId) ?? []), entry]);
  }
  for (const [partId, entries] of byPart) {
    const quantity = parts.find((part) => part.id === partId)?.quantity ?? 1;
    if (entries.length <= quantity) continue;
    for (const entry of entries) {
      entry.partId = null;
      entry.mapping = {
        partId: null,
        reason: UNMAPPED_REASONS.QUANTITY_EXCEEDED,
        candidates: [partId]
      };
    }
  }

  for (const entry of provisional) {
    if (entry.partId === null) {
      diagnostics.push(diagnostic("object", entry.objectName, entry.mapping.reason, entry.mapping.candidates));
    }
  }

  const partAssignments = provisional.map(({ objectName, partId }) => ({ objectName, partId }));
  return {
    manifest: buildManifest(normalized, { materials, partAssignments }),
    partAssignments,
    diagnostics
  };
}

/**
 * 手工把一个对象指定到某个部件，或撤回成未映射。
 * 这里刻意不检查数量上限：超配是用户看着模型做的决定，不是系统的猜测。
 */
export function assignPartManually(semantics, { objectName, partId, parts = [] }) {
  const target = semantics.partAssignments.find((entry) => entry.objectName === objectName);
  if (!target) throw new Error(`模型里没有名为 ${objectName} 的对象。`);
  if (partId !== null && !parts.some((part) => part.id === partId)) {
    throw new Error(`部件计划里没有 ${partId} 这个部件。`);
  }

  const partAssignments = semantics.partAssignments.map((entry) => (
    entry.objectName === objectName ? { objectName, partId } : { ...entry }
  ));
  const assigned = new Map(partAssignments.map((entry) => [entry.objectName, entry.partId]));

  const manifest = {
    ...structuredClone(semantics.manifest),
    unmapped: {
      objects: semantics.manifest.objects
        .map((object) => object.name)
        .filter((name) => assigned.get(name) === null),
      materials: [...semantics.manifest.unmapped.materials]
    }
  };
  const validation = validateModelManifest(manifest);
  if (!validation.ok) {
    throw new Error(`手工指定后的模型清单不合法：${validation.errors[0]?.message ?? "未知原因"}`);
  }

  return {
    manifest,
    partAssignments,
    diagnostics: semantics.diagnostics.filter(
      (entry) => !(entry.kind === "object" && entry.name === objectName && partId !== null)
    )
  };
}
