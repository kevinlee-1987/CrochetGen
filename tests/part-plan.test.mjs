import assert from "node:assert/strict";
import test from "node:test";

import { derivePartPlan, normalizePartPlan, validatePartPlan } from "../src/part-plan.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function part(overrides = {}) {
  return {
    id: "head",
    name: "头部",
    semanticType: "head",
    quantity: 1,
    targetDimensionsMm: { x: 92, y: 86, z: 88 },
    mainAxis: "y",
    startSide: "negative",
    paletteId: "orange",
    construction: "crochet",
    symmetryLabel: null,
    parentPartId: null,
    gaugeWarning: null,
    ...overrides
  };
}

function plan(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    projectId: PROJECT_ID,
    revision: 1,
    designRevision: 3,
    conceptAssetId: null,
    status: "draft",
    parts: [part()],
    createdAt: "2026-08-23T00:00:00.000Z",
    confirmedAt: null,
    ...overrides
  };
}

function designSpec(overrides = {}) {
  return {
    schemaVersion: "2.0.0",
    projectId: PROJECT_ID,
    revision: 3,
    name: "坐姿小狐狸",
    promptSummary: "橙色坐姿小狐狸。",
    targetDimensionsMm: { height: 220, width: 150, depth: 135 },
    style: ["大头"],
    pose: "坐姿",
    difficulty: "beginner",
    palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
    parts: [
      {
        id: "body",
        name: "身体",
        quantity: 1,
        targetDimensionsMm: { x: 120, y: 130, z: 110 },
        mainAxis: "y",
        startSide: "negative",
        paletteId: "orange",
        construction: "crochet"
      },
      {
        id: "arm",
        name: "手臂",
        quantity: 2,
        targetDimensionsMm: { x: 30, y: 70, z: 30 },
        mainAxis: "y",
        startSide: "negative",
        paletteId: "orange",
        construction: "crochet"
      }
    ],
    accessories: [],
    fieldSources: {},
    status: "confirmed",
    createdAt: "2026-08-23T00:00:00.000Z",
    confirmedAt: "2026-08-23T00:30:00.000Z",
    ...overrides
  };
}

test("a valid draft plan passes and unknown fields are rejected", () => {
  assert.equal(validatePartPlan(plan()).ok, true);

  const extra = validatePartPlan(plan({ extra: true }));
  assert.equal(extra.ok, false);
  assert.ok(extra.errors.some((error) => error.path === "extra"));

  const partExtra = validatePartPlan(plan({ parts: [part({ colour: "red" })] }));
  assert.equal(partExtra.ok, false);
  assert.ok(partExtra.errors.some((error) => error.path === "parts[0].colour"));
});

test("a plan derived from a confirmed design keeps ids, quantities and colours", () => {
  const derived = derivePartPlan(designSpec(), {
    revision: 1,
    createdAt: "2026-08-23T01:00:00.000Z"
  });

  assert.equal(derived.designRevision, 3);
  assert.equal(derived.status, "draft");
  assert.equal(derived.confirmedAt, null);
  assert.deepEqual(derived.parts.map((item) => item.id), ["body", "arm"]);
  assert.deepEqual(derived.parts.map((item) => item.quantity), [1, 2]);
  assert.deepEqual(derived.parts.map((item) => item.paletteId), ["orange", "orange"]);
  assert.equal(validatePartPlan(derived).ok, true);
});

test("derivation infers a semantic type from the part but never invents dimensions", () => {
  const derived = derivePartPlan(designSpec({
    parts: [
      { ...designSpec().parts[0], id: "head", name: "头部" },
      {
        id: "mystery",
        name: "未知部件",
        quantity: 1,
        targetDimensionsMm: { x: null, y: null, z: null },
        mainAxis: null,
        startSide: null,
        paletteId: null,
        construction: "crochet"
      }
    ]
  }), { revision: 1, createdAt: "2026-08-23T01:00:00.000Z" });

  assert.equal(derived.parts[0].semanticType, "head");
  assert.equal(derived.parts[1].semanticType, "other");
  assert.deepEqual(derived.parts[1].targetDimensionsMm, { x: null, y: null, z: null });
  assert.equal(derived.parts[1].parentPartId, null, "父装配关系由用户决定，不由系统猜测");
});

test("a symmetric pair stays one record and carries a symmetry label", () => {
  const derived = derivePartPlan(designSpec(), { revision: 1, createdAt: "2026-08-23T01:00:00.000Z" });
  const arm = derived.parts.find((item) => item.id === "arm");
  assert.equal(arm.quantity, 2);
  assert.equal(arm.symmetryLabel, "left-right");
  assert.equal(derived.parts.filter((item) => item.id.startsWith("arm")).length, 1);
});

test("parent references must exist inside the same plan", () => {
  const dangling = validatePartPlan(plan({
    parts: [part({ parentPartId: "ghost" })]
  }));
  assert.equal(dangling.ok, false);
  assert.ok(dangling.errors.some((error) => error.path === "parts[0].parentPartId"));
});

test("a part cannot be its own parent", () => {
  const result = validatePartPlan(plan({ parts: [part({ parentPartId: "head" })] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === "PART_PARENT_CYCLE"));
});

test("parent chains must not form a cycle of any length", () => {
  const twoStep = validatePartPlan(plan({
    parts: [
      part({ id: "head", name: "头部", parentPartId: "body" }),
      part({ id: "body", name: "身体", semanticType: "body", parentPartId: "head" })
    ]
  }));
  assert.equal(twoStep.ok, false);
  assert.ok(twoStep.errors.some((error) => error.code === "PART_PARENT_CYCLE"));

  const threeStep = validatePartPlan(plan({
    parts: [
      part({ id: "a", name: "A", parentPartId: "b" }),
      part({ id: "b", name: "B", parentPartId: "c" }),
      part({ id: "c", name: "C", parentPartId: "a" })
    ]
  }));
  assert.equal(threeStep.ok, false);
  assert.ok(threeStep.errors.some((error) => error.code === "PART_PARENT_CYCLE"));
});

test("a valid parent tree several levels deep is accepted", () => {
  const result = validatePartPlan(plan({
    parts: [
      part({ id: "body", name: "身体", semanticType: "body", parentPartId: null }),
      part({ id: "head", name: "头部", parentPartId: "body" }),
      part({ id: "ear", name: "耳朵", semanticType: "ear", quantity: 2, parentPartId: "head" })
    ]
  }));
  assert.equal(result.ok, true);
});

test("a part may be marked as manually imported or as a non-crochet accessory", () => {
  for (const construction of ["crochet", "accessory", "manual-import"]) {
    assert.equal(validatePartPlan(plan({ parts: [part({ construction })] })).ok, true, construction);
  }
  assert.equal(validatePartPlan(plan({ parts: [part({ construction: "printed" })] })).ok, false);
});

test("confirmation requires complete parts and an agreeing timestamp", () => {
  const confirmed = plan({
    status: "confirmed",
    confirmedAt: "2026-08-23T02:00:00.000Z",
    conceptAssetId: "33333333-3333-4333-8333-333333333333"
  });
  assert.equal(validatePartPlan(confirmed).ok, true);

  const missingTimestamp = validatePartPlan(plan({ status: "confirmed", confirmedAt: null }));
  assert.equal(missingTimestamp.ok, false);
  assert.ok(missingTimestamp.errors.some((error) => error.path === "confirmedAt"));

  const draftWithTimestamp = validatePartPlan(plan({ confirmedAt: "2026-08-23T02:00:00.000Z" }));
  assert.equal(draftWithTimestamp.ok, false);
});

test("a gauge warning is recorded as text and never blocks validation", () => {
  const warned = plan({
    parts: [part({ targetDimensionsMm: { x: 12, y: 12, z: 12 }, gaugeWarning: "尺寸低于当前 gauge 可表达阈值。" })]
  });
  const result = validatePartPlan(warned);
  assert.equal(result.ok, true, "警告不是阻断");
  assert.equal(normalizePartPlan(warned).parts[0].gaugeWarning, "尺寸低于当前 gauge 可表达阈值。");
});

test("duplicate part ids and names are rejected", () => {
  const duplicateId = validatePartPlan(plan({ parts: [part(), part({ name: "另一个头" })] }));
  assert.equal(duplicateId.ok, false);
  assert.ok(duplicateId.errors.some((error) => error.path === "parts[1].id"));

  const duplicateName = validatePartPlan(plan({ parts: [part(), part({ id: "head-2" })] }));
  assert.equal(duplicateName.ok, false);
  assert.ok(duplicateName.errors.some((error) => error.path === "parts[1].name"));
});

test("the published schema stays in step with the runtime validator", async () => {
  const { readFile } = await import("node:fs/promises");
  const schema = JSON.parse(await readFile(new URL("../schemas/part-plan-v2.schema.json", import.meta.url), "utf8"));

  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.$defs.part.additionalProperties, false);
  assert.equal(schema.properties.parts.maxItems, 24);

  const planFields = Object.keys(plan());
  assert.deepEqual([...schema.required].sort(), planFields.sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), planFields.sort());

  const partFields = Object.keys(part());
  assert.deepEqual([...schema.$defs.part.required].sort(), partFields.sort());
  assert.deepEqual(Object.keys(schema.$defs.part.properties).sort(), partFields.sort());
});
