#!/usr/bin/env node
// 把标准样片的称重记录算成系数表（`docs/swatch-protocol-v1.md`）。
//
//   node scripts/fill-coefficients.mjs configs/swatch-measurements-v1.json
//   node scripts/fill-coefficients.mjs configs/swatch-measurements-v1.json --write
//
// 不加 --write 只算不写：把拟合结果、逐片的预测与实测、残差和自检都打出来，
// 让人先看一眼再决定。**默认不写**是刻意的——系数表是不可变版本，
// 写进去就多一个版本号，而一次手滑写进去的错数字看起来和对的一模一样。
//
// 这个文件只做 I/O 与呈现，算术全在 src/swatch-fit.mjs（那里有测试逐条钉着）。

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { validateCoefficientTable } from "../src/bom.mjs";
import { PLACEHOLDER_TABLE_PATH, loadCoefficientTable } from "../src/bom-coefficients.mjs";
import {
  MAX_UNCERTAINTY_RATIO,
  STITCH_KEYS,
  SwatchFitError,
  bumpFormulaVersion,
  fitSeamAllowance,
  fitStitchCoefficients,
  fitStuffingDensity
} from "../src/swatch-fit.mjs";

const out = (line = "") => process.stdout.write(`${line}\n`);
const fail = (message, details = []) => {
  process.stderr.write(`\n✗ ${message}\n`);
  for (const detail of details) process.stderr.write(`  · ${detail}\n`);
  process.stderr.write("\n");
  process.exit(1);
};

const round = (value, digits) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const percent = (ratio) => `${ratio >= 0 ? "+" : ""}${round(ratio * 100, 2)}%`;

function requireFilled(measurements) {
  const missing = [];
  const material = measurements?.material ?? {};
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/
    .test(String(material.materialProfileId ?? ""))) {
    // 事后补不了：你没法证明当时用的是哪一团线。缺它置信最高只到 C。
    missing.push("material.materialProfileId 必须是系统里那份材料档案的 UUID——缺它置信最高只能到 C。");
  }
  for (const [field, label] of [["skeinGrams", "每团克数"], ["skeinMetres", "每团米数"]]) {
    if (!(material[field] > 0)) missing.push(`material.${field}（${label}）必须是正数，否则换算不出米/针。`);
  }
  if (!(measurements?.scale?.precisionGrams > 0)) {
    missing.push("scale.precisionGrams 必填——没有精度就无法判断差额是误差还是事实。");
  }
  for (const [field, label] of [
    ["stitchesPer10cm", "每 10 cm 针数"],
    ["roundsPer10cm", "每 10 cm 圈数"],
    ["hookSizeMm", "钩针毫米数"]
  ]) {
    if (!(measurements?.gauge?.[field] > 0)) {
      missing.push(`gauge.${field}（${label}）必填——系数是在某组条件下测的，条件不写引擎就拒绝计算。`);
    }
  }
  const waste = measurements?.wasteRate ?? {};
  if (!(waste.value > 0) || typeof waste.reference !== "string" || waste.reference.trim() === "") {
    missing.push(
      "wasteRate.value 与 wasteRate.reference 必填。样片量不出损耗率（规程 §6）："
      + "第一轮按自定值填 research-baseline，10 套实物回来之后再换成实测。"
    );
  }
  if (missing.length > 0) fail("记录还没填完，没有拟合。", missing);
}

function reportFit(fitted, tailPerSwatchMetres) {
  out("\n── 逐片：实测 vs 预测 ───────────────────────────────");
  out("  片号  类型      实测(米)   预测(米)   残差(米)   残差比");
  for (const entry of fitted.residuals) {
    out(
      `  ${String(entry.id).padEnd(5)} ${String(entry.label).padEnd(8)} `
      + `${String(round(entry.consumedMetres, 3)).padStart(8)} `
      + `${String(round(entry.predictedMetres, 3)).padStart(10)} `
      + `${String(round(entry.residualMetres, 3)).padStart(10)} `
      + `${String(entry.residualRatio === null ? "—" : percent(entry.residualRatio)).padStart(9)}`
    );
  }
  out(`\n  最大残差比：${percent(fitted.maxAbsResidualRatio)}`);
  out("  线性模型是引擎的假设，不是事实。残差大就说明这套系数只在与样片相近的尺寸上可靠。");

  out("\n── 模型自检：线头常数项 ─────────────────────────────");
  out(`  解出的每片线头总长：${round(fitted.tailMetres, 3)} 米`);
  if (tailPerSwatchMetres > 0) {
    const gap = fitted.tailMetres - tailPerSwatchMetres;
    out(`  你声明的（起止各留一段）：${round(tailPerSwatchMetres, 3)} 米，相差 ${round(gap, 3)} 米`);
    // 常数项自己也带噪声，拿它和一个固定比例去比会误报。用它自身的不确定度当尺子。
    const noise = fitted.uncertainty.tail.metres;
    out(`  这个常数项自身的噪声：± ${round(noise, 3)} 米`);
    out(Math.abs(gap) <= Math.max(noise * 2, tailPerSwatchMetres * 0.5)
      ? "  ✓ 差额在它自己的噪声量级内，线性模型在这套数据上站得住。"
      : "  ⚠ 差额超出它自己的噪声。这不拦你写入，但**写之前该先查**："
        + "多半是某一片的钩法或称重与其它片不一致。");
  } else {
    out("  （没有声明 tailPerSwatchMetres，跳过自检。留一个值能多一道检查。）");
  }
}

async function main() {
  const [, , inputPath, ...flags] = process.argv;
  if (!inputPath) {
    fail("用法：node scripts/fill-coefficients.mjs <记录文件> [--write]");
  }
  const write = flags.includes("--write");

  let measurements;
  try {
    measurements = JSON.parse(await readFile(path.resolve(inputPath), "utf8"));
  } catch (error) {
    fail(`读不进记录文件 ${inputPath}：${error.message}`);
  }
  requireFilled(measurements);

  const { material, scale, gauge } = measurements;
  const linearDensityMetresPerGram = material.skeinMetres / material.skeinGrams;

  out("── 输入 ────────────────────────────────────────────");
  out(`  材料：${material.label ?? "（未命名）"}  档案 ${material.materialProfileId}`);
  out(`  线密度：${material.skeinMetres} 米 / ${material.skeinGrams} 克 = ${round(linearDensityMetresPerGram, 4)} 米/克`);
  out(`  秤：精度 ${scale.precisionGrams} 克${scale.model ? `（${scale.model}）` : ""}，容差取两倍 = ${scale.precisionGrams * 2} 克`);
  out(`  gauge：${gauge.stitchesPer10cm} 针 / ${gauge.roundsPer10cm} 圈 每 10 cm，${gauge.hookSizeMm} mm 钩针`);
  out("\n  注：厂商标称的每团米数即使不准也没关系——引擎把米换回克时用的是同一个数，");
  out("      误差原样抵消（规程 §1.1）。前提是全程用这同一份材料档案。");

  let fitted;
  let seam;
  let stuffing;
  try {
    fitted = fitStitchCoefficients({
      swatches: measurements.swatches,
      precisionGrams: scale.precisionGrams,
      linearDensityMetresPerGram
    });
    seam = fitSeamAllowance({
      seams: measurements.seams,
      precisionGrams: scale.precisionGrams,
      linearDensityMetresPerGram
    });
    stuffing = fitStuffingDensity({
      samples: measurements.stuffing,
      precisionGrams: scale.precisionGrams
    });
  } catch (error) {
    if (!(error instanceof SwatchFitError)) throw error;
    fail(error.message, error.details);
  }

  reportFit(fitted, measurements.tailPerSwatchMetres ?? 0);

  out("\n── 拟合出的系数 ────────────────────────────────────");
  out("  系数                        值        不确定度（秤的噪声被放大多少）");
  for (const key of STITCH_KEYS) {
    const noise = fitted.uncertainty[key];
    out(
      `  ${key.padEnd(22)} ${String(round(fitted.coefficients[key], 6)).padStart(9)} 米/针`
      + `   ± ${round(noise.metres, 6)}（${round(noise.ratio * 100, 1)}%）`
    );
  }
  out(`  ${"seamAllowanceMetres".padEnd(22)} ${round(seam.value, 6)} 米/部件（${seam.sampleCount} 个样本）`);
  out(`  ${"stuffingDensity…".padEnd(22)} ${round(stuffing.value, 6)} 克/立方厘米（${stuffing.stuffingLevel}，${stuffing.sampleCount} 个样本）`);
  out(`  ${"wasteRate".padEnd(22)} ${measurements.wasteRate.value}（${measurements.wasteRate.kind ?? "research-baseline"}）`);
  out("");
  out(`  不确定度全部在 ${MAX_UNCERTAINTY_RATIO * 100}% 以内才走到这里——那个数就是 Phase E`);
  out("  数据侧那条「总克数平均绝对误差 ≤ 25%」门槛：自身噪声就超过门槛的系数，");
  out("  永远帮不了你通过它。超了脚本会直接拒绝，并告诉你是换秤还是钩大。");

  const existing = await loadCoefficientTable();
  const reference = measurements.reference
    ?? `${measurements.recordedAt ?? "未注明日期"} 标准样片，${material.label ?? material.materialProfileId}`;
  const swatchSource = (sampleCount) => ({
    kind: "measured-swatch",
    reference,
    sampleCount,
    materialProfileId: material.materialProfileId
  });
  const wasteKind = measurements.wasteRate.kind ?? "research-baseline";

  const table = {
    $comment: `由 scripts/fill-coefficients.mjs 从 ${path.basename(inputPath)} 生成。`
      + "原始称重记录在那份文件里，要复核某个系数就看它。"
      + "系数表不可变：改任何一个数值都是一个新的 bomFormulaVersion。",
    schemaVersion: "2.0.0",
    bomFormulaVersion: bumpFormulaVersion(existing.bomFormulaVersion),
    createdAt: new Date().toISOString(),
    referenceConditions: {
      stitchesPer10cm: gauge.stitchesPer10cm,
      roundsPer10cm: gauge.roundsPer10cm,
      hookSizeMm: gauge.hookSizeMm,
      source: swatchSource(fitted.sampleCount)
    },
    stuffingReference: {
      stuffingLevel: stuffing.stuffingLevel,
      source: swatchSource(stuffing.sampleCount)
    },
    coefficients: {
      ...Object.fromEntries(STITCH_KEYS.map((key) => [key, {
        value: fitted.coefficients[key],
        unit: "metre-per-stitch",
        source: swatchSource(fitted.sampleCount)
      }])),
      seamAllowanceMetres: {
        value: seam.value,
        unit: "metre",
        source: swatchSource(seam.sampleCount)
      },
      wasteRate: {
        value: measurements.wasteRate.value,
        unit: "ratio",
        source: {
          kind: wasteKind,
          reference: measurements.wasteRate.reference,
          // 非实测样片的来源**必须**把 sampleCount 写成 null——
          // 一个样本数不能替一个没人量过的数字借来可信度。
          sampleCount: wasteKind === "measured-swatch" ? (measurements.wasteRate.sampleCount ?? null) : null,
          ...(wasteKind === "measured-swatch" ? { materialProfileId: material.materialProfileId } : {})
        }
      },
      stuffingDensityGramsPerCm3: {
        value: stuffing.value,
        unit: "gram-per-cm3",
        source: swatchSource(stuffing.sampleCount)
      }
    }
  };

  const validation = validateCoefficientTable(table);
  if (!validation.ok) {
    fail(
      "算出来的系数表过不了校验，没有写入。",
      validation.errors.map((error) => `${error.path}：${error.message}`)
    );
  }

  out("\n── 置信预判 ────────────────────────────────────────");
  const allSwatch = wasteKind === "measured-swatch";
  out(allSwatch
    ? "  线材六项全部是实测样片来源 → 用这份材料的项目可判 **B**。"
    : `  wasteRate 是 ${wasteKind}，而 confidenceForSources 要求六项全为 measured-swatch，\n`
      + "  所以线材封顶在 **C**。C 已经给得出克数，足够 10 套实物去验误差门槛；\n"
      + "  等那 10 套回来把 wasteRate 换成实测，才升得到 B（规程 §6）。");
  out("  填充棉按 PRD 13.3 **永远不高于 C**，哪怕系数来自实测样片。");
  out("  置信 A 仍然到不了：它需要 verificationTolerance，而那是一条领域决策，不是量出来的。");

  out(`\n新的 bomFormulaVersion：${existing.bomFormulaVersion} → ${table.bomFormulaVersion}`);

  if (!write) {
    out("\n（只算不写。确认无误后加 --write 写回系数表。）\n");
    return;
  }
  await writeFile(PLACEHOLDER_TABLE_PATH, `${JSON.stringify(table, null, 2)}\n`, "utf8");
  out(`\n✓ 已写入 ${path.relative(process.cwd(), PLACEHOLDER_TABLE_PATH)}`);
  out("  下一步：跑一遍 npm.cmd test 与 npm.cmd run smoke:bom，确认 BOM 真的开始给数了。\n");
}

await main();
