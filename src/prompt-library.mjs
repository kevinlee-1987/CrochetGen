// F-04：提示词与 JSON Schema 的加载与校验。
//
// 提示词是**版本化的数据文件**，不是代码里的字符串。改提示词是一次数据变更，
// 和系数表同一条路子（ADR-005）。
//
// 它连系数表踩过的那个洞也一并处理了：**改了内容但没改版本号，下游看不见。**
// 人手维护的版本号会忘，而「这份规格是哪一版提示词建议出来的」这个问题
// 将来一定要答得出。所以除了 promptVersion 还有内容哈希——
// 版本号是给人看的，哈希是给失效判定用的。

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_PROMPT_PATH = path.join(projectRoot, "configs", "prompts", "creative-v1.json");
/** 部件轮廓提示词（F-09）。和创意那份是两个文件——两种产出，两套约束。 */
export const DEFAULT_SHAPE_PROMPT_PATH = path.join(projectRoot, "configs", "prompts", "shape-v1.json");

const PROMPT_FIELDS = new Set([
  "promptVersion",
  "systemPrompt",
  // F-10：附上参考图时多说的那一段。**没有这个字段＝这份提示词不读图**，
  // 和 jsonSchema 缺失表示「不约束结构化输出」是同一条：缺失是「不适用」，
  // 不是「有一个空的」。它是提示词，所以它在这个文件里，不在适配器的代码里。
  "referenceImagePrompt",
  "jsonSchema",
  "$comment",
  "createdAt"
]);

export class PromptLibraryError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "PromptLibraryError";
    this.code = code;
  }
}

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export function validatePrompt(input) {
  const errors = [];
  const addError = (path$, code, message) => errors.push({ path: path$, code, message });

  if (!isPlainObject(input)) {
    addError("$", "INVALID_PROMPT", "提示词文件必须是 JSON 对象。");
    return { ok: false, value: input, errors };
  }

  for (const field of Object.keys(input)) {
    if (!PROMPT_FIELDS.has(field)) {
      // 收紧而不是放行：提示词文件是契约。放一个 temperature 进来，
      // 它就会在某处被读到，而那处不在这份契约的管辖内。
      addError(field, "UNKNOWN_PROMPT_FIELD", "提示词文件不支持这个字段。");
    }
  }

  if (typeof input.promptVersion !== "string" || input.promptVersion.trim() === "") {
    addError("promptVersion", "INVALID_PROMPT_VERSION", "提示词必须有版本号。");
  }
  if (typeof input.systemPrompt !== "string" || input.systemPrompt.trim() === "") {
    addError("systemPrompt", "INVALID_SYSTEM_PROMPT", "提示词正文不能为空。");
  }
  // jsonSchema **可以没有**，含义是「这份提示词不约束结构化输出」——
  // 图像提示词就是这样：它要的产出是图片字节，没有 JSON 结构可约束。
  // 硬塞一个占位 schema 会让人以为那里真的有约束在起作用。
  // 字段缺失＝不适用；写了就必须是合法的。
  if (input.referenceImagePrompt !== undefined
    && (typeof input.referenceImagePrompt !== "string" || input.referenceImagePrompt.trim() === "")) {
    addError("referenceImagePrompt", "INVALID_REFERENCE_PROMPT", "读图提示词写了就不能是空的。");
  }
  if (input.jsonSchema !== undefined && input.jsonSchema !== null) {
    if (!isPlainObject(input.jsonSchema)) {
      addError("jsonSchema", "INVALID_PROMPT_SCHEMA", "jsonSchema 必须是 JSON 对象。");
    } else if (input.jsonSchema.type !== "object") {
      addError("jsonSchema.type", "INVALID_PROMPT_SCHEMA", "结构化输出的顶层必须是 object。");
    }
  }

  return { ok: errors.length === 0, value: input, errors };
}

/**
 * 提示词的内容指纹。
 *
 * 只哈希**影响产出的那几部分**：版本号、正文、schema。
 * `$comment` 与 `createdAt` 不进哈希——重新保存一次文件但一个字没改，
 * 不该让所有既有规格都跳出来说是另一版提示词出来的。
 */
export function promptSha256(prompt) {
  const canonical = {
    promptVersion: prompt?.promptVersion ?? null,
    systemPrompt: prompt?.systemPrompt ?? null,
    jsonSchema: stableClone(prompt?.jsonSchema ?? null)
  };
  // **只在真的有这一段时才进哈希。** 无条件塞一个 null 进去会让每一份既有提示词的
  // 指纹当场变一遍，于是所有既有规格都跳出来说自己是另一版提示词出来的——
  // 而那些文件一个字都没改。缺失＝不适用，不适用的东西不该改变指纹。
  if (typeof prompt?.referenceImagePrompt === "string") {
    canonical.referenceImagePrompt = prompt.referenceImagePrompt;
  }
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** 按键名排序地重建对象，让哈希与书写顺序无关。 */
function stableClone(value) {
  if (Array.isArray(value)) return value.map(stableClone);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableClone(value[key])]));
}

/** 读入并当场校验。不合法就抛，不让半合法的提示词流到下游。 */
export async function loadPrompt(source = DEFAULT_PROMPT_PATH) {
  const filePath = source instanceof URL ? fileURLToPath(source) : String(source);
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new PromptLibraryError("PROMPT_NOT_FOUND", `找不到提示词文件：${filePath}`, { cause: error });
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new PromptLibraryError("PROMPT_CORRUPT", "提示词文件不是合法的 JSON。", { cause: error });
  }

  const validation = validatePrompt(parsed);
  if (!validation.ok) {
    throw new PromptLibraryError(
      "PROMPT_INVALID",
      `提示词文件不合法：${validation.errors.map((error) => error.path).join("、")}`
    );
  }
  return { ...validation.value, promptSha256: promptSha256(validation.value) };
}
