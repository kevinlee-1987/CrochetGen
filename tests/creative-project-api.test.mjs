import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createFakeCreativeProvider } from "../src/creative-provider.mjs";
import { createCrochetGenServer } from "../src/web-server.mjs";

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function json(response) {
  const text = await response.text();
  assert.match(response.headers.get("content-type"), /^application\/json/);
  return { text, body: JSON.parse(text) };
}

async function createProject(baseUrl, overrides = {}) {
  const response = await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "坐姿小狐狸", initialIdea: "做一只 22cm 高的坐姿小狐狸", ...overrides })
  });
  const result = await json(response);
  assert.equal(response.status, 201, result.text);
  return result.body;
}

function completeDesign() {
  return {
    name: "坐姿小狐狸",
    promptSummary: "大头、短肢、坐姿",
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
    }
  };
}

test("user creates, lists, reads, and restores a creative project", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  let server = createCrochetGenServer({ dataDir });
  let baseUrl = await listen(server);
  try {
    const createResponse = await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "坐姿小狐狸",
        initialIdea: "做一只 22cm 高、大头短肢的坐姿小狐狸"
      })
    });
    const created = await json(createResponse);
    assert.equal(createResponse.status, 201, created.text);
    assert.match(created.body.id, /^[0-9a-f-]{36}$/);
    assert.match(created.body.activeConversationId, /^[0-9a-f-]{36}$/);
    assert.equal(created.body.name, "坐姿小狐狸");
    assert.equal(created.body.status, "designing");
    assert.equal(created.body.activeDesignRevision, null);

    const listResponse = await fetch(`${baseUrl}/api/creative-projects`);
    const listed = await json(listResponse);
    assert.equal(listResponse.status, 200, listed.text);
    assert.equal(listed.body.total, 1);
    assert.equal(listed.body.items[0].id, created.body.id);

    const messagesResponse = await fetch(`${baseUrl}/api/creative-projects/${created.body.id}/messages`);
    const messages = await json(messagesResponse);
    assert.equal(messagesResponse.status, 200, messages.text);
    assert.equal(messages.body.messages.length, 1);
    assert.equal(messages.body.messages[0].role, "user");
    assert.equal(messages.body.messages[0].content, "做一只 22cm 高、大头短肢的坐姿小狐狸");

    await close(server);
    server = createCrochetGenServer({ dataDir });
    baseUrl = await listen(server);
    const restoredResponse = await fetch(`${baseUrl}/api/creative-projects/${created.body.id}`);
    const restored = await json(restoredResponse);
    assert.equal(restoredResponse.status, 200, restored.text);
    assert.equal(restored.body.id, created.body.id);
    assert.equal(restored.body.activeConversationId, created.body.activeConversationId);
  } finally {
    if (server.listening) await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("user edits workspace metadata and archives without deleting the project", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const project = await createProject(baseUrl);
    const patchResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "24cm 坐姿小狐狸", activeWorkspace: "design" })
    });
    const patched = await json(patchResponse);
    assert.equal(patchResponse.status, 200, patched.text);
    assert.equal(patched.body.name, "24cm 坐姿小狐狸");
    assert.equal(patched.body.activeWorkspace, "design");

    const archiveResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/archive`, { method: "POST" });
    const archived = await json(archiveResponse);
    assert.equal(archiveResponse.status, 200, archived.text);
    assert.equal(archived.body.status, "archived");

    const readResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}`);
    const restored = await json(readResponse);
    assert.equal(restored.body.status, "archived");
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("design revisions are immutable, confirmed as a new revision, and protected from stale writes", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const project = await createProject(baseUrl);
    const save = () => fetch(`${baseUrl}/api/creative-projects/${project.id}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision: null, designSpec: completeDesign() })
    });
    const [firstResponse, staleResponse] = await Promise.all([save(), save()]);
    const first = await json(firstResponse);
    const stale = await json(staleResponse);
    const success = firstResponse.status === 201 ? first : stale;
    const conflict = firstResponse.status === 409 ? first : stale;
    assert.deepEqual([firstResponse.status, staleResponse.status].sort(), [201, 409]);
    assert.equal(success.body.revision, 1);
    assert.equal(success.body.status, "draft");
    assert.equal(conflict.body.code, "DESIGN_REVISION_CONFLICT");
    assert.equal(conflict.body.currentRevision, 1);

    const confirmResponse = await fetch(
      `${baseUrl}/api/creative-projects/${project.id}/design-revisions/1/confirm`,
      { method: "POST" }
    );
    const confirmed = await json(confirmResponse);
    assert.equal(confirmResponse.status, 200, confirmed.text);
    assert.equal(confirmed.body.revision, 2);
    assert.equal(confirmed.body.status, "confirmed");
    assert.ok(confirmed.body.confirmedAt);

    const revisionsResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/design-revisions`);
    const revisions = await json(revisionsResponse);
    assert.deepEqual(revisions.body.items.map(({ revision, status }) => ({ revision, status })), [
      { revision: 1, status: "draft" },
      { revision: 2, status: "confirmed" }
    ]);

    const projectResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}`);
    const aggregate = await json(projectResponse);
    assert.equal(aggregate.body.status, "design_confirmed");
    assert.equal(aggregate.body.activeDesignRevision, 2);
    assert.equal(aggregate.body.confirmedDesignRevision, 2);
    assert.equal(aggregate.body.activeDesign.revision, 2);
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("creative API returns stable JSON errors for invalid input and missing resources", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const invalidResponse = await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{"
    });
    const invalid = await json(invalidResponse);
    assert.equal(invalidResponse.status, 400, invalid.text);
    assert.equal(invalid.body.code, "INVALID_JSON");
    assert.match(invalid.body.requestId, /^[0-9a-f-]{36}$/);

    const missingResponse = await fetch(`${baseUrl}/api/creative-projects/11111111-1111-4111-8111-111111111111`);
    const missing = await json(missingResponse);
    assert.equal(missingResponse.status, 404, missing.text);
    assert.equal(missing.body.code, "CREATIVE_PROJECT_NOT_FOUND");
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("invalid and incomplete designs fail closed without publishing another revision", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const invalidProject = await createProject(baseUrl, { name: "无效尺寸" });
    const invalidResponse = await fetch(`${baseUrl}/api/creative-projects/${invalidProject.id}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: null,
        designSpec: {
          ...completeDesign(),
          targetDimensionsMm: { height: 1, width: 150, depth: 135 }
        }
      })
    });
    const invalid = await json(invalidResponse);
    assert.equal(invalidResponse.status, 422, invalid.text);
    assert.equal(invalid.body.code, "DESIGN_SPEC_INVALID");
    assert.ok(invalid.body.fieldErrors.some(({ path }) => path === "targetDimensionsMm.height"));

    const incompleteProject = await createProject(baseUrl, { name: "待补全设计" });
    const saveResponse = await fetch(`${baseUrl}/api/creative-projects/${incompleteProject.id}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: null,
        designSpec: {
          ...completeDesign(),
          promptSummary: "",
          targetDimensionsMm: { height: 220, width: null, depth: null },
          style: [],
          pose: "",
          palette: [],
          parts: []
        }
      })
    });
    const saved = await json(saveResponse);
    assert.equal(saveResponse.status, 201, saved.text);

    const confirmResponse = await fetch(
      `${baseUrl}/api/creative-projects/${incompleteProject.id}/design-revisions/1/confirm`,
      { method: "POST" }
    );
    const incomplete = await json(confirmResponse);
    assert.equal(confirmResponse.status, 422, incomplete.text);
    assert.equal(incomplete.body.code, "DESIGN_SPEC_INCOMPLETE");
    assert.ok(incomplete.body.fieldErrors.length >= 6);

    const historyResponse = await fetch(`${baseUrl}/api/creative-projects/${incompleteProject.id}/design-revisions`);
    const history = await json(historyResponse);
    assert.equal(history.body.total, 1);
    const revisionResponse = await fetch(`${baseUrl}/api/creative-projects/${incompleteProject.id}/design-revisions/1`);
    const revision = await json(revisionResponse);
    assert.equal(revision.body.revision, 1);
    assert.equal(revision.body.status, "draft");
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("creative API rejects oversized bodies before accepting project data", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const response = await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "超大项目", initialIdea: "x".repeat(70 * 1024) })
    });
    const result = await json(response);
    assert.equal(response.status, 413, result.text);
    assert.equal(result.body.code, "REQUEST_TOO_LARGE");

    const malformedPathResponse = await fetch(`${baseUrl}/api/creative-projects/not-a-uuid`);
    const malformedPath = await json(malformedPathResponse);
    assert.equal(malformedPathResponse.status, 404, malformedPath.text);
    assert.equal(malformedPath.body.code, "CREATIVE_PROJECT_NOT_FOUND");
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a creative message produces a traceable design revision and duplicate request is idempotent", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const project = await createProject(baseUrl, { initialIdea: "先做一个玩偶项目" });
    const content = "<script>alert('x')</script> 做一只 24cm 小狐狸 C:\\tmp\\fox";
    const submit = () => fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, baseDesignRevision: null, requestId: "client-request-1" })
    });

    const firstResponse = await submit();
    const first = await json(firstResponse);
    assert.equal(firstResponse.status, 201, first.text);
    assert.equal(first.body.requestId, "client-request-1");
    assert.equal(first.body.userMessage.content, content);
    assert.equal(first.body.assistantMessage.role, "assistant");
    assert.equal(first.body.assistantMessage.designRevision, 1);
    assert.equal(first.body.designRevision.revision, 1);
    assert.equal(first.body.designRevision.targetDimensionsMm.height, 240);

    const retryResponse = await submit();
    const retry = await json(retryResponse);
    assert.equal(retryResponse.status, 201, retry.text);
    assert.deepEqual(retry.body, first.body);

    const messagesResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`);
    const messages = await json(messagesResponse);
    assert.equal(messages.body.messages.length, 3);
    assert.equal(messages.body.messages[1].content, content);
    assert.ok(!Object.hasOwn(messages.body.messages[2], "diagnostic"));
    const storedConversation = JSON.parse(await readFile(path.join(
      dataDir,
      "creative-projects",
      project.id,
      "conversations",
      `${project.activeConversationId}.json`
    ), "utf8"));
    assert.equal(storedConversation.messages[2].diagnostic.providerResponse.provider, "fake");

    const staleResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "再改成 26cm", baseDesignRevision: null, requestId: "stale-request" })
    });
    const stale = await json(staleResponse);
    assert.equal(staleResponse.status, 409, stale.text);
    assert.equal(stale.body.code, "DESIGN_REVISION_CONFLICT");
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("provider timeout keeps the user message, records a safe failure, and creates no revision", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({
    dataDir,
    creativeProvider: createFakeCreativeProvider({ delayMs: 50 }),
    creativeProviderTimeoutMs: 5
  });
  const baseUrl = await listen(server);
  try {
    const project = await createProject(baseUrl, { initialIdea: "先建项目" });
    const submit = () => fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "做一只小狐狸", baseDesignRevision: null, requestId: "timeout-request" })
    });
    const response = await submit();
    const result = await json(response);
    assert.equal(response.status, 504, result.text);
    assert.equal(result.body.code, "CREATIVE_PROVIDER_TIMEOUT");

    const retryResponse = await submit();
    const retry = await json(retryResponse);
    assert.equal(retryResponse.status, 504, retry.text);
    assert.equal(retry.body.code, "CREATIVE_PROVIDER_TIMEOUT");

    const messagesResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`);
    const messages = await json(messagesResponse);
    assert.equal(messages.body.messages.length, 3);
    assert.equal(messages.body.messages[1].requestId, "timeout-request");
    assert.equal(messages.body.messages[2].status, "failed");
    assert.ok(!Object.hasOwn(messages.body.messages[2], "diagnostic"));

    const restoredResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}`);
    const restored = await json(restoredResponse);
    assert.equal(restored.body.activeDesignRevision, null);
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a sanitized provider failure can be recovered with a new request and limits follow-up questions", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const fake = createFakeCreativeProvider();
  let attempts = 0;
  const provider = {
    async suggestDesign(input) {
      attempts += 1;
      if (attempts === 1) throw new Error("C:\\private\\provider.mjs API_KEY=secret-value");
      return fake.suggestDesign(input);
    }
  };
  const server = createCrochetGenServer({ dataDir, creativeProvider: provider });
  const baseUrl = await listen(server);
  try {
    const project = await createProject(baseUrl, { initialIdea: "先建项目" });
    const postMessage = (requestId) => fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "我想做一个原创的小玩偶",
        baseDesignRevision: null,
        requestId
      })
    });

    const failedResponse = await postMessage("failed-request");
    const failed = await json(failedResponse);
    assert.equal(failedResponse.status, 502, failed.text);
    assert.equal(failed.body.code, "CREATIVE_PROVIDER_FAILED");
    assert.ok(!failed.text.includes("private"));
    assert.ok(!failed.text.includes("secret-value"));

    const recoveredResponse = await postMessage("recovery-request");
    const recovered = await json(recoveredResponse);
    assert.equal(recoveredResponse.status, 201, recovered.text);
    assert.equal(recovered.body.designRevision.revision, 1);
    assert.equal(recovered.body.assistantMessage.missingInformation.length, 3);

    const messagesResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`);
    const messages = await json(messagesResponse);
    assert.equal(messages.body.messages.length, 5);
    assert.ok(messages.body.messages.every((message) => !Object.hasOwn(message, "diagnostic")));
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("an invalid provider suggestion is exposed as a safe failure and publishes no design", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({
    dataDir,
    creativeProvider: { async suggestDesign() { return { provider: "broken", suggestion: [] }; } }
  });
  const baseUrl = await listen(server);
  try {
    const project = await createProject(baseUrl, { initialIdea: "先建项目" });
    const response = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "做一只小狐狸", baseDesignRevision: null, requestId: "invalid-output" })
    });
    const result = await json(response);
    assert.equal(response.status, 502, result.text);
    assert.equal(result.body.code, "CREATIVE_PROVIDER_FAILED");

    const restoredResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}`);
    const restored = await json(restoredResponse);
    assert.equal(restored.body.activeDesignRevision, null);
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the initial idea can be turned into a suggestion without duplicating the user message", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const project = await createProject(baseUrl, { initialIdea: "做一只 22cm 高的坐姿小狐狸" });

    const beforeResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`);
    const before = await json(beforeResponse);
    assert.equal(before.body.messages.length, 1);
    const initial = before.body.messages[0];
    assert.equal(initial.role, "user");
    assert.match(initial.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(initial.baseDesignRevision, null);

    const suggestResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: initial.content,
        baseDesignRevision: null,
        requestId: initial.requestId
      })
    });
    const suggest = await json(suggestResponse);
    assert.equal(suggestResponse.status, 201, suggest.text);
    assert.equal(suggest.body.userMessage.id, initial.id);
    assert.equal(suggest.body.designRevision.revision, 1);

    const afterResponse = await fetch(`${baseUrl}/api/creative-projects/${project.id}/messages`);
    const after = await json(afterResponse);
    assert.equal(after.body.messages.length, 2);
    assert.equal(after.body.messages[0].id, initial.id);
    assert.equal(after.body.messages[1].role, "assistant");
  } finally {
    await close(server);
  }
});

test("downstream state tracks the concept stage and never claims later stages happened", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  const laterStages = ["partPlan", "models", "patterns", "assembly", "bom"];
  try {
    const project = await createProject(baseUrl, { name: "下游状态" });
    assert.equal(project.downstreamState.concept, "not-started");

    const readProject = async () => (await json(await fetch(`${baseUrl}/api/creative-projects/${project.id}`))).body;
    const saveSpec = (baseRevision, designSpec) => fetch(`${baseUrl}/api/creative-projects/${project.id}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseRevision, designSpec })
    });

    const completeSpec = {
      name: "坐姿小狐狸",
      promptSummary: "橙色坐姿小狐狸。",
      targetDimensionsMm: { height: 220, width: 150, depth: 135 },
      style: ["大头"],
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
      fieldSources: {
        name: "user-entered",
        promptSummary: "user-entered",
        targetDimensionsMm: "user-entered",
        style: "user-entered",
        pose: "user-entered",
        difficulty: "user-entered",
        palette: "user-entered",
        parts: "user-entered",
        accessories: "user-entered"
      }
    };

    const draftResponse = await saveSpec(null, completeSpec);
    const draft = await json(draftResponse);
    assert.equal(draftResponse.status, 201, draft.text);
    const afterDraft = await readProject();
    assert.equal(afterDraft.downstreamState.concept, "in-progress");

    const confirmResponse = await fetch(
      `${baseUrl}/api/creative-projects/${project.id}/design-revisions/${draft.body.revision}/confirm`,
      { method: "POST" }
    );
    const confirmed = await json(confirmResponse);
    assert.equal(confirmResponse.status, 200, confirmed.text);
    const afterConfirm = await readProject();
    assert.equal(afterConfirm.downstreamState.concept, "ready");
    assert.equal(afterConfirm.confirmedDesignRevision, confirmed.body.revision);

    const editResponse = await saveSpec(confirmed.body.revision, { ...completeSpec, pose: "站姿" });
    const edited = await json(editResponse);
    assert.equal(editResponse.status, 201, edited.text);
    const afterEdit = await readProject();
    assert.equal(afterEdit.downstreamState.concept, "stale", "编辑已确认设计后概念阶段应标记为已过期");
    assert.equal(afterEdit.confirmedDesignRevision, confirmed.body.revision, "旧确认版本仍然保留");

    for (const stage of laterStages) {
      assert.equal(
        afterEdit.downstreamState[stage],
        "not-started",
        `${stage} 在 Phase A 从未产出，不能声称已完成或已过期`
      );
    }

    const history = await json(await fetch(`${baseUrl}/api/creative-projects/${project.id}/design-revisions`));
    assert.equal(history.body.items.length, 3);
    assert.deepEqual(history.body.items.map((item) => item.status), ["draft", "confirmed", "draft"]);
  } finally {
    await close(server);
  }
});
