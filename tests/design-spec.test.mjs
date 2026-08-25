import assert from "node:assert/strict";
import test from "node:test";

import { normalizeDesignSpec, validateDesignSpec } from "../src/design-spec.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function minimalDraft(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    projectId: PROJECT_ID,
    revision: 1,
    name: "  坐姿小狐狸  ",
    promptSummary: "  大头、短肢、坐姿  ",
    targetDimensionsMm: { height: 220, width: null, depth: null },
    style: ["  大头  ", "短肢"],
    pose: "坐姿",
    difficulty: "unspecified",
    palette: [],
    parts: [],
    accessories: [],
    fieldSources: { name: "user-entered" },
    status: "draft",
    createdAt: "2026-08-23T00:00:00.000Z",
    confirmedAt: null,
    ...overrides
  };
}

function confirmedFox(overrides = {}) {
  return minimalDraft({
    name: "坐姿小狐狸",
    targetDimensionsMm: { height: 220, width: 150, depth: 135 },
    style: ["大头", "短肢", "圆润"],
    pose: "坐姿",
    difficulty: "intermediate",
    palette: [
      { id: "orange", label: "主体橙", hex: "#C96832" },
      { id: "cream", label: "口鼻米白", hex: "#EFE3C7" }
    ],
    parts: [{
      id: "head",
      name: "头部",
      quantity: 1,
      targetDimensionsMm: { x: 92, y: 86, z: 88 },
      mainAxis: "z",
      startSide: "negative",
      paletteId: "orange",
      construction: "crochet"
    }],
    accessories: [{ id: "eyes", name: "安全眼", quantity: 2, specification: "10 mm 黑色" }],
    fieldSources: {
      name: "user-confirmed",
      targetDimensionsMm: "user-confirmed",
      parts: "user-confirmed"
    },
    status: "confirmed",
    confirmedAt: "2026-08-23T01:00:00.000Z",
    ...overrides
  });
}

test("a minimal draft is normalized without mutating the user's input", () => {
  const input = minimalDraft();
  const original = structuredClone(input);

  const normalized = normalizeDesignSpec(input);
  const result = validateDesignSpec(input, { level: "draft" });

  assert.deepEqual(input, original);
  assert.equal(normalized.name, "坐姿小狐狸");
  assert.equal(normalized.promptSummary, "大头、短肢、坐姿");
  assert.deepEqual(normalized.style, ["大头", "短肢"]);
  assert.deepEqual(normalizeDesignSpec(normalized), normalized);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.value, normalized);
});

test("draft validation reports every invalid core field with stable paths", () => {
  const result = validateDesignSpec(minimalDraft({
    schemaVersion: "1.0.0",
    projectId: "../other-project",
    revision: 0,
    name: "   ",
    targetDimensionsMm: { height: -1, width: Infinity, depth: null },
    difficulty: "expert",
    fieldSources: { name: "model-guessed" },
    status: "published"
  }), { level: "draft" });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(({ path }) => path), [
    "schemaVersion",
    "projectId",
    "revision",
    "name",
    "targetDimensionsMm.height",
    "targetDimensionsMm.width",
    "difficulty",
    "fieldSources.name",
    "status"
  ]);
  assert.ok(result.errors.every(({ code, message }) => code && message));
});

test("confirmation validation rejects an incomplete draft in one response", () => {
  const result = validateDesignSpec(minimalDraft({
    promptSummary: "",
    targetDimensionsMm: { height: 220, width: null, depth: null },
    style: [],
    pose: "",
    palette: [],
    parts: [],
    status: "draft",
    confirmedAt: null
  }), { level: "confirmation" });

  assert.equal(result.ok, false);
  assert.deepEqual(new Set(result.errors.map(({ path }) => path)), new Set([
    "promptSummary",
    "targetDimensionsMm.width",
    "targetDimensionsMm.depth",
    "style",
    "pose",
    "palette",
    "parts",
    "status",
    "confirmedAt"
  ]));
});

test("a complete confirmed fox design passes confirmation validation", () => {
  const result = validateDesignSpec(confirmedFox(), { level: "confirmation" });

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test("palette validation rejects malformed and duplicate colors", () => {
  const result = validateDesignSpec(confirmedFox({
    palette: [
      { id: "orange", label: "", hex: "orange" },
      { id: "orange", label: "备用橙", hex: "#cc6633" }
    ]
  }), { level: "confirmation" });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(({ path }) => path), [
    "palette[0].label",
    "palette[0].hex",
    "palette[1].id"
  ]);
});

test("part validation rejects duplicates, impossible dimensions, and dangling colors", () => {
  const validPart = confirmedFox().parts[0];
  const result = validateDesignSpec(confirmedFox({
    parts: [validPart, {
      id: "head",
      name: "头部",
      quantity: 0,
      targetDimensionsMm: { x: 9, y: Infinity, z: 2001 },
      mainAxis: "q",
      startSide: "middle",
      paletteId: "missing-color",
      construction: "knit"
    }]
  }), { level: "confirmation" });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(({ path }) => path), [
    "parts[1].id",
    "parts[1].name",
    "parts[1].quantity",
    "parts[1].targetDimensionsMm.x",
    "parts[1].targetDimensionsMm.y",
    "parts[1].targetDimensionsMm.z",
    "parts[1].mainAxis",
    "parts[1].startSide",
    "parts[1].paletteId",
    "parts[1].construction"
  ]);
});

test("confirmation requires every crochet part to have dimensions, direction, and color", () => {
  const result = validateDesignSpec(confirmedFox({
    parts: [{
      id: "head",
      name: "头部",
      quantity: 1,
      targetDimensionsMm: { x: null, y: null, z: null },
      mainAxis: null,
      startSide: null,
      paletteId: null,
      construction: "crochet"
    }]
  }), { level: "confirmation" });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(({ path }) => path), [
    "parts[0].targetDimensionsMm.x",
    "parts[0].targetDimensionsMm.y",
    "parts[0].targetDimensionsMm.z",
    "parts[0].mainAxis",
    "parts[0].startSide",
    "parts[0].paletteId"
  ]);
});

test("non-object input fails safely instead of throwing", () => {
  for (const input of [null, [], "design", 42]) {
    const result = validateDesignSpec(input, { level: "draft" });
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].path, "$");
    assert.equal(result.errors[0].code, "INVALID_DESIGN_SPEC");
  }
});

test("draft schema rejects collection, timestamp, accessory, and unknown-field boundaries", () => {
  const color = (index) => ({ id: `color-${index}`, label: `颜色 ${index}`, hex: "#112233" });
  const part = (index) => ({
    id: `part-${index}`,
    name: `部件 ${index}`,
    quantity: 1,
    targetDimensionsMm: { x: 20, y: 20, z: 20 },
    mainAxis: "z",
    startSide: "negative",
    paletteId: "orange",
    construction: "crochet"
  });
  const cases = [
    ["promptSummary is too long", { promptSummary: "x".repeat(2001) }, "promptSummary"],
    ["style must be an array", { style: "圆润" }, "style"],
    ["style has at most 12 items", { style: Array.from({ length: 13 }, (_, index) => `风格${index}`) }, "style"],
    ["style cannot be blank", { style: [" "] }, "style[0]"],
    ["style item has at most 40 characters", { style: ["x".repeat(41)] }, "style[0]"],
    ["pose must be text", { pose: 12 }, "pose"],
    ["pose has at most 80 characters", { pose: "x".repeat(81) }, "pose"],
    ["palette must be an array", { palette: "orange" }, "palette"],
    ["palette has at most 24 items", { palette: Array.from({ length: 25 }, (_, index) => color(index)) }, "palette"],
    ["parts must be an array", { parts: {} }, "parts"],
    ["parts has at most 24 items", { parts: Array.from({ length: 25 }, (_, index) => part(index)) }, "parts"],
    ["accessories must be an array", { accessories: "eyes" }, "accessories"],
    ["accessory id is required", { accessories: [{ id: "", name: "安全眼", quantity: 2, specification: "10 mm" }] }, "accessories[0].id"],
    ["accessory quantity is positive", { accessories: [{ id: "eyes", name: "安全眼", quantity: 0, specification: "10 mm" }] }, "accessories[0].quantity"],
    ["accessory ids are unique", { accessories: [
      { id: "eyes", name: "安全眼", quantity: 2, specification: "10 mm" },
      { id: "eyes", name: "备用眼", quantity: 2, specification: "8 mm" }
    ] }, "accessories[1].id"],
    ["fieldSources must be an object", { fieldSources: [] }, "fieldSources"],
    ["createdAt must be ISO time", { createdAt: "yesterday" }, "createdAt"],
    ["draft cannot have confirmedAt", { status: "draft", confirmedAt: "2026-08-23T00:00:00.000Z" }, "confirmedAt"],
    ["confirmed status requires confirmedAt", { status: "confirmed", confirmedAt: null }, "confirmedAt"],
    ["unknown top-level field is rejected", { unexpected: true }, "unexpected"],
    ["unknown palette field is rejected", { palette: [{ id: "orange", label: "橙色", hex: "#112233", extra: true }] }, "palette[0].extra"],
    ["unknown part field is rejected", { parts: [{ ...part(1), extra: true }] }, "parts[0].extra"],
    ["unknown accessory field is rejected", { accessories: [{ id: "eyes", name: "安全眼", quantity: 2, specification: "10 mm", extra: true }] }, "accessories[0].extra"]
  ];

  for (const [label, overrides, expectedPath] of cases) {
    const result = validateDesignSpec(minimalDraft(overrides), { level: "draft" });
    assert.equal(result.ok, false, label);
    assert.ok(result.errors.some(({ path }) => path === expectedPath), `${label}: missing ${expectedPath}`);
  }
});

test("all declared enum values remain accepted", () => {
  for (const difficulty of ["unspecified", "beginner", "intermediate", "advanced"]) {
    assert.equal(validateDesignSpec(minimalDraft({ difficulty }), { level: "draft" }).ok, true, difficulty);
  }
  for (const mainAxis of ["x", "y", "z"]) {
    for (const startSide of ["positive", "negative"]) {
      const part = { ...confirmedFox().parts[0], mainAxis, startSide };
      assert.equal(validateDesignSpec(confirmedFox({ parts: [part] }), { level: "confirmation" }).ok, true);
    }
  }
  for (const source of ["user-entered", "ai-suggested", "user-confirmed"]) {
    assert.equal(validateDesignSpec(minimalDraft({ fieldSources: { name: source } }), { level: "draft" }).ok, true, source);
  }
  const nonCrochetPart = {
    ...confirmedFox().parts[0],
    targetDimensionsMm: { x: null, y: null, z: null },
    mainAxis: null,
    startSide: null,
    paletteId: null,
    construction: "accessory"
  };
  assert.equal(validateDesignSpec(confirmedFox({ parts: [nonCrochetPart] }), { level: "confirmation" }).ok, true);
});

test("辅料可以声明按什么买、每件用多长；不声明也合法——老的规格没有这两项", () => {
  const base = minimalDraft();
  const accessory = { id: "wire", name: "定型铁丝", quantity: 2, specification: "1.2mm 包胶" };

  // 不声明：老的设计修订就是这样，强制必填会让一份早就确认过的规格突然非法。
  assert.equal(validateDesignSpec({ ...base, accessories: [accessory] }, { level: "draft" }).ok, true);

  assert.equal(
    validateDesignSpec({
      ...base,
      accessories: [{ ...accessory, purchasedBy: "length", lengthMm: 300 }]
    }, { level: "draft" }).ok,
    true
  );
  assert.equal(
    validateDesignSpec({ ...base, accessories: [{ ...accessory, purchasedBy: "piece" }] }, { level: "draft" }).ok,
    true
  );
});

test("购买方式与长度填错时拒绝，并指到具体那一条辅料", () => {
  const base = minimalDraft();
  const accessory = { id: "wire", name: "定型铁丝", quantity: 2, specification: "" };

  const badUnit = validateDesignSpec({
    ...base,
    accessories: [{ ...accessory, purchasedBy: "meter" }]
  }, { level: "draft" });
  assert.equal(badUnit.ok, false);
  assert.ok(badUnit.errors.some((error) => (
    error.path === "accessories[0].purchasedBy" && error.code === "INVALID_ACCESSORY_PURCHASE_UNIT"
  )), JSON.stringify(badUnit.errors));

  for (const lengthMm of [0, -5, "300"]) {
    const badLength = validateDesignSpec({
      ...base,
      accessories: [{ ...accessory, purchasedBy: "length", lengthMm }]
    }, { level: "draft" });
    assert.equal(badLength.ok, false, `lengthMm=${lengthMm} 本该被拒绝`);
    assert.ok(badLength.errors.some((error) => error.path === "accessories[0].lengthMm"));
  }
});
