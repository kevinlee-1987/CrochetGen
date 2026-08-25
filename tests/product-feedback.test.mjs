// 产品意见的收集通路。
//
// 项目已经有一条「试钩反馈」，但那是**校准用的**（问尺寸与克数，拿去改系数）。
// **没有任何地方能收「这个功能难用」**——而两个月免费内测的全部目的就是收这个。

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { validateFeedback } from "../src/product-feedback.mjs";
import { createCrochetGenServer } from "../src/web-server.mjs";

async function withServer(options, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-feedback-"));
  const server = createCrochetGenServer({ dataDir, ...options });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
}

const post = async (baseUrl, body, headers = {}) => {
  const response = await fetch(`${baseUrl}/api/feedback`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
};

test("一句话就能提——做成问卷会让人不填", () => {
  const result = validateFeedback({ message: "部件那一页找不到怎么加新颜色。" });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.value.context, null);
  assert.equal(result.value.contact, null);
});

test("空的不收：说点什么吧，哪怕一句", () => {
  for (const message of ["", "   ", undefined]) {
    assert.equal(validateFeedback({ message }).ok, false, JSON.stringify(message));
  }
});

test("只收这三项——多出来的字段要拒", () => {
  const result = validateFeedback({ message: "还行", projectId: "偷偷带上项目" });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].path, "projectId");
});

test("**不自动附带项目内容**：契约里根本没有那个字段", () => {
  // 用户的创意与图片是他的东西。想让我们看哪一段，他自己贴进来——
  // 顺手把当前项目一起发过去，是一种他没同意过的收集。
  const result = validateFeedback({ message: "x", context: "部件页" });
  assert.deepEqual(Object.keys(result.value).sort(), ["contact", "context", "message"]);
});

test("提交之后落盘，且**不放在项目目录里**——项目会被删掉，意见不该跟着没了", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    const saved = await post(baseUrl, { message: "比例预览很有用，但我想看侧面。", context: "部件页" });
    assert.equal(saved.status, 201, saved.text);
    assert.match(saved.body.id, /^[0-9a-f-]{36}$/);
    const files = await readdir(path.join(dataDir, "feedback"));
    assert.equal(files.length, 1);
    // 不在 creative-projects/ 下面。
    assert.equal(files[0].endsWith(".json"), true);
  });
});

test("单用户模式下 ownerId 是 null——那台机器上没有「谁」这个维度", async () => {
  await withServer({}, async ({ baseUrl, dataDir }) => {
    await post(baseUrl, { message: "随便说一句" });
    const { readFile } = await import("node:fs/promises");
    const files = await readdir(path.join(dataDir, "feedback"));
    const record = JSON.parse(await readFile(path.join(dataDir, "feedback", files[0]), "utf8"));
    // 编一个 id 上去，将来切到多租户时分不清哪些是真的有主人。
    assert.equal(record.ownerId, null);
  });
});

test("**全部反馈只给管理员**——里面有别人写的话，还可能有联系方式", async () => {
  const { createAuth } = await import("../src/auth.mjs");
  await withServer({
    generationEnv: { CROCHETGEN_TENANCY: "multi", CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "50" }
  }, async ({ baseUrl, dataDir }) => {
    const auth = createAuth({ dataDir });
    await auth.createUser({ username: "root", password: "correct-horse-battery", role: "admin" });
    await auth.createUser({ username: "bob", password: "correct-horse-battery" });
    const login = async (username) => {
      const response = await fetch(`${baseUrl}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: "correct-horse-battery" })
      });
      return response.headers.getSetCookie()[0].split(";")[0];
    };
    const bob = await login("bob");
    await post(baseUrl, { message: "鲍勃的意见", contact: "bob@example.com" }, { cookie: bob });

    const refused = await fetch(`${baseUrl}/api/feedback`, { headers: { cookie: bob } });
    assert.equal(refused.status, 403, await refused.text());

    const root = await login("root");
    const listed = await (await fetch(`${baseUrl}/api/feedback`, { headers: { cookie: root } })).json();
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].message, "鲍勃的意见");
    // 多租户下记得住是谁提的——不是为了追责，是为了能回头问他一句。
    assert.match(listed.items[0].ownerId, /^[0-9a-f-]{36}$/);
  });
});
