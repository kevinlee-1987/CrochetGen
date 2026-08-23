#!/usr/bin/env node

// Phase A 创意流程烟测：覆盖 PRD 第 11.1 节的必备端到端用例。
// 与 smoke-web.mjs 不同，这个脚本会重启一次服务，验证磁盘上的数据可以恢复。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCrochetGenServer } from "../src/web-server.mjs";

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

async function call(baseUrl, pathname, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    cache: "no-store",
    ...(body === undefined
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

function completeSpec(overrides = {}) {
  return {
    name: "坐姿小狐狸",
    promptSummary: "22cm 高、大头短肢的橙色坐姿小狐狸。",
    targetDimensionsMm: { height: 220, width: 150, depth: 135 },
    style: ["大头", "短肢"],
    pose: "坐姿",
    difficulty: "beginner",
    palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
    parts: [{
      id: "head",
      name: "头部",
      quantity: 1,
      targetDimensionsMm: { x: 92, y: 86, z: 88 },
      mainAxis: "y",
      startSide: "negative",
      paletteId: "orange",
      construction: "crochet"
    }],
    accessories: [],
    fieldSources: Object.fromEntries([
      "name",
      "promptSummary",
      "targetDimensionsMm",
      "style",
      "pose",
      "difficulty",
      "palette",
      "parts",
      "accessories"
    ].map((field) => [field, "user-entered"])),
    ...overrides
  };
}

try {
  dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-smoke-"));
  server = createCrochetGenServer({ dataDir });
  let baseUrl = await listen(server);

  // 1. 创建“小狐狸”项目。
  const created = await call(baseUrl, "/api/creative-projects", {
    method: "POST",
    body: { name: "小狐狸", initialIdea: "做一只 22cm 高的坐姿小狐狸" }
  });
  assert.equal(created.status, 201, created.text);
  const projectId = created.body.id;
  assert.equal(created.body.status, "designing");
  assert.equal(created.body.downstreamState.concept, "not-started");

  // 2. 提交初始创意，假 Provider 返回建议。
  const initialMessages = await call(baseUrl, `/api/creative-projects/${projectId}/messages`);
  const initialIdea = initialMessages.body.messages[0];
  assert.equal(initialIdea.role, "user");
  const suggested = await call(baseUrl, `/api/creative-projects/${projectId}/messages`, {
    method: "POST",
    body: { content: initialIdea.content, requestId: initialIdea.requestId, baseDesignRevision: null }
  });
  assert.equal(suggested.status, 201, suggested.text);
  assert.equal(suggested.body.designRevision.revision, 1);
  assert.equal(suggested.body.assistantMessage.provider.name, "fake");
  assert.equal(suggested.body.userMessage.id, initialIdea.id, "复用 requestId 不应追加重复的用户消息");

  // 3-4. 修改高度、颜色和部件数量，保存草稿得到修订 2。
  const draft = await call(baseUrl, `/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    body: {
      baseRevision: 1,
      designSpec: completeSpec({
        targetDimensionsMm: { height: 260, width: 150, depth: 135 },
        palette: [
          { id: "orange", label: "主体橙", hex: "#c96832" },
          { id: "cream", label: "腹部米", hex: "#f2e4ce" }
        ],
        parts: [
          {
            id: "head",
            name: "头部",
            quantity: 1,
            targetDimensionsMm: { x: 92, y: 86, z: 88 },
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
            paletteId: "cream",
            construction: "crochet"
          }
        ]
      })
    }
  });
  assert.equal(draft.status, 201, draft.text);
  assert.equal(draft.body.revision, 2);
  assert.equal(draft.body.status, "draft");
  assert.equal(draft.body.targetDimensionsMm.height, 260);

  // 5. 尝试确认缺失尺寸的草稿并看到字段错误。
  const incomplete = await call(baseUrl, `/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    body: {
      baseRevision: 2,
      designSpec: completeSpec({ targetDimensionsMm: { height: null, width: 150, depth: 135 } })
    }
  });
  assert.equal(incomplete.status, 201, incomplete.text);
  const rejected = await call(
    baseUrl,
    `/api/creative-projects/${projectId}/design-revisions/${incomplete.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(rejected.status, 422, rejected.text);
  assert.equal(rejected.body.code, "DESIGN_SPEC_INCOMPLETE");
  assert.ok(
    rejected.body.fieldErrors.some((error) => error.path.startsWith("targetDimensionsMm")),
    "缺失尺寸应返回字段级错误"
  );

  // 6. 补全后确认。
  const completed = await call(baseUrl, `/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    body: {
      baseRevision: incomplete.body.revision,
      designSpec: completeSpec({ targetDimensionsMm: { height: 260, width: 150, depth: 135 } })
    }
  });
  assert.equal(completed.status, 201, completed.text);
  const confirmed = await call(
    baseUrl,
    `/api/creative-projects/${projectId}/design-revisions/${completed.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.status, "confirmed");
  assert.equal(confirmed.body.revision, completed.body.revision + 1);
  const afterConfirm = await call(baseUrl, `/api/creative-projects/${projectId}`);
  assert.equal(afterConfirm.body.status, "design_confirmed");
  assert.equal(afterConfirm.body.confirmedDesignRevision, confirmed.body.revision);
  assert.equal(afterConfirm.body.downstreamState.concept, "ready");

  // 7. 基于旧修订提交更新并收到 409。
  const stale = await call(baseUrl, `/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    body: { baseRevision: 1, designSpec: completeSpec() }
  });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.body.code, "DESIGN_REVISION_CONFLICT");
  assert.equal(stale.body.currentRevision, confirmed.body.revision);

  // 10. 编辑确认版本，创建新修订，项目显示需要重新确认。
  const reEdited = await call(baseUrl, `/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    body: { baseRevision: confirmed.body.revision, designSpec: completeSpec({ pose: "站姿" }) }
  });
  assert.equal(reEdited.status, 201, reEdited.text);
  const afterEdit = await call(baseUrl, `/api/creative-projects/${projectId}`);
  assert.equal(afterEdit.body.confirmedDesignRevision, confirmed.body.revision, "旧确认版本必须保留");
  assert.notEqual(afterEdit.body.activeDesignRevision, afterEdit.body.confirmedDesignRevision);
  assert.equal(afterEdit.body.downstreamState.concept, "stale");
  for (const stage of ["partPlan", "models", "patterns", "assembly", "bom"]) {
    assert.equal(
      afterEdit.body.downstreamState[stage],
      "not-started",
      `${stage} 从未产出，不能被标记为已完成或已过期`
    );
  }

  // 8. 读取当前状态作为重启前基线。
  const beforeRestart = await call(baseUrl, `/api/creative-projects/${projectId}`);
  const messagesBefore = await call(baseUrl, `/api/creative-projects/${projectId}/messages`);
  const historyBefore = await call(baseUrl, `/api/creative-projects/${projectId}/design-revisions`);
  assert.ok(historyBefore.body.items.length >= 5);

  // 9. 重启服务并再次恢复。
  await close(server);
  server = createCrochetGenServer({ dataDir });
  baseUrl = await listen(server);

  const afterRestart = await call(baseUrl, `/api/creative-projects/${projectId}`);
  assert.deepEqual(afterRestart.body, beforeRestart.body, "重启后项目状态必须完全一致");
  const messagesAfter = await call(baseUrl, `/api/creative-projects/${projectId}/messages`);
  assert.deepEqual(
    messagesAfter.body.messages.map(({ id, role, status }) => ({ id, role, status })),
    messagesBefore.body.messages.map(({ id, role, status }) => ({ id, role, status })),
    "重启后消息顺序和状态必须一致"
  );
  const confirmedAfterRestart = await call(
    baseUrl,
    `/api/creative-projects/${projectId}/design-revisions/${confirmed.body.revision}`
  );
  assert.equal(confirmedAfterRestart.body.status, "confirmed");

  // 11. 归档项目后不再作为默认活动项目，但历史仍可读取。
  const archived = await call(baseUrl, `/api/creative-projects/${projectId}/archive`, { method: "POST" });
  assert.equal(archived.status, 200, archived.text);
  assert.equal(archived.body.status, "archived");
  const archivedRead = await call(baseUrl, `/api/creative-projects/${projectId}`);
  assert.equal(archivedRead.body.status, "archived");
  assert.equal(archivedRead.body.activeDesign.revision, afterEdit.body.activeDesignRevision);
  const archivedWrite = await call(baseUrl, `/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    body: { baseRevision: afterEdit.body.activeDesignRevision, designSpec: completeSpec() }
  });
  assert.equal(archivedWrite.status, 409, archivedWrite.text);
  assert.equal(archivedWrite.body.code, "INVALID_STATE_TRANSITION");

  // 安全：错误响应不能泄漏内部路径、堆栈或环境变量。
  const notFound = await call(baseUrl, "/api/creative-projects/00000000-0000-4000-8000-000000000000");
  assert.equal(notFound.status, 404);
  for (const sample of [notFound.text, stale.text, rejected.text, archivedWrite.text]) {
    assert.doesNotMatch(sample, /at [A-Za-z]+ \(/, "错误响应不能包含堆栈");
    assert.doesNotMatch(sample, /[A-Za-z]:\\\\|\/home\/|\/Users\//, "错误响应不能包含内部绝对路径");
    assert.doesNotMatch(sample, /CROCHETGEN_[A-Z_]+/, "错误响应不能包含环境变量名");
    assert.doesNotMatch(sample, /node_modules|file:\/\//, "错误响应不能包含模块路径");
  }

  process.stdout.write(`${JSON.stringify({
    status: "pass",
    projectId,
    firstSuggestedRevision: suggested.body.designRevision.revision,
    confirmedRevision: confirmed.body.revision,
    activeRevisionAfterEdit: afterEdit.body.activeDesignRevision,
    totalRevisions: historyBefore.body.items.length,
    messageCount: messagesAfter.body.messages.length,
    conceptStateAfterEdit: afterEdit.body.downstreamState.concept,
    restoredAfterRestart: true,
    archivedStatus: archivedRead.body.status
  })}\n`);
} finally {
  await close(server);
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
}
