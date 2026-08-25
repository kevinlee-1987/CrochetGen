// D-06：填充棉与离散辅料。
//
// 填充棉那半边和线材是同一条纪律：体积只来自通过封闭性检查的网格，
// 密度系数没来源就不给克数。多出来的一条是 PRD 13.3 的硬规定——
// P0 的填充估算始终不高于中置信，哪怕系数是实测的。
//
// 辅料那半边几乎不涉及计算：从已确认设计里数个数。设计规格现在能记「按什么买」
// 和「每件用多长」，所以按长度买的辅料也算得出来了——但仍然**不去解读规格文本**：
// 把「12mm 黑色」里的 mm 当成长度，会把一副安全眼算成一段 12 毫米的铁丝。

import assert from "node:assert/strict";
import test from "node:test";

import { COEFFICIENT_KEYS } from "../src/bom.mjs";
import { parseGltf } from "../src/gltf-import.mjs";
import { normalizeModel } from "../src/model-normalizer.mjs";
import { computeNotionItems, computeStuffingItem, meshVolumeCm3 } from "../src/stuffing-usage.mjs";
import { renderFixture } from "../scripts/glb-fixtures.mjs";

const measured = (reference) => ({ kind: "measured-swatch", reference, sampleCount: 12 });

function table({ density = null, stuffingReference = null } = {}) {
  return {
    schemaVersion: "2.0.0",
    bomFormulaVersion: "1.0.0",
    createdAt: "2026-08-24T10:00:00.000Z",
    referenceConditions: null,
    stuffingReference,
    coefficients: Object.fromEntries(COEFFICIENT_KEYS.map((key) => [key, {
      value: key === "stuffingDensityGramsPerCm3" ? density?.value ?? null : null,
      unit: key === "stuffingDensityGramsPerCm3" ? "gram-per-cm3" : "metre-per-stitch",
      source: key === "stuffingDensityGramsPerCm3" ? density?.source ?? null : null
    }]))
  };
}

const READY_TABLE = table({
  density: { value: 0.03, source: measured("填充样本 A") },
  stuffingReference: { stuffingLevel: "standard", source: measured("填充样本 A") }
});

function spherePart() {
  const document = parseGltf(renderFixture("sphere-body"));
  return normalizeModel(document, { sourceUnit: "meter" }).parts[0];
}

test("体积只从封闭网格算出来，闭合的球给出正体积", () => {
  const part = spherePart();
  const volume = meshVolumeCm3(part.stl);
  // 直径 60 毫米的球，体积约 4/3·π·3³ ≈ 113 立方厘米。
  assert.ok(volume > 100 && volume < 120, `体积 ${volume} 不在合理范围`);
});

test("不闭合的网格算不出体积，直接报错而不是返回一个数", () => {
  const holed = normalizeModel(parseGltf(renderFixture("holed-box")), { sourceUnit: "meter" }).parts[0];
  assert.throws(() => meshVolumeCm3(holed.stl), /封闭|闭合/);
});

test("体积按目标尺寸重新缩放——图解会把模型缩放到目标尺寸，填充也得跟着", () => {
  const part = spherePart();
  const asIs = meshVolumeCm3(part.stl);
  // 目标尺寸是模型的一半，体积应当是八分之一。
  const halved = meshVolumeCm3(part.stl, { targetLongestMm: 30 });
  assert.ok(Math.abs(halved - asIs / 8) / asIs < 1e-6);
});

test("密度系数没来源时算不出克数，整条 D 并说明缺什么", () => {
  const item = computeStuffingItem({
    parts: [{ partId: "body", stl: spherePart().stl, targetLongestMm: 60, quantity: 1 }],
    table: table(),
    stuffingLevel: "standard"
  });
  assert.equal(item.kind, "stuffing");
  assert.equal(item.confidence, "D");
  assert.equal(item.estimatedGrams, null);
  assert.ok(item.missing.some((reason) => reason.includes("填充")));
});

test("系数齐全时算得出克数，但置信被压在中档", () => {
  const item = computeStuffingItem({
    parts: [{ partId: "body", stl: spherePart().stl, targetLongestMm: 60, quantity: 1 }],
    table: READY_TABLE,
    stuffingLevel: "standard"
  });
  assert.ok(item.estimatedGrams > 0);
  // PRD 13.3：P0 的填充估算始终不高于中置信，哪怕系数是实测样片。
  assert.equal(item.confidence, "C", "实测系数也不能把填充估算抬到 B");
  assert.deepEqual(item.missing, []);
});

test("填充程度与系数测得时的程度不同，就算不出来", () => {
  // 松填和紧填差的不是一点点。不知道换算规则就不能拿标准填的系数去算紧填。
  const item = computeStuffingItem({
    parts: [{ partId: "body", stl: spherePart().stl, targetLongestMm: 60, quantity: 1 }],
    table: READY_TABLE,
    stuffingLevel: "firm"
  });
  assert.equal(item.confidence, "D");
  assert.equal(item.estimatedGrams, null);
  assert.ok(item.missing.some((reason) => reason.includes("填充程度")));
});

test("系数表没写它测于什么填充程度，同样算不出来", () => {
  const item = computeStuffingItem({
    parts: [{ partId: "body", stl: spherePart().stl, targetLongestMm: 60, quantity: 1 }],
    table: table({ density: { value: 0.03, source: measured("填充样本 A") } }),
    stuffingLevel: "standard"
  });
  assert.equal(item.confidence, "D");
});

test("多个部件的体积累加，重复部件按数量倍乘", () => {
  const part = spherePart();
  const single = computeStuffingItem({
    parts: [{ partId: "body", stl: part.stl, targetLongestMm: 60, quantity: 1 }],
    table: READY_TABLE,
    stuffingLevel: "standard"
  });
  const doubled = computeStuffingItem({
    parts: [{ partId: "body", stl: part.stl, targetLongestMm: 60, quantity: 2 }],
    table: READY_TABLE,
    stuffingLevel: "standard"
  });
  assert.ok(Math.abs(doubled.estimatedGrams - single.estimatedGrams * 2) / single.estimatedGrams < 1e-9);
  assert.deepEqual(doubled.partIds, ["body"]);
});

test("一个部件算不出体积时整条填充都算不出，不给一个少算的数", () => {
  const holed = normalizeModel(parseGltf(renderFixture("holed-box")), { sourceUnit: "meter" }).parts[0];
  const item = computeStuffingItem({
    parts: [
      { partId: "body", stl: spherePart().stl, targetLongestMm: 60, quantity: 1 },
      { partId: "head", stl: holed.stl, targetLongestMm: 60, quantity: 1 }
    ],
    table: READY_TABLE,
    stuffingLevel: "standard"
  });
  assert.equal(item.confidence, "D");
  assert.equal(item.estimatedGrams, null);
  assert.ok(item.missing.some((reason) => reason.includes("head")), "要指名是哪个部件");
});

test("没有需要填充的部件时不产出填充项", () => {
  assert.equal(computeStuffingItem({ parts: [], table: READY_TABLE, stuffingLevel: "standard" }), null);
});

// ---- 离散辅料 ----

const ACCESSORIES = [
  { id: "safety-eyes", name: "安全眼", quantity: 2, specification: "12mm 黑色" },
  { id: "bell", name: "响铃", quantity: 1, specification: "" }
];

test("辅料按已确认设计里的数量汇总，一件不多一件不少", () => {
  const items = computeNotionItems({ accessories: ACCESSORIES });
  assert.equal(items.length, 2);
  const eyes = items.find((item) => item.accessoryId === "safety-eyes");
  assert.equal(eyes.kind, "notion");
  assert.equal(eyes.quantity, 2);
  assert.equal(eyes.name, "安全眼");
  assert.equal(eyes.specification, "12mm 黑色", "规格原样带过去，不做任何解读");
});

test("辅料数量不经过任何系数，所以占位系数表下照样算得出", () => {
  const items = computeNotionItems({ accessories: ACCESSORIES });
  for (const item of items) {
    assert.deepEqual(item.missing, []);
    // 数出来的个数是确定的，但它没有经过任何实物核对，所以停在中档。
    assert.equal(item.confidence, "C");
  }
});

test("没声明按什么买时点名提醒，不再是一句笼统的说明", () => {
  const result = computeNotionItems({ accessories: ACCESSORIES, withNotes: true });
  // 以前这里是一句「设计规格只记录数量」的通用话；现在规格能记长度了，
  // 所以提示变成点名：到底是哪几条还没说清。
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /安全眼/);
  assert.match(result.notes[0], /响铃/);
  // 仍然不去猜「12mm 黑色」里的 mm 是不是长度单位。
  assert.equal(result.items.length, 2);
  for (const item of result.items) {
    assert.equal(item.totalLengthMm, null);
    assert.equal(item.purchasedBy, null);
  }
});

test("按个数买的辅料没有提醒——它本来就没有长度可言", () => {
  const result = computeNotionItems({
    accessories: ACCESSORIES.map((entry) => ({ ...entry, purchasedBy: "piece" })),
    withNotes: true
  });
  assert.deepEqual(result.notes, [], "已经说清楚的事不该再提醒一遍");
  for (const item of result.items) {
    assert.equal(item.purchasedBy, "piece");
    // 不适用，不是不知道：所以是 null 且不算缺依据。
    assert.equal(item.totalLengthMm, null);
    assert.deepEqual(item.missing, []);
  }
});

test("按长度买且量过长度时算得出总长度", () => {
  const [wire] = computeNotionItems({
    accessories: [{
      id: "wire",
      name: "定型铁丝",
      quantity: 2,
      specification: "1.2mm 包胶",
      purchasedBy: "length",
      lengthMm: 300
    }]
  });
  assert.equal(wire.totalLengthMm, 600, "2 段 × 300 毫米");
  assert.equal(wire.purchasedBy, "length");
  assert.equal(wire.confidence, "C");
  assert.deepEqual(wire.missing, []);
});

test("**按长度买却没量长度时不给个数充数**——买 2 段和买 2 米不是一回事", () => {
  const [wire] = computeNotionItems({
    accessories: [{
      id: "wire",
      name: "定型铁丝",
      quantity: 2,
      specification: "1.2mm 包胶",
      purchasedBy: "length",
      lengthMm: null
    }]
  });
  assert.equal(wire.totalLengthMm, null);
  assert.equal(wire.confidence, "D");
  assert.match(wire.missing[0], /没有记录每件用多长/);
  // 个数照样留着——它是设计里数出来的事实，只是不足以回答「买多少」。
  assert.equal(wire.quantity, 2);
});

test("混着来时各归各的：按长度的那条降 D，按个数的不受影响", () => {
  const items = computeNotionItems({
    accessories: [
      { id: "safety-eyes", name: "安全眼", quantity: 2, specification: "", purchasedBy: "piece" },
      { id: "wire", name: "铁丝", quantity: 1, specification: "", purchasedBy: "length" }
    ]
  });
  assert.equal(items[0].confidence, "C");
  assert.equal(items[1].confidence, "D");
  assert.deepEqual(items[0].missing, [], "降级的粒度是条目，不是整类");
});

test("数量必须是正整数，设计里出问题时报错而不是当成零", () => {
  for (const quantity of [0, -1, 1.5, null]) {
    assert.throws(
      () => computeNotionItems({ accessories: [{ ...ACCESSORIES[0], quantity }] }),
      /数量/
    );
  }
});

test("没有辅料时返回空清单", () => {
  assert.deepEqual(computeNotionItems({ accessories: [] }), []);
});
