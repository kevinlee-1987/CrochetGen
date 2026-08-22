import assert from "node:assert/strict";
import test from "node:test";

import { buildImagePdf, buildPdfDocumentModel } from "../web/pdf-export.js";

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
