import assert from "node:assert/strict";
import test from "node:test";

import {
  buildImagePdf,
  buildMultiPartPdfDocumentModel,
  buildMultiPartPdfPagePlan,
  buildPdfDocumentModel
} from "../web/pdf-export.js";

test("A4 PDF export wraps every rendered page in a valid PDF document", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const pdf = buildImagePdf([
    { jpeg, width: 1240, height: 1754 },
    { jpeg, width: 1240, height: 1754 }
  ]);
  const source = Buffer.from(pdf).toString("latin1");

  assert.match(source, /^%PDF-1\.4/);
  assert.match(source, /\/MediaBox \[0 0 595\.28 841\.89\]/);
  assert.match(source, /\/Count 2/);
  assert.equal((source.match(/\/Subtype \/Image/g) ?? []).length, 2);
  assert.match(source, /xref\r?\n0 9/);
  assert.match(source, /%%EOF\s*$/);
});

test("PDF document model is traceable to the current job, pattern, and geometry", () => {
  const model = buildPdfDocumentModel({
    job: {
      id: "12345678-abcd-4000-8000-123456789abc",
      fileName: "sphere.obj",
      createdAt: "2026-08-22T08:00:00.000Z",
      modelSummary: { format: "obj" },
      parameters: {
        targetLongestMm: 50,
        stitchesPer10cm: 20,
        roundsPer10cm: 22,
        mainAxis: "x",
        startSide: "negative",
        sourceUnit: "cm",
        yarnName: "Cotton 8/4",
        yarnWeight: "fine",
        fiber: "100% cotton",
        hookSizeMm: 2.5
      },
      trialProfile: {
        profileId: "87654321-abcd-4000-8000-123456789abc",
        profileRevision: 2,
        name: "王老师棉线标准配方",
        testerName: "王老师",
        yarnBrand: "Example Yarn",
        yarnName: "Cotton 8/4",
        yarnWeight: "fine",
        fiber: "100% cotton",
        yarnSpecification: "50 g / 170 m",
        yarnLot: "A-2026",
        hookBrand: "Tulip",
        hookSizeMm: 2.5,
        stitchesPer10cm: 20,
        roundsPer10cm: 22,
        stuffingLevel: "standard"
      },
      provenance: {
        generatorVersion: "0.1.0",
        patternSchemaVersion: "1.0.0",
        inputSha256: "abc123"
      }
    },
    pattern: {
      terminology: "US",
      glossary: { MR: "magic ring / 魔术环", sc: "single crochet / 短针" },
      warnings: [{ code: "NORMALIZED", message: "normalized" }],
      rounds: [{ round: 1, instructionZh: "MR 6 sc", startCount: 0, endCount: 6, tokens: [{ type: "mr", count: 6 }] }],
      finish: { remainingStitches: 6, instructionZh: "断线收口。" }
    },
    preview: {
      geometry: {
        symmetric: { p95Percent: 3.2, maxPercent: 6.1 },
        axis: { warningThresholdPercent: 5, warningBins: [7] }
      }
    }
  });

  assert.equal(model.fileName, "crochetgen-12345678-v1.pdf");
  assert.equal(model.metadata.projectId, "12345678-abcd-4000-8000-123456789abc");
  assert.equal(model.metadata.inputSha256, "abc123");
  assert.equal(model.metadata.geometryP95Percent, 3.2);
  assert.equal(model.metadata.direction, "起针 −X → 收口 +X");
  assert.equal(model.metadata.sourceUnit, "cm");
  assert.equal(model.metadata.sourceFormat, "OBJ");
  assert.equal(model.metadata.yarn, "Cotton 8/4 · fine · 100% cotton");
  assert.equal(model.metadata.hook, "2.5 mm");
  assert.equal(model.metadata.trialProfile, "王老师棉线标准配方 · v2");
  assert.equal(model.metadata.testerName, "王老师");
  assert.equal(model.metadata.yarnDetails, "Example Yarn · 50 g / 170 m · 批次 A-2026");
  assert.equal(model.metadata.hookDetails, "Tulip · 2.5 mm");
  assert.equal(model.metadata.stuffingLevel, "标准");
  assert.equal(model.rounds[0].symbols, "○ 6 sc");
  assert.match(model.disclaimer, /实物试钩/);
});

test("multi-part PDF model combines locked part patterns and ordered assembly instructions", () => {
  const bodyId = "11111111-1111-4111-8111-111111111111";
  const armId = "22222222-2222-4222-8222-222222222222";
  const model = buildMultiPartPdfDocumentModel({
    project: {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      revision: 2,
      name: "小兔子 v1",
      status: "assembly-ready",
      assemblyStatus: "planned",
      totalPieces: 3,
      createdAt: "2026-08-22T08:00:00.000Z",
      updatedAt: "2026-08-22T09:00:00.000Z",
      parts: [
        {
          id: bodyId,
          name: "身体",
          quantity: 1,
          resultVersion: "body-result-version",
          fileName: "body.stl",
          roundCount: 2,
          parameters: {
            targetLongestMm: 80,
            stitchesPer10cm: 20,
            roundsPer10cm: 22,
            yarnName: "Cotton 8/4",
            yarnWeight: "2 Fine",
            fiber: "棉",
            hookSizeMm: 2.5
          },
          trialProfile: { name: "王老师棉线", profileRevision: 2 }
        },
        {
          id: armId,
          name: "手臂",
          quantity: 2,
          resultVersion: "arm-result-version",
          fileName: "arm.stl",
          roundCount: 1,
          parameters: {
            targetLongestMm: 50,
            stitchesPer10cm: 20,
            roundsPer10cm: 22,
            yarnName: "Cotton 8/4",
            yarnWeight: "2 Fine",
            fiber: "棉",
            hookSizeMm: 2.5
          },
          trialProfile: { name: "王老师棉线", profileRevision: 2 }
        }
      ],
      assemblyPlan: {
        revision: 1,
        finishingNotes: "统一藏线并检查左右对称。",
        steps: [{
          id: "33333333-3333-4333-8333-333333333333",
          order: 1,
          partId: armId,
          targetPartId: bodyId,
          targetRound: 2,
          position: "左右两侧，3 点与 9 点钟方向",
          orientation: "outward",
          method: "sew",
          instructions: "先定位，再用同色线逐针缝合。"
        }]
      }
    },
    patterns: {
      [bodyId]: {
        schemaVersion: "1.0.0",
        terminology: "US",
        glossary: { MR: "magic ring / 魔术环", sc: "single crochet / 短针" },
        warnings: [],
        rounds: [
          { round: 1, instructionZh: "MR 6 sc", startCount: 0, endCount: 6, tokens: [{ type: "mr", count: 6 }] },
          { round: 2, instructionZh: "6 inc", startCount: 6, endCount: 12, tokens: [{ type: "inc", count: 6 }] }
        ],
        finish: { instructionZh: "断线收口。" }
      },
      [armId]: {
        schemaVersion: "1.0.0",
        terminology: "US",
        glossary: { MR: "magic ring / 魔术环" },
        warnings: [{ code: "NORMALIZED", message: "normalized" }],
        rounds: [
          { round: 1, instructionZh: "MR 6 sc", startCount: 0, endCount: 6, tokens: [{ type: "mr", count: 6 }] }
        ],
        finish: { instructionZh: "留长线缝合。" }
      }
    }
  });

  assert.equal(model.fileName, "crochetgen-project-aaaaaaaa-r2.pdf");
  assert.equal(model.title, "CrochetGen 整套玩偶项目");
  assert.equal(model.metadata.projectId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(model.metadata.projectRevision, 2);
  assert.equal(model.metadata.assemblyRevision, 1);
  assert.equal(model.metadata.totalPieces, 3);
  assert.equal(model.parts[0].name, "身体");
  assert.equal(model.parts[0].rounds[1].symbols, "∨×6");
  assert.equal(model.parts[1].quantity, 2);
  assert.equal(model.parts[1].material, "Cotton 8/4 · 2 Fine · 棉");
  assert.equal(model.parts[1].trialProfile, "王老师棉线 · v2");
  assert.deepEqual(model.assembly.steps[0], {
    order: 1,
    partName: "手臂 ×2",
    targetPartName: "身体 ×1",
    targetRound: 2,
    position: "左右两侧，3 点与 9 点钟方向",
    orientation: "向外",
    method: "缝合",
    instructions: "先定位，再用同色线逐针缝合。"
  });
  assert.equal(model.assembly.finishingNotes, "统一藏线并检查左右对称。");
  assert.match(model.disclaimer, /整套实物装配/);
  assert.deepEqual(buildMultiPartPdfPagePlan(model).map((page) => page.kind), [
    "cover",
    "parts-overview",
    "part-rounds",
    "part-rounds",
    "assembly"
  ]);
});
