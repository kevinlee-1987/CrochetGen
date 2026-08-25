#!/usr/bin/env node

// Phase E 端到端烟测（E-12）：BOM → 称重 → 复核 → 校准建议。
//
// 这条链上其余各段各有测试，但**成功路径**此前只在服务层用假件跑过。
// 这个脚本从一份创意开始，一路走到一份校准建议，中途不使用任何假件。
//
// 它要验的几件只有端到端才验得了的事：
// 1. 起止重量与消耗量对不上时**在写盘之前**被拦下，并说清差了多少克。
// 2. 不完整的记录（没钩完）照样保存，但不能被采信，也不进汇总。
// 3. 达到样本量后产出建议，而**仓库里那份系数表一个字节都没变**——
//    这是 ADR-005 的头号风险，也是唯一能在真实文件上验的地方。
// 4. 建议里永远不出现 mr/sc/inc/dec：一个方程解不出四个未知数。
// 5. 过期的称重记录**照样进汇总**，且原文一个字节不变。
//
// 和另外几个烟测一样会重启一次服务，证明磁盘上的状态可以逐字节恢复。
// 全程只用本机生成，不调用任何真实付费服务。

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { PLACEHOLDER_TABLE_PATH } from "../src/bom-coefficients.mjs";
import { buildProjectPackagePdfDocumentModel } from "../web/pdf-export.js";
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
  if (process.env.SMOKE_TRACE) console.error("->", method, pathname);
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

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

const COMPLETE_SPEC = {
  name: "校准用小球",
  promptSummary: "一个用来跑校准闭环的橙色小球。",
  targetDimensionsMm: { height: 60, width: 60, depth: 60 },
  style: ["简单"],
  pose: "站姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  parts: [{
    id: "body",
    name: "身体",
    quantity: 1,
    targetDimensionsMm: { x: 50, y: 50, z: 50 },
    mainAxis: "z",
    startSide: "positive",
    paletteId: "orange",
    construction: "crochet"
  }],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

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

const weighingInput = (overrides = {}) => ({
  testerName: "王老师",
  weighedAt: "2026-08-25T10:00:00.000Z",
  scale: { precisionGrams: 0.1, model: "某电子秤" },
  colors: [{
    paletteId: "orange",
    materialProfileId: null,
    startGrams: 100,
    remainingGrams: 42.6,
    consumedGrams: 57.4,
    consumedMetres: null,
    includesSeaming: true,
    reworkGrams: 0
  }],
  stuffing: { consumedGrams: 31.2, stuffingLevel: "standard" },
  outcome: "completed",
  notes: "",
  ...overrides
});

async function settlePatterns(baseUrl, projectPath) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const synced = await call(baseUrl, `${projectPath}/part-tasks/patterns/sync`, { method: "POST" });
    if (synced.body.pending === 0) return synced.body;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("pattern batch did not settle in time");
}

/** 只够本脚本用的 store 模式 ZIP 读取器。 */
function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50, "结尾必须是中央目录结束记录");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const files = new Map();
  for (let index = 0; index < count; index += 1) {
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

const fileSha = async (filePath) => createHash("sha256")
  .update(await readFile(filePath))
  .digest("hex");

try {
  // 仓库里那份系数表在整个流程前后必须一个字节都没变（ADR-005 的头号风险）。
  const tableShaBefore = await fileSha(PLACEHOLDER_TABLE_PATH);

  dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-calibration-smoke-"));
  server = createCrochetGenServer({ dataDir });
  let baseUrl = await listen(server);

  // ---- 前置：设计 → 概念图 → 部件计划 → 模型 → 图解 → 调色板 → BOM ----
  const created = await call(baseUrl, "/api/creative-projects", {
    method: "POST",
    body: { name: "校准闭环" }
  });
  const projectId = created.body.id;
  const projectPath = `/api/creative-projects/${projectId}`;

  const draft = await call(baseUrl, `${projectPath}/design-spec`, {
    method: "PUT",
    body: { baseRevision: null, designSpec: COMPLETE_SPEC }
  });
  await call(baseUrl, `${projectPath}/design-revisions/${draft.body.revision}/confirm`, {
    method: "POST"
  });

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

  const plan = await call(baseUrl, `${projectPath}/part-plan`, { method: "POST" });
  const confirmedPlan = await call(
    baseUrl,
    `${projectPath}/part-plan/revisions/${plan.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmedPlan.status, 200, confirmedPlan.text);

  const modelForm = new FormData();
  modelForm.append("model", new Blob([buildGlb({
    objects: [{ name: "Body", ...sphereMesh({ radius: [0.03, 0.03, 0.03] }), materialIndex: 0 }],
    materials: [{ name: "Orange", baseColorFactor: [0.788, 0.408, 0.196, 1] }]
  })]), "ball.glb");
  modelForm.append("sourceUnit", "meter");
  const uploaded = await call(baseUrl, `${projectPath}/model-assets`, {
    method: "POST",
    form: modelForm
  });
  assert.equal(uploaded.status, 201, uploaded.text);
  await call(baseUrl, `${projectPath}/model-assets/${uploaded.body.id}/confirm`, { method: "POST" });

  const batch = await call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} });
  for (const task of batch.body.items) {
    for (const status of ["awaiting-confirmation", "queued"]) {
      await call(baseUrl, `${projectPath}/part-tasks/${task.id}/status`, {
        method: "POST",
        body: { status }
      });
    }
  }
  await call(baseUrl, `${projectPath}/part-tasks/patterns`, {
    method: "POST",
    body: { modelAssetId: uploaded.body.id, stitchesPer10cm: 20, roundsPer10cm: 22 }
  });
  const settled = await settlePatterns(baseUrl, projectPath);
  assert.equal(settled.succeeded, 1, JSON.stringify(settled.items));

  const profile = await call(baseUrl, "/api/trial-profiles", {
    method: "POST",
    body: TRIAL_PROFILE
  });
  assert.equal(profile.status, 201, profile.text);
  const profileId = profile.body.id;

  await call(baseUrl, `${projectPath}/palette`, { method: "POST" });
  const mapped = await call(baseUrl, `${projectPath}/palette/mappings`, {
    method: "POST",
    body: { designPaletteId: "orange", materialProfileId: profileId }
  });
  assert.deepEqual(mapped.body.unmapped, []);

  const bom = await call(baseUrl, `${projectPath}/bom`, { method: "POST" });
  assert.equal(bom.status, 201, bom.text);
  assert.equal(bom.body.bom.confidence, "D", "占位系数表下必须是 D");
  const bomRevision = bom.body.bom.revision;

  // ---- 1. 没有称重时，置信判定如实说判不了 A ----
  const beforeWeighing = await call(baseUrl, `${projectPath}/bom`);
  assert.equal(beforeWeighing.body.verified.level, "D");
  assert.match(beforeWeighing.body.verified.reasons[0], /B 级估算/);

  // ---- 2. 表骨架：口径与重量一律留空 ----
  const context = await call(baseUrl, `${projectPath}/trial-weighings/context`);
  assert.equal(context.status, 200, context.text);
  assert.equal(context.body.lockedInputs.bomRevision, bomRevision);
  assert.equal(context.body.colors.length, 1);
  for (const field of ["startGrams", "consumedGrams", "includesSeaming", "reworkGrams"]) {
    assert.equal(context.body.colors[0][field], null, `${field} 不该被代填`);
  }

  const color = (overrides = {}) => ({
    ...weighingInput().colors[0],
    materialProfileId: profileId,
    ...overrides
  });

  // ---- 3. 起止与消耗对不上时在写盘之前被拦下，并说清差了多少克 ----
  const mismatched = await call(baseUrl, `${projectPath}/trial-weighings`, {
    method: "POST",
    body: weighingInput({ colors: [color({ remainingGrams: 24.6 })] })
  });
  assert.equal(mismatched.status, 422, mismatched.text);
  assert.equal(mismatched.body.code, "TRIAL_WEIGHING_INVALID");
  assert.match(JSON.stringify(mismatched.body.fieldErrors), /consumedGrams/);
  assert.match(JSON.stringify(mismatched.body.fieldErrors), /18/, "要说清楚差了多少克");
  const emptyList = await call(baseUrl, `${projectPath}/trial-weighings`);
  assert.equal(emptyList.body.total, 0, "拒收时不落半份");

  // ---- 4. 缺口径声明的记录同样拒收 ----
  const { includesSeaming, ...withoutScope } = color();
  const noScope = await call(baseUrl, `${projectPath}/trial-weighings`, {
    method: "POST",
    body: weighingInput({ colors: [withoutScope] })
  });
  assert.equal(noScope.status, 422, noScope.text);

  // ---- 5. 没钩完的记录照样保存，但不能被采信 ----
  const blocked = await call(baseUrl, `${projectPath}/trial-weighings`, {
    method: "POST",
    body: weighingInput({
      colors: [color()],
      stuffing: null,
      outcome: "blocked",
      notes: "钩到第 12 圈收口不上，停下了。"
    })
  });
  assert.equal(blocked.status, 201, blocked.text);
  assert.equal(blocked.body.weighing.status, "pending-review");
  assert.equal(blocked.body.completeness.complete, false);

  const cannotAccept = await call(
    baseUrl,
    `${projectPath}/trial-weighings/${blocked.body.weighing.revision}/review`,
    { method: "POST", body: { status: "accepted" } }
  );
  assert.equal(cannotAccept.status, 409, cannotAccept.text);
  assert.equal(cannotAccept.body.code, "INCOMPLETE_CANNOT_BE_ACCEPTED");

  const rejected = await call(
    baseUrl,
    `${projectPath}/trial-weighings/${blocked.body.weighing.revision}/review`,
    { method: "POST", body: { status: "rejected", notes: "没钩完，不作为样本。" } }
  );
  assert.equal(rejected.status, 201, rejected.text);
  // 否决之后原始那一版仍然在，且仍然是待复核。
  const original = await call(
    baseUrl,
    `${projectPath}/trial-weighings/${blocked.body.weighing.revision}`
  );
  assert.equal(original.body.weighing.status, "pending-review");
  // 复核时写的备注不回流到原始那一版：复核改的是结论，不是数据。
  assert.equal(original.body.weighing.notes, "钩到第 12 圈收口不上，停下了。");
  assert.equal(rejected.body.weighing.notes, "没钩完，不作为样本。");

  // ---- 6. 第一条完整记录：保存成功不等于采信 ----
  const first = await call(baseUrl, `${projectPath}/trial-weighings`, {
    method: "POST",
    body: weighingInput({ colors: [color()] })
  });
  assert.equal(first.status, 201, first.text);
  // 当前 BOM 是 D 级、克数为空，所以误差列必须留空而不是倒推。
  const firstRow = first.body.comparison.colors[0];
  assert.equal(firstRow.actualGrams, 57.4, "实际值是量出来的，照给");
  assert.equal(firstRow.estimatedGrams, null);
  assert.equal(firstRow.errorPercent, null, "绝不拿实际值倒推一个估算");

  let listed = await call(baseUrl, `${projectPath}/trial-weighings`);
  assert.equal(listed.body.acceptedCount, 0, "保存成功不等于采信");

  await call(baseUrl, `${projectPath}/trial-weighings/${first.body.weighing.revision}/review`, {
    method: "POST",
    body: { status: "accepted" }
  });
  listed = await call(baseUrl, `${projectPath}/trial-weighings`);
  assert.equal(listed.body.acceptedCount, 1);
  assert.equal(listed.body.errors.sampleCount, 0, "估算是空的，没有可比样本——如实说 0");

  // ---- 7. 一个样本不产出建议，只报还差几个 ----
  const oneSample = await call(baseUrl, `${projectPath}/calibration-suggestion`);
  assert.equal(oneSample.status, 200, oneSample.text);
  assert.equal(oneSample.body.groups[0].blendedGramsPerStitch, null);
  assert.ok(oneSample.body.groups[0].missing.some((reason) => /还差 1 个/.test(reason)));

  // ---- 8. 口径不同的样本不与前一条合并 ----
  const otherScope = await call(baseUrl, `${projectPath}/trial-weighings`, {
    method: "POST",
    body: weighingInput({ colors: [color({ includesSeaming: false })], testerName: "李老师" })
  });
  await call(baseUrl, `${projectPath}/trial-weighings/${otherScope.body.weighing.revision}/review`, {
    method: "POST",
    body: { status: "accepted" }
  });
  const twoScopes = await call(baseUrl, `${projectPath}/calibration-suggestion`);
  assert.equal(twoScopes.body.groups.length, 2, "含缝合线与不含的分成两组");
  for (const group of twoScopes.body.groups) {
    assert.equal(group.blendedGramsPerStitch, null, "各组都还只有一个样本");
  }

  // ---- 9. 同口径凑够两个样本后产出建议 ----
  const second = await call(baseUrl, `${projectPath}/trial-weighings`, {
    method: "POST",
    body: weighingInput({ colors: [color({ consumedGrams: 55, remainingGrams: 45 })], testerName: "张老师" })
  });
  await call(baseUrl, `${projectPath}/trial-weighings/${second.body.weighing.revision}/review`, {
    method: "POST",
    body: { status: "accepted" }
  });

  const suggestion = await call(baseUrl, `${projectPath}/calibration-suggestion`);
  const withSeaming = suggestion.body.groups.find((group) => group.includesSeaming === true);
  assert.equal(withSeaming.sampleCount, 2);
  assert.ok(withSeaming.blendedGramsPerStitch.value > 0, "一针平均多少克算得出来");
  assert.equal(withSeaming.blendedGramsPerStitch.unit, "gram-per-stitch");
  // 估算是空的，所以修正系数给不出，并要说明原因。
  assert.equal(withSeaming.correctionFactor, null);
  assert.ok(withSeaming.missing.some((reason) => /D 级/.test(reason)));

  // ---- 10. 建议里永远不出现四个针法系数 ----
  assert.deepEqual(suggestion.body.cannotSeparate.keys, ["mr", "sc", "inc", "dec"]);
  assert.match(suggestion.body.cannotSeparate.reason, /一个方程解不出四个未知数/);
  assert.equal(suggestion.body.adoptedAt, null, "采纳是人的动作");
  for (const key of ["mr", "sc", "inc", "dec"]) {
    assert.equal(withSeaming[key], undefined, `${key} 不该出现在建议里`);
  }

  // ---- 11. 仓库里那份系数表一个字节都没变 ----
  assert.equal(
    await fileSha(PLACEHOLDER_TABLE_PATH),
    tableShaBefore,
    "产出建议绝不能改动全局系数表——采纳只能是人工动作"
  );

  // ---- 12. 项目包 / ZIP / PDF 三处的试钩数字是同一组 ----
  const packageJson = await call(baseUrl, `${projectPath}/package.json`);
  assert.equal(packageJson.status, 200, packageJson.text);
  assert.ok(packageJson.body.trial, "项目包里必须带上试钩摘要（V2-FR-11）");
  // 只收对照这一版 BOM 的：别的版本的误差属于另一次估算。
  for (const entry of packageJson.body.trial.weighings) {
    assert.ok(entry.total, `第 ${entry.revision} 版称重缺三列`);
  }
  assert.equal(packageJson.body.trial.bomRevision, bomRevision);
  // 当场再读一次清单：脚本前面那个 listed 是更早的快照，之后又采信了几条。
  const listedNow = await call(baseUrl, `${projectPath}/trial-weighings`);
  assert.equal(
    packageJson.body.trial.acceptedCount,
    listedNow.body.acceptedCount,
    "包里的已采信条数要和清单对得上"
  );
  assert.deepEqual(
    packageJson.body.trial.suggestion.cannotSeparate.keys,
    ["mr", "sc", "inc", "dec"],
    "「推不出四个针法系数」必须跟着包走"
  );

  const zipResponse = await fetch(`${baseUrl}${projectPath}/package.zip`, { cache: "no-store" });
  const zipFiles = readZip(new Uint8Array(await zipResponse.arrayBuffer()));
  assert.ok(zipFiles.has("trial-feedback.json"), "ZIP 里要有 trial-feedback.json");
  const inZip = JSON.parse(zipFiles.get("trial-feedback.json"));
  assert.deepEqual(inZip, packageJson.body.trial, "ZIP 里那份和 package.json 必须一模一样");

  // PDF 的文档模型也从同一份包出发——三处读的是同一组数。
  const pdfModel = buildProjectPackagePdfDocumentModel(packageJson.body);
  assert.ok(pdfModel.trial, "PDF 上必须有试钩那一页");
  assert.equal(pdfModel.trial.acceptedCount, packageJson.body.trial.acceptedCount);
  assert.equal(
    pdfModel.trial.meanAbsoluteErrorPercent,
    packageJson.body.trial.meanAbsoluteErrorPercent
  );
  for (const [index, weighing] of pdfModel.trial.weighings.entries()) {
    const source = packageJson.body.trial.weighings[index];
    assert.equal(weighing.revision, source.revision);
    // 误差在 PDF 上是文字（可能被打印成黑白），但它描述的是同一个数。
    const expected = source.total.errorPercent === null
      ? "无法比较"
      : `${source.total.errorPercent > 0 ? "+" : "−"}`
        + `${Math.abs(source.total.errorPercent).toFixed(2)}%`
        + `${source.total.errorPercent > 0 ? " 实际偏高" : " 实际偏低"}`;
    assert.equal(weighing.total.error, expected, "PDF 与 JSON 的误差必须是同一个数");
  }

  // ---- 12.5 首批汇总报告：有记录了，但样本远不够，所以一个结论都不下 ----
  const report = await call(baseUrl, "/api/trial-report");
  assert.equal(report.status, 200, report.text);
  assert.equal(report.body.cohort.projectCount, 1);
  assert.equal(report.body.cohort.enough, false);
  // 从一套里算出来的完成率不是完成率——门槛必须说「算不出」而不是「达成」。
  for (const entry of report.body.gates) {
    assert.notEqual(entry.status, "met", `${entry.id} 在样本不足时不该判达成`);
  }
  assert.match(report.body.verdict, /还差 9 套/);
  // 但统计照样给：不下结论不等于不统计。
  assert.equal(report.body.yarn.weighingCount, 3, "三条已采信的称重都算进来");
  assert.equal(report.body.yarn.comparableCount, 0, "BOM 是 D 级，一个可比样本都没有");
  assert.deepEqual(report.body.lineageProblems, [], "锁定输入必须全都自洽");

  // ---- 13. 改一次图解：记录标为过期，但原文不变、也照样进汇总 ----
  const beforeStale = await call(baseUrl, `${projectPath}/trial-weighings/${first.body.weighing.revision}`);
  assert.equal(beforeStale.body.invalidation.stale, false);

  const editedPlan = await call(baseUrl, `${projectPath}/part-plan`, {
    method: "PUT",
    body: {
      baseRevision: confirmedPlan.body.revision,
      partPlan: {
        ...confirmedPlan.body,
        parts: confirmedPlan.body.parts.map((part) => ({ ...part, quantity: 2 }))
      }
    }
  });
  await call(baseUrl, `${projectPath}/part-plan/revisions/${editedPlan.body.revision}/confirm`, {
    method: "POST"
  });

  const afterStale = await call(baseUrl, `${projectPath}/trial-weighings/${first.body.weighing.revision}`);
  assert.equal(afterStale.body.invalidation.stale, true, "部件数量改了，记录描述的是旧样子");
  assert.ok(afterStale.body.invalidation.reasons.includes("PART_PLAN_CHANGED"));
  // 但秤上那个数没有因此变得不对。
  assert.deepEqual(
    afterStale.body.weighing,
    beforeStale.body.weighing,
    "过期的记录原文一个字节都不变"
  );

  const afterStaleSuggestion = await call(baseUrl, `${projectPath}/calibration-suggestion`);
  assert.equal(
    afterStaleSuggestion.body.basedOn.sampleCount,
    suggestion.body.basedOn.sampleCount,
    "过期不等于无效——样本数不因下游改版而减少"
  );

  // 项目包这边相反：过期的图解不放进包里，并如实说是过期而不是没有。
  const stalePackage = await call(baseUrl, `${projectPath}/package.json`);
  assert.equal(stalePackage.body.completeness.complete, false);
  const patternGap = stalePackage.body.completeness.missing.find((gap) => gap.area === "patterns");
  assert.match(patternGap.reason, /过期/);

  // ---- 14. 重启后逐字节恢复 ----
  await close(server);
  server = createCrochetGenServer({ dataDir });
  baseUrl = await listen(server);

  const restored = await call(baseUrl, `${projectPath}/trial-weighings/${first.body.weighing.revision}`);
  assert.deepEqual(restored.body.weighing, beforeStale.body.weighing, "称重记录必须原样恢复");
  const restoredSuggestion = await call(baseUrl, `${projectPath}/calibration-suggestion`);
  assert.deepEqual(
    restoredSuggestion.body.groups.map((group) => group.sampleCount),
    afterStaleSuggestion.body.groups.map((group) => group.sampleCount)
  );

  console.log(JSON.stringify({
    status: "pass",
    projectId,
    bomRevision,
    bomConfidence: bom.body.bom.confidence,
    verifiedLevel: beforeWeighing.body.verified.level,
    weighingsTotal: (await call(baseUrl, `${projectPath}/trial-weighings`)).body.total,
    acceptedSamples: suggestion.body.basedOn.sampleCount,
    suggestionGroups: suggestion.body.groups.length,
    blendedGramsPerStitch: withSeaming.blendedGramsPerStitch.value,
    correctionFactor: withSeaming.correctionFactor,
    coefficientTableUnchanged: true,
    staleAfterPlanEdit: afterStale.body.invalidation.stale,
    staleSampleStillCounted: true,
    packageTrialWeighings: packageJson.body.trial.weighings.length,
    reportProjects: report.body.cohort.projectCount,
    reportGatesAllUnevaluable: true,
    zipHasTrialFeedback: true,
    pdfTrialMatchesJson: true,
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
