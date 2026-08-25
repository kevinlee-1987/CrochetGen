// 模型接入状态页（只读）。
//
// 存在的理由是一个具体的洞：现在「接的是谁」只写在启动日志那一行，
// 而远程访问的人看不到 stdout。上线之后界面上完全无从判断此刻到底接没接通——
// 而**「以为接通了其实没有」是这一层最贵的错误**：假数据的产出看起来完全正常。
//
// 这一页**只读**。凭证仍然只从环境变量来，界面上填不了也改不了——
// 一个能填 API Key 的界面会正面动 F-06 那条规矩（凭证绝不进仓库、日志、响应），
// 那是一次要单独决定的降级，不该顺手做掉。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { createFakeCreativeProvider } from "../src/creative-provider.mjs";
import { creativeProviderFromEnv } from "../src/llm-provider.mjs";
import { loadQuotaConfig } from "../src/usage-quota.mjs";

const KEY = "sk-status-page-must-never-echo-this";

async function withServer(options, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-model-status-"));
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

const status = async (baseUrl) => {
  const response = await fetch(`${baseUrl}/api/model-status`);
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text };
};

// ---- 三种状态必须分得清 ----

test("没接真模型时**明说**在用内置假数据，不是给一个空对象让人自己猜", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.status, 200, result.text);
    assert.equal(result.body.connected, false);
    // 空着不说等于让人以为「接了，只是没显示」。
    assert.match(result.body.message, /假数据|未接入/, result.text);
    assert.match(result.body.message, /不会调用任何模型/, result.text);
    assert.equal(result.body.provider, null);
  });
});

test("接了真模型时说得出是哪一家、哪个型号、哪一版提示词", async () => {
  const creativeProvider = await creativeProviderFromEnv({
    env: {
      CROCHETGEN_LLM_VENDOR: "custom",
      CROCHETGEN_LLM_BASE_URL: "http://127.0.0.1:9/v1",
      CROCHETGEN_LLM_API_KEY_ENV: "LOCAL_FAKE_KEY",
      LOCAL_FAKE_KEY: KEY,
      CROCHETGEN_LLM_MODEL: "demo-model"
    },
    fetch: async () => { throw new Error("状态页不该调用厂商"); }
  });
  await withServer({ creativeProvider }, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.body.connected, true, result.text);
    assert.equal(result.body.provider.vendor, "custom");
    assert.equal(result.body.provider.model, "demo-model");
    assert.equal(result.body.provider.promptVersion, "creative-v1");
    assert.match(result.body.provider.promptSha256, /^[0-9a-f]{64}$/);
    // 环境变量**名**不是秘密，而且它正是缺凭证时人要去设的那个。
    assert.equal(result.body.provider.apiKeyEnv, "LOCAL_FAKE_KEY");
  });
});

test("**凭证一个字符都不能出现在响应里**", async () => {
  const creativeProvider = await creativeProviderFromEnv({
    env: {
      CROCHETGEN_LLM_VENDOR: "custom",
      CROCHETGEN_LLM_BASE_URL: "http://127.0.0.1:9/v1",
      CROCHETGEN_LLM_API_KEY_ENV: "LOCAL_FAKE_KEY",
      LOCAL_FAKE_KEY: KEY,
      CROCHETGEN_LLM_MODEL: "demo-model"
    },
    fetch: async () => { throw new Error("状态页不该调用厂商"); }
  });
  await withServer({ creativeProvider }, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.text.includes(KEY), false, "状态页把凭证发出去了");
    // 也不许发「尾部四位」这种半截——这一页根本不需要展示凭证本身。
    assert.equal(result.text.includes(KEY.slice(-8)), false);
  });
});

test("注入了一个说不出是谁的 provider 时，答**不知道**而不是「没接」", async () => {
  // 「没接真模型」和「接了但描述不出来」是两件事。
  // 把后者说成前者，会让一个真的在花钱的部署看起来像在用假数据。
  const opaque = { async suggestDesign() { throw new Error("不该被调用"); } };
  await withServer({ creativeProvider: opaque }, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.body.connected, null, result.text);
    assert.match(result.body.message, /说不出|不知道/, result.text);
  });
});

test("内置假 provider 描述得出自己是假的——它不能假装成一个真厂商", async () => {
  await withServer({ creativeProvider: createFakeCreativeProvider() }, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.body.connected, false, result.text);
    assert.equal(result.body.provider, null);
  });
});

// ---- 成本上限 ----

test("没设上限时**明说**未设上限，并说清后果", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.body.quota.configured, false, result.text);
    assert.match(result.body.quota.description, /未设上限/, result.text);
    // 没有上限就没有「今天用了多少」可言：这是**不适用**，不是「用了 0 次」。
    assert.equal(result.body.quota.today, null);
  });
});

test("设了上限就说得出今天用了多少、还剩多少、什么时候重置", async () => {
  const quotaConfig = await loadQuotaConfig({
    env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "5" }
  });
  await withServer({ quotaConfig }, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.body.quota.configured, true, result.text);
    assert.equal(result.body.quota.today.calls.limit, 5);
    assert.equal(result.body.quota.today.calls.used, 0);
    assert.equal(result.body.quota.today.calls.remaining, 5);
    // 「什么时候恢复」这里算得出来，就不许含糊。
    assert.match(result.body.quota.today.resetsAt, /^\d{4}-\d{2}-\d{2}T/);
  });
});

// ---- 只读 ----

test("这一页改不了任何东西：POST / PUT / DELETE 一律 405", async () => {
  await withServer({}, async ({ baseUrl }) => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await fetch(`${baseUrl}/api/model-status`, { method });
      assert.equal(response.status, 405, `${method} 应当是 405`);
    }
  });
});

// ---- 界面 ----

test("状态页脚本被当作静态资源发出去，首页也引用了它", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const script = await fetch(`${baseUrl}/model-status.js`);
    assert.equal(script.status, 200, "取不到脚本，整个前端模块都起不来");
    assert.match(script.headers.get("content-type") ?? "", /javascript/);

    const page = await (await fetch(`${baseUrl}/`)).text();
    assert.match(page, /id="model-status"/, "首页要有这块界面的落点");
    // CSP 是 script-src/style-src 'self'：内联的样式与脚本一律不许有。
    assert.doesNotMatch(page, /<style[\s>]/, "不许内联样式");
    assert.doesNotMatch(page, /<script(?![^>]*\ssrc=)[^>]*>/, "不许内联脚本");
    // 动态提示要让读屏软件念得出来。
    assert.match(page, /id="model-status"[^>]*role="status"/);
    assert.match(page, /id="model-status"[^>]*aria-live="polite"/);
  });
});
