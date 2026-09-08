const ACTIVE_CREATIVE_PROJECT_KEY = "crochetgen.activeCreativeProjectId";

export const WORKSPACES = ["creative", "design", "parts"];

const PROJECT_STATUS_LABELS = {
  draft: { label: "草稿", tone: "neutral" },
  designing: { label: "设计中", tone: "running" },
  design_ready: { label: "待确认设计", tone: "attention" },
  design_confirmed: { label: "设计已确认", tone: "ready" },
  archived: { label: "已归档", tone: "archived" }
};

export function normalizeWorkspace(value) {
  return WORKSPACES.includes(value) ? value : "creative";
}

export function describeProjectStatus(status) {
  return PROJECT_STATUS_LABELS[status] ?? { label: "未知状态", tone: "neutral" };
}

export function formatRevisionSummary(project) {
  const active = project?.activeDesignRevision ?? null;
  if (active === null) return "尚无设计修订";
  const confirmed = project?.confirmedDesignRevision ?? null;
  if (confirmed === active) return `修订 ${active} · 已确认`;
  if (confirmed === null) return `修订 ${active} · 草稿`;
  return `修订 ${active} · 草稿 · 需要重新确认（已确认修订 ${confirmed}）`;
}

/**
 * 「下一步做什么」。
 *
 * `downstreamState` 是总览端点读时推导出来的六阶段状态
 * （`concept` / `partPlan` / `models` / `patterns` / `assembly` / `bom`，
 * 每项取 not-started / in-progress / ready / stale）。
 *
 * **拿不到它时只说到「去部件工作区」就停。** 说一句「去生成图解」而实际上
 * 模型还没传，比不说更糟——用户会去找一个此刻并不存在的按钮。
 *
 * 这个函数原来只有 5 条分支，全部围绕设计规格，**部件计划确认之后就不再给任何指引**，
 * 而那恰好是流程里最长的后半程。补齐它比做一套一步步高亮的引导划算得多：
 * 引导覆盖不了一个跨好几天的流程，而这一行在任何时候都指得出下一格。
 */
export function recommendNextStep(project, downstreamState = null) {
  if (!project) return { workspace: "creative", label: "先创建一个创意项目。" };
  if (project.status === "archived") {
    return { workspace: "creative", label: "项目已归档，仅供查阅；新建项目可继续设计。" };
  }
  if (project.activeDesignRevision === null) {
    return { workspace: "creative", label: "在创意工作区描述你想钩的玩偶。" };
  }
  if (project.status === "design_ready") {
    return { workspace: "design", label: "设计规格已完整，去设计工作区确认这一版修订。" };
  }
  if (project.status !== "design_confirmed") {
    return { workspace: "design", label: "去设计工作区补全缺失的尺寸、颜色和部件。" };
  }
  if (!downstreamState) {
    return { workspace: "parts", label: "设计已确认，去部件工作区规划部件与生成顺序。" };
  }

  const stage = (key) => downstreamState[key] ?? "not-started";
  const parts = (label) => ({ workspace: "parts", label });

  // 设计被改过压着后面每一环：先回去重新确认，不然下游做多少都会再过期一次。
  if (stage("concept") === "stale") {
    return { workspace: "design", label: "设计改过了，先去设计工作区重新确认这一版。" };
  }

  // 阶梯**只往前走一格**：上游没完成就绝不说下游。
  // 模型一个都没有的时候说「去生成图解」，用户找不到那个按钮，只会以为界面坏了。
  if (stage("partPlan") === "stale") return parts("设计改过了，部件计划需要重新确认。");
  if (stage("partPlan") === "not-started") return parts("设计已确认，去部件工作区生成并确认部件计划。");
  if (stage("partPlan") === "in-progress") return parts("部件计划还是草稿，确认它之后才能往下走。");

  if (stage("models") === "stale") return parts("部件计划变了，受影响的部件模型要重新生成或重传。");
  if (stage("models") === "not-started") {
    // 「填轮廓在本机生成」必须写在这里：不写的话，没有建模软件的人会卡死在这一步，
    // 而这条路正是这个项目最不一样的地方。
    return parts("给每个部件一份模型：填一组半径轮廓在本机生成，或上传 GLB。");
  }
  if (stage("models") === "in-progress") return parts("还有部件没有通过门禁的模型，先把它们补齐。");

  if (stage("patterns") === "stale") return parts("模型变了，受影响的图解要重新生成。");
  if (stage("patterns") === "not-started") return parts("模型都过门禁了，去批量生成图解。");
  // 失败的部件还能单独重来，所以说「哪几个」，不说「从头再来」。
  if (stage("patterns") === "in-progress") return parts("还有部件的图解没有生成成功，去部件任务里看是哪几个。");

  // 装配与 BOM 互不依赖：谁没做说谁，都没做时一起说。
  const assembly = stage("assembly");
  const bom = stage("bom");
  if (assembly === "stale" || bom === "stale") return parts("上游变过了，装配说明与线材 BOM 需要重算。");
  if (assembly === "not-started" && bom === "not-started") return parts("图解齐了，可以算线材 BOM 和装配说明了。");
  if (bom !== "ready") return parts("去算一份线材 BOM——它会告诉你每种颜色要买几团。");
  if (assembly !== "ready") return parts("去生成装配说明，把各部件的缝合顺序理出来。");

  return parts("六个阶段都齐了：导出项目包，或开始实物试钩并称重。");
}

export function buildProjectListView({ status, items = [], error = null } = {}) {
  if (status === "loading") {
    return { kind: "loading", message: "正在读取创意项目…" };
  }
  if (status === "failed") {
    return {
      kind: "failed",
      message: `无法读取创意项目：${error instanceof Error ? error.message : String(error)}`,
      retryable: true
    };
  }
  if (!items.length) {
    return { kind: "empty", message: "还没有创意项目。用下面的表单描述一个想法，就能开始。" };
  }
  return {
    kind: "ready",
    active: items.filter((item) => item.status !== "archived"),
    archived: items.filter((item) => item.status === "archived")
  };
}

export const MESSAGE_MAX_LENGTH = 5000;

const LOCAL_PROVIDER_LABEL = "本地研究模拟器";

export function describeProviderLabel(provider) {
  const name = provider?.name ?? "fake";
  return name === "fake" ? LOCAL_PROVIDER_LABEL : name;
}

export function validateMessageDraft(rawContent) {
  const content = String(rawContent ?? "").trim();
  if (!content) return { ok: false, message: "创意消息不能为空，请描述你想钩的玩偶。" };
  if (content.length > MESSAGE_MAX_LENGTH) {
    return { ok: false, message: `创意消息最多 5,000 个字符，当前 ${content.length} 个。` };
  }
  return { ok: true, content };
}

const RECOVERY_BY_CODE = {
  CREATIVE_NETWORK_FAILED: {
    advice: "网络请求没有送达，服务端可能还未收到。重试会复用同一请求 ID，不会重复生成修订。",
    retryMode: "same-request"
  },
  CREATIVE_PROVIDER_TIMEOUT: {
    advice: "本地研究模拟器超时，没有创建新修订。重试会用新的请求 ID 再跑一次。",
    retryMode: "new-request"
  },
  CREATIVE_PROVIDER_FAILED: {
    advice: "本地研究模拟器返回了无法使用的建议，活动修订未改变。重试会用新的请求 ID 再跑一次。",
    retryMode: "new-request"
  },
  DESIGN_REVISION_CONFLICT: {
    advice: "设计已在其他页面更新，先刷新比较两个版本，再决定是否重新提交。",
    retryMode: "refresh"
  },
  INVALID_PROJECT_INPUT: {
    advice: "消息内容不符合要求，请修改后重新发送。",
    retryMode: "edit"
  },
  INVALID_STATE_TRANSITION: {
    advice: "项目已归档，不能继续生成设计建议；可新建项目继续。",
    retryMode: "none"
  }
};

export function describeRecovery(error) {
  const code = error?.code ?? "CREATIVE_REQUEST_FAILED";
  const known = RECOVERY_BY_CODE[code];
  const advice = code === "DESIGN_REVISION_CONFLICT" && Number.isInteger(error?.currentRevision)
    ? `设计已在其他页面更新到修订 ${error.currentRevision}，先刷新比较两个版本，再决定是否重新提交。`
    : known?.advice ?? "请求失败，请稍后重试；重试会使用新的请求 ID。";
  const retryMode = known?.retryMode ?? "new-request";
  return { code, advice, retryMode, reusesRequestId: retryMode === "same-request" };
}

export function buildMessageView(message) {
  const base = {
    id: message?.id ?? null,
    createdAt: message?.createdAt ?? null,
    missingInformation: [],
    providerLabel: null,
    revisionLabel: null,
    recovery: null
  };
  if (message?.role === "user") {
    return { ...base, kind: "user", roleLabel: "你", text: message.content ?? "" };
  }
  if (message?.status === "failed") {
    return {
      ...base,
      kind: "failed",
      roleLabel: LOCAL_PROVIDER_LABEL,
      text: message.error?.message ?? message.content ?? "生成设计建议失败。",
      recovery: describeRecovery(message.error ?? {})
    };
  }
  return {
    ...base,
    kind: "assistant",
    roleLabel: describeProviderLabel(message?.provider),
    text: message?.content ?? "",
    missingInformation: (message?.missingInformation ?? []).slice(0, 3),
    providerLabel: describeProviderLabel(message?.provider),
    revisionLabel: Number.isInteger(message?.designRevision) ? `修订 ${message.designRevision}` : null
  };
}

export function pickRestorableProjectId({ items = [], storedId = null } = {}) {
  const restorable = [...items]
    .filter((item) => item && item.status !== "archived")
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  if (storedId && restorable.some((item) => item.id === storedId)) return storedId;
  return restorable[0]?.id ?? null;
}

async function creativeJson(response) {
  const body = await response.json().catch(() => ({ message: `HTTP ${response.status}` }));
  if (!response.ok) {
    const error = new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
    error.code = body.code ?? "CREATIVE_REQUEST_FAILED";
    error.fieldErrors = Array.isArray(body.fieldErrors) ? body.fieldErrors : [];
    error.currentRevision = body.currentRevision ?? null;
    throw error;
  }
  return body;
}

export const DESIGN_FIELD_SOURCES = [
  "name",
  "promptSummary",
  "targetDimensionsMm",
  "style",
  "pose",
  "difficulty",
  "palette",
  "parts",
  "accessories"
];

const FIELD_SOURCE_LABELS = {
  "user-entered": "用户输入",
  "ai-suggested": "AI 建议",
  "user-confirmed": "用户确认"
};

const DIMENSION_KEYS = ["height", "width", "depth"];
const DIMENSION_LABELS = { height: "高度", width: "宽度", depth: "深度" };
const STYLE_SEPARATOR = /[、,，\n]+/;

export function describeFieldSource(source) {
  return FIELD_SOURCE_LABELS[source] ?? "未标注";
}

export function buildDesignFormState(designSpec) {
  const dimensions = designSpec?.targetDimensionsMm ?? {};
  return {
    name: designSpec?.name ?? "",
    promptSummary: designSpec?.promptSummary ?? "",
    height: dimensions.height === null || dimensions.height === undefined ? "" : String(dimensions.height),
    width: dimensions.width === null || dimensions.width === undefined ? "" : String(dimensions.width),
    depth: dimensions.depth === null || dimensions.depth === undefined ? "" : String(dimensions.depth),
    style: (designSpec?.style ?? []).join("、"),
    pose: designSpec?.pose ?? "",
    difficulty: designSpec?.difficulty ?? "unspecified"
  };
}

function parseStyle(value) {
  return String(value ?? "").split(STYLE_SEPARATOR).map((entry) => entry.trim()).filter(Boolean);
}

function parseDimension(value) {
  const text = String(value ?? "").trim();
  if (!text) return { ok: true, value: null };
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return { ok: false, value: null };
  return { ok: true, value: parsed };
}

export function validateDesignDraft(values) {
  const fieldErrors = [];
  const name = String(values?.name ?? "").trim();
  if (name.length > 100) fieldErrors.push({ path: "name", message: "项目名称最多 100 个字符。" });
  if (String(values?.promptSummary ?? "").trim().length > 2000) {
    fieldErrors.push({ path: "promptSummary", message: "创意摘要最多 2,000 个字符。" });
  }
  for (const key of DIMENSION_KEYS) {
    const parsed = parseDimension(values?.[key]);
    if (!parsed.ok) {
      fieldErrors.push({ path: `targetDimensionsMm.${key}`, message: `${DIMENSION_LABELS[key]}必须是数字。` });
      continue;
    }
    if (parsed.value !== null && (parsed.value < 10 || parsed.value > 2000)) {
      fieldErrors.push({
        path: `targetDimensionsMm.${key}`,
        message: `${DIMENSION_LABELS[key]}必须在 10 至 2,000 毫米之间。`
      });
    }
  }
  const style = parseStyle(values?.style);
  if (style.length > 12) fieldErrors.push({ path: "style", message: "风格标签最多 12 个。" });
  if (style.some((entry) => entry.length > 40)) {
    fieldErrors.push({ path: "style", message: "每个风格标签最多 40 个字符。" });
  }
  if (String(values?.pose ?? "").trim().length > 80) {
    fieldErrors.push({ path: "pose", message: "姿态最多 80 个字符。" });
  }
  return { ok: fieldErrors.length === 0, fieldErrors, firstErrorPath: fieldErrors[0]?.path ?? null };
}

export function validateDesignConfirmation(values, baseSpec) {
  const draft = validateDesignDraft(values);
  const fieldErrors = [...draft.fieldErrors];
  const has = (path) => fieldErrors.some((error) => error.path === path);
  const push = (path, message) => {
    if (!has(path)) fieldErrors.push({ path, message });
  };

  if (!String(values?.name ?? "").trim()) push("name", "确认设计前必须填写项目名称。");
  if (!String(values?.promptSummary ?? "").trim()) push("promptSummary", "确认设计前必须填写创意摘要。");
  for (const key of DIMENSION_KEYS) {
    const parsed = parseDimension(values?.[key]);
    if (parsed.ok && parsed.value === null) {
      push(`targetDimensionsMm.${key}`, `确认设计前必须填写${DIMENSION_LABELS[key]}。`);
    }
  }
  if (!parseStyle(values?.style).length) push("style", "确认设计前至少需要 1 个风格标签。");
  if (!String(values?.pose ?? "").trim()) push("pose", "确认设计前必须填写姿态。");
  if (!(baseSpec?.palette ?? []).length) push("palette", "确认设计前至少需要 1 种颜色。");
  if (!(baseSpec?.parts ?? []).length) push("parts", "确认设计前至少需要 1 个部件。");

  const order = [
    "name",
    "promptSummary",
    ...DIMENSION_KEYS.map((key) => `targetDimensionsMm.${key}`),
    "style",
    "pose",
    "difficulty",
    "palette",
    "parts"
  ];
  fieldErrors.sort((left, right) => order.indexOf(left.path) - order.indexOf(right.path));
  return { ok: fieldErrors.length === 0, fieldErrors, firstErrorPath: fieldErrors[0]?.path ?? null };
}

export function buildDesignSpecPayload(values, baseSpec) {
  const previous = buildDesignFormState(baseSpec);
  const style = parseStyle(values?.style);
  const payload = {
    name: String(values?.name ?? "").trim(),
    promptSummary: String(values?.promptSummary ?? "").trim(),
    targetDimensionsMm: Object.fromEntries(
      DIMENSION_KEYS.map((key) => [key, parseDimension(values?.[key]).value])
    ),
    style,
    pose: String(values?.pose ?? "").trim(),
    difficulty: values?.difficulty ?? "unspecified",
    palette: structuredClone(baseSpec?.palette ?? []),
    parts: structuredClone(baseSpec?.parts ?? []),
    accessories: structuredClone(baseSpec?.accessories ?? []),
    fieldSources: {}
  };

  const editedFields = {
    name: values?.name !== previous.name,
    promptSummary: values?.promptSummary !== previous.promptSummary,
    targetDimensionsMm: DIMENSION_KEYS.some((key) => values?.[key] !== previous[key]),
    style: values?.style !== previous.style,
    pose: values?.pose !== previous.pose,
    difficulty: values?.difficulty !== previous.difficulty,
    palette: false,
    parts: false,
    accessories: false
  };
  for (const field of DESIGN_FIELD_SOURCES) {
    payload.fieldSources[field] = editedFields[field]
      ? "user-entered"
      : baseSpec?.fieldSources?.[field] ?? "user-entered";
  }
  return payload;
}

export const MAX_PARTS = 24;
export const MAX_PALETTE_ENTRIES = 24;

const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const PART_AXES = ["x", "y", "z"];

export const PART_TEMPLATES = [
  { key: "head", name: "头部", quantity: 1, mainAxis: "y", startSide: "negative" },
  { key: "body", name: "身体", quantity: 1, mainAxis: "y", startSide: "negative" },
  { key: "arm", name: "手臂", quantity: 2, mainAxis: "y", startSide: "negative" },
  { key: "leg", name: "腿部", quantity: 2, mainAxis: "y", startSide: "negative" },
  { key: "ear", name: "耳朵", quantity: 2, mainAxis: "y", startSide: "negative" },
  { key: "tail", name: "尾巴", quantity: 1, mainAxis: "z", startSide: "negative" }
];

export function makeUniqueSlug(name, existingIds = []) {
  const taken = new Set(existingIds);
  let base = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^[^a-z]+/, "")
    .slice(0, 40);
  if (!SLUG_PATTERN.test(base)) base = "part";
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const candidate = `${base.slice(0, 40 - String(suffix).length - 1)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 30)}-${taken.size + 1}`;
}

function makeUniqueName(name, existingNames = []) {
  const taken = new Set(existingNames);
  if (!taken.has(name)) return name;
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const candidate = `${name} ${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${name} ${taken.size + 1}`;
}

export function buildPartFromTemplate(template, parts = [], palette = []) {
  const name = makeUniqueName(template.name, parts.map((item) => item.name));
  return {
    id: makeUniqueSlug(template.key, parts.map((item) => item.id)),
    name,
    quantity: template.quantity,
    targetDimensionsMm: { x: null, y: null, z: null },
    mainAxis: template.mainAxis,
    startSide: template.startSide,
    paletteId: palette[0]?.id ?? null,
    construction: "crochet"
  };
}

// 成对部件的默认建议是加数量而不是复制模型记录（PRD A-09 子任务 4）。
// 这里只决定“默认建议”，界面同时保留另一个动作，用户可以推翻。
const PAIRED_PART_HINTS = [
  "arm", "leg", "ear", "hand", "foot", "wing", "horn", "paw",
  "手臂", "手", "腿", "脚", "耳", "翅", "角", "爪"
];

function looksPaired(part) {
  const haystack = `${part.id ?? ""} ${part.name ?? ""}`.toLowerCase();
  return PAIRED_PART_HINTS.some((hint) => haystack.includes(hint));
}

export function planPartDuplication(source, parts = []) {
  if (source.construction === "crochet" && looksPaired(source) && source.quantity < 20) {
    return {
      mode: "increase-quantity",
      quantity: source.quantity + 1,
      reason: `“${source.name}”是钩织部件，对称件用数量表达；数量将改为 ${source.quantity + 1}，不会创建第二条模型记录。`
    };
  }
  const name = makeUniqueName(source.name, parts.map((item) => item.name));
  return {
    mode: "new-part",
    reason: `已复制“${source.name}”为独立部件。`,
    part: {
      ...structuredClone(source),
      id: makeUniqueSlug(source.id, parts.map((item) => item.id)),
      name,
      quantity: 1
    }
  };
}

export function planPaletteRemoval(paletteId, parts = []) {
  const referencedBy = parts.filter((item) => item.paletteId === paletteId).map((item) => item.name);
  if (!referencedBy.length) {
    return { ok: true, referencedBy: [], message: "该颜色未被任何部件引用，可以直接删除。" };
  }
  return {
    ok: false,
    referencedBy,
    message: `${referencedBy.join("、")} 仍在使用这种颜色，请先改成其他颜色或取消删除。`
  };
}

export function normalizeHex(value) {
  const text = String(value ?? "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(text)) {
    return `#${text.toLowerCase().split("").map((channel) => channel + channel).join("")}`;
  }
  if (/^[0-9a-f]{6}$/i.test(text)) return `#${text.toLowerCase()}`;
  return null;
}

export function validatePartsAndPalette({ parts = [], palette = [] } = {}) {
  const fieldErrors = [];
  if (palette.length > MAX_PALETTE_ENTRIES) {
    fieldErrors.push({ path: "palette", message: `项目调色板最多 ${MAX_PALETTE_ENTRIES} 种颜色。` });
  }
  const colorIds = new Set();
  palette.forEach((color, index) => {
    if (!SLUG_PATTERN.test(color.id ?? "")) {
      fieldErrors.push({ path: `palette[${index}].id`, message: "颜色 ID 必须以小写字母开头，只含小写字母、数字和连字符。" });
    } else if (colorIds.has(color.id)) {
      fieldErrors.push({ path: `palette[${index}].id`, message: "颜色 ID 不能重复。" });
    } else {
      colorIds.add(color.id);
    }
    const label = String(color.label ?? "");
    if (label.length < 1 || label.length > 40) {
      fieldErrors.push({ path: `palette[${index}].label`, message: "颜色名称必须为 1 至 40 个字符。" });
    }
    if (!normalizeHex(color.hex)) {
      fieldErrors.push({ path: `palette[${index}].hex`, message: "颜色值必须使用 #RRGGBB 格式。" });
    }
  });

  if (parts.length > MAX_PARTS) {
    fieldErrors.push({ path: "parts", message: `项目最多 ${MAX_PARTS} 种部件。` });
  }
  const partIds = new Set();
  const partNames = new Set();
  parts.forEach((item, index) => {
    if (!SLUG_PATTERN.test(item.id ?? "")) {
      fieldErrors.push({ path: `parts[${index}].id`, message: "部件 ID 必须以小写字母开头，只含小写字母、数字和连字符。" });
    } else if (partIds.has(item.id)) {
      fieldErrors.push({ path: `parts[${index}].id`, message: "部件 ID 不能重复。" });
    } else {
      partIds.add(item.id);
    }
    const name = String(item.name ?? "");
    if (name.length < 1 || name.length > 80) {
      fieldErrors.push({ path: `parts[${index}].name`, message: "部件名称必须为 1 至 80 个字符。" });
    } else if (partNames.has(name)) {
      fieldErrors.push({ path: `parts[${index}].name`, message: "部件名称不能重复。" });
    } else {
      partNames.add(name);
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 20) {
      fieldErrors.push({ path: `parts[${index}].quantity`, message: "部件数量必须为 1 至 20 的整数。" });
    }
    for (const axis of PART_AXES) {
      const dimension = item.targetDimensionsMm?.[axis] ?? null;
      if (dimension !== null && (!Number.isFinite(dimension) || dimension < 10 || dimension > 2000)) {
        fieldErrors.push({
          path: `parts[${index}].targetDimensionsMm.${axis}`,
          message: `部件 ${axis.toUpperCase()} 尺寸必须为空或 10 至 2,000 毫米。`
        });
      }
    }
    if (item.mainAxis !== null && !PART_AXES.includes(item.mainAxis)) {
      fieldErrors.push({ path: `parts[${index}].mainAxis`, message: "主轴必须是 X、Y 或 Z。" });
    }
    if (item.startSide !== null && !["positive", "negative"].includes(item.startSide)) {
      fieldErrors.push({ path: `parts[${index}].startSide`, message: "起针端必须是正向端或负向端。" });
    }
    if (item.paletteId !== null && !colorIds.has(item.paletteId)) {
      fieldErrors.push({ path: `parts[${index}].paletteId`, message: "部件引用的项目颜色不存在。" });
    }
    if (!["crochet", "accessory"].includes(item.construction)) {
      fieldErrors.push({ path: `parts[${index}].construction`, message: "部件类型必须是钩织部件或非钩织辅料。" });
    }
  });

  return { ok: fieldErrors.length === 0, fieldErrors, firstErrorPath: fieldErrors[0]?.path ?? null };
}

export function describeConfirmState(designSpec) {
  if (!designSpec) {
    return { confirmed: false, label: "尚无设计修订", mark: "—", detail: "先在创意工作区生成或手工保存一版设计。" };
  }
  if (designSpec.status === "confirmed") {
    return {
      confirmed: true,
      label: "已确认",
      mark: "✓",
      detail: `修订 ${designSpec.revision} 已于 ${designSpec.confirmedAt} 锁定。`
    };
  }
  return {
    confirmed: false,
    label: "草稿（未确认）",
    mark: "○",
    detail: `修订 ${designSpec.revision} 仍是草稿，确认后才会锁定。`
  };
}

const PART_TASK_STATUS_LABELS = {
  draft: { label: "草稿", mark: "○", tone: "neutral" },
  "awaiting-confirmation": { label: "待确认", mark: "!", tone: "attention" },
  queued: { label: "已排队", mark: "…", tone: "running" },
  running: { label: "进行中", mark: "◐", tone: "running" },
  succeeded: { label: "已完成", mark: "✓", tone: "ready" },
  failed: { label: "失败", mark: "×", tone: "error" },
  cancelled: { label: "已取消", mark: "—", tone: "muted" }
};

const PART_TASK_PROVIDER_LABELS = {
  "manual-upload": "手工上传本机模型"
};

// 状态机的镜像。界面只提供合法迁移，不去试探服务端会不会接受。
const PART_TASK_TRANSITIONS = {
  draft: ["awaiting-confirmation", "cancelled"],
  "awaiting-confirmation": ["queued", "draft", "cancelled"],
  queued: ["running", "failed", "cancelled"],
  running: ["failed", "cancelled"],
  succeeded: [],
  failed: ["draft", "cancelled"],
  cancelled: ["draft"]
};

const PART_TASK_ACTION_LABELS = {
  draft: "退回草稿",
  "awaiting-confirmation": "准备提交",
  queued: "确认并排队",
  running: "标记为进行中",
  failed: "标记为失败",
  cancelled: "取消"
};

export function describePartTaskStatus(status) {
  return PART_TASK_STATUS_LABELS[status] ?? { label: "未知状态", mark: "?", tone: "neutral" };
}

export function nextTaskActions(task) {
  return (PART_TASK_TRANSITIONS[task?.status] ?? []).map((status) => ({
    status,
    label: PART_TASK_ACTION_LABELS[status] ?? status
  }));
}

export function buildTaskSubmissionSummary({ plan, provider = "manual-upload" } = {}) {
  const parts = (plan?.parts ?? []).filter((part) => part.construction !== "accessory");
  const skipped = (plan?.parts ?? []).filter((part) => part.construction === "accessory");
  return {
    planLabel: `部件计划修订 ${plan?.revision ?? "?"}`,
    provider: PART_TASK_PROVIDER_LABELS[provider] ?? provider,
    // Phase B 只接手工上传，不调用任何付费服务，费用信息必须如实说明。
    costLabel: "本阶段不产生费用",
    parts: parts.map((part) => ({
      id: part.id,
      name: part.name,
      quantity: part.quantity,
      gaugeWarning: part.gaugeWarning ?? null
    })),
    skipped: skipped.map((part) => ({ id: part.id, name: part.name })),
    skippedNotice: skipped.length
      ? `${skipped.length} 个非钩织辅料不会创建模型任务。`
      : null
  };
}

export function buildPartTaskView({ status, items = [], error = null, plan = null } = {}) {
  if (!plan || plan.status !== "confirmed") {
    return { kind: "needs-plan", message: "请先确认一版部件计划，再创建部件任务。" };
  }
  if (status === "loading") return { kind: "loading", message: "正在读取部件任务…" };
  if (status === "failed") {
    return {
      kind: "failed",
      message: `无法读取部件任务：${error instanceof Error ? error.message : String(error)}`,
      retryable: true
    };
  }
  if (!items.length) {
    return { kind: "empty", message: "还没有部件任务。为已确认的部件计划创建一批任务即可开始。" };
  }

  const namesById = new Map((plan.parts ?? []).map((part) => [part.id, part.name]));
  const decorate = (task) => ({
    task,
    // 认不出的部件回退到 id，绝不显示空白让用户猜。
    partName: namesById.get(task.partId) ?? task.partId,
    state: describePartTaskStatus(task.status),
    actions: nextTaskActions(task),
    canBindModel: ["queued", "running"].includes(task.status),
    stale: Boolean(task.invalidation?.stale),
    modelStale: Boolean(task.invalidation?.modelStale),
    staleMessage: task.invalidation?.stale
      ? (task.invalidation.messages ?? []).filter(Boolean).join(" ") || "上游已经改动，这个结果不再可信。"
      : null
  });

  const current = items.filter((task) => task.partPlanRevision === plan.revision).map(decorate);
  const superseded = items.filter((task) => task.partPlanRevision !== plan.revision).map(decorate);
  // 过期的成功结果不算完成：它对应的已经不是现在这一版部件了。
  const succeeded = current.filter((item) => item.task.status === "succeeded" && !item.stale).length;
  const failed = current.filter((item) => item.task.status === "failed").length;
  const staleCount = current.filter((item) => item.stale).length;

  return {
    kind: "ready",
    current,
    superseded,
    progress: { total: current.length, succeeded, failed, pending: current.length - succeeded - failed },
    progressLabel: `${current.length} 个部件任务：${succeeded} 个已完成，${failed} 个失败。`,
    allSucceeded: current.length > 0 && succeeded === current.length,
    staleCount,
    staleNotice: staleCount
      ? `有 ${staleCount} 个部件任务已过期，需要照最新的部件计划重新生成模型。`
      : null,
    supersededNotice: superseded.length
      ? `有 ${superseded.length} 个任务属于更早的部件计划修订，已单独归类。`
      : null
  };
}

// 部件计划自己的过期横幅。原因文案由服务端给，界面不重新编一套说法。
export function describePlanInvalidation(plan) {
  if (!plan?.invalidation?.stale) return null;
  const messages = (plan.invalidation.messages ?? []).filter(Boolean);
  return messages.length ? messages.join(" ") : "上游已经改动，这份部件计划需要重新确认。";
}

// ---- C-10：模型与图解工作区 ----

// V2-FR-07 的五档。文字标签是主要信息，符号和颜色只是辅助。
const GATE_OUTCOME_LABELS = {
  generatable: { label: "可生成", mark: "✓", tone: "ready" },
  "repair-and-recheck": { label: "需修复后重检", mark: "!", tone: "warn" },
  resplit: { label: "需重新拆件", mark: "!", tone: "warn" },
  regenerate: { label: "需重新生成模型", mark: "!", tone: "warn" },
  unsupported: { label: "当前不支持", mark: "×", tone: "muted" }
};

const SOURCE_UNIT_LABELS = { meter: "米", centimeter: "厘米", millimeter: "毫米", unknown: "未指定" };

export function describeGateOutcome(outcome) {
  return GATE_OUTCOME_LABELS[outcome] ?? { label: "未知结论", mark: "?", tone: "neutral" };
}

export function describeSourceUnit(unit) {
  return SOURCE_UNIT_LABELS[unit] ?? "未指定";
}

export function buildModelAssetView({ status, items = [], error = null, planConfirmed = false } = {}) {
  if (!planConfirmed) {
    return { kind: "needs-plan", message: "请先确认一版部件计划，模型是照着它拆的。" };
  }
  if (status === "loading") return { kind: "loading", message: "正在读取模型…" };
  if (status === "failed") {
    return {
      kind: "failed",
      message: `无法读取模型：${error instanceof Error ? error.message : String(error)}`,
      retryable: true
    };
  }
  if (!items.length) {
    return { kind: "empty", message: "还没有模型。上传一个 GLB 或 glTF，系统会按对象拆成部件。" };
  }

  const assets = items.map((asset) => {
    const parts = (asset.parts ?? []).map((part) => ({
      part,
      // 认不出的部件回退到对象名，绝不显示空白让用户猜。
      partLabel: part.partId ?? part.objectName,
      gate: describeGateOutcome(part.gate?.outcome),
      // 不通过的原因直接摆在这一行上，用户不用再点进去找。
      reason: part.gate?.outcome === "generatable"
        ? null
        : (part.gate?.reasons ?? []).filter(Boolean).join(" ") || "没有通过可钩织性检查。"
    }));
    const unmappedObjects = asset.manifest?.unmapped?.objects ?? [];
    const confirmed = Boolean(asset.confirmedAt);
    return {
      asset,
      parts,
      blockedCount: parts.filter((entry) => entry.part.gate?.outcome !== "generatable").length,
      unitLabel: describeSourceUnit(asset.manifest?.sourceUnit),
      unmappedObjects,
      unmappedMaterials: asset.manifest?.unmapped?.materials ?? [],
      unmappedNotice: unmappedObjects.length
        ? `有 ${unmappedObjects.length} 个对象没有对应部件，请手工指定后再确认。`
        : null,
      confirmed,
      // 还有未映射对象时不该让用户点确认——服务端也会拒绝，但界面不该先给希望。
      canConfirm: !confirmed && unmappedObjects.length === 0,
      readyLabel: asset.readyForPattern
        ? "可进入图解"
        : confirmed
          ? "已确认，但仍有部件不可生成"
          : "待确认"
    };
  });

  return {
    kind: "ready",
    assets,
    readyCount: assets.filter((entry) => entry.asset.readyForPattern).length
  };
}

export function buildNormalizationComparisonView(comparison) {
  if (!comparison) return { kind: "empty", rows: [], totalDropped: 0, axisNotice: null };
  const rows = (comparison.objects ?? []).map((object) => ({
    ...object,
    // 转换真正改变了什么，必须逐条说清楚，而不是只给一句"已标准化"。
    changeNotice: object.droppedDegenerateTriangles > 0
      ? `丢弃了 ${object.droppedDegenerateTriangles} 个面积为零的三角形，它们是编码产物而不是几何。`
      : null,
    shellNotice: object.shellCount > 1
      ? `这个对象里有 ${object.shellCount} 个互不相连的连通体。`
      : null
  }));
  return {
    kind: "ready",
    rows,
    unitLabel: `${describeSourceUnit(comparison.sourceUnit)}（1 单位 = ${comparison.unitScaleToMm} 毫米）`,
    axisConverted: Boolean(comparison.axisConverted),
    axisNotice: comparison.axisConverted
      ? `源文件是 ${String(comparison.sourceUpAxis).toUpperCase()} 轴向上，已统一转成 Y 轴向上。`
      : null,
    totalDropped: rows.reduce((total, row) => total + (row.droppedDegenerateTriangles ?? 0), 0)
  };
}

const BATCH_OUTCOME_LABELS = {
  submitted: "已提交",
  replayed: "已在进行",
  skipped: "已跳过"
};

export function buildPatternBatchView(result, { partNames = {} } = {}) {
  const items = result?.items ?? [];
  const rows = items.map((item) => ({
    ...item,
    partName: partNames[item.partId] ?? item.partId,
    outcomeLabel: BATCH_OUTCOME_LABELS[item.outcome] ?? item.outcome,
    reason: item.reason ?? null
  }));
  const submitted = result?.submitted ?? 0;
  const replayed = result?.replayed ?? 0;
  const skipped = result?.skipped ?? 0;
  return {
    rows,
    allSkipped: rows.length > 0 && skipped === rows.length,
    summary: `${submitted} 个已提交，${replayed} 个已在进行，${skipped} 个被跳过。`
  };
}

const WEIGHING_STATUS_LABELS = {
  "pending-review": { label: "待复核", mark: "○", tone: "neutral" },
  accepted: { label: "已采信", mark: "✓", tone: "ready" },
  rejected: { label: "已否决", mark: "×", tone: "muted" }
};

const OUTCOME_LABELS = { completed: "已钩完", blocked: "中途停下" };

const SEAMING_LABELS = { true: "含缝合用线", false: "不含缝合用线" };

/** 有符号百分比的**文字**表达。颜色只是冗余，符号和数字必须在文本里。 */
function formatErrorPercent(value) {
  if (value === null || value === undefined) return null;
  const sign = value > 0 ? "+" : value < 0 ? "−" : "±";
  return `${sign}${Math.abs(value).toFixed(2)}%`;
}

function formatGrams(value) {
  return value === null || value === undefined ? null : `${value} g`;
}

/**
 * 估算 / 实际 / 误差三列（E-09）。
 *
 * 页面**只摆不算**：每个数都直接来自 `/trial-weighings/:n` 返回的 comparison。
 * 这里自己算一次误差，就等于给了页面、PDF、JSON 之外的第四份真相——
 * 而计划 §9 把「三处各算一遍」列为头号风险。
 *
 * 空值一律用**文字**说明为什么空，不用一个「—」把两种完全不同的情况混在一起：
 * 「还没有估算」和「口径对不上所以不给误差」对用户意味着不同的下一步。
 */
export function buildWeighingComparisonView(report) {
  const comparison = report?.comparison ?? null;
  if (!comparison) {
    return { state: "—", comparable: false, rows: [], stuffing: null, total: null, notice: "还没有称重记录。" };
  }
  if (!comparison.comparable) {
    return {
      state: "无法比较",
      comparable: false,
      rows: [],
      stuffing: null,
      total: null,
      notice: comparison.reason
    };
  }

  const rows = comparison.colors.map((entry) => ({
    label: entry.colorCode ?? entry.paletteId,
    estimated: formatGrams(entry.estimatedGrams) ?? "尚无估算",
    actual: formatGrams(entry.actualGrams) ?? "未称",
    rework: entry.reworkGrams ? `返工另计 ${entry.reworkGrams} g` : null,
    scope: SEAMING_LABELS[String(entry.includesSeaming)] ?? "口径未声明",
    error: formatErrorPercent(entry.errorPercent) ?? "无法比较",
    // 颜色只是冗余：偏高 / 偏低 / 持平这几个字已经在文本里了。
    errorTone: entry.errorPercent === null || entry.errorPercent === undefined
      ? "muted"
      : entry.errorPercent > 0 ? "over" : entry.errorPercent < 0 ? "under" : "even",
    errorLabel: entry.errorPercent === null || entry.errorPercent === undefined
      ? "无法比较"
      : entry.errorPercent > 0 ? "实际偏高" : entry.errorPercent < 0 ? "实际偏低" : "持平",
    notes: entry.notes ?? []
  }));

  const stuffing = comparison.stuffing
    ? {
      label: `填充棉（${comparison.stuffing.stuffingLevel}）`,
      estimated: formatGrams(comparison.stuffing.estimatedGrams) ?? "尚无估算",
      actual: formatGrams(comparison.stuffing.actualGrams) ?? "未称",
      error: formatErrorPercent(comparison.stuffing.errorPercent) ?? "无法比较",
      notes: comparison.stuffing.notes ?? []
    }
    : null;

  const total = {
    estimated: formatGrams(comparison.total.estimatedGrams) ?? "尚无估算",
    actual: formatGrams(comparison.total.actualGrams) ?? "未称",
    error: formatErrorPercent(comparison.total.errorPercent) ?? "无法比较",
    // 合计不完整时必须说出来：少一项的合计是另一个数。
    partial: Boolean(comparison.total.partial)
  };

  return {
    state: total.error,
    comparable: true,
    rows,
    stuffing,
    total,
    notice: total.partial ? "有条目无法比较，合计只给出实际值。" : null
  };
}

/** 称重记录清单。样本数只数已采信的——保存成功不等于采信。 */
export function buildWeighingListView({ status, listing = null, error = null } = {}) {
  if (status === "loading") return { state: "加载中", rows: [], summary: "正在读取称重记录…" };
  if (status === "error") {
    return { state: "读不到", rows: [], summary: error?.message ?? "读取称重记录失败。" };
  }
  const items = listing?.items ?? [];
  const rows = items.map((item) => {
    const badge = WEIGHING_STATUS_LABELS[item.status] ?? { label: item.status, mark: "?", tone: "neutral" };
    return {
      revision: item.revision,
      mark: badge.mark,
      statusLabel: badge.label,
      tone: badge.tone,
      outcomeLabel: OUTCOME_LABELS[item.outcome] ?? item.outcome,
      testerName: item.testerName,
      weighedAt: item.weighedAt,
      bomRevision: item.bomRevision
    };
  });
  const accepted = listing?.acceptedCount ?? 0;
  const errors = listing?.errors ?? null;
  return {
    state: rows.length ? `${rows.length} 条 · 已采信 ${accepted}` : "尚无记录",
    rows,
    summary: rows.length === 0
      ? "还没有称重记录。"
      : errors && errors.sampleCount > 0
        ? `已采信 ${accepted} 条，其中 ${errors.sampleCount} 条可比，`
          + `平均绝对误差 ${errors.meanAbsoluteErrorPercent}%。`
        : `已采信 ${accepted} 条；还没有可比的样本（估算尚无依据）。`
  };
}

/**
 * 校准建议的只读呈现。
 *
 * 最要紧的是把「推不出什么」摆在和「推出了什么」同样显眼的位置：
 * 整件称重解不出四个针法系数，不写出来，读的人会以为是忘了做。
 */
export function buildCalibrationSuggestionView(suggestion) {
  if (!suggestion) {
    return { state: "—", groups: [], cannotSeparate: null, summary: "还没有校准建议。" };
  }

  const groups = (suggestion.groups ?? []).map((group) => ({
    scope: SEAMING_LABELS[String(group.includesSeaming)],
    materialProfileId: group.materialProfileId,
    sampleCount: group.sampleCount,
    blended: group.blendedGramsPerStitch
      ? `${group.blendedGramsPerStitch.value} 克/针（${group.blendedGramsPerStitch.sampleCount} 个样本）`
      : "样本不足，暂不给出",
    correction: group.correctionFactor
      ? `×${group.correctionFactor.value}（平均绝对误差 ${group.correctionFactor.meanAbsoluteErrorPercent}%）`
      : "算不出（缺估算）",
    missing: group.missing ?? []
  }));

  return {
    state: groups.some((group) => group.sampleCount >= 2)
      ? `${suggestion.basedOn?.sampleCount ?? 0} 个样本`
      : "样本不足",
    groups,
    cannotSeparate: suggestion.cannotSeparate
      ? {
        keys: suggestion.cannotSeparate.keys.join("、"),
        reason: suggestion.cannotSeparate.reason
      }
      : null,
    // 采纳是人的动作：把建议抄进系数表并写上来源。页面只呈现，不提供「一键采纳」。
    summary: "这些是建议，不是系数。要让它生效，需要人工把它填进系数表并写明来源。"
  };
}

/**
 * 称重表单的初始状态。
 *
 * 重量与口径一律留空——那几样只有拿着秤的人知道（ADR-006 第 1、2 条）。
 * 尤其**不替用户从起止重量算消耗量**：自动相减会把一次抄错的剩余重量
 * 变成一个看起来完全正常的消耗量，而那正是这份记录里唯一能发现抄错的地方。
 */
export function buildWeighingFormState(context) {
  return {
    lockedInputs: context?.lockedInputs ?? null,
    unmappedColors: context?.unmappedColors ?? [],
    colors: (context?.colors ?? []).map((entry) => ({
      paletteId: entry.paletteId,
      materialProfileId: entry.materialProfileId,
      label: entry.colorCode ?? entry.paletteId,
      startGrams: "",
      remainingGrams: "",
      consumedGrams: "",
      includesSeaming: null,
      reworkGrams: ""
    }))
  };
}

const numericField = (value) => {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * 把表单值摆成请求体。**不做任何补全**：漏填的字段原样留空，
 * 让服务端的契约去拒绝并说明缺什么——在这里补一个默认值，
 * 等于替记录者声明了一件他没说过的事。
 */
export function buildWeighingPayload(form, meta = {}) {
  return {
    testerName: meta.testerName ?? "",
    scale: {
      precisionGrams: numericField(meta.precisionGrams ?? ""),
      model: meta.scaleModel ?? ""
    },
    colors: (form?.colors ?? []).map((entry) => ({
      paletteId: entry.paletteId,
      materialProfileId: entry.materialProfileId,
      startGrams: numericField(entry.startGrams),
      remainingGrams: numericField(entry.remainingGrams),
      consumedGrams: numericField(entry.consumedGrams),
      consumedMetres: null,
      includesSeaming: entry.includesSeaming,
      reworkGrams: numericField(entry.reworkGrams)
    })),
    stuffing: numericField(meta.stuffingGrams ?? "") === null
      ? null
      : {
        consumedGrams: numericField(meta.stuffingGrams),
        stuffingLevel: meta.stuffingLevel ?? "standard"
      },
    outcome: meta.outcome ?? "completed",
    notes: meta.notes ?? ""
  };
}

const PACKAGE_AREA_LABELS = {
  patterns: "图解",
  assembly: "装配说明",
  bom: "线材包",
  palette: "调色板"
};

/**
 * 把 `/package.json` 那一份包摆成页面上的一小块（D-11）。
 *
 * 页面、PDF、ZIP 读的是同一份包，所以这里也只做「摆」，不做「算」：
 * 一旦这里自己推一次「够不够完整」，页面就会有机会和 PDF 说得不一样。
 */
export function buildProjectPackageView({ status, package: pkg = null, error = null } = {}) {
  if (status === "loading") return { state: "加载中", rows: [], summary: "正在检查项目包内容…", canExport: false };
  if (status === "error") {
    return {
      state: "读不到",
      rows: [],
      summary: error?.message ?? "读取项目包失败。",
      canExport: false
    };
  }
  if (!pkg) return { state: "—", rows: [], summary: "还没有检查过项目包内容。", canExport: false };

  const rows = (pkg.completeness?.missing ?? []).map((gap) => ({
    area: PACKAGE_AREA_LABELS[gap.area] ?? gap.area,
    level: gap.level,
    // blocking 和 advisory 在页面上必须一眼分得开：前者是「照着做不出来」，
    // 后者是「做得出来但有一处要留意」。
    mark: gap.level === "blocking" ? "×" : "!",
    tone: gap.level === "blocking" ? "blocked" : "neutral",
    reason: gap.reason
  }));

  const blocking = rows.filter((row) => row.level === "blocking").length;
  return {
    state: pkg.completeness?.complete ? "内容完整" : `缺 ${blocking} 项`,
    rows,
    summary: pkg.completeness?.complete
      ? `图解 ${pkg.patterns?.length ?? 0} 份`
        + `${pkg.assembly ? `　装配第 ${pkg.assembly.revision} 版` : ""}`
        + `${pkg.bom ? `　BOM 第 ${pkg.bom.revision} 版（置信 ${pkg.bom.confidence}）` : ""}`
      : "这份项目包并不完整，导出的是草稿。",
    // 一份图解都没有就没什么可导的；其余情况允许导草稿（计划退出门槛第 14 条）。
    canExport: (pkg.patterns?.length ?? 0) > 0
  };
}

const CONCEPT_ROLE_LABELS = {
  primary: "主参考图",
  front: "正面视图",
  side: "侧面视图",
  back: "背面视图",
  other: "其他视图"
};

const CONCEPT_STATUS_LABELS = {
  candidate: { label: "候选", mark: "○", tone: "neutral" },
  selected: { label: "已选择", mark: "✓", tone: "ready" },
  rejected: { label: "已拒绝", mark: "×", tone: "muted" }
};

export function describeConceptRole(role) {
  return CONCEPT_ROLE_LABELS[role] ?? CONCEPT_ROLE_LABELS.other;
}

export function describeConceptStatus(status) {
  return CONCEPT_STATUS_LABELS[status] ?? { label: "未知状态", mark: "?", tone: "neutral" };
}

export function describeConceptSource(asset) {
  if (asset?.source !== "provider" || !asset.provider) return "你上传的";
  // seed 为 null 时**不要印出「seed null」**：那读起来像个 bug，
  // 而它其实是一条确定的信息——这家厂商不支持复现。说出来比印一个 null 有用。
  const seed = asset.provider.seed === null
    ? "该厂商不支持复现"
    : `seed ${asset.provider.seed}`;
  return `${describeProviderLabel(asset.provider)} · ${seed}`;
}

export function buildConceptGalleryView({ status, items = [], error = null, confirmedRevision = null } = {}) {
  if (confirmedRevision === null) {
    return {
      kind: "needs-design",
      message: "请先在下方确认一版设计规格，概念图需要挂在已确认的设计上。"
    };
  }
  if (status === "loading") return { kind: "loading", message: "正在读取概念图…" };
  if (status === "failed") {
    return {
      kind: "failed",
      message: `无法读取概念图：${error instanceof Error ? error.message : String(error)}`,
      retryable: true
    };
  }
  if (!items.length) {
    return { kind: "empty", message: "还没有概念图。可以上传自己的设计图，或让本地研究模拟器生成候选。" };
  }
  // 已经不代表当前设计的图单独归入过期分组，而不是混在候选里。
  // 服务端会推导 invalidation；没有它时退回按设计修订比较，语义一致。
  const isStale = (item) => item.invalidation
    ? Boolean(item.invalidation.stale)
    : item.designRevision !== confirmedRevision;
  const current = items.filter((item) => !isStale(item));
  const stale = items.filter(isStale);
  const selected = current.filter((item) => item.status === "selected");
  const needsReselection = stale.filter(
    (item) => item.invalidation?.requiresReselection ?? item.status === "selected"
  );
  return {
    kind: "ready",
    selected,
    candidates: current.filter((item) => item.status === "candidate"),
    rejected: current.filter((item) => item.status === "rejected"),
    stale,
    hasSelection: selected.length > 0,
    selectionNotice: selected.length
      ? null
      : "还没有选择主参考图；部件计划需要先确定用哪一张。",
    // 过期的已选图必须说清楚要重新确认，不能只说"还没选图"，
    // 否则用户不知道自己之前的选择去哪了。
    reselectionNotice: needsReselection.length
      ? "设计已经改动，之前选定的概念图已过期，请为当前设计重新确认一张。"
      : null,
    staleNotice: stale.length
      ? `有 ${stale.length} 张概念图已不对应当前设计，已单独归类。`
      : null
  };
}

export const DOWNSTREAM_STAGES = [
  { key: "concept", label: "创意与设计" },
  { key: "partPlan", label: "部件方案" },
  { key: "models", label: "三维模型" },
  { key: "patterns", label: "钩织图纸" },
  { key: "assembly", label: "装配说明" },
  { key: "bom", label: "线材 BOM" }
];

// Phase A 之后的阶段都还没有产出，措辞只描述"是否开始"和"是否需要重做"，
// 不使用"已通过""已验证"这类会让用户误以为结果已经可信的表述。
const DOWNSTREAM_STATUS_LABELS = {
  "not-started": "未开始",
  "in-progress": "进行中",
  "ready": "可继续",
  "stale": "已过期"
};

export function describeDownstreamStage(stageKey, state) {
  const stage = DOWNSTREAM_STAGES.find((entry) => entry.key === stageKey);
  return {
    key: stageKey,
    stageLabel: stage?.label ?? stageKey,
    state,
    statusLabel: DOWNSTREAM_STATUS_LABELS[state] ?? "未知"
  };
}

export function describeTrustState(project) {
  const active = project?.activeDesignRevision ?? null;
  const confirmed = project?.confirmedDesignRevision ?? null;
  if (active === null) {
    return { key: "none", label: "尚无设计", detail: "还没有任何设计修订。" };
  }
  if (confirmed === null) {
    return { key: "draft", label: "草稿", detail: `修订 ${active} 尚未确认。` };
  }
  if (confirmed === active) {
    return { key: "confirmed", label: "已确认", detail: `修订 ${active} 已确认并锁定。` };
  }
  return {
    key: "needs-reconfirmation",
    label: "需要重新确认",
    detail: `修订 ${active} 是新草稿；已确认的修订 ${confirmed} 仍可查看。`
  };
}

/**
 * 项目总览。
 *
 * `overview` 是总览端点（`GET .../overview`）的返回值。**它优先于项目记录里那份**：
 * 记录里持久化的 `downstreamState` 只推导 `concept`，别的五项永远停在 not-started
 * （`nextDownstreamState` 只算 concept，其余原样带过）。真正的六阶段状态是
 * `deriveDownstreamState` 读时推出来的，而它只出现在总览端点上。
 *
 * 实测过：部件计划已确认时，记录里写的是 `not-started`，端点推出来的是 `ready`——
 * 界面读前一份，于是进度列表对一件已经做完的事说「未开始」。
 *
 * 拿不到端点数据时退回记录里那份而不是留空：一份不完整的进度列表，
 * 仍然好过一片空白。
 */
export function buildProjectOverview(project, overview = null) {
  if (!project) {
    return {
      statusLabel: "未选择项目",
      trust: describeTrustState(null),
      nextStep: recommendNextStep(null),
      confirmedLabel: "尚未确认",
      draftLabel: "尚无草稿",
      downstream: DOWNSTREAM_STAGES.map((stage) => describeDownstreamStage(stage.key, "not-started"))
    };
  }
  const downstreamState = overview?.downstreamState ?? project.downstreamState ?? null;
  return {
    statusLabel: describeProjectStatus(project.status).label,
    trust: describeTrustState(project),
    nextStep: recommendNextStep(project, downstreamState),
    confirmedLabel: project.confirmedDesignRevision === null
      ? "尚未确认"
      : `修订 ${project.confirmedDesignRevision}`,
    draftLabel: project.activeDesignRevision === null
      ? "尚无草稿"
      : `修订 ${project.activeDesignRevision}`,
    downstream: DOWNSTREAM_STAGES.map((stage) => describeDownstreamStage(
      stage.key,
      downstreamState?.[stage.key] ?? "not-started"
    ))
  };
}

export function buildRevisionHistoryView(items = [], { activeRevision = null, confirmedRevision = null, viewingRevision = null } = {}) {
  const rows = [...items]
    .sort((left, right) => right.revision - left.revision)
    .map((item) => {
      const isActive = item.revision === activeRevision;
      const isConfirmed = item.revision === confirmedRevision;
      const isViewing = item.revision === viewingRevision;
      const badges = [];
      if (isActive) badges.push("活动修订");
      if (isConfirmed) badges.push("已确认");
      if (!isConfirmed && item.status === "draft") badges.push("草稿");
      if (isViewing && !isActive) badges.push("正在查看");
      return { ...item, isActive, isConfirmed, isViewing, badges };
    });
  const viewingHistory = viewingRevision !== null && viewingRevision !== activeRevision;
  return {
    rows,
    viewingHistory,
    viewingNotice: viewingHistory
      ? `正在只读查看修订 ${viewingRevision}；活动修订仍是 ${activeRevision}，查看不会改变它。`
      : null
  };
}

const DIFF_KIND_LABELS = { added: "新增", removed: "删除", changed: "修改" };

const DIFFICULTY_LABELS = {
  unspecified: "未指定",
  beginner: "入门",
  intermediate: "进阶",
  advanced: "高阶"
};

const BASIC_FIELDS = [
  { path: "name", label: "项目名称" },
  { path: "promptSummary", label: "创意摘要" },
  { path: "pose", label: "姿态" },
  { path: "difficulty", label: "难度", format: (value) => DIFFICULTY_LABELS[value] ?? String(value) }
];

const PART_FIELD_LABELS = [
  { path: "name", label: "名称" },
  { path: "quantity", label: "数量", format: (value) => `×${value}` },
  { path: "targetDimensionsMm.x", label: "X 尺寸" },
  { path: "targetDimensionsMm.y", label: "Y 尺寸" },
  { path: "targetDimensionsMm.z", label: "Z 尺寸" },
  { path: "mainAxis", label: "主轴", format: (value) => String(value).toUpperCase() },
  { path: "startSide", label: "起针端", format: (value) => (value === "positive" ? "正向端" : "负向端") },
  { path: "paletteId", label: "主色" },
  { path: "construction", label: "类型", format: (value) => (value === "crochet" ? "钩织部件" : "非钩织辅料") }
];

function readPath(source, path) {
  return path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), source);
}

function formatValue(value, format) {
  if (value === null || value === undefined || value === "") return "未填写";
  return format ? format(value) : String(value);
}

function compareField(before, after, { path, label, format, normalize, emptyLabel = "未填写" }) {
  if (before === after) return null;
  // 只有写法不同、语义相同的值（例如 #C96832 与 #c96832）不算改动。
  if (normalize && before != null && after != null && normalize(before) === normalize(after)) return null;
  const missingBefore = before === null || before === undefined || before === "";
  const missingAfter = after === null || after === undefined || after === "";
  if (missingBefore && missingAfter) return null;
  const kind = missingBefore ? "added" : missingAfter ? "removed" : "changed";
  return {
    path,
    label,
    kind,
    kindLabel: DIFF_KIND_LABELS[kind],
    before: missingBefore ? emptyLabel : formatValue(before, format),
    after: missingAfter ? emptyLabel : formatValue(after, format)
  };
}

// 部件和颜色一律按 id 匹配，所以改名只会显示为“名称已修改”，
// 不会被误判成删除一个部件再新增另一个，也不会牵连数量。
function diffKeyedCollection(before, after, { collectionKey, fields, describe }) {
  const entries = [];
  const beforeMap = new Map((before ?? []).map((item) => [item.id, item]));
  const afterMap = new Map((after ?? []).map((item) => [item.id, item]));

  for (const [id, item] of afterMap) {
    if (beforeMap.has(id)) continue;
    entries.push({
      path: `${collectionKey}.${id}`,
      label: item.name ?? item.label ?? id,
      kind: "added",
      kindLabel: DIFF_KIND_LABELS.added,
      before: "不存在",
      after: describe(item)
    });
  }
  for (const [id, item] of beforeMap) {
    if (afterMap.has(id)) continue;
    entries.push({
      path: `${collectionKey}.${id}`,
      label: item.name ?? item.label ?? id,
      kind: "removed",
      kindLabel: DIFF_KIND_LABELS.removed,
      before: describe(item),
      after: "不存在"
    });
  }
  for (const [id, afterItem] of afterMap) {
    const beforeItem = beforeMap.get(id);
    if (!beforeItem) continue;
    const displayName = afterItem.name ?? afterItem.label ?? id;
    for (const field of fields) {
      const change = compareField(
        readPath(beforeItem, field.path),
        readPath(afterItem, field.path),
        { ...field, path: `${collectionKey}.${id}.${field.path}`, label: `${displayName} · ${field.label}`, emptyLabel: "未指定" }
      );
      if (change) entries.push(change);
    }
  }
  return entries;
}

export function diffDesignRevisions(before, after) {
  const groups = [];

  const basics = [];
  for (const field of BASIC_FIELDS) {
    const change = compareField(before?.[field.path], after?.[field.path], field);
    if (change) basics.push(change);
  }
  groups.push({ key: "basics", label: "基本信息", entries: basics });

  const dimensions = [];
  for (const [key, label] of [["height", "高度"], ["width", "宽度"], ["depth", "深度"]]) {
    const change = compareField(
      before?.targetDimensionsMm?.[key],
      after?.targetDimensionsMm?.[key],
      { path: `targetDimensionsMm.${key}`, label: `总尺寸 · ${label}` }
    );
    if (change) dimensions.push(change);
  }
  groups.push({ key: "dimensions", label: "总尺寸", entries: dimensions });

  const beforeStyle = new Set(before?.style ?? []);
  const afterStyle = new Set(after?.style ?? []);
  const style = [];
  for (const tag of afterStyle) {
    if (beforeStyle.has(tag)) continue;
    style.push({ path: `style.${tag}`, label: tag, kind: "added", kindLabel: DIFF_KIND_LABELS.added, before: "不存在", after: tag });
  }
  for (const tag of beforeStyle) {
    if (afterStyle.has(tag)) continue;
    style.push({ path: `style.${tag}`, label: tag, kind: "removed", kindLabel: DIFF_KIND_LABELS.removed, before: tag, after: "不存在" });
  }
  groups.push({ key: "style", label: "风格标签", entries: style });

  groups.push({
    key: "palette",
    label: "调色板",
    entries: diffKeyedCollection(before?.palette, after?.palette, {
      collectionKey: "palette",
      fields: [
        { path: "label", label: "名称" },
        { path: "hex", label: "色值", normalize: (value) => normalizeHex(value) ?? String(value).toLowerCase() }
      ],
      describe: (color) => `${color.label}（${color.hex}）`
    })
  });

  groups.push({
    key: "parts",
    label: "部件",
    entries: diffKeyedCollection(before?.parts, after?.parts, {
      collectionKey: "parts",
      fields: PART_FIELD_LABELS,
      describe: (part) => `×${part.quantity}`
    })
  });

  return { groups, hasChanges: groups.some((group) => group.entries.length > 0) };
}

export function formatSavedAt(designSpec) {
  return `已保存为修订 ${designSpec.revision} · ${designSpec.createdAt}`;
}

async function creativeFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (cause) {
    const error = new Error("网络请求没有送达服务端。");
    error.code = "CREATIVE_NETWORK_FAILED";
    error.cause = cause;
    throw error;
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function readStoredProjectId() {
  try {
    return localStorage.getItem(ACTIVE_CREATIVE_PROJECT_KEY);
  } catch {
    return null;
  }
}

function writeStoredProjectId(projectId) {
  try {
    if (projectId) localStorage.setItem(ACTIVE_CREATIVE_PROJECT_KEY, projectId);
    else localStorage.removeItem(ACTIVE_CREATIVE_PROJECT_KEY);
  } catch {
    // 隐私模式下无法写入时忽略，仅失去刷新恢复能力。
  }
}

export function mountCreativeWorkspace(root = document) {
  const section = root.querySelector("#creative-workspace");
  if (!section) return null;

  const workspaceControls = [...root.querySelectorAll("[data-creative-workspace]")];
  const tabs = workspaceControls.filter((control) => control.classList.contains("creative-tab"));
  const panels = new Map(WORKSPACES.map((workspace) => [
    workspace,
    root.querySelector(`#creative-panel-${workspace}`)
  ]));
  const statusBar = root.querySelector("#creative-status-bar");
  const statusName = root.querySelector("#creative-status-name");
  const statusSave = root.querySelector("#creative-status-save");
  const statusRevision = root.querySelector("#creative-status-revision");
  const statusNext = root.querySelector("#creative-status-next");
  const projectList = root.querySelector("#creative-project-list");
  const projectForm = root.querySelector("#creative-project-form");
  const projectNameInput = root.querySelector("#creative-project-name");
  const projectIdeaInput = root.querySelector("#creative-project-idea");
  const projectSubmit = root.querySelector("#creative-project-submit");
  const projectStatus = root.querySelector("#creative-project-status");
  const refreshButton = root.querySelector("#refresh-creative-projects");
  const conversation = root.querySelector("#creative-conversation");
  const messageList = root.querySelector("#creative-message-list");
  const messageForm = root.querySelector("#creative-message-form");
  const messageInput = root.querySelector("#creative-message-input");
  const messageCount = root.querySelector("#creative-message-count");
  const messageSubmit = root.querySelector("#creative-message-submit");
  const messageStatus = root.querySelector("#creative-message-status");

  const designEmpty = root.querySelector("#design-empty");
  const designEditor = root.querySelector("#design-editor");
  const designForm = root.querySelector("#design-form");
  const designStatus = root.querySelector("#design-status");
  const designSave = root.querySelector("#design-save");
  const designConfirm = root.querySelector("#design-confirm");
  const designConfirmPreview = root.querySelector("#design-confirm-preview");
  const designConfirmSummary = root.querySelector("#design-confirm-summary");
  const designConfirmLock = root.querySelector("#design-confirm-lock");
  const designConfirmApply = root.querySelector("#design-confirm-apply");
  const designConfirmCancel = root.querySelector("#design-confirm-cancel");
  const designConfirmStateBox = root.querySelector("#design-confirm-state");
  const designConfirmMark = root.querySelector("#design-confirm-mark");
  const designConfirmLabel = root.querySelector("#design-confirm-label");
  const designConfirmDetail = root.querySelector("#design-confirm-detail");
  const modelAssets = root.querySelector("#model-assets");
  const modelCount = root.querySelector("#model-count");
  const modelNotice = root.querySelector("#model-notice");
  const modelActions = root.querySelector("#model-actions");
  const modelUploadForm = root.querySelector("#model-upload-form");
  const modelUploadInput = root.querySelector("#model-upload-input");
  const modelUploadUnit = root.querySelector("#model-upload-unit");
  const modelUploadAxis = root.querySelector("#model-upload-axis");
  const modelUploadSubmit = root.querySelector("#model-upload-submit");
  const modelComparison = root.querySelector("#model-comparison");
  const modelComparisonSummary = root.querySelector("#model-comparison-summary");
  const modelComparisonRows = root.querySelector("#model-comparison-rows");
  const modelList = root.querySelector("#model-list");
  const modelStatus = root.querySelector("#model-assets-status");

  const patternBatch = root.querySelector("#pattern-batch");
  const patternBatchProgress = root.querySelector("#pattern-batch-progress");
  const patternBatchNotice = root.querySelector("#pattern-batch-notice");
  const patternBatchActions = root.querySelector("#pattern-batch-actions");
  const patternBatchForm = root.querySelector("#pattern-batch-form");
  const patternBatchStitches = root.querySelector("#pattern-batch-stitches");
  const patternBatchRounds = root.querySelector("#pattern-batch-rounds");
  const patternBatchSubmit = root.querySelector("#pattern-batch-submit");
  const patternBatchSync = root.querySelector("#pattern-batch-sync");
  const patternBatchResult = root.querySelector("#pattern-batch-result");
  const patternBatchStatus = root.querySelector("#pattern-batch-status");
  const weighingState = root.querySelector("#trial-weighing-state");
  const weighingNotice = root.querySelector("#trial-weighing-notice");
  const weighingRefresh = root.querySelector("#trial-weighing-refresh");
  const weighingPrepare = root.querySelector("#trial-weighing-prepare");
  const weighingFormElement = root.querySelector("#trial-weighing-form");
  const weighingTester = root.querySelector("#trial-weighing-tester");
  const weighingPrecision = root.querySelector("#trial-weighing-precision");
  const weighingScaleModel = root.querySelector("#trial-weighing-scale-model");
  const weighingColors = root.querySelector("#trial-weighing-colors");
  const weighingStuffing = root.querySelector("#trial-weighing-stuffing");
  const weighingStuffingLevel = root.querySelector("#trial-weighing-stuffing-level");
  const weighingOutcome = root.querySelector("#trial-weighing-outcome");
  const weighingNotes = root.querySelector("#trial-weighing-notes");
  const weighingSubmit = root.querySelector("#trial-weighing-submit");
  const weighingCancel = root.querySelector("#trial-weighing-cancel");
  const weighingComparison = root.querySelector("#trial-weighing-comparison");
  const weighingComparisonNotice = root.querySelector("#trial-weighing-comparison-notice");
  const weighingComparisonRows = root.querySelector("#trial-weighing-comparison-rows");
  const weighingList = root.querySelector("#trial-weighing-list");
  const weighingStatus = root.querySelector("#trial-weighing-status");
  const calibrationSummary = root.querySelector("#calibration-suggestion-summary");
  const calibrationGroups = root.querySelector("#calibration-suggestion-groups");
  const calibrationCannotSeparate = root.querySelector("#calibration-cannot-separate");
  const projectPackageState = root.querySelector("#project-package-state");
  const projectPackageNotice = root.querySelector("#project-package-notice");
  const projectPackageRefresh = root.querySelector("#project-package-refresh");
  const projectPackageZip = root.querySelector("#project-package-zip");
  const projectPackagePdf = root.querySelector("#project-package-pdf");
  const projectPackageGaps = root.querySelector("#project-package-gaps");
  const projectPackageStatus = root.querySelector("#project-package-status");

  const partTasks = root.querySelector("#part-tasks");
  const partTasksProgress = root.querySelector("#part-tasks-progress");
  const partTasksNotice = root.querySelector("#part-tasks-notice");
  const partTasksActions = root.querySelector("#part-tasks-actions");
  const partTasksPrepare = root.querySelector("#part-tasks-prepare");
  const partTasksRefresh = root.querySelector("#part-tasks-refresh");
  const partTasksPreview = root.querySelector("#part-tasks-preview");
  const partTasksSummary = root.querySelector("#part-tasks-summary");
  const partTasksSkipped = root.querySelector("#part-tasks-skipped");
  const partTasksCreate = root.querySelector("#part-tasks-create");
  const partTasksCancel = root.querySelector("#part-tasks-cancel");
  const partTasksList = root.querySelector("#part-tasks-list");
  const partTasksStatus = root.querySelector("#part-tasks-status");
  const conceptGallery = root.querySelector("#concept-gallery");
  const conceptNotice = root.querySelector("#concept-notice");
  const conceptActions = root.querySelector("#concept-actions");
  const conceptList = root.querySelector("#concept-list");
  const conceptStatus = root.querySelector("#concept-status");
  const conceptUploadForm = root.querySelector("#concept-upload-form");
  const conceptUploadInput = root.querySelector("#concept-upload-input");
  const conceptUploadRole = root.querySelector("#concept-upload-role");
  const conceptUploadUnclear = root.querySelector("#concept-upload-unclear");
  const conceptUploadSubmit = root.querySelector("#concept-upload-submit");
  const conceptGenerate = root.querySelector("#concept-generate");
  const projectOverview = root.querySelector("#project-overview");
  const overviewStatus = root.querySelector("#overview-status");
  const overviewTrust = root.querySelector("#overview-trust");
  const overviewConfirmed = root.querySelector("#overview-confirmed");
  const overviewDraft = root.querySelector("#overview-draft");
  const overviewNext = root.querySelector("#overview-next");
  const downstreamList = root.querySelector("#downstream-list");
  const revisionHistory = root.querySelector("#revision-history");
  const revisionList = root.querySelector("#revision-list");
  const revisionCount = root.querySelector("#revision-count");
  const revisionViewingNotice = root.querySelector("#revision-viewing-notice");
  const revisionViewingActions = root.querySelector("#revision-viewing-actions");
  const revisionDraftFrom = root.querySelector("#revision-draft-from");
  const revisionBackToActive = root.querySelector("#revision-back-to-active");
  const revisionStatus = root.querySelector("#revision-status");
  const revisionCompare = root.querySelector("#revision-compare");
  const revisionCompareFrom = root.querySelector("#revision-compare-from");
  const revisionCompareTo = root.querySelector("#revision-compare-to");
  const revisionCompareRun = root.querySelector("#revision-compare-run");
  const revisionCompareResult = root.querySelector("#revision-compare-result");
  const partsEmpty = root.querySelector("#parts-empty");
  const partsEditor = root.querySelector("#parts-editor");
  const paletteList = root.querySelector("#palette-list");
  const paletteCount = root.querySelector("#palette-count");
  const paletteAdd = root.querySelector("#palette-add");
  const paletteError = root.querySelector("#palette-error");
  const partsList = root.querySelector("#parts-list");
  const partsCount = root.querySelector("#parts-count");
  const partsTemplateButtons = root.querySelector("#parts-template-buttons");
  const partsError = root.querySelector("#parts-error");
  const partsSave = root.querySelector("#parts-save");
  const partsStatus = root.querySelector("#parts-status");
  const designInputs = {
    name: root.querySelector("#design-name"),
    promptSummary: root.querySelector("#design-prompt-summary"),
    height: root.querySelector("#design-height"),
    width: root.querySelector("#design-width"),
    depth: root.querySelector("#design-depth"),
    style: root.querySelector("#design-style"),
    pose: root.querySelector("#design-pose"),
    difficulty: root.querySelector("#design-difficulty")
  };

  let listState = { status: "loading", items: [], error: null };
  let activeProject = null;
  /**
   * 总览端点读时推导出来的六阶段状态。
   *
   * **界面不能读项目记录里那份 `downstreamState`**：它只推导 `concept`，
   * 别的五项永远停在 not-started，于是部件计划早就确认了、进度列表还写着「未开始」。
   * 真正的状态只出现在这个端点上。
   */
  let projectOverviewData = null;
  // 切项目切得快时，先发的请求可能后回来。用一个递增的令牌把过期的回包丢掉——
  // 否则总览会显示上一个项目的进度。
  let overviewToken = 0;
  let activeWorkspace = "creative";
  let messages = [];
  let sending = false;
  let pendingAttempt = null;
  let designBaseSpec = null;
  let designSaving = false;
  let draftParts = [];
  let draftPalette = [];
  let partsSaving = false;
  let partTaskState = { status: "loading", items: [], error: null };
  let confirmedPlan = null;
  let modelState = { status: "ready", items: [], error: null };
  let modelBusy = false;
  let comparisonView = null;
  let batchView = null;
  let partTaskBusy = false;
  let conceptState = { status: "loading", items: [], error: null };
  let conceptBusy = false;
  let revisionItems = [];
  let viewingRevision = null;
  let viewedSpec = null;

  function setProjectStatus(message, isError = false) {
    if (!projectStatus) return;
    projectStatus.textContent = message;
    projectStatus.classList.toggle("error", isError);
  }

  function setSaveState(message, isError = false) {
    if (!statusSave) return;
    statusSave.textContent = message;
    statusSave.classList.toggle("error", isError);
  }

  function renderStatusBar() {
    const next = recommendNextStep(activeProject, projectOverviewData?.downstreamState ?? null);
    if (statusName) statusName.textContent = activeProject ? activeProject.name : "未选择项目";
    if (statusRevision) {
      statusRevision.textContent = activeProject ? formatRevisionSummary(activeProject) : "尚无设计修订";
    }
    if (statusNext) statusNext.textContent = next.label;
    if (statusBar) {
      statusBar.dataset.state = activeProject ? describeProjectStatus(activeProject.status).tone : "idle";
    }
  }

  function setWorkspace(workspace, { persist = true } = {}) {
    activeWorkspace = normalizeWorkspace(workspace);
    for (const tab of tabs) {
      const isActive = tab.dataset.creativeWorkspace === activeWorkspace;
      tab.setAttribute("aria-selected", isActive ? "true" : "false");
      tab.tabIndex = isActive ? 0 : -1;
    }
    for (const [name, panel] of panels) {
      if (panel) panel.hidden = name !== activeWorkspace;
    }
    section.dataset.workspace = activeWorkspace;
    const shouldPersist = persist
      && activeProject
      && activeProject.status !== "archived"
      && activeProject.activeWorkspace !== activeWorkspace;
    if (shouldPersist) void patchProject({ activeWorkspace });
  }

  async function patchProject(patch) {
    if (!activeProject) return;
    const projectId = activeProject.id;
    setSaveState("保存中…");
    try {
      const updated = await creativeJson(await fetch(`/api/creative-projects/${projectId}`, {
        method: "PATCH",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch)
      }));
      activeProject = { ...activeProject, ...updated };
      setSaveState("已保存");
      renderStatusBar();
    } catch (error) {
      setSaveState(`保存失败：${messageOf(error)}`, true);
    }
  }

  function buildProjectCard(item) {
    const card = document.createElement("article");
    card.className = "creative-project-card";
    card.dataset.creativeProjectId = item.id;
    if (activeProject?.id === item.id) card.dataset.selected = "true";

    const name = document.createElement("strong");
    name.className = "creative-project-name";
    name.textContent = item.name;

    const status = describeProjectStatus(item.status);
    const badge = document.createElement("span");
    badge.className = "creative-project-state";
    badge.dataset.state = status.tone;
    badge.textContent = status.label;

    const revision = document.createElement("p");
    revision.className = "creative-project-revision";
    revision.textContent = formatRevisionSummary(item);

    const updated = document.createElement("p");
    updated.className = "creative-project-updated";
    updated.textContent = `更新于 ${item.updatedAt}`;

    const actions = document.createElement("div");
    actions.className = "creative-project-actions";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "creative-project-open";
    open.textContent = item.status === "archived" ? "查看归档" : "打开项目";
    open.setAttribute("aria-label", `${open.textContent}：${item.name}`);
    open.addEventListener("click", () => void selectProject(item.id));
    actions.append(open);
    if (item.status !== "archived") {
      const archive = document.createElement("button");
      archive.type = "button";
      archive.className = "creative-project-archive";
      archive.textContent = "归档";
      archive.setAttribute("aria-label", `归档项目：${item.name}`);
      archive.addEventListener("click", () => void archiveProject(item.id));
      actions.append(archive);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "creative-project-delete";
    remove.textContent = "删除";
    // 归档过的也能删——**归档不是删除**，数据一个字节都没少。
    remove.setAttribute("aria-label", `删除项目：${item.name}`);
    remove.addEventListener("click", () => void deleteProject(item));
    actions.append(remove);

    card.append(name, badge, revision, updated, actions);
    return card;
  }

  function buildGroup(title, items) {
    const group = document.createElement("div");
    group.className = "creative-project-group";
    const heading = document.createElement("h3");
    heading.className = "creative-project-group-title";
    heading.textContent = `${title}（${items.length}）`;
    group.append(heading);
    for (const item of items) group.append(buildProjectCard(item));
    return group;
  }

  function renderProjectList() {
    if (!projectList) return;
    const view = buildProjectListView(listState);
    projectList.dataset.state = view.kind;
    if (view.kind !== "ready") {
      const paragraph = document.createElement("p");
      paragraph.className = "history-empty";
      paragraph.textContent = view.message;
      const nodes = [paragraph];
      if (view.retryable) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "creative-retry";
        retry.textContent = "重试读取";
        retry.addEventListener("click", () => void refreshProjects());
        nodes.push(retry);
      }
      projectList.replaceChildren(...nodes);
      return;
    }
    const nodes = [];
    if (view.active.length) nodes.push(buildGroup("进行中", view.active));
    if (view.archived.length) nodes.push(buildGroup("已归档", view.archived));
    projectList.replaceChildren(...nodes);
  }

  function setMessageStatus(message, isError = false) {
    if (!messageStatus) return;
    messageStatus.textContent = message;
    messageStatus.classList.toggle("error", isError);
  }

  function updateMessageCount() {
    if (!messageCount || !messageInput) return;
    messageCount.textContent = `${messageInput.value.trim().length} / 5,000`;
  }

  function newRequestId() {
    return crypto.randomUUID();
  }

  function renderMessageList() {
    if (!messageList) return;
    if (!activeProject) {
      if (conversation) conversation.hidden = true;
      return;
    }
    if (conversation) conversation.hidden = false;
    const isArchived = activeProject.status === "archived";
    if (messageInput) messageInput.disabled = isArchived;
    if (messageSubmit) messageSubmit.disabled = isArchived || sending;

    if (!messages.length) {
      messageList.dataset.state = "empty";
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = isArchived
        ? "归档项目没有可继续的对话，历史消息仍可查阅。"
        : "还没有消息。描述你想钩的玩偶，本地研究模拟器会给出结构化设计建议。";
      messageList.replaceChildren(empty);
      return;
    }
    messageList.dataset.state = "ready";
    messageList.replaceChildren(...messages.map((message) => buildMessageElement(buildMessageView(message))));
    messageList.scrollTop = messageList.scrollHeight;
  }

  function buildMessageElement(view) {
    const item = document.createElement("article");
    item.className = "creative-message";
    item.dataset.kind = view.kind;

    const heading = document.createElement("div");
    heading.className = "creative-message-heading";
    const role = document.createElement("strong");
    role.className = "creative-message-role";
    role.textContent = view.roleLabel;
    heading.append(role);
    if (view.revisionLabel) {
      const revision = document.createElement("span");
      revision.className = "creative-message-revision";
      revision.textContent = view.revisionLabel;
      heading.append(revision);
    }
    if (view.createdAt) {
      const time = document.createElement("time");
      time.className = "creative-message-time";
      time.dateTime = view.createdAt;
      time.textContent = view.createdAt;
      heading.append(time);
    }

    const body = document.createElement("p");
    body.className = "creative-message-text";
    body.textContent = view.text;

    item.append(heading, body);

    if (view.missingInformation.length) {
      const questions = document.createElement("div");
      questions.className = "creative-message-questions";
      const label = document.createElement("span");
      label.className = "creative-message-questions-label";
      label.textContent = "还需要补充：";
      questions.append(label);
      for (const question of view.missingInformation) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "creative-message-question";
        button.textContent = question;
        button.setAttribute("aria-label", `把“${question}”带入创意消息输入框`);
        button.addEventListener("click", () => appendQuestionToDraft(question));
        questions.append(button);
      }
      item.append(questions);
    }

    if (view.recovery) {
      const advice = document.createElement("p");
      advice.className = "creative-message-advice";
      advice.textContent = view.recovery.advice;
      item.append(advice);
    }

    return item;
  }

  function appendQuestionToDraft(question) {
    if (!messageInput || messageInput.disabled) return;
    const current = messageInput.value.trim();
    messageInput.value = current ? `${current}\n${question}：` : `${question}：`;
    updateMessageCount();
    messageInput.focus();
    messageInput.setSelectionRange(messageInput.value.length, messageInput.value.length);
  }

  async function loadMessages() {
    if (!activeProject) {
      messages = [];
      renderMessageList();
      return;
    }
    try {
      const body = await creativeJson(
        await fetch(`/api/creative-projects/${activeProject.id}/messages`, { cache: "no-store" })
      );
      messages = body.messages ?? [];
    } catch (error) {
      messages = [];
      setMessageStatus(`无法读取对话：${messageOf(error)}`, true);
    }
    renderMessageList();
    offerPendingSuggestion();
  }

  // 最后一条是用户消息时说明这次创意还没有建议。复用它自己的 requestId 重新提交，
  // 服务端会认出同一条用户消息并只补跑 Provider，不会追加重复消息。
  function offerPendingSuggestion() {
    if (!activeProject || activeProject.status === "archived" || !messageStatus) return;
    const last = messages[messages.length - 1];
    if (last?.role !== "user" || !last.requestId) return;
    setMessageStatus("这条创意还没有设计建议。");
    const generate = document.createElement("button");
    generate.type = "button";
    generate.className = "creative-retry";
    generate.textContent = "生成设计建议";
    generate.addEventListener("click", () => void sendMessage(last.content, last.requestId));
    messageStatus.append(" ", generate);
  }

  async function sendMessage(content, requestId) {
    if (!activeProject || sending) return;
    sending = true;
    pendingAttempt = { content, requestId };
    if (messageSubmit) messageSubmit.disabled = true;
    setMessageStatus("正在生成设计建议…");
    try {
      await creativeJson(await creativeFetch(`/api/creative-projects/${activeProject.id}/messages`, {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content,
          requestId,
          baseDesignRevision: activeProject.activeDesignRevision ?? null
        })
      }));
      pendingAttempt = null;
      if (messageInput) messageInput.value = "";
      updateMessageCount();
      setMessageStatus("已生成新的设计建议。");
      await selectProject(activeProject.id);
    } catch (error) {
      const recovery = describeRecovery(error);
      setMessageStatus(`${messageOf(error)} ${recovery.advice}`, true);
      pendingAttempt = recovery.retryMode === "none" ? null : { content, requestId, recovery };
      await loadMessages();
      renderRetryAction(recovery);
    } finally {
      sending = false;
      if (messageSubmit) messageSubmit.disabled = activeProject?.status === "archived";
    }
  }

  function renderRetryAction(recovery) {
    if (!messageStatus || recovery.retryMode === "none" || recovery.retryMode === "edit") return;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "creative-retry";
    retry.textContent = recovery.retryMode === "refresh" ? "刷新后重新提交" : "重试";
    retry.addEventListener("click", async () => {
      if (!pendingAttempt) return;
      const { content } = pendingAttempt;
      if (recovery.retryMode === "refresh") await selectProject(activeProject.id);
      const requestId = recovery.reusesRequestId ? pendingAttempt.requestId : newRequestId();
      await sendMessage(content, requestId);
    });
    messageStatus.append(" ", retry);
  }

  function setDesignStatus(message, isError = false) {
    if (!designStatus) return;
    designStatus.textContent = message;
    designStatus.classList.toggle("error", isError);
  }

  function readDesignForm() {
    return Object.fromEntries(
      Object.entries(designInputs).map(([key, input]) => [key, input?.value ?? ""])
    );
  }

  function errorElementFor(path) {
    return root.querySelector(`#design-error-${path.replace(/\./g, "-")}`);
  }

  function inputForPath(path) {
    const key = path.startsWith("targetDimensionsMm.") ? path.slice("targetDimensionsMm.".length) : path;
    return designInputs[key] ?? null;
  }

  function clearDesignErrors() {
    for (const element of root.querySelectorAll(".design-field-error")) {
      element.textContent = "";
    }
    for (const input of Object.values(designInputs)) {
      input?.removeAttribute("aria-invalid");
    }
  }

  function renderDesignErrors(fieldErrors) {
    clearDesignErrors();
    for (const error of fieldErrors) {
      const element = errorElementFor(error.path);
      if (element) element.textContent = error.message;
      inputForPath(error.path)?.setAttribute("aria-invalid", "true");
    }
    const first = fieldErrors[0];
    if (!first) return;
    const target = inputForPath(first.path) ?? errorElementFor(first.path);
    target?.focus?.();
  }

  function renderDesignEditor() {
    if (!designEditor) return;
    const activeSpec = activeProject?.activeDesign ?? null;
    // 查看历史修订时表单显示历史内容且整体只读，活动修订不受影响。
    const viewingHistory = viewedSpec !== null && viewedSpec.revision !== activeProject?.activeDesignRevision;
    const spec = viewingHistory ? viewedSpec : activeSpec;
    designBaseSpec = spec;
    draftParts = structuredClone(spec?.parts ?? []);
    draftPalette = structuredClone(spec?.palette ?? []);
    const hasProject = Boolean(activeProject);
    const isArchived = activeProject?.status === "archived" || viewingHistory;
    if (designEmpty) {
      designEmpty.hidden = hasProject && Boolean(spec);
      designEmpty.textContent = hasProject
        ? "还没有设计修订。先在创意工作区生成一版建议，或直接在这里填写并保存草稿。"
        : "请先选择或创建一个创意项目。";
    }
    designEditor.hidden = !hasProject;
    if (!hasProject) return;

    const values = buildDesignFormState(spec);
    for (const [key, input] of Object.entries(designInputs)) {
      if (input) {
        input.value = values[key];
        input.disabled = isArchived;
      }
    }
    for (const badge of root.querySelectorAll("[data-field-source]")) {
      badge.textContent = describeFieldSource(spec?.fieldSources?.[badge.dataset.fieldSource]);
    }

    const state = describeConfirmState(spec);
    if (designConfirmStateBox) designConfirmStateBox.dataset.confirmed = String(state.confirmed);
    if (designConfirmMark) designConfirmMark.textContent = state.mark;
    if (designConfirmLabel) designConfirmLabel.textContent = state.label;
    if (designConfirmDetail) {
      designConfirmDetail.textContent = state.confirmed
        ? `${state.detail} 继续编辑会创建新的草稿修订，修订 ${spec.revision} 仍会保留。`
        : state.detail;
    }
    syncDesignActionState();
    hideConfirmPreview();
    clearDesignErrors();
    renderPartsEditor();
    renderProjectOverview();
    renderRevisionHistory();
    renderConceptGallery();
    renderPartTasks();
  }

  function syncDesignActionState() {
    const isArchived = partsReadOnly();
    if (designSave) designSave.disabled = !activeProject || isArchived || designSaving;
    if (designConfirm) designConfirm.disabled = !designBaseSpec || isArchived || designSaving;
  }

  function hideConfirmPreview() {
    if (designConfirmPreview) designConfirmPreview.hidden = true;
  }

  function showConfirmPreview(values) {
    if (!designConfirmPreview || !designConfirmSummary || !designBaseSpec) return;
    const rows = [
      ["项目名称", values.name],
      ["创意摘要", values.promptSummary],
      ["总尺寸", `${values.height} × ${values.width} × ${values.depth} 毫米`],
      ["风格", values.style],
      ["姿态", values.pose],
      ["难度", designInputs.difficulty?.selectedOptions?.[0]?.textContent ?? values.difficulty],
      ["颜色", `${designBaseSpec.palette.length} 种`],
      ["部件", `${designBaseSpec.parts.length} 个`]
    ];
    const nodes = [];
    for (const [term, detail] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.textContent = detail;
      nodes.push(dt, dd);
    }
    designConfirmSummary.replaceChildren(...nodes);
    if (designConfirmLock) {
      designConfirmLock.textContent =
        `确认会先把当前编辑保存为修订 ${designBaseSpec.revision + 1}，再锁定为修订 ${designBaseSpec.revision + 2}；此前的修订仍会保留。`;
    }
    designConfirmPreview.hidden = false;
    designConfirmApply?.focus();
  }

  async function saveDesignDraft(values) {
    const saved = await creativeJson(await creativeFetch(`/api/creative-projects/${activeProject.id}/design-spec`, {
      method: "PUT",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: activeProject.activeDesignRevision ?? null,
        designSpec: buildDesignSpecPayload(values, designBaseSpec)
      })
    }));
    return saved;
  }

  // 保存和确认失败时保留表单内容：只刷新项目元数据，不重绘输入框。
  async function reloadProjectKeepingEdits() {
    try {
      activeProject = await creativeJson(
        await fetch(`/api/creative-projects/${activeProject.id}`, { cache: "no-store" })
      );
      designBaseSpec = activeProject.activeDesign ?? designBaseSpec;
      renderStatusBar();
      renderProjectList();
    } catch {
      // 保留当前视图，错误信息已经由调用方显示。
    }
  }

  function renderConflictAction() {
    if (!designStatus) return;
    const compare = document.createElement("button");
    compare.type = "button";
    compare.className = "creative-retry";
    compare.textContent = "刷新比较最新修订";
    compare.addEventListener("click", () => void reloadProjectKeepingEdits());
    designStatus.append(" ", compare);
  }

  async function handleDesignSave(event) {
    event.preventDefault();
    if (!activeProject || designSaving) return;
    const values = readDesignForm();
    const validation = validateDesignDraft(values);
    if (!validation.ok) {
      renderDesignErrors(validation.fieldErrors);
      setDesignStatus("请先修正标出的字段。", true);
      return;
    }
    clearDesignErrors();
    designSaving = true;
    if (designSave) designSave.disabled = true;
    setDesignStatus("正在保存草稿…");
    try {
      const saved = await saveDesignDraft(values);
      setDesignStatus(formatSavedAt(saved));
      await selectProject(activeProject.id);
      setWorkspace("design", { persist: false });
    } catch (error) {
      const recovery = describeRecovery(error);
      setDesignStatus(`${messageOf(error)} ${recovery.advice}`, true);
      renderDesignErrors(error.fieldErrors ?? []);
      if (recovery.retryMode === "refresh") {
        await reloadProjectKeepingEdits();
        renderConflictAction();
      }
    } finally {
      designSaving = false;
      syncDesignActionState();
    }
  }

  async function handleDesignConfirm() {
    if (!activeProject || !designBaseSpec || designSaving) return;
    const values = readDesignForm();
    const validation = validateDesignConfirmation(values, designBaseSpec);
    if (!validation.ok) {
      renderDesignErrors(validation.fieldErrors);
      setDesignStatus("确认设计需要先补全标出的字段。", true);
      return;
    }
    clearDesignErrors();
    setDesignStatus("请核对下方摘要后确认。");
    showConfirmPreview(values);
  }

  async function applyDesignConfirmation() {
    if (!activeProject || designSaving) return;
    designSaving = true;
    if (designConfirmApply) designConfirmApply.disabled = true;
    setDesignStatus("正在保存并确认设计…");
    try {
      const saved = await saveDesignDraft(readDesignForm());
      const confirmed = await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/design-revisions/${saved.revision}/confirm`,
        { method: "POST", cache: "no-store" }
      ));
      hideConfirmPreview();
      setDesignStatus(`设计已确认并锁定为修订 ${confirmed.revision}。此前的修订仍会保留。`);
      await selectProject(activeProject.id);
      setWorkspace("design", { persist: false });
    } catch (error) {
      const recovery = describeRecovery(error);
      setDesignStatus(`${messageOf(error)} ${recovery.advice}`, true);
      renderDesignErrors(error.fieldErrors ?? []);
      if (recovery.retryMode === "refresh") {
        await reloadProjectKeepingEdits();
        renderConflictAction();
      }
    } finally {
      designSaving = false;
      if (designConfirmApply) designConfirmApply.disabled = false;
      syncDesignActionState();
    }
  }

  function setPartTaskStatus(message, isError = false) {
    if (!partTasksStatus) return;
    partTasksStatus.textContent = message;
    partTasksStatus.classList.toggle("error", isError);
  }

  function partTasksReadOnly() {
    return !activeProject || activeProject.status === "archived";
  }

  function modelReadOnly() {
    return !activeProject || activeProject.status === "archived" || confirmedPlan?.status !== "confirmed";
  }

  /**
   * 取一次总览。**失败时保留上一份而不是清空**：一份可能稍旧的进度列表，
   * 仍然好过一片空白——而这一栏正是用户判断「我走到哪一步了」的依据。
   */
  async function refreshProjectOverview() {
    if (!activeProject) {
      projectOverviewData = null;
      renderProjectOverview();
      renderStatusBar();
      return;
    }
    const token = (overviewToken += 1);
    const projectId = activeProject.id;
    try {
      const body = await creativeJson(await fetch(
        `/api/creative-projects/${projectId}/overview`,
        { cache: "no-store" }
      ));
      // 回来得晚、或者项目已经切走了，就丢掉这一份。
      if (token !== overviewToken || activeProject?.id !== projectId) return;
      projectOverviewData = body;
    } catch {
      // 静默：总览是辅助信息，它取不到不该在界面上盖掉用户正在做的事。
      // 上一份留着，下一次操作会再试。
      return;
    }
    renderProjectOverview();
    renderStatusBar();
  }

  async function loadModelAssets() {
    if (!activeProject) {
      modelState = { status: "ready", items: [], error: null };
      renderModelAssets();
      return;
    }
    modelState = { status: "loading", items: [], error: null };
    renderModelAssets();
    try {
      const body = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/model-assets`,
        { cache: "no-store" }
      ));
      modelState = { status: "ready", items: body.items ?? [], error: null };
    } catch (error) {
      modelState = { status: "failed", items: [], error };
    }
    renderModelAssets();
    // 模型一变，六阶段状态就变。三个列表加载函数各挂一次，
    // 比在十几个改动点后面各加一行漏得少。
    void refreshProjectOverview();
  }

  function renderModelAssets() {
    if (!modelAssets || !modelList) return;
    modelAssets.hidden = !activeProject;
    if (patternBatch) patternBatch.hidden = !activeProject;
    if (!activeProject) return;

    const view = buildModelAssetView({
      ...modelState,
      planConfirmed: confirmedPlan?.status === "confirmed"
    });
    modelList.dataset.state = view.kind;

    const readOnly = modelReadOnly();
    if (modelActions) modelActions.hidden = readOnly;
    if (modelUploadSubmit) modelUploadSubmit.disabled = readOnly || modelBusy;
    if (modelCount) {
      modelCount.textContent = view.kind === "ready" ? `${view.readyCount} / ${view.assets.length}` : "";
    }
    if (modelNotice) {
      const notices = [
        view.kind === "needs-plan" ? view.message : null,
        ...(view.assets ?? []).map((entry) => entry.unmappedNotice)
      ].filter(Boolean);
      modelNotice.textContent = notices.join(" ");
      modelNotice.hidden = notices.length === 0;
    }

    if (view.kind !== "ready") {
      const nodes = [emptyLine(view.message, view.kind === "failed")];
      if (view.retryable) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "creative-retry";
        retry.textContent = "重试读取";
        retry.addEventListener("click", () => void loadModelAssets());
        nodes.push(retry);
      }
      modelList.replaceChildren(...nodes);
      renderComparison();
      renderPatternBatch();
      return;
    }
    modelList.replaceChildren(...view.assets.map(buildModelAssetCard));
    renderComparison();
    renderPatternBatch();
  }

  function buildModelAssetCard(entry) {
    const { asset, parts, readyLabel, canConfirm, unmappedObjects, unmappedMaterials } = entry;
    const card = document.createElement("article");
    card.className = "part-task-card";
    card.dataset.modelAssetId = asset.id;

    const heading = document.createElement("div");
    heading.className = "part-task-heading";
    const name = document.createElement("strong");
    name.textContent = asset.originalName;
    const badge = document.createElement("span");
    badge.className = "part-task-state";
    badge.dataset.tone = asset.readyForPattern ? "ready" : "neutral";
    badge.textContent = readyLabel;
    heading.append(name, badge);

    const meta = document.createElement("p");
    meta.className = "part-task-meta";
    meta.textContent = `${asset.originalFormat.toUpperCase()} · 单位 ${entry.unitLabel} · 修订 ${asset.revision}`;

    const nodes = [heading, meta];

    for (const row of parts) {
      const line = document.createElement("p");
      line.className = row.reason ? "part-task-stale" : "part-task-meta";
      // 文字标签是主要信息，符号只是辅助。
      line.textContent = row.reason
        ? `${row.partLabel}：${row.gate.mark} ${row.gate.label} — ${row.reason}`
        : `${row.partLabel}：${row.gate.mark} ${row.gate.label}`;
      nodes.push(line);
    }

    if (unmappedObjects.length) {
      const unmapped = document.createElement("p");
      unmapped.className = "part-task-stale";
      unmapped.textContent = `未映射对象：${unmappedObjects.join("、")}。请指定它们属于哪个部件。`;
      nodes.push(unmapped);
      for (const objectName of unmappedObjects) nodes.push(buildAssignmentRow(asset, objectName));
    }
    if (unmappedMaterials.length) {
      const materials = document.createElement("p");
      materials.className = "part-task-meta";
      materials.textContent = `未映射材质：${unmappedMaterials.join("、")}`;
      nodes.push(materials);
    }

    const actions = document.createElement("div");
    actions.className = "part-task-actions";
    const compare = document.createElement("button");
    compare.type = "button";
    compare.className = "part-task-action";
    compare.textContent = "查看标准化前后对照";
    compare.setAttribute("aria-label", `查看标准化前后对照：${asset.originalName}`);
    compare.disabled = modelBusy;
    compare.addEventListener("click", () => void loadComparison(asset.id));
    actions.append(compare);

    if (canConfirm) {
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "part-task-bind";
      confirm.textContent = "确认这份标准化结果";
      confirm.setAttribute("aria-label", `确认标准化结果：${asset.originalName}`);
      confirm.disabled = modelReadOnly() || modelBusy;
      confirm.addEventListener("click", () => void confirmModelAsset(asset.id));
      actions.append(confirm);
    }
    nodes.push(actions);

    card.append(...nodes);
    return card;
  }

  function buildAssignmentRow(asset, objectName) {
    const row = document.createElement("div");
    row.className = "part-task-picker";
    const selectId = `model-assign-${asset.id}-${objectName.replace(/[^a-z0-9]/gi, "-")}`;
    const label = document.createElement("label");
    label.htmlFor = selectId;
    label.textContent = `「${objectName}」属于哪个部件`;
    const select = document.createElement("select");
    select.id = selectId;
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "请选择部件";
    select.append(blank);
    for (const part of confirmedPlan?.parts ?? []) {
      const option = document.createElement("option");
      option.value = part.id;
      option.textContent = `${part.name}（${part.id}）`;
      select.append(option);
    }
    const apply = document.createElement("button");
    apply.type = "button";
    apply.className = "part-task-action";
    apply.textContent = "指定";
    apply.setAttribute("aria-label", `把 ${objectName} 指定到某个部件`);
    apply.disabled = modelReadOnly() || modelBusy;
    apply.addEventListener("click", () => {
      if (!select.value) {
        setModelStatus("请先选择一个部件。");
        return;
      }
      void assignModelPart(asset.id, objectName, select.value);
    });
    row.append(label, select, apply);
    return row;
  }

  function setModelStatus(text) {
    if (modelStatus) modelStatus.textContent = text;
  }

  async function confirmModelAsset(assetId) {
    modelBusy = true;
    renderModelAssets();
    try {
      await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/model-assets/${assetId}/confirm`,
        { method: "POST" }
      ));
      setModelStatus("已确认这份标准化结果。");
    } catch (error) {
      setModelStatus(describeRecovery(error));
    } finally {
      modelBusy = false;
      await loadModelAssets();
    }
  }

  async function assignModelPart(assetId, objectName, partId) {
    modelBusy = true;
    renderModelAssets();
    try {
      await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/model-assets/${assetId}/assignments`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ objectName, partId })
        }
      ));
      setModelStatus(`已把「${objectName}」指定为 ${partId}。`);
    } catch (error) {
      setModelStatus(describeRecovery(error));
    } finally {
      modelBusy = false;
      await loadModelAssets();
    }
  }

  async function uploadModel(event) {
    event.preventDefault();
    const file = modelUploadInput?.files?.[0];
    if (!file) {
      setModelStatus("请先选择一个 GLB 或 glTF 文件。");
      return;
    }
    const form = new FormData();
    form.append("model", file, file.name);
    form.append("sourceUnit", modelUploadUnit?.value ?? "meter");
    form.append("upAxis", modelUploadAxis?.value ?? "y");

    modelBusy = true;
    renderModelAssets();
    try {
      const asset = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/model-assets`,
        { method: "POST", body: form }
      ));
      if (modelUploadForm) modelUploadForm.reset();
      setModelStatus(`已标准化为 ${asset.parts.length} 个部件，请核对前后对照后确认。`);
      // 上传后直接把对照摆出来：确认之前用户应当先看到转换改变了什么。
      comparisonView = null;
      await loadModelAssets();
      await loadComparison(asset.id);
      return;
    } catch (error) {
      setModelStatus(describeRecovery(error));
    } finally {
      modelBusy = false;
      await loadModelAssets();
    }
  }

  async function loadComparison(assetId) {
    try {
      comparisonView = buildNormalizationComparisonView(await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/model-assets/${assetId}/comparison`,
        { cache: "no-store" }
      )));
    } catch (error) {
      comparisonView = null;
      setModelStatus(describeRecovery(error));
    }
    renderComparison();
  }

  function renderComparison() {
    if (!modelComparison || !modelComparisonRows) return;
    modelComparison.hidden = !comparisonView || comparisonView.kind !== "ready";
    if (modelComparison.hidden) return;

    if (modelComparisonSummary) {
      const notices = [
        `源单位 ${comparisonView.unitLabel}`,
        comparisonView.axisNotice,
        comparisonView.totalDropped > 0
          ? `共丢弃 ${comparisonView.totalDropped} 个面积为零的三角形。`
          : "几何没有被改动，只做了单位换算与坐标归一。"
      ].filter(Boolean);
      modelComparisonSummary.textContent = notices.join(" ");
    }

    modelComparisonRows.replaceChildren(...comparisonView.rows.map((row) => {
      const line = document.createElement("p");
      line.className = "part-task-meta";
      const cells = [
        `${row.objectName}：三角面 ${row.sourceTriangleCount} → ${row.normalizedTriangleCount}`,
        `包围盒 ${Math.round(row.boundingBoxMm.x)}×${Math.round(row.boundingBoxMm.y)}×${Math.round(row.boundingBoxMm.z)} 毫米`,
        row.changeNotice,
        row.shellNotice
      ].filter(Boolean);
      line.textContent = cells.join(" · ");
      return line;
    }));
  }

  function planPartNames() {
    return Object.fromEntries((confirmedPlan?.parts ?? []).map((part) => [part.id, part.name]));
  }

  async function submitPatternBatch(event) {
    event.preventDefault();
    modelBusy = true;
    renderPatternBatch();
    try {
      const result = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/part-tasks/patterns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            stitchesPer10cm: Number(patternBatchStitches?.value),
            roundsPer10cm: Number(patternBatchRounds?.value)
          })
        }
      ));
      batchView = buildPatternBatchView(result, { partNames: planPartNames() });
      if (patternBatchStatus) patternBatchStatus.textContent = batchView.summary;
    } catch (error) {
      if (patternBatchStatus) patternBatchStatus.textContent = describeRecovery(error);
    } finally {
      modelBusy = false;
      await loadPartTasks();
      renderPatternBatch();
    }
  }

  async function syncPatternBatch() {
    modelBusy = true;
    renderPatternBatch();
    try {
      const result = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/part-tasks/patterns/sync`,
        { method: "POST" }
      ));
      if (patternBatchStatus) {
        patternBatchStatus.textContent =
          `${result.succeeded} 个已完成，${result.failed} 个失败，${result.pending} 个仍在进行。`;
      }
    } catch (error) {
      if (patternBatchStatus) patternBatchStatus.textContent = describeRecovery(error);
    } finally {
      modelBusy = false;
      await loadPartTasks();
      renderPatternBatch();
    }
  }

  function renderPatternBatch() {
    if (!patternBatch || !patternBatchResult) return;
    const readOnly = modelReadOnly();
    if (patternBatchActions) patternBatchActions.hidden = readOnly;
    if (patternBatchSubmit) patternBatchSubmit.disabled = readOnly || modelBusy;
    if (patternBatchSync) patternBatchSync.disabled = readOnly || modelBusy;

    if (patternBatchNotice) {
      const message = readOnly ? "请先确认部件计划并上传模型，再生成图解。" : null;
      patternBatchNotice.textContent = message ?? "";
      patternBatchNotice.hidden = message === null;
    }
    if (patternBatchProgress) {
      patternBatchProgress.textContent = batchView ? `${batchView.rows.length} 件` : "";
    }

    if (!batchView) {
      patternBatchResult.replaceChildren();
      return;
    }
    patternBatchResult.replaceChildren(...batchView.rows.map((row) => {
      const line = document.createElement("p");
      // 被跳过的原因和失败一样重要，但它不是错误，用虚线中性色。
      line.className = row.reason ? "part-task-stale" : "part-task-meta";
      line.textContent = row.reason
        ? `${row.partName}：${row.outcomeLabel} — ${row.reason}`
        : `${row.partName}：${row.outcomeLabel}`;
      return line;
    }));
  }

  async function loadPartTasks() {
    if (!activeProject) {
      partTaskState = { status: "ready", items: [], error: null };
      confirmedPlan = null;
      renderPartTasks();
      return;
    }
    partTaskState = { status: "loading", items: [], error: null };
    renderPartTasks();
    // 先看有没有修订，再取计划本身。直接 GET /part-plan 在没有计划时会 404，
    // 那是一次预期内的失败请求，会在浏览器控制台留下无法解释的错误。
    confirmedPlan = null;
    try {
      const revisions = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/part-plan/revisions`,
        { cache: "no-store" }
      ));
      if (revisions.total > 0) {
        confirmedPlan = await creativeJson(await fetch(
          `/api/creative-projects/${activeProject.id}/part-plan`,
          { cache: "no-store" }
        ));
      }
    } catch {
      confirmedPlan = null;
    }
    try {
      const body = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/part-tasks`,
        { cache: "no-store" }
      ));
      partTaskState = { status: "ready", items: body.items ?? [], error: null };
    } catch (error) {
      partTaskState = { status: "failed", items: [], error };
    }
    renderPartTasks();
    // 部件计划的确认状态决定模型工作区是否可写，所以两边要一起刷新。
    renderModelAssets();
  }

  function renderPartTasks() {
    if (!partTasks || !partTasksList) return;
    partTasks.hidden = !activeProject;
    if (!activeProject) return;

    const view = buildPartTaskView({ ...partTaskState, plan: confirmedPlan });
    partTasksList.dataset.state = view.kind;

    const readOnly = partTasksReadOnly() || view.kind === "needs-plan";
    if (partTasksActions) partTasksActions.hidden = readOnly;
    if (partTasksPrepare) partTasksPrepare.disabled = readOnly || partTaskBusy;
    if (partTasksRefresh) partTasksRefresh.disabled = !activeProject || partTaskBusy;

    if (partTasksProgress) partTasksProgress.textContent = view.progress ? `${view.progress.succeeded} / ${view.progress.total}` : "";
    if (partTasksNotice) {
      const notices = [
        view.kind === "needs-plan" ? view.message : null,
        describePlanInvalidation(confirmedPlan),
        view.staleNotice ?? null,
        view.supersededNotice ?? null
      ].filter(Boolean);
      partTasksNotice.textContent = notices.join(" ");
      partTasksNotice.hidden = notices.length === 0;
    }

    if (view.kind !== "ready") {
      const nodes = [emptyLine(view.message, view.kind === "failed")];
      if (view.retryable) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "creative-retry";
        retry.textContent = "重试读取";
        retry.addEventListener("click", () => void loadPartTasks());
        nodes.push(retry);
      }
      partTasksList.replaceChildren(...nodes);
      return;
    }

    const nodes = [];
    const progress = document.createElement("p");
    progress.className = "part-tasks-progress-line";
    progress.textContent = view.progressLabel;
    nodes.push(progress);
    for (const entry of view.current) nodes.push(buildPartTaskCard(entry));
    if (view.superseded.length) {
      const heading = document.createElement("h4");
      heading.className = "concept-group-title";
      heading.textContent = `属于更早计划修订（${view.superseded.length}）`;
      nodes.push(heading);
      for (const entry of view.superseded) nodes.push(buildPartTaskCard(entry, { readOnly: true }));
    }
    partTasksList.replaceChildren(...nodes);
  }

  function buildPartTaskCard(entry, { readOnly = false } = {}) {
    const { task, partName, state, actions, canBindModel, stale, modelStale, staleMessage } = entry;
    const card = document.createElement("article");
    card.className = "part-task-card";
    card.dataset.taskId = task.id;
    card.dataset.status = task.status;
    if (stale) card.dataset.stale = "true";

    const heading = document.createElement("div");
    heading.className = "part-task-heading";
    const name = document.createElement("strong");
    name.textContent = partName;
    const badge = document.createElement("span");
    badge.className = "part-task-state";
    badge.dataset.tone = state.tone;
    // 文字标签是主要信息，符号和颜色只是辅助。
    badge.textContent = `${state.mark} ${state.label}`;
    heading.append(name, badge);
    if (stale) {
      // 过期是独立于任务状态的一层信息：任务本身可能确实成功过。
      const staleBadge = document.createElement("span");
      staleBadge.className = "part-task-state";
      staleBadge.dataset.tone = "muted";
      staleBadge.textContent = "! 已过期";
      heading.append(staleBadge);
    }

    const meta = document.createElement("p");
    meta.className = "part-task-meta";
    meta.textContent = `计划修订 ${task.partPlanRevision} · ${task.provider === "manual-upload" ? "手工上传本机模型" : task.provider} · 费用 ${task.cost.amount}`;

    const nodes = [heading, meta];

    if (staleMessage) {
      const reason = document.createElement("p");
      reason.className = "part-task-stale";
      reason.textContent = staleMessage;
      nodes.push(reason);
    }
    if (task.modelJobId) {
      const model = document.createElement("p");
      model.className = "part-task-model";
      // 模型产物一个字节都没动，只是不再对应当前部件。
      model.textContent = modelStale
        ? `已绑定本机结果 ${task.modelJobId}（已过期，仍然保留）`
        : `已绑定本机结果 ${task.modelJobId}`;
      nodes.push(model);
    }
    if (task.error) {
      const failure = document.createElement("p");
      failure.className = "part-task-error";
      failure.textContent = `${task.error.code}：${task.error.message}`;
      nodes.push(failure);
    }

    const disabled = readOnly || partTasksReadOnly() || partTaskBusy;
    const actionRow = document.createElement("div");
    actionRow.className = "part-task-actions";
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "part-task-action";
      button.textContent = action.label;
      button.disabled = disabled;
      button.setAttribute("aria-label", `${action.label}：${partName}`);
      button.addEventListener("click", () => void changeTaskStatus(task.id, action.status, partName));
      actionRow.append(button);
    }
    if (canBindModel) {
      const bind = document.createElement("button");
      bind.type = "button";
      bind.className = "part-task-bind";
      bind.textContent = "绑定本机模型…";
      bind.disabled = disabled;
      bind.setAttribute("aria-label", `绑定本机模型：${partName}`);
      bind.addEventListener("click", () => void openModelPicker(card, task, partName));
      actionRow.append(bind);
    }
    if (actionRow.childElementCount) nodes.push(actionRow);

    card.append(...nodes);
    return card;
  }

  // 手工上传兜底：从本机历史结果里挑一个已成功的绑定。
  async function openModelPicker(card, task, partName) {
    if (card.querySelector(".part-task-picker")) return;
    const picker = document.createElement("div");
    picker.className = "part-task-picker";
    const label = document.createElement("label");
    const selectId = `part-task-job-${task.id}`;
    label.htmlFor = selectId;
    label.textContent = `为「${partName}」选择本机生成结果`;
    const select = document.createElement("select");
    select.id = selectId;
    const status = document.createElement("p");
    status.className = "part-task-picker-status";
    status.textContent = "正在读取本机历史…";
    picker.append(label, select, status);
    card.append(picker);

    let jobs = [];
    try {
      const history = await creativeJson(await fetch("/api/jobs", { cache: "no-store" }));
      jobs = (history.items ?? []).filter((job) => job.status === "succeeded");
    } catch (error) {
      status.textContent = `无法读取本机历史：${messageOf(error)}`;
      return;
    }
    if (!jobs.length) {
      status.textContent = "本机还没有成功的生成结果。请先在「生成部件」里上传并生成一个模型。";
      return;
    }
    status.textContent = "只列出已成功的结果；失败或仍在生成的结果不能绑定。";
    select.replaceChildren(...jobs.map((job) => {
      const option = document.createElement("option");
      option.value = job.id;
      option.textContent = `${job.fileName} · ${job.createdAt}`;
      return option;
    }));

    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "part-task-action";
    confirm.textContent = "绑定";
    confirm.addEventListener("click", () => void bindModel(task.id, select.value, partName));
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "part-task-action";
    cancel.textContent = "取消";
    cancel.addEventListener("click", () => picker.remove());
    const row = document.createElement("div");
    row.className = "part-task-actions";
    row.append(confirm, cancel);
    picker.append(row);
  }

  async function bindModel(taskId, modelJobId, partName) {
    if (!activeProject || partTaskBusy) return;
    partTaskBusy = true;
    setPartTaskStatus(`正在为「${partName}」绑定本机模型…`);
    try {
      await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/part-tasks/${taskId}/model`,
        {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelJobId })
        }
      ));
      setPartTaskStatus(`「${partName}」已绑定本机模型。`);
      await loadPartTasks();
    } catch (error) {
      // 单件失败只影响这一件，其他部件任务保持原样。
      setPartTaskStatus(`「${partName}」绑定失败：${messageOf(error)}`, true);
    } finally {
      partTaskBusy = false;
      renderPartTasks();
    }
  }

  async function changeTaskStatus(taskId, status, partName) {
    if (!activeProject || partTaskBusy) return;
    const payload = { status };
    if (status === "failed") {
      payload.error = { code: "MANUAL_REVIEW_REJECTED", message: `「${partName}」被人工标记为失败。` };
    }
    partTaskBusy = true;
    setPartTaskStatus(`正在更新「${partName}」的状态…`);
    try {
      await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/part-tasks/${taskId}/status`,
        {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        }
      ));
      setPartTaskStatus(`「${partName}」的状态已更新。`);
      await loadPartTasks();
    } catch (error) {
      setPartTaskStatus(`「${partName}」更新失败：${messageOf(error)}`, true);
    } finally {
      partTaskBusy = false;
      renderPartTasks();
    }
    void refreshProjectOverview();
  }

  // 创建任务前先把输入、部件、服务商和费用摆出来由用户确认（PRD V2-FR-05）。
  function preparePartTasks() {
    if (!confirmedPlan || !partTasksPreview || !partTasksSummary) return;
    const summary = buildTaskSubmissionSummary({ plan: confirmedPlan, provider: "manual-upload" });
    const rows = [
      ["输入", summary.planLabel],
      ["服务商", summary.provider],
      ["费用", summary.costLabel],
      ["将创建", `${summary.parts.length} 个部件任务`],
      ...summary.parts.map((part) => [part.name, `×${part.quantity}${part.gaugeWarning ? " · 有 gauge 警告" : ""}`])
    ];
    const nodes = [];
    for (const [term, detail] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.textContent = detail;
      nodes.push(dt, dd);
    }
    partTasksSummary.replaceChildren(...nodes);
    if (partTasksSkipped) partTasksSkipped.textContent = summary.skippedNotice ?? "";
    partTasksPreview.hidden = false;
    partTasksCreate?.focus();
  }

  async function createPartTasks() {
    if (!activeProject || partTaskBusy) return;
    partTaskBusy = true;
    if (partTasksCreate) partTasksCreate.disabled = true;
    setPartTaskStatus("正在创建部件任务…");
    try {
      const body = await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/part-tasks`,
        {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "manual-upload" })
        }
      ));
      if (partTasksPreview) partTasksPreview.hidden = true;
      setPartTaskStatus(body.created === 0
        ? "这批任务此前已创建过，没有新建任何任务。"
        : `已创建 ${body.created} 个部件任务。`);
      await loadPartTasks();
    } catch (error) {
      setPartTaskStatus(`${messageOf(error)} ${describeRecovery(error).advice}`, true);
    } finally {
      partTaskBusy = false;
      if (partTasksCreate) partTasksCreate.disabled = false;
      renderPartTasks();
    }
  }

  function setConceptStatus(message, isError = false) {
    if (!conceptStatus) return;
    conceptStatus.textContent = message;
    conceptStatus.classList.toggle("error", isError);
  }

  function conceptReadOnly() {
    return !activeProject || activeProject.status === "archived";
  }

  async function loadConceptAssets() {
    if (!activeProject) {
      conceptState = { status: "ready", items: [], error: null };
      renderConceptGallery();
      return;
    }
    conceptState = { status: "loading", items: [], error: null };
    renderConceptGallery();
    try {
      const body = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/concept-assets`,
        { cache: "no-store" }
      ));
      conceptState = { status: "ready", items: body.items ?? [], error: null };
    } catch (error) {
      conceptState = { status: "failed", items: [], error };
    }
    renderConceptGallery();
    void refreshProjectOverview();
  }

  function renderConceptGallery() {
    if (!conceptGallery || !conceptList) return;
    conceptGallery.hidden = !activeProject;
    if (!activeProject) return;

    const view = buildConceptGalleryView({
      ...conceptState,
      confirmedRevision: activeProject.confirmedDesignRevision ?? null
    });
    conceptList.dataset.state = view.kind;

    const readOnly = conceptReadOnly() || view.kind === "needs-design";
    if (conceptActions) conceptActions.hidden = readOnly;
    if (conceptUploadSubmit) conceptUploadSubmit.disabled = readOnly || conceptBusy;
    if (conceptGenerate) conceptGenerate.disabled = readOnly || conceptBusy;

    if (conceptNotice) {
      const notices = [
        view.kind === "needs-design" ? view.message : null,
        view.reselectionNotice ?? null,
        view.selectionNotice ?? null,
        view.staleNotice ?? null
      ].filter(Boolean);
      conceptNotice.textContent = notices.join(" ");
      conceptNotice.hidden = notices.length === 0;
    }

    if (view.kind !== "ready") {
      const nodes = [emptyLine(view.message, view.kind === "failed")];
      if (view.retryable) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "creative-retry";
        retry.textContent = "重试读取";
        retry.addEventListener("click", () => void loadConceptAssets());
        nodes.push(retry);
      }
      conceptList.replaceChildren(...nodes);
      return;
    }

    const groups = [
      ["已选择", view.selected],
      ["候选", view.candidates],
      ["已拒绝", view.rejected],
      ["已不对应当前设计", view.stale]
    ].filter(([, items]) => items.length);
    conceptList.replaceChildren(...groups.map(([title, items]) => buildConceptGroup(title, items)));
  }

  function buildConceptGroup(title, items) {
    const group = document.createElement("div");
    group.className = "concept-group";
    const heading = document.createElement("h4");
    heading.className = "concept-group-title";
    heading.textContent = `${title}（${items.length}）`;
    group.append(heading);
    const grid = document.createElement("div");
    grid.className = "concept-grid";
    for (const item of items) grid.append(buildConceptCard(item));
    group.append(grid);
    return group;
  }

  function buildConceptCard(asset) {
    const card = document.createElement("article");
    card.className = "concept-card";
    card.dataset.conceptId = asset.id;
    card.dataset.status = asset.status;

    const image = document.createElement("img");
    image.className = "concept-thumbnail";
    image.src = `/api/creative-projects/${asset.projectId}/concept-assets/${asset.id}/image`;
    image.alt = `${describeConceptRole(asset.role)}概念图，${describeConceptSource(asset)}`;
    image.loading = "lazy";
    image.width = 160;
    image.height = 160;

    const heading = document.createElement("div");
    heading.className = "concept-card-heading";
    const role = document.createElement("strong");
    role.textContent = describeConceptRole(asset.role);
    const state = describeConceptStatus(asset.status);
    const badge = document.createElement("span");
    badge.className = "concept-state";
    badge.dataset.tone = state.tone;
    // 文字标签是主要信息，符号和颜色只是辅助。
    badge.textContent = `${state.mark} ${state.label}`;
    heading.append(role, badge);

    const source = document.createElement("p");
    source.className = "concept-source";
    source.textContent = describeConceptSource(asset);

    const nodes = [image, heading, source];

    if (asset.unclearRegions.length) {
      const unclearLabel = document.createElement("p");
      unclearLabel.className = "concept-unclear-label";
      unclearLabel.textContent = "待确认：";
      const unclear = document.createElement("ul");
      unclear.className = "concept-unclear";
      for (const region of asset.unclearRegions) {
        const item = document.createElement("li");
        item.textContent = region;
        unclear.append(item);
      }
      nodes.push(unclearLabel, unclear);
    }

    const actions = document.createElement("div");
    actions.className = "concept-card-actions";
    for (const [label, status] of [["选为此视图", "selected"], ["拒绝", "rejected"], ["恢复为候选", "candidate"]]) {
      if (asset.status === status) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "concept-action";
      button.textContent = label;
      button.disabled = conceptReadOnly() || conceptBusy;
      button.setAttribute("aria-label", `${label}：${describeConceptRole(asset.role)}概念图`);
      button.addEventListener("click", () => void updateConceptSelection(asset.id, status));
      actions.append(button);
    }
    nodes.push(actions);

    card.append(...nodes);
    return card;
  }

  async function updateConceptSelection(assetId, status) {
    if (!activeProject || conceptBusy) return;
    conceptBusy = true;
    setConceptStatus("正在更新概念图状态…");
    try {
      await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/concept-assets/${assetId}/selection`,
        {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status })
        }
      ));
      setConceptStatus("概念图状态已更新。");
      await loadConceptAssets();
    } catch (error) {
      setConceptStatus(`${messageOf(error)} ${describeRecovery(error).advice}`, true);
    } finally {
      conceptBusy = false;
      renderConceptGallery();
    }
  }

  async function uploadConceptAsset(event) {
    event.preventDefault();
    if (!activeProject || conceptBusy) return;
    const file = conceptUploadInput?.files?.[0];
    if (!file) {
      setConceptStatus("请先选择一张 PNG、JPEG 或 WebP 图片。", true);
      conceptUploadInput?.focus();
      return;
    }
    const unclearRegions = String(conceptUploadUnclear?.value ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    conceptBusy = true;
    if (conceptUploadSubmit) conceptUploadSubmit.disabled = true;
    setConceptStatus("正在上传概念图…");
    try {
      const form = new FormData();
      form.append("image", file);
      form.append("role", conceptUploadRole?.value ?? "primary");
      form.append("unclearRegions", JSON.stringify(unclearRegions));
      await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/concept-assets`,
        { method: "POST", cache: "no-store", body: form }
      ));
      conceptUploadForm?.reset();
      setConceptStatus("概念图已上传，可以选为该视图的参考图。");
      await loadConceptAssets();
    } catch (error) {
      setConceptStatus(`${messageOf(error)} ${describeRecovery(error).advice}`, true);
    } finally {
      conceptBusy = false;
      renderConceptGallery();
    }
  }

  async function generateConceptAssets() {
    if (!activeProject || conceptBusy) return;
    conceptBusy = true;
    if (conceptGenerate) conceptGenerate.disabled = true;
    setConceptStatus("正在让本地研究模拟器生成候选…");
    try {
      const body = await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/concept-assets/generate`,
        {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestId: newRequestId(), roles: ["primary", "side", "back"] })
        }
      ));
      setConceptStatus(`已生成 ${body.images.length} 张候选，请选择一张作为参考图。`);
      await loadConceptAssets();
    } catch (error) {
      setConceptStatus(`${messageOf(error)} ${describeRecovery(error).advice}`, true);
    } finally {
      conceptBusy = false;
      renderConceptGallery();
    }
  }

  function setRevisionStatus(message, isError = false) {
    if (!revisionStatus) return;
    revisionStatus.textContent = message;
    revisionStatus.classList.toggle("error", isError);
  }

  function renderProjectOverview() {
    if (!projectOverview) return;
    projectOverview.hidden = !activeProject;
    if (!activeProject) return;
    const overview = buildProjectOverview(activeProject, projectOverviewData);
    if (overviewStatus) overviewStatus.textContent = overview.statusLabel;
    if (overviewTrust) overviewTrust.textContent = `${overview.trust.label} · ${overview.trust.detail}`;
    if (overviewConfirmed) overviewConfirmed.textContent = overview.confirmedLabel;
    if (overviewDraft) overviewDraft.textContent = overview.draftLabel;
    if (overviewNext) overviewNext.textContent = overview.nextStep.label;
    if (downstreamList) {
      downstreamList.replaceChildren(...overview.downstream.map((stage) => {
        const item = document.createElement("li");
        item.className = "downstream-item";
        item.dataset.state = stage.state;
        const name = document.createElement("span");
        name.className = "downstream-stage";
        name.textContent = stage.stageLabel;
        const status = document.createElement("span");
        status.className = "downstream-status";
        status.textContent = stage.statusLabel;
        item.append(name, status);
        return item;
      }));
    }
  }

  function renderRevisionHistory() {
    if (!revisionHistory) return;
    revisionHistory.hidden = !activeProject || !revisionItems.length;
    if (revisionHistory.hidden) return;
    const view = buildRevisionHistoryView(revisionItems, {
      activeRevision: activeProject.activeDesignRevision,
      confirmedRevision: activeProject.confirmedDesignRevision,
      viewingRevision
    });
    if (revisionCount) revisionCount.textContent = `${view.rows.length} 版`;
    if (revisionViewingNotice) {
      revisionViewingNotice.hidden = !view.viewingHistory;
      revisionViewingNotice.textContent = view.viewingNotice ?? "";
    }
    if (revisionViewingActions) revisionViewingActions.hidden = !view.viewingHistory;
    if (revisionDraftFrom) revisionDraftFrom.disabled = activeProject.status === "archived";
    if (revisionList) {
      revisionList.replaceChildren(...view.rows.map((row) => buildRevisionRow(row)));
    }
    renderCompareControls();
  }

  function buildRevisionRow(row) {
    const item = document.createElement("li");
    item.className = "revision-row";
    item.dataset.revision = String(row.revision);
    if (row.isViewing) item.dataset.viewing = "true";

    const heading = document.createElement("div");
    heading.className = "revision-row-heading";
    const number = document.createElement("strong");
    number.textContent = `修订 ${row.revision}`;
    heading.append(number);
    for (const badge of row.badges) {
      const chip = document.createElement("span");
      chip.className = "revision-badge";
      chip.dataset.badge = badge;
      chip.textContent = badge;
      heading.append(chip);
    }

    const name = document.createElement("p");
    name.className = "revision-name";
    name.textContent = row.name;

    const times = document.createElement("p");
    times.className = "revision-times";
    times.textContent = row.confirmedAt
      ? `创建 ${row.createdAt} · 确认 ${row.confirmedAt}`
      : `创建 ${row.createdAt}`;

    const open = document.createElement("button");
    open.type = "button";
    open.className = "revision-open";
    open.textContent = row.isActive ? "查看活动修订" : "只读查看";
    open.setAttribute("aria-label", `${open.textContent}：修订 ${row.revision}`);
    open.addEventListener("click", () => void openRevision(row.revision));

    item.append(heading, name, times, open);
    return item;
  }

  function renderCompareControls() {
    if (!revisionCompare) return;
    revisionCompare.hidden = revisionItems.length < 2;
    if (revisionCompare.hidden) return;
    const ordered = [...revisionItems].sort((left, right) => right.revision - left.revision);
    for (const [select, defaultRevision] of [
      [revisionCompareFrom, ordered[1]?.revision],
      [revisionCompareTo, ordered[0]?.revision]
    ]) {
      if (!select) continue;
      const previous = select.value;
      select.replaceChildren(...ordered.map((item) => {
        const option = document.createElement("option");
        option.value = String(item.revision);
        option.textContent = `修订 ${item.revision}（${item.status === "confirmed" ? "已确认" : "草稿"}）`;
        return option;
      }));
      const stillValid = ordered.some((item) => String(item.revision) === previous);
      select.value = stillValid ? previous : String(defaultRevision);
    }
  }

  // 完全只读：仅 GET 两个修订并在本地比较，不写入任何状态。
  async function compareRevisions() {
    if (!activeProject || !revisionCompareResult) return;
    const from = Number(revisionCompareFrom?.value);
    const to = Number(revisionCompareTo?.value);
    if (!Number.isInteger(from) || !Number.isInteger(to)) return;
    if (from === to) {
      revisionCompareResult.replaceChildren(emptyLine("请选择两个不同的修订。"));
      return;
    }
    revisionCompareResult.replaceChildren(emptyLine(`正在比较修订 ${from} 和修订 ${to}…`));
    try {
      const [left, right] = await Promise.all(
        [from, to].map(async (revision) => creativeJson(await fetchRevisionResponse(revision)))
      );
      renderDiff(diffDesignRevisions(left, right), from, to);
    } catch (error) {
      revisionCompareResult.replaceChildren(emptyLine(`无法比较：${messageOf(error)}`, true));
    }
  }

  function fetchRevisionResponse(revision) {
    return fetch(
      `/api/creative-projects/${activeProject.id}/design-revisions/${revision}`,
      { cache: "no-store" }
    );
  }

  function emptyLine(text, isError = false) {
    const paragraph = document.createElement("p");
    paragraph.className = isError ? "design-field-error" : "history-empty";
    paragraph.textContent = text;
    return paragraph;
  }

  function renderDiff(diff, from, to) {
    if (!diff.hasChanges) {
      revisionCompareResult.replaceChildren(emptyLine(`修订 ${from} 和修订 ${to} 的设计字段完全相同。`));
      return;
    }
    const heading = document.createElement("p");
    heading.className = "revision-compare-heading";
    const total = diff.groups.reduce((sum, group) => sum + group.entries.length, 0);
    heading.textContent = `修订 ${from} → 修订 ${to}，共 ${total} 处改动。`;

    const nodes = [heading];
    for (const group of diff.groups) {
      if (!group.entries.length) continue;
      const section = document.createElement("div");
      section.className = "diff-group";
      const title = document.createElement("h5");
      title.className = "diff-group-title";
      title.textContent = `${group.label}（${group.entries.length}）`;
      section.append(title);
      for (const entry of group.entries) section.append(buildDiffRow(entry));
      nodes.push(section);
    }
    revisionCompareResult.replaceChildren(...nodes);
  }

  function buildDiffRow(entry) {
    const row = document.createElement("div");
    row.className = "diff-row";
    row.dataset.kind = entry.kind;

    // 文字标签是主要信息，颜色只是辅助。
    const kind = document.createElement("span");
    kind.className = "diff-kind";
    kind.textContent = entry.kindLabel;

    const label = document.createElement("span");
    label.className = "diff-label";
    label.textContent = entry.label;

    const change = document.createElement("span");
    change.className = "diff-change";
    change.textContent = `${entry.before} → ${entry.after}`;

    row.append(kind, label, change);
    return row;
  }

  async function loadRevisionHistory() {
    if (!activeProject) {
      revisionItems = [];
      renderRevisionHistory();
      return;
    }
    try {
      const body = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/design-revisions`,
        { cache: "no-store" }
      ));
      revisionItems = body.items ?? [];
    } catch (error) {
      revisionItems = [];
      setRevisionStatus(`无法读取修订历史：${messageOf(error)}`, true);
    }
    renderRevisionHistory();
  }

  // 只读查看历史修订：读取内容填入表单，但绝不改变 activeDesignRevision。
  async function openRevision(revision) {
    if (!activeProject) return;
    if (revision === activeProject.activeDesignRevision) {
      viewingRevision = null;
      viewedSpec = null;
      renderDesignEditor();
      setRevisionStatus("已回到活动修订，可以继续编辑。");
      return;
    }
    setRevisionStatus(`正在读取修订 ${revision}…`);
    try {
      const spec = await creativeJson(await fetch(
        `/api/creative-projects/${activeProject.id}/design-revisions/${revision}`,
        { cache: "no-store" }
      ));
      viewingRevision = revision;
      viewedSpec = spec;
      renderDesignEditor();
      setRevisionStatus(`正在只读查看修订 ${revision}，活动修订仍是 ${activeProject.activeDesignRevision}。`);
    } catch (error) {
      setRevisionStatus(`无法读取修订 ${revision}：${messageOf(error)}`, true);
    }
  }

  // 以历史修订为基础创建新草稿：内容取自历史，baseRevision 仍是当前活动修订，
  // 因此产生新的修订号，历史文件不会被覆盖。
  async function createDraftFromViewedRevision() {
    if (!activeProject || !viewedSpec) return;
    const sourceRevision = viewedSpec.revision;
    setRevisionStatus(`正在以修订 ${sourceRevision} 为基础创建新草稿…`);
    try {
      const payload = buildDesignSpecPayload(buildDesignFormState(viewedSpec), viewedSpec);
      const saved = await creativeJson(await creativeFetch(`/api/creative-projects/${activeProject.id}/design-spec`, {
        method: "PUT",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseRevision: activeProject.activeDesignRevision ?? null,
          designSpec: payload
        })
      }));
      viewingRevision = null;
      viewedSpec = null;
      await selectProject(activeProject.id);
      setWorkspace("design", { persist: false });
      setRevisionStatus(`已基于修订 ${sourceRevision} 创建新的修订 ${saved.revision}，修订 ${sourceRevision} 仍然保留。`);
    } catch (error) {
      const recovery = describeRecovery(error);
      setRevisionStatus(`${messageOf(error)} ${recovery.advice}`, true);
    }
  }

  function setPartsStatus(message, isError = false) {
    if (!partsStatus) return;
    partsStatus.textContent = message;
    partsStatus.classList.toggle("error", isError);
  }

  function partsReadOnly() {
    if (!activeProject || activeProject.status === "archived") return true;
    return viewedSpec !== null && viewedSpec.revision !== activeProject.activeDesignRevision;
  }

  function labelledField(labelText, control, id) {
    const wrapper = document.createElement("div");
    wrapper.className = "part-field";
    const label = document.createElement("label");
    label.htmlFor = id;
    label.textContent = labelText;
    control.id = id;
    control.disabled = partsReadOnly();
    wrapper.append(label, control);
    return wrapper;
  }

  function textInput(value, onChange, { maxLength } = {}) {
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    if (maxLength) input.maxLength = maxLength;
    input.value = value ?? "";
    input.addEventListener("change", () => onChange(input.value));
    return input;
  }

  function numberInput(value, onChange, { min, max } = {}) {
    const input = document.createElement("input");
    input.type = "number";
    input.inputMode = "numeric";
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    input.value = value === null || value === undefined ? "" : String(value);
    input.addEventListener("change", () => {
      const text = input.value.trim();
      onChange(text === "" ? null : Number(text));
    });
    return input;
  }

  function selectInput(value, options, onChange) {
    const select = document.createElement("select");
    for (const [optionValue, optionLabel] of options) {
      const option = document.createElement("option");
      option.value = optionValue;
      option.textContent = optionLabel;
      select.append(option);
    }
    select.value = value === null ? "" : String(value);
    select.addEventListener("change", () => onChange(select.value === "" ? null : select.value));
    return select;
  }

  function renderPartsEditor() {
    if (!partsEditor) return;
    const hasSpec = Boolean(designBaseSpec);
    if (partsEmpty) {
      partsEmpty.hidden = hasSpec;
      partsEmpty.textContent = activeProject
        ? "还没有设计修订。先在创意工作区生成一版建议，或在设计工作区保存草稿。"
        : "请先选择或创建一个创意项目。";
    }
    partsEditor.hidden = !hasSpec;
    if (!hasSpec) return;
    if (partsSave) partsSave.disabled = partsReadOnly() || partsSaving;
    renderTemplateButtons();
    renderPaletteList();
    renderPartsList();
    renderPartsValidation();
    // 比例预览走 document 事件，**不 import** 那个模块：
    // 这个文件的纯函数要能在 Node 测试里被直接载入，而 proportion-preview.js
    // 在模块顶层就 querySelector。第五处要报数据时照这条走，别加 import。
    document.dispatchEvent(new CustomEvent("crochetgen:parts-changed", {
      detail: {
        parts: structuredClone(draftParts),
        palette: structuredClone(draftPalette),
        targetDimensionsMm: designBaseSpec?.targetDimensionsMm ?? null
      }
    }));
  }

  function renderTemplateButtons() {
    if (!partsTemplateButtons) return;
    partsTemplateButtons.replaceChildren(...PART_TEMPLATES.map((template) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "parts-template-button";
      button.textContent = template.name;
      button.disabled = partsReadOnly() || draftParts.length >= MAX_PARTS;
      button.setAttribute("aria-label", `添加${template.name}部件`);
      button.addEventListener("click", () => {
        draftParts = [...draftParts, buildPartFromTemplate(template, draftParts, draftPalette)];
        setPartsStatus(`已添加“${template.name}”，记得保存。`);
        renderPartsEditor();
      });
      return button;
    }));
  }

  function renderPaletteList() {
    if (!paletteList) return;
    if (paletteCount) paletteCount.textContent = `${draftPalette.length} / ${MAX_PALETTE_ENTRIES}`;
    if (paletteAdd) paletteAdd.disabled = partsReadOnly() || draftPalette.length >= MAX_PALETTE_ENTRIES;
    if (!draftPalette.length) {
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = "还没有项目颜色。确认设计前至少需要 1 种。";
      paletteList.replaceChildren(empty);
      return;
    }
    paletteList.replaceChildren(...draftPalette.map((color, index) => buildPaletteRow(color, index)));
  }

  function buildPaletteRow(color, index) {
    const row = document.createElement("div");
    row.className = "palette-row";
    row.dataset.paletteId = color.id;

    const swatch = document.createElement("span");
    swatch.className = "palette-swatch";
    swatch.style.backgroundColor = normalizeHex(color.hex) ?? "transparent";
    // 色块只是辅助，标签和色值文本才是主要信息，不能只靠颜色区分。
    swatch.setAttribute("aria-hidden", "true");

    const label = labelledField("颜色名称", textInput(color.label, (value) => {
      draftPalette = draftPalette.map((entry, position) => (
        position === index ? { ...entry, label: value } : entry
      ));
      renderPartsValidation();
    }, { maxLength: 40 }), `palette-label-${index}`);

    const hex = labelledField("色值", textInput(color.hex, (value) => {
      const normalized = normalizeHex(value) ?? value.trim();
      draftPalette = draftPalette.map((entry, position) => (
        position === index ? { ...entry, hex: normalized } : entry
      ));
      renderPaletteList();
      renderPartsValidation();
    }, { maxLength: 7 }), `palette-hex-${index}`);

    const idText = document.createElement("span");
    idText.className = "palette-id";
    idText.textContent = `ID ${color.id}`;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "palette-remove";
    remove.textContent = "删除";
    remove.disabled = partsReadOnly();
    remove.setAttribute("aria-label", `删除颜色：${color.label}`);
    remove.addEventListener("click", () => {
      const plan = planPaletteRemoval(color.id, draftParts);
      if (!plan.ok) {
        if (paletteError) paletteError.textContent = plan.message;
        setPartsStatus(plan.message, true);
        return;
      }
      draftPalette = draftPalette.filter((_, position) => position !== index);
      if (paletteError) paletteError.textContent = "";
      setPartsStatus(`已删除颜色“${color.label}”，记得保存。`);
      renderPartsEditor();
    });

    row.append(swatch, label, hex, idText, remove);
    return row;
  }

  function renderPartsList() {
    if (!partsList) return;
    if (partsCount) partsCount.textContent = `${draftParts.length} / ${MAX_PARTS}`;
    if (!draftParts.length) {
      const empty = document.createElement("p");
      empty.className = "history-empty";
      empty.textContent = "还没有部件。用上面的模板快速添加头、身体、手臂和腿。";
      partsList.replaceChildren(empty);
      return;
    }
    partsList.replaceChildren(...draftParts.map((item, index) => buildPartCard(item, index)));
  }

  function updatePart(index, patch) {
    draftParts = draftParts.map((item, position) => (position === index ? { ...item, ...patch } : item));
    renderPartsValidation();
  }

  function buildPartCard(item, index) {
    const card = document.createElement("details");
    card.className = "part-card";
    card.dataset.partId = item.id;
    card.open = draftParts.length <= 3;

    const summary = document.createElement("summary");
    const title = document.createElement("strong");
    title.textContent = item.name;
    const meta = document.createElement("span");
    meta.className = "part-summary-meta";
    const color = draftPalette.find((entry) => entry.id === item.paletteId);
    meta.textContent = `×${item.quantity} · ${item.construction === "crochet" ? "钩织" : "辅料"} · ${color?.label ?? "未指定颜色"}`;
    summary.append(title, meta);
    card.append(summary);

    const grid = document.createElement("div");
    grid.className = "part-grid";

    grid.append(labelledField("部件名称", textInput(item.name, (value) => {
      updatePart(index, { name: value });
      renderPartsList();
    }, { maxLength: 80 }), `part-name-${index}`));

    grid.append(labelledField("数量", numberInput(item.quantity, (value) => {
      updatePart(index, { quantity: value === null ? null : Math.trunc(value) });
      renderPartsList();
    }, { min: 1, max: 20 }), `part-quantity-${index}`));

    for (const axis of ["x", "y", "z"]) {
      grid.append(labelledField(`${axis.toUpperCase()} 尺寸（毫米）`, numberInput(
        item.targetDimensionsMm?.[axis] ?? null,
        (value) => updatePart(index, {
          targetDimensionsMm: { ...item.targetDimensionsMm, [axis]: value }
        }),
        { min: 10, max: 2000 }
      ), `part-${axis}-${index}`));
    }

    grid.append(labelledField("主轴", selectInput(item.mainAxis, [
      ["", "未指定"], ["x", "X"], ["y", "Y"], ["z", "Z"]
    ], (value) => updatePart(index, { mainAxis: value })), `part-axis-${index}`));

    grid.append(labelledField("起针端", selectInput(item.startSide, [
      ["", "未指定"], ["negative", "负向端"], ["positive", "正向端"]
    ], (value) => updatePart(index, { startSide: value })), `part-start-${index}`));

    grid.append(labelledField("主色", selectInput(item.paletteId, [
      ["", "未指定"],
      ...draftPalette.map((entry) => [entry.id, `${entry.label}（${entry.hex}）`])
    ], (value) => {
      updatePart(index, { paletteId: value });
      renderPartsList();
    }), `part-color-${index}`));

    grid.append(labelledField("类型", selectInput(item.construction, [
      ["crochet", "钩织部件"], ["accessory", "非钩织辅料"]
    ], (value) => {
      updatePart(index, { construction: value });
      renderPartsList();
    }), `part-construction-${index}`));

    const actions = document.createElement("div");
    actions.className = "part-actions";

    const duplicate = document.createElement("button");
    duplicate.type = "button";
    duplicate.className = "part-duplicate";
    const plan = planPartDuplication(item, draftParts);
    duplicate.textContent = plan.mode === "increase-quantity" ? `数量 +1（建议）` : "复制为新部件（建议）";
    duplicate.disabled = partsReadOnly();
    duplicate.setAttribute("aria-label", `${duplicate.textContent}：${item.name}`);
    duplicate.addEventListener("click", () => applyDuplication(item, index, plan));
    actions.append(duplicate);

    const alternative = document.createElement("button");
    alternative.type = "button";
    alternative.className = "part-duplicate-alt";
    const altPlan = plan.mode === "increase-quantity"
      ? { mode: "new-part", reason: `已复制“${item.name}”为独立部件。` }
      : { mode: "increase-quantity", quantity: item.quantity + 1, reason: `“${item.name}”数量改为 ${item.quantity + 1}。` };
    alternative.textContent = altPlan.mode === "increase-quantity" ? "数量 +1" : "复制为新部件";
    alternative.disabled = partsReadOnly()
      || (altPlan.mode === "new-part" && draftParts.length >= MAX_PARTS)
      || (altPlan.mode === "increase-quantity" && item.quantity >= 20);
    alternative.setAttribute("aria-label", `${alternative.textContent}：${item.name}`);
    alternative.addEventListener("click", () => applyDuplication(item, index, altPlan));
    actions.append(alternative);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "part-remove";
    remove.textContent = "删除";
    remove.disabled = partsReadOnly();
    remove.setAttribute("aria-label", `删除部件：${item.name}`);
    remove.addEventListener("click", () => {
      draftParts = draftParts.filter((_, position) => position !== index);
      setPartsStatus(`已删除“${item.name}”，记得保存。`);
      renderPartsEditor();
    });
    actions.append(remove);

    card.append(grid, actions);
    return card;
  }

  function applyDuplication(item, index, plan) {
    if (plan.mode === "increase-quantity") {
      const quantity = plan.quantity ?? item.quantity + 1;
      draftParts = draftParts.map((entry, position) => (
        position === index ? { ...entry, quantity } : entry
      ));
    } else {
      const created = plan.part ?? {
        ...structuredClone(item),
        id: makeUniqueSlug(item.id, draftParts.map((entry) => entry.id)),
        name: `${item.name} 2`,
        quantity: 1
      };
      draftParts = [...draftParts, created];
    }
    setPartsStatus(`${plan.reason} 记得保存。`);
    renderPartsEditor();
  }

  function renderPartsValidation() {
    const validation = validatePartsAndPalette({ parts: draftParts, palette: draftPalette });
    const paletteMessages = validation.fieldErrors.filter((error) => error.path.startsWith("palette"));
    const partMessages = validation.fieldErrors.filter((error) => error.path.startsWith("parts"));
    if (paletteError) paletteError.textContent = paletteMessages.map((error) => error.message).join(" ");
    if (partsError) partsError.textContent = partMessages.map((error) => error.message).join(" ");
    if (partsSave) partsSave.disabled = partsReadOnly() || partsSaving || !validation.ok;
    return validation;
  }

  async function savePartsAndPalette() {
    if (!activeProject || !designBaseSpec || partsSaving) return;
    const validation = renderPartsValidation();
    if (!validation.ok) {
      setPartsStatus("请先修正部件或颜色中的问题。", true);
      return;
    }
    partsSaving = true;
    if (partsSave) partsSave.disabled = true;
    setPartsStatus("正在保存部件与颜色…");
    try {
      const payload = buildDesignSpecPayload(buildDesignFormState(designBaseSpec), designBaseSpec);
      payload.palette = draftPalette.map((color) => ({ ...color, hex: normalizeHex(color.hex) ?? color.hex }));
      payload.parts = structuredClone(draftParts);
      payload.fieldSources = { ...payload.fieldSources, palette: "user-entered", parts: "user-entered" };
      const saved = await creativeJson(await creativeFetch(`/api/creative-projects/${activeProject.id}/design-spec`, {
        method: "PUT",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseRevision: activeProject.activeDesignRevision ?? null, designSpec: payload })
      }));
      setPartsStatus(formatSavedAt(saved));
      await selectProject(activeProject.id);
      setWorkspace("parts", { persist: false });
    } catch (error) {
      const recovery = describeRecovery(error);
      setPartsStatus(`${messageOf(error)} ${recovery.advice}`, true);
      if (partsError) {
        partsError.textContent = (error.fieldErrors ?? []).map((entry) => entry.message).join(" ");
      }
    } finally {
      partsSaving = false;
      renderPartsValidation();
    }
  }

  async function refreshProjects() {
    listState = { status: "loading", items: [], error: null };
    renderProjectList();
    try {
      const body = await creativeJson(await fetch("/api/creative-projects", { cache: "no-store" }));
      // 「哪几条老项目没被列出来」通过 DOM 事件交给会话面板，而不是 import 它：
      // 这个文件里的纯函数被 Node 测试直接 import，多一条浏览器专属的顶层依赖
      // 就会让那一整批测试连模块都载不进来。
      // 多租户下响应里根本没有 diagnostics 这个键，那时传出去的是 null＝
      // 「这台部署不在响应里说这件事」，不是「说了、一条都没有」。
      document.dispatchEvent(new CustomEvent("crochetgen:ownership-diagnostics", {
        detail: { scope: "creative-projects", diagnostics: body.diagnostics ?? null }
      }));
      listState = { status: "ready", items: body.items ?? [], error: null };
    } catch (error) {
      listState = { status: "failed", items: [], error };
    }
    renderProjectList();
    return listState;
  }

  async function selectProject(projectId, { persistWorkspace = false } = {}) {
    if (!projectId) return null;
    setSaveState("读取中…");
    try {
      const project = await creativeJson(
        await fetch(`/api/creative-projects/${projectId}`, { cache: "no-store" })
      );
      activeProject = project;
      // 先清掉上一个项目的总览：留着它，切过去的那一瞬间显示的是别人的进度。
      projectOverviewData = null;
      writeStoredProjectId(project.id);
      setWorkspace(project.activeWorkspace, { persist: persistWorkspace });
      setSaveState(project.status === "archived" ? "已归档（只读）" : "已保存");
      viewingRevision = null;
      viewedSpec = null;
      renderStatusBar();
      renderProjectList();
      renderDesignEditor();
      await loadRevisionHistory();
      await loadConceptAssets();
      await loadPartTasks();
      await loadModelAssets();
      await loadMessages();
      return project;
    } catch (error) {
      activeProject = null;
      projectOverviewData = null;
      messages = [];
      renderMessageList();
      renderDesignEditor();
      writeStoredProjectId(null);
      renderStatusBar();
      setSaveState(`项目不可用：${messageOf(error)}`, true);
      return null;
    }
  }

  async function archiveProject(projectId) {
    setProjectStatus("正在归档项目…");
    try {
      await creativeJson(await fetch(`/api/creative-projects/${projectId}/archive`, {
        method: "POST",
        cache: "no-store"
      }));
      setProjectStatus("项目已归档，历史仍可查阅。");
      if (activeProject?.id === projectId) {
        activeProject = null;
        messages = [];
        renderMessageList();
        renderDesignEditor();
        writeStoredProjectId(null);
        renderStatusBar();
        setSaveState("—");
      }
      await refreshProjects();
    } catch (error) {
      setProjectStatus(`归档失败：${messageOf(error)}`, true);
    }
  }

  /**
   * 删除一个项目。
   *
   * **要求把项目名原样打一遍**，不是一个「确定吗」。删除不可撤销，
   * 而一个只需要点一下的按钮迟早会被误点——打名字这件事逼人真的看一眼
   * 自己删的是哪个项目。
   *
   * 删之前先问一次「会删掉什么」，把数目摆给人看：
   * 「里面有 3 份图解和 1 份 BOM」是一个人会犹豫一下的提示，
   * 而「确定要删除吗」不是。
   */
  async function deleteProject(item) {
    let preview = null;
    try {
      preview = await creativeJson(await fetch(
        `/api/creative-projects/${item.id}/deletion-preview`,
        { cache: "no-store" }
      ));
    } catch (error) {
      setProjectStatus(`看不出这个项目里有什么，暂时不能删：${messageOf(error)}`, true);
      return;
    }
    const kinds = Object.entries(preview.counts ?? {});
    const summary = kinds.length === 0
      ? "这个项目里还没有任何内容。"
      : `会一并删掉：${kinds.map(([kind, count]) => `${kind} ${count} 份`).join("、")}。`;
    const jobNote = preview.jobs?.deletable?.length
      ? `另有 ${preview.jobs.deletable.length} 次本机生成的产物会被删掉。`
      : "";
    const keptNote = preview.jobs?.keptForOthers?.length
      ? `有 ${preview.jobs.keptForOthers.length} 次生成因为别的项目还在用，会保留。`
      : "";

    const typed = globalThis.prompt(
      `删除「${item.name}」**不可撤销**。
${summary}${jobNote}${keptNote}

`
      + `确认请把项目名原样输入一遍：`
    );
    // 取消（null）和输入空字符串是两回事，但结果一样：什么都不做。
    if (typed === null) return;

    setProjectStatus("正在删除项目…");
    try {
      const result = await creativeJson(await fetch(`/api/creative-projects/${item.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ confirmName: typed })
      }));
      setProjectStatus(
        `项目已删除，数据不可恢复。`
        + (result.keptJobs > 0 ? `（有 ${result.keptJobs} 次生成因为别的项目还在用而保留。）` : "")
      );
      if (activeProject?.id === item.id) {
        activeProject = null;
        messages = [];
        renderMessageList();
        renderDesignEditor();
        writeStoredProjectId(null);
        renderStatusBar();
        setSaveState("—");
      }
      await refreshProjects();
    } catch (error) {
      setProjectStatus(`删除失败：${messageOf(error)}`, true);
    }
  }

  async function restoreProjects() {
    const state = await refreshProjects();
    if (state.status !== "ready") return;
    const projectId = pickRestorableProjectId({ items: state.items, storedId: readStoredProjectId() });
    if (!projectId) {
      writeStoredProjectId(null);
      renderStatusBar();
      setSaveState("—");
      return;
    }
    await selectProject(projectId);
  }

  projectForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = projectNameInput?.value.trim() ?? "";
    const initialIdea = projectIdeaInput?.value.trim() ?? "";
    if (!name && !initialIdea) {
      setProjectStatus("请输入项目名称或初始创意。", true);
      (projectNameInput ?? projectIdeaInput)?.focus();
      return;
    }
    if (projectSubmit) projectSubmit.disabled = true;
    setProjectStatus("正在创建项目…");
    try {
      const payload = {};
      if (name) payload.name = name;
      if (initialIdea) payload.initialIdea = initialIdea;
      const project = await creativeJson(await fetch("/api/creative-projects", {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      }));
      projectForm.reset();
      setProjectStatus(`已创建“${project.name}”。`);
      await refreshProjects();
      await selectProject(project.id);
    } catch (error) {
      setProjectStatus(`创建失败：${messageOf(error)}`, true);
    } finally {
      if (projectSubmit) projectSubmit.disabled = false;
    }
  });

  messageForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!activeProject) {
      setMessageStatus("请先选择或创建一个创意项目。", true);
      return;
    }
    const draft = validateMessageDraft(messageInput?.value ?? "");
    if (!draft.ok) {
      setMessageStatus(draft.message, true);
      messageInput?.focus();
      return;
    }
    await sendMessage(draft.content, newRequestId());
  });

  messageInput?.addEventListener("input", updateMessageCount);

  partTasksPrepare?.addEventListener("click", preparePartTasks);
  partTasksRefresh?.addEventListener("click", () => void loadPartTasks());
  partTasksCreate?.addEventListener("click", () => void createPartTasks());
  partTasksCancel?.addEventListener("click", () => {
    if (partTasksPreview) partTasksPreview.hidden = true;
    setPartTaskStatus("已取消，没有创建任何任务。");
    partTasksPrepare?.focus();
  });
  conceptUploadForm?.addEventListener("submit", uploadConceptAsset);
  modelUploadForm?.addEventListener("submit", uploadModel);
  patternBatchForm?.addEventListener("submit", submitPatternBatch);
  patternBatchSync?.addEventListener("click", () => void syncPatternBatch());
  conceptGenerate?.addEventListener("click", () => void generateConceptAssets());
  revisionCompareRun?.addEventListener("click", () => void compareRevisions());
  revisionDraftFrom?.addEventListener("click", () => void createDraftFromViewedRevision());
  revisionBackToActive?.addEventListener("click", () => {
    void openRevision(activeProject?.activeDesignRevision);
  });

  partsSave?.addEventListener("click", () => void savePartsAndPalette());
  paletteAdd?.addEventListener("click", () => {
    const id = makeUniqueSlug(`color-${draftPalette.length + 1}`, draftPalette.map((entry) => entry.id));
    draftPalette = [...draftPalette, { id, label: `颜色 ${draftPalette.length + 1}`, hex: "#c96832" }];
    setPartsStatus("已新增一种颜色，请填写名称和色值后保存。");
    renderPartsEditor();
  });

  designForm?.addEventListener("submit", handleDesignSave);
  designConfirm?.addEventListener("click", () => void handleDesignConfirm());
  designConfirmApply?.addEventListener("click", () => void applyDesignConfirmation());
  designConfirmCancel?.addEventListener("click", () => {
    hideConfirmPreview();
    setDesignStatus("已取消确认，编辑内容仍在表单里。");
    designConfirm?.focus();
  });

  messageInput?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    messageForm?.requestSubmit();
  });

  for (const control of workspaceControls) {
    control.addEventListener("click", () => setWorkspace(control.dataset.creativeWorkspace));
  }

  // 项目包（D-11）。页面、PDF、ZIP 都从 /package.json 那一份出发——
  // 页面这里自己再推一次「够不够完整」，就会有机会和 PDF 说得不一样。
  let projectPackage = null;

  function renderProjectPackage(view) {
    if (projectPackageState) projectPackageState.textContent = view.state;
    if (projectPackageStatus) projectPackageStatus.textContent = view.summary;
    if (projectPackageGaps) {
      projectPackageGaps.replaceChildren(...view.rows.map((row) => {
        const item = document.createElement("li");
        item.className = "part-task-row";
        item.dataset.tone = row.tone;
        item.textContent = `${row.mark} ${row.area}：${row.reason}`;
        return item;
      }));
    }
    for (const button of [projectPackageZip, projectPackagePdf]) {
      if (button) button.disabled = !view.canExport;
    }
  }

  async function loadProjectPackage() {
    if (!activeProject) {
      renderProjectPackage(buildProjectPackageView({ status: "idle" }));
  renderWeighingList(buildWeighingListView({ status: "idle" }));
  renderCalibrationSuggestion(buildCalibrationSuggestionView(null));
      return null;
    }
    renderProjectPackage(buildProjectPackageView({ status: "loading" }));
    try {
      projectPackage = await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/package.json`,
        { cache: "no-store" }
      ));
      renderProjectPackage(buildProjectPackageView({ status: "ready", package: projectPackage }));
      return projectPackage;
    } catch (error) {
      projectPackage = null;
      renderProjectPackage(buildProjectPackageView({ status: "error", error }));
      return null;
    }
  }

  projectPackageRefresh?.addEventListener("click", () => void loadProjectPackage());

  projectPackageZip?.addEventListener("click", () => {
    if (!activeProject) return;
    // ZIP 由服务端打好，浏览器只负责触发下载：包的内容不在这里拼，
    // 拼一次就多一份可能和 /package.json 不一致的真相。
    const anchor = document.createElement("a");
    anchor.href = `/api/creative-projects/${activeProject.id}/package.zip`;
    anchor.download = "";
    anchor.click();
  });

  projectPackagePdf?.addEventListener("click", async () => {
    const pkg = projectPackage ?? await loadProjectPackage();
    if (!pkg) return;
    if (projectPackageNotice) {
      projectPackageNotice.hidden = false;
      projectPackageNotice.textContent = "正在生成 PDF…";
    }
    try {
      const { downloadProjectPackagePdf } = await import("/pdf-export.js");
      const result = await downloadProjectPackagePdf(pkg);
      if (projectPackageNotice) {
        projectPackageNotice.textContent = `已导出 ${result.fileName}（${result.pageCount} 页）。`;
      }
    } catch (error) {
      if (projectPackageNotice) {
        projectPackageNotice.textContent = error instanceof Error ? error.message : String(error);
      }
    }
  });

  // 实物试钩与校准（E-09）。页面**只摆不算**：三列里的每个数都来自
  // /trial-weighings/:n 返回的 comparison。这里自己算一次误差，
  // 就等于给了页面、PDF、JSON 之外的第四份真相。
  let weighingForm = null;

  function renderWeighingComparison(view) {
    if (!weighingComparison) return;
    weighingComparison.hidden = !view.comparable && !view.notice;
    if (weighingComparisonNotice) weighingComparisonNotice.textContent = view.notice ?? "";
    if (!weighingComparisonRows) return;

    const cell = (text) => {
      const td = document.createElement("td");
      td.textContent = text;
      return td;
    };

    const errorCell = (text, tone, label, notes) => {
      const td = document.createElement("td");
      const span = document.createElement("span");
      span.className = "trial-weighing-error";
      span.dataset.tone = tone ?? "muted";
      // 百分比和方向都在文本里；颜色只是冗余的第二条线索。
      // 方向说明和数值相同时（例如两边都是「无法比较」）只说一遍。
      span.append(text);
      if (label && label !== text) {
        span.append(Object.assign(document.createElement("small"), { textContent: label }));
      }
      td.append(span);
      for (const note of notes ?? []) {
        td.append(Object.assign(document.createElement("p"), {
          className: "trial-weighing-note",
          textContent: note
        }));
      }
      return td;
    };

    const rows = view.rows.map((row) => {
      const tr = document.createElement("tr");
      const label = document.createElement("th");
      label.scope = "row";
      label.textContent = `${row.label}（${row.scope}）`;
      tr.append(label, cell(row.estimated), cell(row.rework ? `${row.actual} · ${row.rework}` : row.actual));
      tr.append(errorCell(row.error, row.errorTone, row.errorLabel, row.notes));
      return tr;
    });

    if (view.stuffing) {
      const tr = document.createElement("tr");
      const label = document.createElement("th");
      label.scope = "row";
      label.textContent = view.stuffing.label;
      tr.append(label, cell(view.stuffing.estimated), cell(view.stuffing.actual));
      tr.append(errorCell(view.stuffing.error, "muted", "", view.stuffing.notes));
      rows.push(tr);
    }

    if (view.total) {
      const tr = document.createElement("tr");
      const label = document.createElement("th");
      label.scope = "row";
      label.textContent = view.total.partial ? "合计（不完整）" : "合计";
      tr.append(label, cell(view.total.estimated), cell(view.total.actual));
      tr.append(errorCell(view.total.error, "muted", ""));
      rows.push(tr);
    }
    weighingComparisonRows.replaceChildren(...rows);
  }

  function renderWeighingList(view) {
    if (weighingState) weighingState.textContent = view.state;
    if (weighingStatus) weighingStatus.textContent = view.summary;
    if (!weighingList) return;
    weighingList.replaceChildren(...view.rows.map((row) => {
      const item = document.createElement("li");
      item.className = "part-task-row";
      item.dataset.tone = row.tone;
      item.textContent = `${row.mark} 第 ${row.revision} 版 · ${row.statusLabel} · ${row.outcomeLabel}`
        + ` · ${row.testerName} · 对照 BOM 第 ${row.bomRevision} 版`;
      return item;
    }));
  }

  function renderCalibrationSuggestion(view) {
    if (calibrationSummary) calibrationSummary.textContent = view.summary;
    if (calibrationCannotSeparate) {
      calibrationCannotSeparate.textContent = view.cannotSeparate
        ? `推不出 ${view.cannotSeparate.keys}：${view.cannotSeparate.reason}`
        : "";
    }
    if (!calibrationGroups) return;
    calibrationGroups.replaceChildren(...view.groups.map((group) => {
      const item = document.createElement("li");
      item.className = "part-task-row";
      const lines = [
        `${group.scope} · ${group.sampleCount} 个样本`,
        `一针平均：${group.blended}`,
        `修正系数：${group.correction}`,
        ...group.missing
      ];
      item.textContent = lines.join("　");
      return item;
    }));
  }

  function renderWeighingForm(form) {
    if (!weighingColors) return;
    weighingColors.replaceChildren(...form.colors.map((entry, index) => {
      const row = document.createElement("div");
      row.className = "trial-weighing-color-row";
      row.append(Object.assign(document.createElement("strong"), { textContent: entry.label }));

      const fields = document.createElement("div");
      fields.className = "trial-weighing-color-fields";
      const numberField = (key, text, step) => {
        const label = document.createElement("label");
        const id = `trial-weighing-${key}-${index}`;
        label.htmlFor = id;
        label.append(text);
        const input = document.createElement("input");
        input.id = id;
        input.type = "number";
        input.step = step;
        input.min = "0";
        input.inputMode = "decimal";
        input.addEventListener("input", () => { form.colors[index][key] = input.value; });
        label.append(input);
        return label;
      };
      fields.append(
        numberField("startGrams", "开始重量（克）", "0.1"),
        numberField("remainingGrams", "剩余重量（克）", "0.1"),
        numberField("consumedGrams", "实际消耗（克）", "0.1"),
        numberField("reworkGrams", "返工另用（克）", "0.1")
      );

      const scope = document.createElement("label");
      const scopeId = `trial-weighing-scope-${index}`;
      scope.htmlFor = scopeId;
      scope.append("这次消耗含不含缝合用线");
      const select = document.createElement("select");
      select.id = scopeId;
      // 没有默认值：给它默认「不含」等于替记录者声明了一件他没说过的事。
      for (const [value, text] of [["", "请选择"], ["true", "含缝合用线"], ["false", "不含缝合用线"]]) {
        select.append(Object.assign(document.createElement("option"), { value, textContent: text }));
      }
      select.addEventListener("change", () => {
        form.colors[index].includesSeaming = select.value === "" ? null : select.value === "true";
      });
      scope.append(select);
      fields.append(scope);

      row.append(fields);
      return row;
    }));
  }

  async function loadWeighings() {
    if (!activeProject) {
      renderWeighingList(buildWeighingListView({ status: "idle" }));
      renderCalibrationSuggestion(buildCalibrationSuggestionView(null));
      renderWeighingComparison(buildWeighingComparisonView(null));
      return;
    }
    renderWeighingList(buildWeighingListView({ status: "loading" }));
    try {
      const base = `/api/creative-projects/${activeProject.id}`;
      const listing = await creativeJson(await creativeFetch(`${base}/trial-weighings`, { cache: "no-store" }));
      renderWeighingList(buildWeighingListView({ status: "ready", listing }));

      const suggestion = await creativeJson(
        await creativeFetch(`${base}/calibration-suggestion`, { cache: "no-store" })
      );
      renderCalibrationSuggestion(buildCalibrationSuggestionView(suggestion));

      const latest = listing.items.length ? listing.items[listing.items.length - 1] : null;
      if (latest) {
        const report = await creativeJson(
          await creativeFetch(`${base}/trial-weighings/${latest.revision}`, { cache: "no-store" })
        );
        renderWeighingComparison(buildWeighingComparisonView(report));
      } else {
        renderWeighingComparison(buildWeighingComparisonView(null));
      }
    } catch (error) {
      renderWeighingList(buildWeighingListView({ status: "error", error }));
    }
  }

  weighingRefresh?.addEventListener("click", () => void loadWeighings());

  weighingPrepare?.addEventListener("click", async () => {
    if (!activeProject) return;
    try {
      const context = await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/trial-weighings/context`,
        { cache: "no-store" }
      ));
      weighingForm = buildWeighingFormState(context);
      renderWeighingForm(weighingForm);
      if (weighingFormElement) weighingFormElement.hidden = false;
      if (weighingNotice) {
        weighingNotice.hidden = context.unmappedColors.length === 0;
        weighingNotice.textContent = context.unmappedColors.length
          ? `这些设计色还没绑定线材，称不了：${context.unmappedColors.join("、")}。`
          : "";
      }
    } catch (error) {
      if (weighingStatus) weighingStatus.textContent = error.message;
    }
  });

  weighingCancel?.addEventListener("click", () => {
    weighingForm = null;
    if (weighingFormElement) weighingFormElement.hidden = true;
  });

  weighingFormElement?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!activeProject || !weighingForm) return;
    const payload = buildWeighingPayload(weighingForm, {
      testerName: weighingTester?.value ?? "",
      precisionGrams: weighingPrecision?.value ?? "",
      scaleModel: weighingScaleModel?.value ?? "",
      stuffingGrams: weighingStuffing?.value ?? "",
      stuffingLevel: weighingStuffingLevel?.value ?? "standard",
      outcome: weighingOutcome?.value ?? "completed",
      notes: weighingNotes?.value ?? ""
    });
    try {
      const saved = await creativeJson(await creativeFetch(
        `/api/creative-projects/${activeProject.id}/trial-weighings`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }
      ));
      weighingForm = null;
      if (weighingFormElement) weighingFormElement.hidden = true;
      if (weighingStatus) {
        // 保存成功不等于采信：这句话要说出来，否则用户会以为已经算数了。
        weighingStatus.textContent = saved.completeness.complete
          ? `已保存第 ${saved.weighing.revision} 版，等待复核。`
          : `已保存第 ${saved.weighing.revision} 版，但它还不完整：`
            + `${saved.completeness.missing.join("　")}`;
      }
      await loadWeighings();
    } catch (error) {
      if (weighingStatus) {
        weighingStatus.textContent = error.fieldErrors?.length
          ? `${error.message}　${error.fieldErrors.map((entry) => entry.message).join("　")}`
          : error.message;
      }
    }
  });

  refreshButton?.addEventListener("click", () => void refreshProjects());

  setWorkspace("creative", { persist: false });
  renderStatusBar();
  renderDesignEditor();
  void restoreProjects();

  renderProjectPackage(buildProjectPackageView({ status: "idle" }));

  return { refreshProjects, selectProject, setWorkspace, loadProjectPackage, loadWeighings };
}

if (typeof document !== "undefined") {
  mountCreativeWorkspace(document);
}
