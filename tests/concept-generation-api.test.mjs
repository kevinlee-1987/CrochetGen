import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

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
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  return { text, body: JSON.parse(text) };
}

const COMPLETE_SPEC = {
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
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

async function makeConfirmedProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "概念图生成" })
  }));
  const projectId = created.body.id;
  const draft = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  const confirmed = await json(await fetch(
    `${baseUrl}/api/creative-projects/${projectId}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  ));
  return { projectId, designRevision: confirmed.body.revision };
}

function generate(baseUrl, projectId, body) {
  return fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function withServer(run, options = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-concept-gen-"));
  const server = createCrochetGenServer({ dataDir, ...options });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

test("generating concepts creates one candidate per requested role", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, designRevision } = await makeConfirmedProject(baseUrl);
    const response = await generate(baseUrl, projectId, { requestId: "gen-1", roles: ["primary", "side"] });
    const created = await json(response);
    assert.equal(response.status, 201, created.text);
    assert.deepEqual(created.body.images.map((image) => image.role), ["primary", "side"]);

    for (const image of created.body.images) {
      assert.equal(image.source, "provider");
      assert.equal(image.status, "candidate");
      assert.equal(image.designRevision, designRevision);
      assert.equal(image.provider.name, "fake");
      assert.ok(Number.isInteger(image.provider.seed), "必须记录 seed 才能复现");
      assert.ok(image.unclearRegions.length > 0, "占位图必须标注它没有展示什么");
    }

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    assert.equal(listed.body.total, 2);
  });
});

test("repeating the same requestId replays the original batch instead of generating twice", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const first = await json(await generate(baseUrl, projectId, { requestId: "same", roles: ["primary"] }));
    const second = await json(await generate(baseUrl, projectId, { requestId: "same", roles: ["primary"] }));
    assert.deepEqual(second.body, first.body, "重复提交必须重放原结果");

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    assert.equal(listed.body.total, 1, "重复提交不能产生第二批候选");
  });
});

test("a different requestId produces a genuinely new batch", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const first = await json(await generate(baseUrl, projectId, { requestId: "gen-a", roles: ["primary"] }));
    const second = await json(await generate(baseUrl, projectId, { requestId: "gen-b", roles: ["primary"] }));
    assert.notEqual(second.body.images[0].id, first.body.images[0].id);

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    assert.equal(listed.body.total, 2);
  });
});

test("generation requires a requestId", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const response = await generate(baseUrl, projectId, { roles: ["primary"] });
    const rejected = await json(response);
    assert.equal(response.status, 422, rejected.text);
    assert.ok(rejected.body.fieldErrors.some((error) => error.path === "requestId"));
  });
});

test("a provider timeout creates no assets and does not disturb the selected concept", async () => {
  const slowProvider = {
    async generateConcepts() { await new Promise((resolve) => setTimeout(resolve, 200)); }
  };
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);

    const form = new FormData();
    form.append("image", new Blob([PNG]), "mine.png");
    form.append("role", "primary");
    const uploaded = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: form
    }));
    await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets/${uploaded.body.id}/selection`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "selected" })
    });

    const response = await generate(baseUrl, projectId, { requestId: "gen-timeout", roles: ["primary"] });
    const failed = await json(response);
    assert.equal(response.status, 504, failed.text);
    assert.equal(failed.body.code, "CONCEPT_PROVIDER_TIMEOUT");

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    assert.equal(listed.body.total, 1, "失败不能创建任何资产");
    assert.equal(listed.body.items[0].id, uploaded.body.id);
    assert.equal(listed.body.items[0].status, "selected", "失败不能影响已选择的概念图");
  }, { conceptProvider: slowProvider, conceptProviderTimeoutMs: 10 });
});

test("an invalid provider output is reported as a safe failure and leaks nothing", async () => {
  const brokenProvider = {
    async generateConcepts() {
      return { provider: "fake", model: "m", promptVersion: "v", images: [], usage: null, apiKey: "sk-private" };
    }
  };
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const response = await generate(baseUrl, projectId, { requestId: "gen-invalid", roles: ["primary"] });
    const failed = await json(response);
    assert.equal(response.status, 502, failed.text);
    assert.equal(failed.body.code, "CONCEPT_PROVIDER_FAILED", "内部的 INVALID_OUTPUT 必须被脱敏");
    assert.doesNotMatch(failed.text, /sk-private/);

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    assert.equal(listed.body.total, 0);
  }, { conceptProvider: brokenProvider });
});

test("a recorded failure is replayed for the same requestId without calling the provider again", async () => {
  let calls = 0;
  const failingProvider = {
    async generateConcepts() {
      calls += 1;
      throw new Error("connect ECONNREFUSED with key sk-private");
    }
  };
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const first = await generate(baseUrl, projectId, { requestId: "gen-fail", roles: ["primary"] });
    const firstBody = await json(first);
    assert.equal(first.status, 502);
    assert.doesNotMatch(firstBody.text, /sk-private|ECONNREFUSED/);

    const second = await generate(baseUrl, projectId, { requestId: "gen-fail", roles: ["primary"] });
    assert.equal(second.status, 502);
    assert.equal(calls, 1, "已记录的失败必须重放，不能再次调用 Provider");
  }, { conceptProvider: failingProvider });
});

test("generation requires a confirmed design and refuses archived projects", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "未确认" })
    }));
    const unconfirmed = await generate(baseUrl, created.body.id, { requestId: "gen-x", roles: ["primary"] });
    assert.equal(unconfirmed.status, 409);
    assert.equal((await json(unconfirmed)).body.code, "DESIGN_NOT_CONFIRMED");

    const { projectId } = await makeConfirmedProject(baseUrl);
    await fetch(`${baseUrl}/api/creative-projects/${projectId}/archive`, { method: "POST" });
    const archived = await generate(baseUrl, projectId, { requestId: "gen-y", roles: ["primary"] });
    assert.equal(archived.status, 409);
    assert.equal((await json(archived)).body.code, "INVALID_STATE_TRANSITION");
  });
});

test("generated images can be downloaded and match their recorded hash", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const created = await json(await generate(baseUrl, projectId, {
      requestId: "gen-download",
      roles: ["primary"],
      seed: 42
    }));
    const image = created.body.images[0];

    const download = await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/concept-assets/${image.id}/image`
    );
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-type"), /^image\/png/);
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.equal(bytes.byteLength, image.byteLength);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), image.sha256);
  });
});

test("an invalid role list is rejected before the provider runs", async () => {
  let calls = 0;
  const counting = {
    async generateConcepts() {
      calls += 1;
      return { provider: "fake", model: "m", promptVersion: "v", images: [], usage: null };
    }
  };
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const response = await generate(baseUrl, projectId, { requestId: "gen-bad-role", roles: ["poster"] });
    assert.equal(response.status, 400, (await json(response)).text);
    assert.equal(calls, 0, "非法请求不能到达 Provider");
  }, { conceptProvider: counting });
});

test("concept images from an earlier design revision remain listed after the design changes", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, designRevision } = await makeConfirmedProject(baseUrl);
    const created = await json(await generate(baseUrl, projectId, { requestId: "gen-old", roles: ["primary"] }));
    assert.equal(created.body.images[0].designRevision, designRevision);

    // 编辑并重新确认设计，产生一个更新的确认修订。
    const edited = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: designRevision,
        designSpec: { ...COMPLETE_SPEC, pose: "站姿" }
      })
    }));
    const reconfirmed = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/design-revisions/${edited.body.revision}/confirm`,
      { method: "POST" }
    ));
    assert.notEqual(reconfirmed.body.revision, designRevision);

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    assert.equal(listed.body.total, 1, "改设计不能让历史概念图从列表里消失");
    assert.equal(listed.body.items[0].designRevision, designRevision, "它仍然标记着自己属于哪一版设计");
  });
});
