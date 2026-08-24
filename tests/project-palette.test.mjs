// D-01：ProjectPalette 与 MaterialProfile 扩展字段的数据契约。
// 这一组测试锁的是两条纪律：颜色映射只能由人做出；未映射的颜色必须自己承认自己没映射。
// 只要 unmapped 与条目对不上，「哪些颜色还没定」就不可信，BOM 也就不该按它算。

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

import {
  MAPPED_BY_VALUES,
  MATERIAL_SPEC_FIELDS,
  MAX_PALETTE_ENTRIES,
  PALETTE_ENTRY_FIELDS,
  PALETTE_FIELDS,
  hasCompletePackaging,
  validateMaterialSpec,
  validateProjectPalette
} from "../src/project-palette.mjs";

const PROFILE_ID = "11111111-1111-4111-8111-111111111111";

function mappedEntry(overrides = {}) {
  return {
    designPaletteId: "orange",
    designHex: "#c96832",
    materialProfileId: PROFILE_ID,
    colorCode: "橙 402",
    mappedBy: "user",
    mappedAt: "2026-09-01T10:00:00.000Z",
    ...overrides
  };
}

function unmappedEntry(overrides = {}) {
  return {
    designPaletteId: "cream",
    designHex: "#f3e9d8",
    materialProfileId: null,
    colorCode: null,
    mappedBy: "user",
    mappedAt: null,
    ...overrides
  };
}

function palette(overrides = {}) {
  return {
    revision: 3,
    entries: [mappedEntry(), unmappedEntry()],
    unmapped: ["cream"],
    ...overrides
  };
}

function materialSpec(overrides = {}) {
  return {
    colorCode: "橙 402",
    skeinGrams: 50,
    skeinMetres: 125,
    suggestedWasteRate: {
      value: 0.08,
      source: { kind: "vendor-spec", reference: "厂商建议损耗率 8%", sampleCount: null }
    },
    vendorSku: "YRN-402-50G",
    ...overrides
  };
}

function codesAt(result, path) {
  return result.errors.filter((error) => error.path === path).map((error) => error.code);
}

test("合法调色板：已映射与未映射条目共存时通过校验", () => {
  const result = validateProjectPalette(palette());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
});

test("空调色板可以没有任何条目，但 unmapped 仍须存在", () => {
  const result = validateProjectPalette({ revision: 1, entries: [], unmapped: [] });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test("缺 unmapped 字段：等于宣称全部映射成功，必须拒绝", () => {
  const value = palette();
  delete value.unmapped;
  const result = validateProjectPalette(value);
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "unmapped").includes("MISSING_UNMAPPED"));
});

test("unmapped 不是文本列表时同样按缺失处理", () => {
  const result = validateProjectPalette(palette({ unmapped: [""] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "unmapped").includes("MISSING_UNMAPPED"));
});

test("双向一致性之一：materialProfileId 为 null 却没进 unmapped", () => {
  const result = validateProjectPalette(palette({ unmapped: [] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "unmapped").includes("UNMAPPED_MISMATCH"));
});

test("双向一致性之二：unmapped 里列了一个其实已映射的设计色", () => {
  const result = validateProjectPalette(palette({ unmapped: ["cream", "orange"] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "unmapped[1]").includes("UNMAPPED_MISMATCH"));
});

test("unmapped 里出现根本不存在的设计色也算不一致", () => {
  const result = validateProjectPalette(palette({ unmapped: ["cream", "teal"] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "unmapped[1]").includes("UNMAPPED_MISMATCH"));
});

test("mappedBy 只允许 user：本阶段不接受任何自动绑定", () => {
  assert.deepEqual(MAPPED_BY_VALUES, ["user"]);
  for (const mappedBy of ["system", "auto", "ai", "", null]) {
    const result = validateProjectPalette(palette({ entries: [mappedEntry({ mappedBy }), unmappedEntry()] }));
    assert.equal(result.ok, false);
    assert.ok(codesAt(result, "entries[0].mappedBy").includes("INVALID_MAPPED_BY"));
  }
});

test("designPaletteId 重复会让颜色归属无法判定", () => {
  const entries = [mappedEntry(), mappedEntry({ designHex: "#d97a44" })];
  const result = validateProjectPalette(palette({ entries, unmapped: [] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "entries[1].designPaletteId").includes("DUPLICATE_PALETTE_ID"));
});

test("designPaletteId 必须是 slug，designHex 必须是 #rrggbb", () => {
  const entries = [mappedEntry({ designPaletteId: "Orange 1", designHex: "c96832" })];
  const result = validateProjectPalette(palette({ entries, unmapped: [] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "entries[0].designPaletteId").includes("INVALID_PALETTE_ID"));
  assert.ok(codesAt(result, "entries[0].designHex").includes("INVALID_COLOR"));
});

test("materialProfileId 必须是 UUID 或 null", () => {
  const entries = [mappedEntry({ materialProfileId: "profile-1" })];
  const result = validateProjectPalette(palette({ entries, unmapped: [] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "entries[0].materialProfileId").includes("INVALID_UUID"));
});

test("已映射必须有 mappedAt，未映射不许有 mappedAt", () => {
  const missing = validateProjectPalette(
    palette({ entries: [mappedEntry({ mappedAt: null })], unmapped: [] })
  );
  assert.equal(missing.ok, false);
  assert.ok(codesAt(missing, "entries[0].mappedAt").includes("MISSING_MAPPED_AT"));

  const unexpected = validateProjectPalette(
    palette({ entries: [unmappedEntry({ mappedAt: "2026-09-01T10:00:00.000Z" })], unmapped: ["cream"] })
  );
  assert.equal(unexpected.ok, false);
  assert.ok(codesAt(unexpected, "entries[0].mappedAt").includes("UNEXPECTED_MAPPED_AT"));
});

test("revision 必须是不小于 1 的整数", () => {
  for (const revision of [0, -1, 1.5, "3", null]) {
    const result = validateProjectPalette(palette({ revision }));
    assert.equal(result.ok, false);
    assert.ok(codesAt(result, "revision").includes("INVALID_REVISION"));
  }
});

test("条目数量有上限", () => {
  const entries = Array.from({ length: MAX_PALETTE_ENTRIES + 1 }, (_, index) =>
    mappedEntry({ designPaletteId: `c${index}` }));
  const result = validateProjectPalette(palette({ entries, unmapped: [] }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "entries").includes("TOO_MANY_PALETTE_ENTRIES"));
});

test("未知字段一律拒绝", () => {
  const top = validateProjectPalette(palette({ autoMapped: true }));
  assert.equal(top.ok, false);
  assert.ok(codesAt(top, "autoMapped").includes("UNKNOWN_FIELD"));

  const entry = validateProjectPalette(
    palette({ entries: [mappedEntry({ similarity: 0.92 })], unmapped: [] })
  );
  assert.equal(entry.ok, false);
  assert.ok(codesAt(entry, "entries[0].similarity").includes("UNKNOWN_FIELD"));
});

test("错误项统一是 { path, code, message } 且中文说明", () => {
  const result = validateProjectPalette(palette({ unmapped: [] }));
  assert.ok(result.errors.length > 0);
  for (const error of result.errors) {
    assert.deepEqual(Object.keys(error).sort(), ["code", "message", "path"]);
    assert.equal(typeof error.message, "string");
    assert.match(error.message, /[一-龥]/);
  }
});

test("材料扩展字段：完整规格通过校验", () => {
  const result = validateMaterialSpec(materialSpec());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(hasCompletePackaging(result.value), true);
});

test("包装规格不全：缺每团米数就算不出买几团", () => {
  const result = validateMaterialSpec(materialSpec({ skeinMetres: null }));
  // 厂商没标是合法状态，不是校验错误；下游据此拒绝给出购买团数。
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(hasCompletePackaging(result.value), false);
});

test("包装规格不全：缺每团克数同样不给购买团数", () => {
  const result = validateMaterialSpec(materialSpec({ skeinGrams: null }));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(hasCompletePackaging(result.value), false);
});

test("hasCompletePackaging 对非法输入一律返回 false", () => {
  for (const spec of [null, undefined, "50g", [], { skeinGrams: 0, skeinMetres: 125 }]) {
    assert.equal(hasCompletePackaging(spec), false);
  }
});

test("包装规格必须是正数，损耗率必须落在 [0, 1)", () => {
  const packaging = validateMaterialSpec(materialSpec({ skeinGrams: 0, skeinMetres: -1 }));
  assert.equal(packaging.ok, false);
  assert.ok(codesAt(packaging, "skeinGrams").includes("INVALID_PACKAGING"));
  assert.ok(codesAt(packaging, "skeinMetres").includes("INVALID_PACKAGING"));

  const sourced = (value) => ({
    value,
    source: { kind: "vendor-spec", reference: "厂商建议损耗率", sampleCount: null }
  });
  for (const rate of [1, 1.2, -0.01, "0.08"]) {
    const result = validateMaterialSpec(materialSpec({ suggestedWasteRate: sourced(rate) }));
    assert.equal(result.ok, false);
    assert.ok(codesAt(result, "suggestedWasteRate.value").includes("INVALID_WASTE_RATE"));
  }

  // 损耗率是要被乘进公式的系数，裸数字等于绕过「无来源即降级」。
  const bare = validateMaterialSpec(materialSpec({ suggestedWasteRate: 0.08 }));
  assert.equal(bare.ok, false);
  assert.ok(codesAt(bare, "suggestedWasteRate").includes("INVALID_WASTE_RATE"));

  const noSource = validateMaterialSpec(materialSpec({ suggestedWasteRate: { value: 0.08, source: null } }));
  assert.equal(noSource.ok, false);
  assert.ok(codesAt(noSource, "suggestedWasteRate.source").includes("WASTE_RATE_WITHOUT_SOURCE"));
});

test("材料扩展字段拒绝未知字段，也不接管既有 trial profile 字段", () => {
  const result = validateMaterialSpec(materialSpec({ stitchesPer10cm: 20 }));
  assert.equal(result.ok, false);
  assert.ok(codesAt(result, "stitchesPer10cm").includes("UNKNOWN_FIELD"));
  // 扩展字段只做加法：这五个之外的任何字段都不属于本校验器。
  assert.deepEqual([...MATERIAL_SPEC_FIELDS].sort(), [
    "colorCode",
    "skeinGrams",
    "skeinMetres",
    "suggestedWasteRate",
    "vendorSku"
  ]);
});

test("Schema 与校验器的字段集合完全一致", async () => {
  const schema = JSON.parse(
    await readFile(new URL("../schemas/project-palette-v2.schema.json", import.meta.url), "utf8")
  );

  assert.deepEqual(Object.keys(schema.properties).sort(), [...PALETTE_FIELDS].sort());
  assert.deepEqual(schema.required.sort(), [...PALETTE_FIELDS].sort());

  const entry = schema.$defs.entry;
  assert.deepEqual(Object.keys(entry.properties).sort(), [...PALETTE_ENTRY_FIELDS].sort());
  assert.deepEqual(entry.required.sort(), [...PALETTE_ENTRY_FIELDS].sort());
  assert.equal(entry.additionalProperties, false);
  assert.equal(entry.properties.mappedBy.const, MAPPED_BY_VALUES[0]);

  const spec = schema.$defs.materialSpec;
  assert.deepEqual(Object.keys(spec.properties).sort(), [...MATERIAL_SPEC_FIELDS].sort());
  assert.deepEqual(spec.required.sort(), [...MATERIAL_SPEC_FIELDS].sort());
  assert.equal(spec.additionalProperties, false);

  assert.equal(schema.properties.entries.maxItems, MAX_PALETTE_ENTRIES);
});
