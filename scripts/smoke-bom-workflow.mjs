#!/usr/bin/env node

// Phase D 端到端烟测（D-12）：图解 → 装配 → BOM → 完整项目包。
//
// 这条链上其余各段各自有测试，但**成功路径**此前只在服务层用假件跑过：
// D-09 与 D-11 的接口测试只走到各条拒绝路径为止。这个脚本补的就是那一段——
// 从一份创意开始，一路走到能下载的 ZIP，中途不使用任何假件。
//
// 两条只有端到端才验得了的事：
// 1. 占位系数表下 BOM 照样产出，但**一个克数、一个团数都没有**，且指名缺哪一项。
//    这是 Phase D 那条阻断约束的最终检验点。
// 2. 页面、JSON、ZIP 三处的 BOM 完全一致——因为它们读的是同一份落盘修订。
//
// 和另外三个烟测一样会重启一次服务，证明磁盘上的状态可以逐字节恢复。
// 全程只用本机生成，不调用任何真实付费服务。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { buildGlb, sphereMesh } from "./glb-fixtures.mjs";

let server;
let dataDir;

async function listen(instance) {
  await new Promise((resolve, reject) => {
    instance.once("error", reject);
    instance.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${instance.address().port}`;
}

async function close(instance) {
  if (instance) await new Promise((resolve) => instance.close(resolve));
}

async function call(baseUrl, pathname, { method = "GET", body, form } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    cache: "no-store",
    ...(form
      ? { body: form }
      : body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  });
  const text = await response.text();
  assert.match(
    response.headers.get("content-type") ?? "",
    /^application\/json/,
    `${method} ${pathname} 应返回 JSON，实际收到：${text.slice(0, 200)}`
  );
  return { status: response.status, body: JSON.parse(text), text };
}

async function download(baseUrl, pathname) {
  const response = await fetch(`${baseUrl}${pathname}`, { cache: "no-store" });
  return { status: response.status, headers: response.headers, bytes: new Uint8Array(await response.arrayBuffer()) };
}

/** 只够本脚本用的 store 模式 ZIP 读取器：按中央目录逐条取出内容。 */
function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50, "结尾必须是中央目录结束记录");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const files = new Map();
  for (let index = 0; index < count; index += 1) {
    assert.equal(view.getUint32(offset, true), 0x02014b50);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    files.set(name, decoder.decode(bytes.subarray(start, start + size)));
    offset += 46 + nameLength;
  }
  return files;
}

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

// 目标尺寸、主轴和起始端都取既有引擎已知能生成的那一组。
const planPart = (id, name) => ({
  id,
  name,
  quantity: 1,
  targetDimensionsMm: { x: 50, y: 50, z: 50 },
  mainAxis: "z",
  startSide: "positive",
  paletteId: "orange",
  construction: "crochet"
});

const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "22cm 高、大头短肢的橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  parts: [planPart("body", "身体"), planPart("head", "头部")],
  accessories: [{ id: "safety-eyes", name: "安全眼", quantity: 2, specification: "12mm 黑色" }],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

const SPHERE = { radius: [0.03, 0.03, 0.03] };

const TRIAL_PROFILE = {
  name: "橙色牛奶棉",
  testerName: "Kevin",
  yarnBrand: "某品牌",
  yarnName: "牛奶棉",
  yarnWeight: "worsted",
  fiber: "棉",
  yarnSpecification: "100g/200m",
  yarnLot: "L2026-09",
  hookBrand: "某钩",
  hookSizeMm: 3,
  stitchesPer10cm: 20,
  roundsPer10cm: 22,
  stuffingLevel: "standard",
  materialSpec: {
    colorCode: "橙 402",
    skeinGrams: 100,
    skeinMetres: 200,
    suggestedWasteRate: null,
    vendorSku: null
  }
};

async function settlePatterns(baseUrl, projectPath) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const synced = await call(baseUrl, `${projectPath}/part-tasks/patterns/sync`, { method: "POST" });
    if (synced.body.pending === 0) return synced.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("pattern batch did not settle in time");
}

try {
  dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-bom-smoke-"));
  server = createCrochetGenServer({ dataDir });
  let baseUrl = await listen(server);

  // ---- 前置：设计 → 概念图 → 部件计划（带装配父子关系）→ 模型 → 图解 ----
  const created = await call(baseUrl, "/api/creative-projects", {
    method: "POST",
    body: { name: "小狐狸" }
  });
  const projectId = created.body.id;
  const projectPath = `/api/creative-projects/${projectId}`;

  const draft = await call(baseUrl, `${projectPath}/design-spec`, {
    method: "PUT",
    body: { baseRevision: null, designSpec: COMPLETE_SPEC }
  });
  const design = await call(
    baseUrl,
    `${projectPath}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(design.status, 200, design.text);

  const conceptForm = new FormData();
  conceptForm.append("image", new Blob([PNG]), "concept.png");
  conceptForm.append("role", "primary");
  const concept = await call(baseUrl, `${projectPath}/concept-assets`, {
    method: "POST",
    form: conceptForm
  });
  await call(baseUrl, `${projectPath}/concept-assets/${concept.body.id}/selection`, {
    method: "POST",
    body: { status: "selected" }
  });

  const derivedPlan = await call(baseUrl, `${projectPath}/part-plan`, { method: "POST" });
  // 推导出来的计划一律不带父子关系（Phase B：那是用户的设计决定，不猜）。
  for (const part of derivedPlan.body.parts) {
    assert.equal(part.parentPartId, null, "部件计划不该替用户猜装配关系");
  }
  const editedPlan = await call(baseUrl, `${projectPath}/part-plan`, {
    method: "PUT",
    body: {
      baseRevision: derivedPlan.body.revision,
      partPlan: {
        ...derivedPlan.body,
        parts: derivedPlan.body.parts.map((part) => (
          part.id === "head" ? { ...part, parentPartId: "body" } : part
        ))
      }
    }
  });
  assert.equal(editedPlan.status, 201, editedPlan.text);
  const confirmedPlan = await call(
    baseUrl,
    `${projectPath}/part-plan/revisions/${editedPlan.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmedPlan.status, 200, confirmedPlan.text);
  const planRevision = confirmedPlan.body.revision;

  const modelForm = new FormData();
  modelForm.append("model", new Blob([buildGlb({
    objects: [
      { name: "Body", ...sphereMesh(SPHERE), materialIndex: 0 },
      { name: "Head", ...sphereMesh(SPHERE), materialIndex: 0, translation: [0, 0, 0.1] }
    ],
    materials: [{ name: "Orange", baseColorFactor: [0.788, 0.408, 0.196, 1] }]
  })]), "fox.glb");
  modelForm.append("sourceUnit", "meter");
  const uploaded = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: modelForm
  });
  assert.equal(uploaded.status, 201, uploaded.text);
  const assetId = uploaded.body.id;
  await call(baseUrl, `${projectPath}/model-assets/${assetId}/confirm`, { method: "POST" });

  const batch = await call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} });
  for (const task of batch.body.items) {
    for (const status of ["awaiting-confirmation", "queued"]) {
      await call(baseUrl, `${projectPath}/part-tasks/${task.id}/status`, {
        method: "POST",
        body: { status }
      });
    }
  }
  const submitted = await call(baseUrl, `${projectPath}/part-tasks/patterns`, {
    method: "POST",
    body: { modelAssetId: assetId, stitchesPer10cm: 20, roundsPer10cm: 22 }
  });
  assert.equal(submitted.status, 202, submitted.text);
  const settled = await settlePatterns(baseUrl, projectPath);
  assert.equal(settled.failed, 0, JSON.stringify(settled.items));
  assert.equal(settled.succeeded, 2);

  // ---- 1. 没有调色板时 BOM 拒绝计算，理由指名调色板 ----
  const withoutPalette = await call(baseUrl, `${projectPath}/bom`, { method: "POST" });
  assert.equal(withoutPalette.status, 409, withoutPalette.text);
  assert.equal(withoutPalette.body.code, "PALETTE_NOT_FOUND");

  // ---- 2. 材料档案 + 调色板映射（映射必须由人按下）----
  const profile = await call(baseUrl, "/api/trial-profiles", {
    method: "POST",
    body: TRIAL_PROFILE
  });
  assert.equal(profile.status, 201, profile.text);

  const palette = await call(baseUrl, `${projectPath}/palette`, { method: "POST" });
  assert.equal(palette.status, 201, palette.text);
  assert.deepEqual(palette.body.unmapped, ["orange"], "推导出来的调色板一开始全是未映射");

  const mapped = await call(baseUrl, `${projectPath}/palette/mappings`, {
    method: "POST",
    body: { designPaletteId: "orange", materialProfileId: profile.body.id }
  });
  assert.equal(mapped.status, 200, mapped.text);
  assert.deepEqual(mapped.body.unmapped, []);
  const paletteRevision = mapped.body.revision;

  // ---- 3. 装配说明：骨架只带出已填的父子关系，圈号由人填 ----
  const suggestion = await call(baseUrl, `${projectPath}/assembly/suggestion`);
  assert.equal(suggestion.status, 200, suggestion.text);
  assert.equal(suggestion.body.basePartId, "body");
  assert.deepEqual(suggestion.body.unplanned, []);
  assert.equal(suggestion.body.steps.length, 1);
  assert.equal(suggestion.body.steps[0].targetRound, null, "圈号系统没有依据可以代填");

  const bodyRounds = suggestion.body.lockedInputs.patterns
    .find((entry) => entry.partId === "body").roundCount;
  assert.ok(bodyRounds > 1, "身体的图解必须有实际圈数");

  // 圈号超出目标部件圈数时必须被拦下——这是照着做的人会翻遍图解也找不到的位置。
  const outOfRange = await call(baseUrl, `${projectPath}/assembly`, {
    method: "POST",
    body: {
      steps: [{
        partId: "head",
        targetPartId: "body",
        targetRound: bodyRounds + 1,
        position: "身体顶端居中",
        orientation: "upward",
        method: "sew",
        instructions: "沿一圈藏针缝合。"
      }]
    }
  });
  assert.equal(outOfRange.status, 422, outOfRange.text);
  assert.equal(outOfRange.body.code, "ASSEMBLY_INVALID");

  const assembly = await call(baseUrl, `${projectPath}/assembly`, {
    method: "POST",
    body: {
      steps: [{
        partId: "head",
        targetPartId: "body",
        targetRound: bodyRounds,
        position: "身体顶端居中",
        orientation: "upward",
        method: "sew",
        instructions: "把头对准身体顶端，用主体色线沿一圈藏针缝合。"
      }],
      finishingNotes: "缝合后整形，藏好所有线头。"
    }
  });
  assert.equal(assembly.status, 201, assembly.text);
  assert.equal(assembly.body.assembly.revision, 1);
  assert.equal(assembly.body.invalidation.stale, false);

  // ---- 4. BOM：占位系数表下产出，但一个数都不给 ----
  const bom = await call(baseUrl, `${projectPath}/bom`, { method: "POST" });
  assert.equal(bom.status, 201, bom.text);
  assert.equal(bom.body.bom.revision, 1);
  assert.equal(bom.body.bom.confidence, "D", "系数没有来源时整体必须是 D");
  assert.equal(bom.body.bom.status, "spec-incomplete");

  const yarnItems = bom.body.bom.items.filter((item) => item.kind === "yarn");
  assert.ok(yarnItems.length > 0, "结构算得出来：有几项线材一目了然");
  for (const item of yarnItems) {
    assert.equal(item.estimatedGrams, null, "没有系数就不能给克数");
    assert.equal(item.purchaseUnits, null, "没有系数就不能给购买团数");
    assert.equal(item.totalMetres, null);
    assert.ok(item.missing.length > 0, "给不出数值就必须说明缺什么");
  }
  const notionItems = bom.body.bom.items.filter((item) => item.kind === "notion");
  assert.equal(notionItems.length, 1, "辅料不经过系数，占位表下照样数得出来");
  assert.equal(notionItems[0].quantity, 2);

  const missingText = bom.body.missingSummary.map((entry) => entry.reason).join("\n");
  assert.match(missingText, /sc|短针/, "缺失清单要点名具体系数，而不是笼统一句「规格不完整」");
  assert.ok(bom.body.notes.length > 0, "辅料长度那条契约缺口要作为说明说出来");

  assert.equal(bom.body.bom.lockedInputs.partPlanRevision, planRevision);
  assert.equal(bom.body.bom.lockedInputs.paletteRevision, paletteRevision);
  assert.equal(bom.body.bom.lockedInputs.patterns.length, 2);

  // ---- 5. 项目包：JSON 与 ZIP 三处一致 ----
  const pkg = await call(baseUrl, `${projectPath}/package.json`);
  assert.equal(pkg.status, 200, pkg.text);
  assert.equal(pkg.body.patterns.length, 2);
  assert.equal(pkg.body.assembly.revision, 1);
  assert.equal(pkg.body.bom.revision, 1);
  // D 级 BOM 是致命缺口：包能导，但必须一眼看得见它没给数值。
  assert.equal(pkg.body.completeness.complete, false);
  const blocking = pkg.body.completeness.missing.filter((gap) => gap.level === "blocking");
  assert.deepEqual(blocking.map((gap) => gap.area), ["bom"]);
  assert.match(blocking[0].reason, /D|规格不完整/);

  const zip = await download(baseUrl, `${projectPath}/package.zip`);
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get("content-type"), "application/zip");
  assert.deepEqual([...zip.bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const files = readZip(zip.bytes);
  assert.deepEqual([...files.keys()], [
    "project-package.json",
    "README.txt",
    "patterns/body.json",
    "patterns/head.json",
    "assembly.json",
    "bom.json"
  ]);

  const inZip = JSON.parse(files.get("project-package.json"));
  assert.deepEqual(
    { ...inZip, generatedAt: null },
    { ...pkg.body, generatedAt: null },
    "ZIP 里那份和 /package.json 必须除生成时间外完全一致"
  );
  assert.deepEqual(JSON.parse(files.get("bom.json")).items, pkg.body.bom.items);
  assert.match(files.get("README.txt"), /并不完整/, "缺口要写在解压后第一眼看到的地方");

  // ---- 6. 失效传播：改一次调色板映射，BOM 过期而装配不受影响 ----
  const remapped = await call(baseUrl, `${projectPath}/palette/mappings`, {
    method: "POST",
    body: { designPaletteId: "orange", materialProfileId: null }
  });
  assert.equal(remapped.status, 200, remapped.text);

  const staleBom = await call(baseUrl, `${projectPath}/bom`);
  assert.equal(staleBom.body.invalidation.stale, true, "调色板改了，BOM 必须过期");
  assert.ok(staleBom.body.invalidation.reasons.includes("PALETTE_CHANGED"));

  const freshAssembly = await call(baseUrl, `${projectPath}/assembly`);
  assert.equal(
    freshAssembly.body.invalidation.stale,
    false,
    "换一团同规格的线，头还是缝在同一圈上——装配不该跟着过期"
  );

  const overview = await call(baseUrl, `${projectPath}/overview`);
  assert.equal(overview.body.downstreamState.bom, "stale");
  assert.equal(overview.body.downstreamState.assembly, "ready");
  assert.equal(overview.body.chain.bom.confidence, "D");
  assert.equal(overview.body.chain.assembly.steps, 1);

  // 把映射改回去，BOM 重新对得上——失效是推导出来的，不是标记出来的。
  await call(baseUrl, `${projectPath}/palette/mappings`, {
    method: "POST",
    body: { designPaletteId: "orange", materialProfileId: profile.body.id }
  });
  const recovered = await call(baseUrl, `${projectPath}/bom`);
  assert.equal(
    recovered.body.invalidation.stale,
    true,
    "改回同一个档案会写成新的调色板修订，锁定的那一版仍然不是当前版"
  );

  // ---- 7. 重启后逐字节恢复 ----
  await close(server);
  server = createCrochetGenServer({ dataDir });
  baseUrl = await listen(server);

  const bomAfterRestart = await call(baseUrl, `${projectPath}/bom/revisions/1`);
  assert.deepEqual(bomAfterRestart.body.bom, bom.body.bom, "BOM 修订必须原样恢复");
  const assemblyAfterRestart = await call(baseUrl, `${projectPath}/assembly/revisions/1`);
  assert.deepEqual(assemblyAfterRestart.body.assembly, assembly.body.assembly);

  const zipAfterRestart = await download(baseUrl, `${projectPath}/package.zip`);
  const filesAfterRestart = readZip(zipAfterRestart.bytes);
  assert.deepEqual([...filesAfterRestart.keys()], [...files.keys()]);
  assert.deepEqual(
    JSON.parse(filesAfterRestart.get("bom.json")).items,
    JSON.parse(files.get("bom.json")).items,
    "重启后项目包里的 BOM 逐字段恢复"
  );

  console.log(JSON.stringify({
    status: "pass",
    projectId,
    partPlanRevision: planRevision,
    paletteRevision,
    patternsSucceeded: settled.succeeded,
    assemblyRevision: assembly.body.assembly.revision,
    assemblySteps: assembly.body.assembly.steps.length,
    bomRevision: bom.body.bom.revision,
    bomConfidence: bom.body.bom.confidence,
    bomItems: bom.body.bom.items.length,
    bomMissingReasons: bom.body.missingSummary.length,
    packageEntries: files.size,
    packageComplete: pkg.body.completeness.complete,
    staleAfterRemap: staleBom.body.invalidation.stale,
    restoredAfterRestart: true
  }));
} catch (error) {
  console.error(JSON.stringify({ status: "fail", message: error?.message ?? String(error) }));
  process.exitCode = 1;
  throw error;
} finally {
  await close(server);
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}
