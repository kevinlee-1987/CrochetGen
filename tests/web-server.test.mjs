import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createCrochetGenServer } from "../src/web-server.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakeRemesherPath = path.join(projectRoot, "tests", "helpers", "fake-remesher-valid.mjs");
const fakeValidatorPath = path.join(projectRoot, "tests", "helpers", "fake-validator-pass.mjs");
const VALID_TETRAHEDRON_OBJ = `# closed triangular tetrahedron
v 0 0 0
v 1 0 0
v 0 1 0
v 0 0 1
vt 0 0
vn 0 0 -1
f 1/1/1 3/1/1 2/1/1 # inline comment
f 1 2 4
f 1 4 3
f -3 -2 -1
`;

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("local web app serves the upload workflow", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-home-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const response = await fetch(`${baseUrl}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/html/);
    assert.match(response.headers.get("content-security-policy"), /default-src 'self'/);
    const html = await response.text();
    assert.match(html, /上传 OBJ \/ STL/);
    assert.match(html, /accept="\.stl,\.obj"/);
    assert.match(html, /目标尺寸/);
    assert.match(html, /开始生成/);
    assert.match(html, /id="generation-form"/);
    assert.match(html, /id="model-summary"/);
    assert.match(html, /id="model-summary-grid"/);
    assert.match(html, /id="validation-report"/);
    assert.match(html, /id="validation-section-list"/);
    assert.match(html, /id="validation-message-list"/);
    assert.match(html, /id="failure-result"/);
    assert.match(html, /id="diagnostic-download"/);
    assert.match(html, /name="mainAxis"/);
    assert.match(html, /name="startSide"/);
    assert.match(html, /name="sourceUnit"/);
    assert.match(html, /name="yarnName"/);
    assert.match(html, /name="yarnWeight"/);
    assert.match(html, /name="fiber"/);
    assert.match(html, /name="hookSizeMm"/);
    assert.match(html, /id="trial-profile-select"/);
    assert.match(html, /id="trial-profile-name"/);
    assert.match(html, /id="tester-name"/);
    assert.match(html, /id="yarn-brand"/);
    assert.match(html, /id="yarn-specification"/);
    assert.match(html, /id="yarn-lot"/);
    assert.match(html, /id="hook-brand"/);
    assert.match(html, /id="stuffing-level"/);
    assert.match(html, /id="save-trial-profile"/);
    assert.match(html, /id="trial-profile-status"/);
    assert.match(html, /id="material-details"/);
    assert.match(html, /id="gauge-confirmed"/);
    assert.match(html, /name="gaugeConfirmed"[^>]*required/);
    assert.doesNotMatch(html, /name="stitchesPer10cm"[^>]*value=/);
    assert.doesNotMatch(html, /name="roundsPer10cm"[^>]*value=/);
    assert.match(html, /id="orientation-confirmation"/);
    assert.match(html, /id="input-preview-canvas"/);
    assert.match(html, /id="result-verdict"/);
    assert.match(html, /id="structure-verdict"/);
    assert.match(html, /id="shape-verdict"/);
    assert.match(html, /id="physical-verdict"/);
    assert.match(html, /id="geometry-details"/);
    assert.match(html, /id="technical-details"/);
    assert.doesNotMatch(html, /name="outcome" value="completed" checked/);
    assert.match(html, /id="parameter-change-status"/);
    assert.match(html, /id="physical-feedback-form"/);
    assert.match(html, /name="testerName"/);
    assert.match(html, /name="stuffingLevel"/);
    assert.match(html, /name="durationMinutes"/);
    assert.match(html, /name="patternModified"/);
    assert.match(html, /name="modificationRound"/);
    assert.match(html, /name="modificationNote"/);
    assert.match(html, /id="feedback-summary"/);
    assert.match(html, /id="job-history"/);
    assert.match(html, /id="history-list"/);
    assert.match(html, /id="multi-part-projects"/);
    assert.match(html, /id="multi-part-project-form"/);
    assert.match(html, /id="multi-part-project-name"/);
    assert.match(html, /id="project-part-picker"/);
    assert.match(html, /id="create-multi-part-project"/);
    assert.match(html, /id="multi-part-project-list"/);
    assert.match(html, /id="preview-canvas"/);
    assert.match(html, /id="preview-mode-overlay"/);
    assert.match(html, /id="geometry-summary"/);
    assert.match(html, /id="axis-error-chart"/);
    assert.match(html, /id="preview-fallback"/);
    assert.match(html, /id="symbol-chart"/);
    assert.match(html, /id="symbol-legend"/);
    assert.match(html, /id="selected-round-status"/);
    assert.match(html, /role="listbox"/);
    assert.match(html, /US terminology/);
    assert.match(html, /×N 表示同一符号连续重复 N 次/);
    assert.match(html, /id="pdf-export"/);
    assert.match(html, /id="pdf-export-status"/);
    assert.match(html, /aria-live="polite"/);

    assert.match(html, /id="start-from-idea"/);
    assert.match(html, /id="start-from-model"/);
    assert.match(html, /id="creative-workspace"/);
    assert.match(html, /id="creative-status-bar"/);
    for (const field of ["name", "save", "revision", "next"]) {
      assert.match(html, new RegExp(`id="creative-status-${field}"`));
    }
    assert.match(html, /role="tablist"/);
    for (const workspace of ["creative", "design", "parts"]) {
      assert.match(html, new RegExp(`id="creative-tab-${workspace}"[^>]*data-creative-workspace="${workspace}"`));
      assert.match(html, new RegExp(`id="creative-panel-${workspace}"[^>]*role="tabpanel"`));
    }
    assert.match(html, /id="creative-panel-design"[^>]*hidden/);
    assert.match(html, /id="creative-panel-parts"[^>]*hidden/);
    assert.match(html, /<label for="creative-project-name">/);
    assert.match(html, /<label for="creative-project-idea">/);
    assert.match(html, /id="creative-project-submit"/);
    assert.match(html, /id="creative-project-list"/);
    assert.match(html, /id="refresh-creative-projects"/);
    assert.match(html, /<script type="module" src="\/creative-workspace\.js"><\/script>/);
    assert.match(html, /id="creative-conversation"[^>]*hidden/);
    assert.match(html, /id="creative-message-list"[^>]*role="log"/);
    assert.match(html, /<label for="creative-message-input">/);
    assert.match(html, /id="creative-message-input"[^>]*maxlength="5000"/);
    assert.match(html, /id="creative-message-count"/);
    assert.match(html, /id="creative-message-submit"[^>]*aria-label="[^"]+"/);
    assert.match(html, /id="creative-message-status"[^>]*role="status"/);
    assert.match(html, /本地研究模拟器/);

    assert.match(html, /id="part-tasks"/);
    assert.match(html, /id="part-tasks-prepare"/);
    assert.match(html, /id="part-tasks-preview"[^>]*hidden/);
    assert.match(html, /id="part-tasks-create"/);
    assert.match(html, /id="part-tasks-cancel"/);
    assert.match(html, /id="part-tasks-list"/);
    assert.match(html, /id="part-tasks-status"[^>]*role="status"/);

    // C-10：模型与图解工作区。
    assert.match(html, /id="model-assets"/);
    assert.match(html, /<label for="model-upload-input">/);
    assert.match(html, /<label for="model-upload-unit">/);
    assert.match(html, /<label for="model-upload-axis">/);
    assert.match(html, /id="model-upload-input"[^>]*accept="[^"]*\.glb[^"]*"/);
    assert.match(html, /id="model-upload-submit"/);
    assert.match(html, /id="model-list"/);
    assert.match(html, /id="model-notice"[^>]*role="status"/);
    assert.match(html, /id="model-status"[^>]*role="status"/);
    assert.match(html, /id="model-comparison"[^>]*hidden/);
    assert.match(html, /id="pattern-batch"/);
    assert.match(html, /<label for="pattern-batch-stitches">/);
    assert.match(html, /<label for="pattern-batch-rounds">/);
    assert.match(html, /id="pattern-batch-submit"/);
    assert.match(html, /id="pattern-batch-sync"/);
    assert.match(html, /id="pattern-batch-result"/);

    assert.match(html, /id="concept-gallery"/);
    assert.match(html, /id="concept-notice"[^>]*role="status"/);
    assert.match(html, /<label for="concept-upload-input">/);
    assert.match(html, /<label for="concept-upload-role">/);
    assert.match(html, /<label for="concept-upload-unclear">/);
    assert.match(html, /id="concept-upload-input"[^>]*accept="image\/png,image\/jpeg,image\/webp"/);
    assert.match(html, /id="concept-generate"/);
    assert.match(html, /id="concept-list"/);
    assert.match(html, /id="concept-status"[^>]*role="status"/);

    assert.match(html, /id="project-overview"[^>]*hidden/);
    for (const field of ["status", "trust", "confirmed", "draft", "next"]) {
      assert.match(html, new RegExp(`id="overview-${field}"`));
    }
    assert.match(html, /id="downstream-list"/);
    assert.match(html, /id="revision-history"[^>]*hidden/);
    assert.match(html, /id="revision-list"/);
    assert.match(html, /id="revision-count"/);
    assert.match(html, /id="revision-viewing-notice"[^>]*role="status"/);
    assert.match(html, /id="revision-draft-from"/);
    assert.match(html, /id="revision-back-to-active"/);
    assert.match(html, /id="revision-compare"/);
    assert.match(html, /<label for="revision-compare-from">/);
    assert.match(html, /<label for="revision-compare-to">/);
    assert.match(html, /id="revision-compare-run"/);
    assert.match(html, /id="revision-compare-result"[^>]*role="status"/);
    // Phase A 尚未产出模型或图纸，界面不得出现已通过或已验证的表述。
    assert.doesNotMatch(html, /模型已通过|图解已验证|图纸已验证/);

    assert.match(html, /id="design-editor"[^>]*hidden/);
    assert.match(html, /id="design-confirm-state"[^>]*data-confirmed="false"/);
    assert.match(html, /id="design-confirm-mark"/);
    assert.match(html, /id="design-confirm-label"/);
    for (const field of ["name", "prompt-summary", "height", "width", "depth", "style", "pose", "difficulty"]) {
      assert.match(html, new RegExp(`<label for="design-${field}">`));
    }
    for (const path of ["name", "promptSummary", "targetDimensionsMm-height", "style", "pose", "palette", "parts"]) {
      assert.match(html, new RegExp(`id="design-error-${path}"[^>]*role="alert"`));
    }
    for (const source of ["name", "promptSummary", "targetDimensionsMm", "style", "pose", "difficulty"]) {
      assert.match(html, new RegExp(`data-field-source="${source}"`));
    }
    assert.match(html, /id="design-name"[^>]*aria-describedby="design-error-name"/);
    assert.match(html, /id="design-save"[^>]*type="submit"/);
    assert.match(html, /id="design-confirm"/);
    assert.match(html, /id="design-confirm-preview"[^>]*hidden/);
    assert.match(html, /id="design-confirm-apply"/);
    assert.match(html, /id="design-confirm-cancel"/);
    assert.match(html, /<option value="unspecified">/);
    assert.match(html, /<option value="advanced">/);

    assert.match(html, /id="parts-editor"[^>]*hidden/);
    assert.match(html, /id="palette-list"/);
    assert.match(html, /id="palette-add"/);
    assert.match(html, /id="palette-error"[^>]*role="alert"/);
    assert.match(html, /id="palette-count"/);
    assert.match(html, /id="parts-template-buttons"/);
    assert.match(html, /id="parts-list"/);
    assert.match(html, /id="parts-count"/);
    assert.match(html, /id="parts-error"[^>]*role="alert"/);
    assert.match(html, /id="parts-save"/);
    assert.match(html, /id="parts-status"[^>]*role="status"/);
    assert.doesNotMatch(html, /id="creative-panel-creative"[^>]*hidden/);

    const [
      styleResponse,
      scriptResponse,
      previewScriptResponse,
      pdfScriptResponse,
      parametersScriptResponse,
      creativeWorkspaceScriptResponse
    ] = await Promise.all([
      fetch(`${baseUrl}/app.css`),
      fetch(`${baseUrl}/app.js`),
      fetch(`${baseUrl}/preview.js`),
      fetch(`${baseUrl}/pdf-export.js`),
      fetch(`${baseUrl}/parameters.js`),
      fetch(`${baseUrl}/creative-workspace.js`)
    ]);
    assert.equal(creativeWorkspaceScriptResponse.status, 200);
    assert.match(creativeWorkspaceScriptResponse.headers.get("content-type"), /^text\/javascript/);
    const creativeWorkspaceScript = await creativeWorkspaceScriptResponse.text();
    assert.match(creativeWorkspaceScript, /crochetgen\.activeCreativeProjectId/);
    assert.match(creativeWorkspaceScript, /\/api\/creative-projects/);
    assert.match(creativeWorkspaceScript, /mountCreativeWorkspace/);
    assert.match(creativeWorkspaceScript, /\/messages/);
    assert.match(creativeWorkspaceScript, /本地研究模拟器/);
    assert.match(creativeWorkspaceScript, /requestId/);
    assert.match(creativeWorkspaceScript, /textContent/);
    assert.doesNotMatch(creativeWorkspaceScript, /innerHTML/);
    assert.match(creativeWorkspaceScript, /\/design-spec/);
    assert.match(creativeWorkspaceScript, /\/confirm/);
    assert.match(creativeWorkspaceScript, /buildDesignSpecPayload/);
    assert.match(creativeWorkspaceScript, /PART_TEMPLATES/);
    assert.match(creativeWorkspaceScript, /planPaletteRemoval/);
    assert.match(creativeWorkspaceScript, /validatePartsAndPalette/);
    assert.match(creativeWorkspaceScript, /\/design-revisions/);
    assert.match(creativeWorkspaceScript, /buildRevisionHistoryView/);
    assert.match(creativeWorkspaceScript, /DOWNSTREAM_STAGES/);
    assert.match(creativeWorkspaceScript, /diffDesignRevisions/);
    assert.match(creativeWorkspaceScript, /\/concept-assets/);
    assert.match(creativeWorkspaceScript, /buildConceptGalleryView/);
    assert.match(creativeWorkspaceScript, /\/part-tasks/);
    assert.match(creativeWorkspaceScript, /buildPartTaskView/);
    assert.match(creativeWorkspaceScript, /buildTaskSubmissionSummary/);
    assert.equal(styleResponse.status, 200);
    assert.equal(scriptResponse.status, 200);
    assert.equal(previewScriptResponse.status, 200);
    assert.equal(pdfScriptResponse.status, 200);
    assert.equal(parametersScriptResponse.status, 200);
    assert.match(styleResponse.headers.get("content-type"), /^text\/css/);
    assert.match(scriptResponse.headers.get("content-type"), /^text\/javascript/);
    assert.match(previewScriptResponse.headers.get("content-type"), /^text\/javascript/);
    assert.match(pdfScriptResponse.headers.get("content-type"), /^text\/javascript/);
    assert.match(parametersScriptResponse.headers.get("content-type"), /^text\/javascript/);
    const script = await scriptResponse.text();
    assert.match(script, /\/api\/jobs/);
    assert.match(script, /\/feedback/);
    assert.match(script, /refreshHistory/);
    assert.match(script, /\/api\/projects/);
    assert.match(script, /refreshMultiPartProjects/);
    assert.match(script, /\/assembly/);
    assert.match(script, /saveAssemblyPlan/);
    assert.match(script, /downloadMultiPartProjectPdf/);
    assert.match(script, /整套 PDF/);
    assert.match(script, /mountPreview/);
    assert.match(script, /mountInputPreview/);
    assert.match(script, /renderResultVerdict/);
    assert.match(script, /scrollResultIntoView/);
    assert.match(script, /mountPartThumbnail/);
    assert.match(script, /part-thumbnail/);
    assert.match(script, /resultVersion/);
    assert.match(script, /crochetgen\.activeJobId/);
    assert.match(await previewScriptResponse.text(), /WebGL/);
    assert.match(await pdfScriptResponse.text(), /application\/pdf/);
    assert.match(await parametersScriptResponse.text(), /estimateRegeneratedPattern/);
  } finally {
    await close(server);
  }
});

test("user creates and lists a reusable trial profile", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-profiles-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const emptyResponse = await fetch(`${baseUrl}/api/trial-profiles`);
    assert.equal(emptyResponse.status, 200);
    // 单用户模式下列表带一份指名的 diagnostics（坏记录要报出来），一切正常时它是空的。
    assert.deepEqual(await emptyResponse.json(), { items: [], total: 0, diagnostics: [] });

    const createResponse = await fetch(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "王老师棉线标准配方",
        testerName: "王老师",
        yarnBrand: "Example Yarn",
        yarnName: "Cotton 8/4",
        yarnWeight: "fine",
        fiber: "100% 棉",
        yarnSpecification: "50 g / 170 m",
        yarnLot: "A-2026",
        hookBrand: "Tulip",
        hookSizeMm: 2.5,
        stitchesPer10cm: 20,
        roundsPer10cm: 22,
        stuffingLevel: "standard"
      })
    });
    const createText = await createResponse.text();
    assert.equal(createResponse.status, 201, createText);
    const profile = JSON.parse(createText);
    assert.match(profile.id, /^[0-9a-f-]{36}$/);
    assert.equal(profile.revision, 1);
    assert.equal(profile.name, "王老师棉线标准配方");
    assert.equal(profile.hookSizeMm, 2.5);
    assert.equal(profile.stuffingLevel, "standard");
    assert.match(profile.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(profile.updatedAt, profile.createdAt);

    const listResponse = await fetch(`${baseUrl}/api/trial-profiles`);
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json();
    assert.equal(list.total, 1);
    assert.deepEqual(list.items, [profile]);
  } finally {
    await close(server);
  }
});

test("user updates a reusable trial profile as a new revision", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-profile-update-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const originalInput = {
      name: "标准棉线配方",
      testerName: "王老师",
      yarnBrand: "Example Yarn",
      yarnName: "Cotton 8/4",
      yarnWeight: "fine",
      fiber: "100% 棉",
      yarnSpecification: "50 g / 170 m",
      yarnLot: null,
      hookBrand: "Tulip",
      hookSizeMm: 2.5,
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      stuffingLevel: "standard"
    };
    const created = await (await fetch(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(originalInput)
    })).json();
    const updateResponse = await fetch(`${baseUrl}/api/trial-profiles/${created.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...originalInput,
        name: "标准棉线配方 v2",
        yarnLot: "LOT-02",
        hookSizeMm: 3,
        stitchesPer10cm: 18
      })
    });
    const updateText = await updateResponse.text();
    assert.equal(updateResponse.status, 200, updateText);
    const updated = JSON.parse(updateText);
    assert.equal(updated.id, created.id);
    assert.equal(updated.revision, 2);
    assert.equal(updated.createdAt, created.createdAt);
    assert.notEqual(updated.updatedAt, null);
    assert.equal(updated.name, "标准棉线配方 v2");
    assert.equal(updated.yarnLot, "LOT-02");
    assert.equal(updated.hookSizeMm, 3);
    assert.equal(updated.stitchesPer10cm, 18);

    const list = await (await fetch(`${baseUrl}/api/trial-profiles`)).json();
    assert.deepEqual(list.items, [updated]);
  } finally {
    await close(server);
  }
});

test("generation job keeps an immutable snapshot of the selected trial profile", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-profile-snapshot-"));
  const generationEnv = {
    ...process.env,
    CROCHETGEN_REMESHER_BIN: process.execPath,
    CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeRemesherPath]),
    CROCHETGEN_VALIDATOR_BIN: process.execPath,
    CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
  };
  const server = createCrochetGenServer({ dataDir, generationEnv });
  const baseUrl = await listen(server);
  try {
    const profileInput = {
      name: "王老师棉线标准配方",
      testerName: "王老师",
      yarnBrand: "Example Yarn",
      yarnName: "Cotton 8/4",
      yarnWeight: "fine",
      fiber: "100% 棉",
      yarnSpecification: "50 g / 170 m",
      yarnLot: "A-2026",
      hookBrand: "Tulip",
      hookSizeMm: 2.5,
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      stuffingLevel: "standard"
    };
    const profile = await (await fetch(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(profileInput)
    })).json();
    const form = new FormData();
    form.append(
      "model",
      new Blob([await readFile(path.join(projectRoot, "benchmarks", "models", "sphere.stl"))]),
      "sphere.stl"
    );
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    form.append("yarnName", "Cotton 8/4");
    form.append("yarnWeight", "fine");
    form.append("fiber", "100% 棉");
    form.append("hookSizeMm", "2.5");
    form.append("trialProfileId", profile.id);
    const createResponse = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    const createText = await createResponse.text();
    assert.equal(createResponse.status, 202, createText);
    const job = JSON.parse(createText);
    assert.deepEqual(job.trialProfile, {
      profileId: profile.id,
      profileRevision: 1,
      name: "王老师棉线标准配方",
      testerName: "王老师",
      yarnBrand: "Example Yarn",
      yarnName: "Cotton 8/4",
      yarnWeight: "fine",
      fiber: "100% 棉",
      yarnSpecification: "50 g / 170 m",
      yarnLot: "A-2026",
      hookBrand: "Tulip",
      hookSizeMm: 2.5,
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      stuffingLevel: "standard"
    });

    await fetch(`${baseUrl}/api/trial-profiles/${profile.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...profileInput, hookSizeMm: 3 })
    });
    const preserved = await responseJson(`${baseUrl}/api/jobs/${job.id}`);
    assert.equal(preserved.trialProfile.profileRevision, 1);
    assert.equal(preserved.trialProfile.hookSizeMm, 2.5);

    const staleProfileResponse = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    assert.equal(staleProfileResponse.status, 409);
    assert.match((await staleProfileResponse.json()).error, /profile.*parameters.*changed/i);
  } finally {
    await close(server);
  }
});

test("user uploads an STL and receives a completed pattern job", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-job-"));
  const generationEnv = {
    ...process.env,
    CROCHETGEN_REMESHER_BIN: process.execPath,
    CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeRemesherPath]),
    CROCHETGEN_VALIDATOR_BIN: process.execPath,
    CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
  };
  let server = createCrochetGenServer({ dataDir, generationEnv });
  let baseUrl = await listen(server);
  try {
    const trialProfile = await (await fetch(`${baseUrl}/api/trial-profiles`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "王老师棉线标准配方",
        testerName: "王老师",
        yarnBrand: "Example Yarn",
        yarnName: "Cotton 8/4",
        yarnWeight: "fine",
        fiber: "Cotton",
        yarnSpecification: "50 g / 170 m",
        yarnLot: "A-2026",
        hookBrand: "Tulip",
        hookSizeMm: 2.5,
        stitchesPer10cm: 20,
        roundsPer10cm: 22,
        stuffingLevel: "standard"
      })
    })).json();
    const form = new FormData();
    form.append(
      "model",
      new Blob([await readFile(path.join(projectRoot, "benchmarks", "models", "sphere.stl"))]),
      "sphere.stl"
    );
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "x");
    form.append("startSide", "negative");
    form.append("sourceUnit", "cm");
    form.append("yarnName", "Cotton 8/4");
    form.append("yarnWeight", "fine");
    form.append("fiber", "Cotton");
    form.append("hookSizeMm", "2.5");
    form.append("trialProfileId", trialProfile.id);

    const createdResponse = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    const createdBody = await createdResponse.text();
    assert.equal(createdResponse.status, 202, createdBody);
    const created = JSON.parse(createdBody);
    assert.match(created.id, /^[0-9a-f-]{36}$/);
    assert.ok(["queued", "running"].includes(created.status));

    let job;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const statusResponse = await fetch(`${baseUrl}/api/jobs/${created.id}`);
      assert.equal(statusResponse.status, 200);
      job = await statusResponse.json();
      if (["succeeded", "failed"].includes(job.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.status, "succeeded", job.error);
    assert.equal(job.physicalStatus, "awaiting-trial");
    assert.deepEqual(job.parameters, {
      targetLongestMm: 50,
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      mainAxis: "x",
      startSide: "negative",
      sourceUnit: "cm",
      yarnName: "Cotton 8/4",
      yarnWeight: "fine",
      fiber: "Cotton",
      hookSizeMm: 2.5
    });
    assert.equal(job.trialProfile.profileId, trialProfile.id);
    assert.equal(job.trialProfile.profileRevision, 1);
    assert.equal(job.trialProfile.testerName, "王老师");
    assert.equal(job.trialProfile.stuffingLevel, "standard");
    assert.deepEqual(job.modelSummary, {
      format: "ascii-stl",
      fileSizeBytes: 165421,
      triangleCount: 720,
      boundingBoxModelUnits: [1.15470054, 1.15470054, 1.15470054],
      sourceUnit: "cm",
      unitStatus: "user-confirmed"
    });
    assert.deepEqual(job.preview, {
      url: `/api/jobs/${created.id}/preview`
    });
    assert.deepEqual(job.exports, {
      projectJson: {
        name: "crochetgen-project.json",
        url: `/api/jobs/${created.id}/export/project.json`
      }
    });
    assert.deepEqual(job.validation, {
      url: `/api/jobs/${created.id}/validation`
    });
    assert.deepEqual(job.files.map(({ name }) => name).sort(), [
      "crochetgen-pattern.json",
      "manifest.json",
      "pattern-validation.json",
      "pattern-zh.md"
    ]);

    const historyResponse = await fetch(`${baseUrl}/api/jobs`);
    const historyBody = await historyResponse.text();
    assert.equal(historyResponse.status, 200, historyBody);
    const history = JSON.parse(historyBody);
    assert.equal(history.total, 1);
    assert.equal(history.items[0].id, created.id);
    assert.equal(history.items[0].physicalStatus, "awaiting-trial");
    assert.deepEqual(history.items[0].modelSummary, job.modelSummary);
    assert.deepEqual(history.items[0].provenance, {
      inputSha256: "31bcafb42c6b82c4c2248fd7b42256ebe007af1cca00af5c2089bbd380b96b0f",
      generatorVersion: "0.1.0",
      patternSchemaVersion: "1.0.0"
    });

    const previewResponse = await fetch(`${baseUrl}/api/jobs/${created.id}/preview`);
    const previewBody = await previewResponse.text();
    assert.equal(previewResponse.status, 200, previewBody);
    const preview = JSON.parse(previewBody);
    assert.equal(preview.kind, "approximate-geometric-preview");
    assert.match(preview.disclaimer, /does not model yarn elasticity/);
    assert.deepEqual(preview.assets, {
      original: `/api/jobs/${created.id}/preview/input.stl`,
      generated: `/api/jobs/${created.id}/preview/patch.gltf`,
      buffer: `/api/jobs/${created.id}/preview/patch.bin`
    });
    assert.equal(preview.geometry.metric, "deterministic sampled symmetric point-to-triangle surface distance");
    assert.equal(preview.geometry.axis.binCount, 20);
    assert.equal(preview.geometry.axis.order, "start-to-finish");
    assert.deepEqual(preview.geometry.axis.vector, [-1, 0, 0]);
    assert.equal(preview.geometry.axis.bins.length, 20);
    assert.equal(typeof preview.geometry.symmetric.p95Percent, "number");

    const validationReportResponse = await fetch(`${baseUrl}${job.validation.url}`);
    const validationReportBody = await validationReportResponse.text();
    assert.equal(validationReportResponse.status, 200, validationReportBody);
    const validationReport = JSON.parse(validationReportBody);
    assert.equal(validationReport.schemaVersion, "1.0.0");
    assert.equal(validationReport.jobId, created.id);
    assert.equal(validationReport.status, "warning");
    assert.deepEqual(validationReport.counts, { errors: 0, warnings: 3, infos: 2 });
    assert.deepEqual(validationReport.sections.map(({ id, status }) => [id, status]), [
      ["model", "pass"],
      ["crochet-structure", "pass"],
      ["human-pattern", "pass"],
      ["geometry", "warning"]
    ]);
    assert.deepEqual(validationReport.errors, []);
    assert.deepEqual(validationReport.warnings.map(({ code }) => code), [
      "SOURCE_FOUNDATION_REMOVED",
      "SPATIAL_DISTRIBUTION_NORMALIZED",
      "GEOMETRY_P95_ABOVE_RESEARCH_THRESHOLD"
    ]);
    assert.equal(validationReport.provenance.generatorVersion, "0.1.0");
    assert.equal(validationReport.generatedAt, job.updatedAt);

    const projectExportResponse = await fetch(`${baseUrl}${job.exports.projectJson.url}`);
    const projectExportText = await projectExportResponse.text();
    assert.equal(projectExportResponse.status, 200, projectExportText);
    assert.match(projectExportResponse.headers.get("content-type"), /^application\/json/);
    const projectExport = JSON.parse(projectExportText);
    assert.equal(projectExport.schemaVersion, "1.0.0");
    assert.equal(projectExport.projectId, created.id);
    assert.equal(projectExport.resultVersion, created.id);
    assert.equal(projectExport.generatorVersion, "0.1.0");
    assert.equal(projectExport.input.fileName, "sphere.stl");
    assert.equal(projectExport.input.format, "stl");
    assert.equal(
      projectExport.input.sha256,
      "31bcafb42c6b82c4c2248fd7b42256ebe007af1cca00af5c2089bbd380b96b0f"
    );
    assert.deepEqual(projectExport.parameters, {
      targetLongestMm: 50,
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      mainAxis: "x",
      startSide: "negative",
      sourceUnit: "cm",
      yarnName: "Cotton 8/4",
      yarnWeight: "fine",
      fiber: "Cotton",
      hookSizeMm: 2.5,
      mainAxisVector: [-1, 0, 0]
    });
    assert.deepEqual(projectExport.trialProfile, job.trialProfile);
    assert.equal(projectExport.pattern.terminology, "US");
    assert.equal(projectExport.pattern.rounds.length, 1);
    assert.equal(projectExport.rounds.length, projectExport.pattern.rounds.length);
    assert.deepEqual(projectExport.rounds[0].spatialIndex, {
      axis: "main",
      normalizedAxisPercent: 50
    });
    assert.deepEqual(projectExport.warnings, projectExport.pattern.warnings);
    const savedConfig = JSON.parse(await readFile(path.join(
      dataDir,
      "jobs",
      created.id,
      "config.json"
    ), "utf8"));
    assert.deepEqual(savedConfig.seed_axis, [-1, 0, 0]);
    assert.deepEqual(
      savedConfig.crochetgen.candidate_profiles.find(({ id }) => id === "opposite-pole").overrides.seed_axis,
      [1, 0, 0]
    );
    assert.equal(projectExport.validation.status, "pass");
    assert.equal(projectExport.geometry.symmetric.p95Percent, preview.geometry.symmetric.p95Percent);
    assert.equal(
      await (await fetch(`${baseUrl}${job.exports.projectJson.url}`)).text(),
      projectExportText
    );

    const [sourceAsset, generatedAsset, bufferAsset] = await Promise.all([
      fetch(`${baseUrl}${preview.assets.original}`),
      fetch(`${baseUrl}${preview.assets.generated}`),
      fetch(`${baseUrl}${preview.assets.buffer}`)
    ]);
    assert.match(sourceAsset.headers.get("content-type"), /^model\/stl/);
    assert.match(generatedAsset.headers.get("content-type"), /^model\/gltf\+json/);
    assert.match(bufferAsset.headers.get("content-type"), /^application\/octet-stream/);
    assert.ok((await sourceAsset.arrayBuffer()).byteLength > 1000);
    assert.ok((await generatedAsset.arrayBuffer()).byteLength > 10);
    assert.ok((await bufferAsset.arrayBuffer()).byteLength > 0);
    assert.equal(
      (await fetch(`${baseUrl}/api/jobs/${created.id}/preview/job.json`)).status,
      404
    );

    const patternResponse = await fetch(
      `${baseUrl}/api/jobs/${created.id}/files/crochetgen-pattern.json`
    );
    assert.equal(patternResponse.status, 200);
    assert.equal((await patternResponse.json()).status, "ready-for-physical-trial");
    assert.equal(
      (await fetch(`${baseUrl}/api/jobs/${created.id}/files/job.json`)).status,
      404
    );

    const emptyFeedbackResponse = await fetch(`${baseUrl}/api/jobs/${created.id}/feedback`);
    assert.equal(emptyFeedbackResponse.status, 204);
    const invalidFeedbackResponse = await fetch(`${baseUrl}/api/jobs/${created.id}/feedback`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        outcome: "completed",
        actualWidthMm: 50,
        actualHeightMm: 50,
        testerName: "王老师",
        stuffingLevel: "standard",
        durationMinutes: 90,
        patternModified: false,
        modifications: [],
        problematicRounds: [2]
      })
    });
    assert.equal(invalidFeedbackResponse.status, 400);
    assert.match((await invalidFeedbackResponse.json()).error, /1 to 1/);

    const invalidModificationResponse = await fetch(`${baseUrl}/api/jobs/${created.id}/feedback`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        outcome: "completed",
        actualWidthMm: 50,
        actualHeightMm: 50,
        testerName: "王老师",
        stuffingLevel: "standard",
        durationMinutes: 90,
        patternModified: true,
        modifications: [],
        problematicRounds: []
      })
    });
    assert.equal(invalidModificationResponse.status, 400);
    assert.match((await invalidModificationResponse.json()).error, /modifications/i);

    const feedbackResponse = await fetch(`${baseUrl}/api/jobs/${created.id}/feedback`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        outcome: "completed",
        actualWidthMm: 46,
        actualHeightMm: 54,
        testerName: "王老师",
        stuffingLevel: "standard",
        durationMinutes: 90,
        patternModified: true,
        modifications: [{ round: 1, note: "收口前减少了填充量。" }],
        problematicRounds: [1],
        notes: "The widest section is slightly flatter than the preview."
      })
    });
    const feedbackBody = await feedbackResponse.text();
    assert.equal(feedbackResponse.status, 201, feedbackBody);
    const feedback = JSON.parse(feedbackBody);
    assert.equal(feedback.jobId, created.id);
    assert.equal(feedback.revision, 1);
    assert.equal(feedback.physicalStatus, "physically-verified");
    assert.deepEqual(feedback.target, { widthMm: 50, heightMm: 50 });
    assert.deepEqual(feedback.actual, { widthMm: 46, heightMm: 54 });
    assert.deepEqual(feedback.errorPercent, {
      width: -8,
      height: 8,
      meanAbsolute: 8
    });
    assert.deepEqual(feedback.problematicRounds, [1]);
    assert.equal(feedback.testerName, "王老师");
    assert.equal(feedback.stuffingLevel, "standard");
    assert.equal(feedback.durationMinutes, 90);
    assert.equal(feedback.patternModified, true);
    assert.deepEqual(feedback.modifications, [{ round: 1, note: "收口前减少了填充量。" }]);
    assert.deepEqual(feedback.trialProfile, job.trialProfile);

    const savedFeedbackResponse = await fetch(`${baseUrl}/api/jobs/${created.id}/feedback`);
    assert.equal(savedFeedbackResponse.status, 200);
    assert.deepEqual(await savedFeedbackResponse.json(), feedback);
    const verifiedJob = await responseJson(`${baseUrl}/api/jobs/${created.id}`);
    assert.equal(verifiedJob.physicalStatus, "physically-verified");

    const revisedFeedbackResponse = await fetch(`${baseUrl}/api/jobs/${created.id}/feedback`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        outcome: "blocked",
        testerName: "王老师",
        stuffingLevel: "firm",
        durationMinutes: 35,
        patternModified: false,
        modifications: [],
        problematicRounds: [1],
        notes: "Revised after finding a blocking issue during finishing."
      })
    });
    const revisedFeedbackBody = await revisedFeedbackResponse.text();
    assert.equal(revisedFeedbackResponse.status, 200, revisedFeedbackBody);
    const revisedFeedback = JSON.parse(revisedFeedbackBody);
    assert.equal(revisedFeedback.revision, 2);
    assert.equal(revisedFeedback.physicalStatus, "trial-failed");
    assert.deepEqual(revisedFeedback.actual, { widthMm: null, heightMm: null });
    assert.deepEqual(revisedFeedback.errorPercent, {
      width: null,
      height: null,
      meanAbsolute: null
    });

    await close(server);
    server = createCrochetGenServer({ dataDir, generationEnv });
    baseUrl = await listen(server);
    const recoveredResponse = await fetch(`${baseUrl}/api/jobs/${created.id}`);
    assert.equal(recoveredResponse.status, 200);
    const recoveredJob = await recoveredResponse.json();
    assert.equal(recoveredJob.status, "succeeded");
    assert.equal(recoveredJob.physicalStatus, "trial-failed");
    const recoveredFeedback = await fetch(`${baseUrl}/api/jobs/${created.id}/feedback`);
    assert.equal(recoveredFeedback.status, 200);
    assert.equal((await recoveredFeedback.json()).revision, 2);
    const recoveredHistory = await fetch(`${baseUrl}/api/jobs`);
    assert.equal(recoveredHistory.status, 200);
    const recoveredHistoryBody = await recoveredHistory.json();
    assert.equal(recoveredHistoryBody.total, 1);
    assert.equal(recoveredHistoryBody.items[0].physicalStatus, "trial-failed");
  } finally {
    await close(server);
  }
});

test("user uploads a triangular OBJ through the existing generation workflow", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-obj-"));
  const generationEnv = {
    ...process.env,
    CROCHETGEN_REMESHER_BIN: process.execPath,
    CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeRemesherPath]),
    CROCHETGEN_VALIDATOR_BIN: process.execPath,
    CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
  };
  const server = createCrochetGenServer({ dataDir, generationEnv });
  const baseUrl = await listen(server);
  try {
    const form = new FormData();
    form.append("model", new Blob([VALID_TETRAHEDRON_OBJ]), "tetrahedron.obj");
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    form.append("yarnName", "Cotton 8/4");
    form.append("yarnWeight", "fine");
    form.append("fiber", "Cotton");
    form.append("hookSizeMm", "2.5");

    const createdResponse = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    const createdBody = await createdResponse.text();
    assert.equal(createdResponse.status, 202, createdBody);
    const created = JSON.parse(createdBody);
    let job = created;
    for (let attempt = 0; attempt < 40 && !["succeeded", "failed"].includes(job.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      job = await responseJson(`${baseUrl}/api/jobs/${created.id}`);
    }

    assert.equal(job.status, "succeeded", job.error);
    assert.equal(job.fileName, "tetrahedron.obj");
    assert.deepEqual(job.modelSummary, {
      format: "obj",
      fileSizeBytes: Buffer.byteLength(VALID_TETRAHEDRON_OBJ),
      triangleCount: 4,
      boundingBoxModelUnits: [1, 1, 1],
      sourceUnit: "mm",
      unitStatus: "user-confirmed"
    });
    assert.equal(
      job.provenance.inputSha256,
      createHash("sha256").update(VALID_TETRAHEDRON_OBJ).digest("hex")
    );
    const project = await responseJson(`${baseUrl}${job.exports.projectJson.url}`);
    assert.equal(project.input.fileName, "tetrahedron.obj");
    assert.equal(project.input.format, "obj");
    assert.equal(project.input.sha256, job.provenance.inputSha256);
    const previewSource = await fetch(`${baseUrl}${(await responseJson(`${baseUrl}${job.preview.url}`)).assets.original}`);
    assert.equal(previewSource.status, 200);
    assert.match(previewSource.headers.get("content-type"), /^model\/stl/);
  } finally {
    await close(server);
  }
});

test("OBJ upload rejects polygon faces before creating a generation job", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-obj-polygon-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const form = new FormData();
    form.append("model", new Blob([`v 0 0 0
v 1 0 0
v 1 1 0
v 0 1 0
f 1 2 3 4
`]), "quad.obj");
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");

    const response = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /OBJ.*exactly three vertices/i);
    assert.deepEqual(
      await responseJson(`${baseUrl}/api/jobs`),
      { items: [], total: 0, diagnostics: [] }
    );
  } finally {
    await close(server);
  }
});

test("user groups successful result versions into a persistent multi-part project", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-project-"));
  const generationEnv = {
    ...process.env,
    CROCHETGEN_REMESHER_BIN: process.execPath,
    CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeRemesherPath]),
    CROCHETGEN_VALIDATOR_BIN: process.execPath,
    CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
  };
  let server = createCrochetGenServer({ dataDir, generationEnv });
  let baseUrl = await listen(server);
  const createPart = async (fileName, targetLongestMm) => {
    const form = new FormData();
    form.append(
      "model",
      new Blob([await readFile(path.join(projectRoot, "benchmarks", "models", "sphere.stl"))]),
      fileName
    );
    form.append("targetLongestMm", String(targetLongestMm));
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    let job = await (await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form })).json();
    for (let attempt = 0; attempt < 40 && !["succeeded", "failed"].includes(job.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      job = await responseJson(`${baseUrl}/api/jobs/${job.id}`);
    }
    assert.equal(job.status, "succeeded", job.error);
    return job;
  };

  try {
    const body = await createPart("body.stl", 80);
    const arm = await createPart("arm.stl", 50);
    const createResponse = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "小兔子 v1",
        parts: [
          { jobId: body.id, name: "身体", quantity: 1 },
          { jobId: arm.id, name: "手臂", quantity: 2 }
        ]
      })
    });
    const createBody = await createResponse.text();
    assert.equal(createResponse.status, 201, createBody);
    let project = JSON.parse(createBody);
    assert.match(project.id, /^[0-9a-f-]{36}$/);
    assert.equal(project.schemaVersion, "1.0.0");
    assert.equal(project.revision, 1);
    assert.equal(project.name, "小兔子 v1");
    assert.equal(project.status, "parts-ready");
    assert.equal(project.assemblyStatus, "not-planned");
    assert.equal(project.totalPieces, 3);
    assert.deepEqual(project.parts.map((part) => ({
      name: part.name,
      quantity: part.quantity,
      jobId: part.jobId,
      resultVersion: part.resultVersion,
      fileName: part.fileName,
      targetLongestMm: part.parameters.targetLongestMm,
      roundCount: part.roundCount,
      physicalStatus: part.physicalStatus
    })), [
      {
        name: "身体",
        quantity: 1,
        jobId: body.id,
        resultVersion: body.id,
        fileName: "body.stl",
        targetLongestMm: 80,
        roundCount: 1,
        physicalStatus: "awaiting-trial"
      },
      {
        name: "手臂",
        quantity: 2,
        jobId: arm.id,
        resultVersion: arm.id,
        fileName: "arm.stl",
        targetLongestMm: 50,
        roundCount: 1,
        physicalStatus: "awaiting-trial"
      }
    ]);
    assert.deepEqual(project.parts[0].artifacts, {
      patternJson: `/api/jobs/${body.id}/files/crochetgen-pattern.json`,
      projectJson: `/api/jobs/${body.id}/export/project.json`,
      preview: `/api/jobs/${body.id}/preview`
    });

    const bodyPart = project.parts.find((part) => part.name === "身体");
    const armPart = project.parts.find((part) => part.name === "手臂");
    const assemblyResponse = await fetch(`${baseUrl}/api/projects/${project.id}/assembly`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        finishingNotes: "全部部件缝合后统一藏线，最后调整填充。",
        steps: [{
          partId: armPart.id,
          targetPartId: bodyPart.id,
          targetRound: 1,
          position: "身体左右两侧，对称放置",
          orientation: "outward",
          method: "sew",
          instructions: "用同色线逐针缝合，先定位两侧再均匀收紧。"
        }]
      })
    });
    const assemblyBody = await assemblyResponse.text();
    assert.equal(assemblyResponse.status, 200, assemblyBody);
    project = JSON.parse(assemblyBody);
    assert.equal(project.revision, 2);
    assert.equal(project.status, "assembly-ready");
    assert.equal(project.assemblyStatus, "planned");
    assert.equal(project.assemblyPlan.revision, 1);
    assert.equal(project.assemblyPlan.finishingNotes, "全部部件缝合后统一藏线，最后调整填充。");
    assert.deepEqual(project.assemblyPlan.steps.map((step) => ({
      order: step.order,
      partId: step.partId,
      targetPartId: step.targetPartId,
      targetRound: step.targetRound,
      position: step.position,
      orientation: step.orientation,
      method: step.method,
      instructions: step.instructions
    })), [{
      order: 1,
      partId: armPart.id,
      targetPartId: bodyPart.id,
      targetRound: 1,
      position: "身体左右两侧，对称放置",
      orientation: "outward",
      method: "sew",
      instructions: "用同色线逐针缝合，先定位两侧再均匀收紧。"
    }]);

    const list = await responseJson(`${baseUrl}/api/projects`);
    assert.equal(list.total, 1);
    assert.deepEqual(list.items[0], project);

    await close(server);
    server = createCrochetGenServer({ dataDir, generationEnv });
    baseUrl = await listen(server);
    assert.deepEqual(await responseJson(`${baseUrl}/api/projects/${project.id}`), project);
  } finally {
    await close(server);
  }
});

test("malformed STL is rejected before a job is created", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-invalid-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const form = new FormData();
    form.append("model", new Blob(["this is not an STL"]), "broken.stl");
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    const response = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /invalid .*STL|vertices|triangle/i);
    assert.equal((await (await fetch(`${baseUrl}/api/jobs`)).json()).total, 0);
  } finally {
    await close(server);
  }
});

test("unsupported topology exposes a safe diagnostic JSON", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-diagnostic-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const form = new FormData();
    form.append(
      "model",
      new Blob([await readFile(path.join(projectRoot, "benchmarks", "unsupported", "open-box.stl"))]),
      "open-box.stl"
    );
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "z");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    const response = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    const created = await response.json();
    assert.equal(response.status, 202);

    let job;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      job = await responseJson(`${baseUrl}/api/jobs/${created.id}`);
      if (job.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.status, "failed");
    assert.equal(job.preview, null);
    assert.equal(job.exports, null);
    assert.equal(job.validation, null);
    assert.deepEqual(job.files, []);
    assert.deepEqual(job.diagnostics, {
      json: {
        name: "crochetgen-diagnostic.json",
        url: `/api/jobs/${created.id}/diagnostic.json`
      }
    });

    const diagnosticResponse = await fetch(`${baseUrl}${job.diagnostics.json.url}`);
    const diagnosticText = await diagnosticResponse.text();
    assert.equal(diagnosticResponse.status, 200, diagnosticText);
    const diagnostic = JSON.parse(diagnosticText);
    assert.equal(diagnostic.schemaVersion, "1.0.0");
    assert.equal(diagnostic.jobId, created.id);
    assert.equal(diagnostic.status, "failed");
    assert.equal(diagnostic.error.code, "MODEL_OPEN_EDGES");
    assert.equal(diagnostic.error.stage, "model-preflight");
    assert.equal(diagnostic.error.message, job.error);
    assert.equal(typeof diagnostic.error.nextAction, "string");
    assert.equal(diagnostic.input.fileName, "open-box.stl");
    assert.deepEqual(diagnostic.input.modelSummary, job.modelSummary);
    assert.deepEqual(diagnostic.parameters, job.parameters);
    assert.deepEqual(diagnostic.provenance, job.provenance);
    assert.equal(diagnostic.generatedAt, job.updatedAt);
    assert.doesNotMatch(diagnosticText, /rawError|generation\.stderr|facet normal|vertex /i);
    assert.equal(
      (await fetch(`${baseUrl}/api/jobs/${created.id}/export/project.json`)).status,
      404
    );
  } finally {
    await close(server);
  }
});

test("job creation rejects an unsupported direction before generation", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-parameters-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const form = new FormData();
    form.append(
      "model",
      new Blob([await readFile(path.join(projectRoot, "benchmarks", "models", "sphere.stl"))]),
      "sphere.stl"
    );
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    form.append("mainAxis", "diagonal");
    form.append("startSide", "positive");
    form.append("sourceUnit", "mm");
    const response = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /mainAxis must be one of: x, y, z/);
    assert.equal((await (await fetch(`${baseUrl}/api/jobs`)).json()).total, 0);
  } finally {
    await close(server);
  }
});

async function responseJson(url) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  return response.json();
}

test("static assets never leak keys, environment variables or internal paths", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const assets = await Promise.all(
      ["/", "/app.js", "/creative-workspace.js", "/preview.js", "/pdf-export.js", "/parameters.js", "/app.css"]
        .map(async (pathname) => ({ pathname, text: await (await fetch(`${baseUrl}${pathname}`)).text() }))
    );

    for (const { pathname, text } of assets) {
      assert.doesNotMatch(text, /sk-[A-Za-z0-9]{16,}/, `${pathname} 不能包含 API 密钥`);
      assert.doesNotMatch(text, /process\.env|CROCHETGEN_[A-Z_]+/, `${pathname} 不能暴露环境变量`);
      assert.doesNotMatch(text, /node_modules|file:\/\/\//, `${pathname} 不能包含模块或文件路径`);
      assert.doesNotMatch(text, /\/home\/[a-z]+\/|\/Users\/[A-Za-z]+\//, `${pathname} 不能包含内部绝对路径`);
    }

    const headers = (await fetch(`${baseUrl}/`)).headers;
    assert.match(headers.get("content-security-policy"), /script-src 'self'/);
    assert.match(headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(headers.get("x-frame-options"), "DENY");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
  } finally {
    await close(server);
  }
});

test("creative API errors stay safe and never expose stacks or internal paths", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const samples = await Promise.all([
      fetch(`${baseUrl}/api/creative-projects/00000000-0000-4000-8000-000000000000`),
      fetch(`${baseUrl}/api/creative-projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({})
      }),
      fetch(`${baseUrl}/api/creative-projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{ not json"
      })
    ]);

    for (const response of samples) {
      assert.ok(response.status >= 400, "这些请求都应该失败");
      const text = await response.text();
      assert.match(response.headers.get("content-type"), /^application\/json/);
      assert.doesNotMatch(text, /at [A-Za-z]+ \(/, "错误响应不能包含堆栈帧");
      assert.doesNotMatch(text, /node_modules|file:\/\/\//, "错误响应不能包含模块路径");
      assert.doesNotMatch(text, /[A-Za-z]:\\|\/home\/[a-z]+\/|\/Users\/[A-Za-z]+\//, "错误响应不能包含绝对路径");
      assert.doesNotMatch(text, /CROCHETGEN_[A-Z_]+/, "错误响应不能包含环境变量名");
      const body = JSON.parse(text);
      assert.ok(typeof body.code === "string" && body.code.length > 0);
      assert.ok(typeof body.message === "string" && body.message.length > 0);
    }
  } finally {
    await close(server);
  }
});
