// 系数表的加载与「这一项现在算不算得出来」的判定（D-02）。
//
// 这一层不算任何数字，只回答两个问题：这类条目依赖哪些系数、那些系数现在有没有来源。
// 把它单独拎出来，是为了让 ADR-005 的那条规则只有一个实现——
// 一旦「无来源即降级」散落在各处，早晚会有一处忘了判，而那一处会给出一个看起来正常的数字。

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { COEFFICIENT_KEYS, confidenceForSources, isUsableSource, validateCoefficientTable } from "./bom.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const PLACEHOLDER_TABLE_PATH = path.join(projectRoot, "configs", "bom-coefficients-v1.json");

/**
 * 每类条目实际依赖哪些系数。写死在这里而不是由调用方临时传入，
 * 是因为「牵连范围要与真实依赖一致」这条规矩一旦让调用方自己填，
 * 就会有人为了让页面好看而少填一项。
 */
export const BOM_ITEM_REQUIREMENTS = Object.freeze({
  // 线材：起针、短针、加针、减针各有各的耗线系数，外加缝合藏线余量与损耗率。
  yarn: Object.freeze(["mr", "sc", "inc", "dec", "seamAllowanceMetres", "wasteRate"]),
  // 填充棉：只看密度系数，与线材那边的系数互不牵连。
  stuffing: Object.freeze(["stuffingDensityGramsPerCm3"]),
  // 离散辅料按确认后的设计规格数个数，不经过任何系数。
  notion: Object.freeze([])
});

const COEFFICIENT_LABELS = {
  mr: "起针（魔术环）耗线系数",
  sc: "短针耗线系数",
  inc: "加针耗线系数",
  dec: "减针耗线系数",
  seamAllowanceMetres: "缝合与藏线余量",
  wasteRate: "损耗率",
  stuffingDensityGramsPerCm3: "填充棉密度系数"
};

export class CoefficientTableError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "CoefficientTableError";
    this.code = code;
  }
}

/**
 * 读入并当场校验系数表。不合法就抛，不让它流到下游——
 * 一份半合法的表在下游只会变成一个来路不明的数字。
 */
export async function loadCoefficientTable(source = PLACEHOLDER_TABLE_PATH) {
  const filePath = source instanceof URL ? fileURLToPath(source) : String(source);
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new CoefficientTableError(
        "COEFFICIENT_TABLE_NOT_FOUND",
        "找不到系数表文件。",
        { cause: error }
      );
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CoefficientTableError("COEFFICIENT_TABLE_CORRUPT", "系数表不是合法的 JSON。", { cause: error });
  }

  const validation = validateCoefficientTable(parsed);
  if (!validation.ok) {
    throw new CoefficientTableError(
      "COEFFICIENT_TABLE_INVALID",
      `系数表不合法：${validation.errors.map((error) => error.path).join("、")}`
    );
  }
  return validation.value;
}

/**
 * 系数表的内容指纹。
 *
 * 存在的理由是一个具体的洞：**采纳一条校准建议是「填数据」，不是「改公式版本」**。
 * 人把 `sc.value` 与 `sc.source` 填进 `configs/bom-coefficients-v1.json` 之后，
 * `bomFormulaVersion` 仍然是 1.0.0——于是仅比对公式版本的失效判定完全看不见这件事，
 * 一份本来能重算出克数的 D 级 BOM 会一直显示成「没问题」。
 *
 * 只哈希**影响数值的那几部分**：系数、参考条件、填充参考、公式版本。
 * `$comment` 与 `createdAt` 不进哈希——重新保存一次文件但一个数都没改，
 * 不该让所有既有 BOM 都跳出来说要重算。
 */
export function coefficientTableSha256(table) {
  const canonical = {
    bomFormulaVersion: table?.bomFormulaVersion ?? null,
    coefficients: Object.fromEntries(
      COEFFICIENT_KEYS.map((key) => {
        const entry = table?.coefficients?.[key] ?? null;
        return [key, entry === null ? null : {
          value: entry.value ?? null,
          unit: entry.unit ?? null,
          source: entry.source ?? null
        }];
      })
    ),
    referenceConditions: table?.referenceConditions ?? null,
    stuffingReference: table?.stuffingReference ?? null
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * 判定某一类条目现在算不算得出来。
 *
 * 依赖里只要缺一项，整条就算不出——一个线材条目连基础米数都算不出来，
 * 损耗和克数也就无从谈起。所以这里返回的是「整条」的结论，不是逐字段的。
 * 部分降级发生在条目之间：缺填充棉密度不影响线材条目（ADR-005）。
 */
export function assessAvailability(table, kind, { materialProfileIds = null } = {}) {
  if (!Object.hasOwn(BOM_ITEM_REQUIREMENTS, kind)) {
    throw new Error(`未知的 BOM 条目类型：${kind}`);
  }
  const required = BOM_ITEM_REQUIREMENTS[kind];

  // 表本身不合法时，逐项报「缺来源」会误导——问题不在某一项，在整张表。
  if (!validateCoefficientTable(table).ok) {
    return {
      kind,
      usable: false,
      confidence: "D",
      missing: ["系数表不合法，无法据此计算。"],
      caveats: [],
      sources: []
    };
  }

  const missing = [];
  const sources = [];
  for (const key of required) {
    const entry = table.coefficients[key];
    if (isUsableSource(entry?.source)) {
      sources.push(entry.source);
    } else {
      missing.push(`${COEFFICIENT_LABELS[key] ?? key}（${key}）尚无来源`);
    }
  }

  if (missing.length > 0) {
    return { kind, usable: false, confidence: "D", missing, caveats: [], sources };
  }
  const confidence = required.length === 0
    ? "C"
    : confidenceForSources(sources, { materialProfileIds });

  // 只到 C 而不是 B 时，要说清是「来源类型不够」还是「不知道那是哪一团线」——
  // 两者要补的东西完全不同。
  const caveats = [];
  if (confidence === "C" && required.length > 0
    && sources.every((source) => source.kind === "measured-swatch")) {
    // 分两种说，因为要补的东西完全不同：
    // 「没写清是哪团线」要补的是记录；「拿另一团线量的」要补的是重新量一次。
    caveats.push(
      sources.some((source) => !source.materialProfileId)
        ? "这些系数来自实测样片，但没有说明是拿哪一团线量的，所以只能算未校准估算。"
        : !Array.isArray(materialProfileIds) || materialProfileIds.length === 0
          ? "这些系数来自实测样片，但不知道本项目用的是哪一团线，无法确认是否同材料。"
          : "这些系数是拿另一团线量的，与本项目实际用的线不是同一团，所以只能算未校准估算。"
    );
  }

  return {
    kind,
    usable: true,
    // 置信只看这一条实际依赖的那几项，不看整张表——
    // 否则填充棉那项会被线材依赖里的研究基线无端拖低。
    confidence,
    missing: [],
    caveats,
    sources
  };
}
