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

// ---- 管理员才能改（只改厂商与型号，key 不在这里） ----

const MULTI = { CROCHETGEN_TENANCY: "multi" };
const PASSWORD = "correct-horse-battery";

// body 只能读一次：先读成文本，再从文本解析。
// 「断言里顺手 await response.text()、后面再 .json()」是这一组踩过的坑。
async function readOnce(response) {
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
}

const put = async (baseUrl, body, headers = {}) => readOnce(await fetch(`${baseUrl}/api/model-config`, {
  method: "PUT",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body)
}));

async function login(baseUrl, username) {
  const response = await fetch(`${baseUrl}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD })
  });
  assert.equal(response.status, 200, await response.text());
  return { cookie: response.headers.getSetCookie()[0].split(";")[0] };
}

test("**不是管理员就改不了**，而且明说该怎么成为管理员", async () => {
  const { createAuth } = await import("../src/auth.mjs");
  await withServer({ generationEnv: MULTI }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "bob", password: PASSWORD });
    const bob = await login(baseUrl, "bob");
    const refused = await put(baseUrl, { vendor: "deepseek", model: "m" }, { cookie: bob.cookie });
    // 用 403 而不是跨 owner 那条 404 规矩：这条路由不属于任何人，
    // 它的存在本身不是秘密，藏起来只会让人以为「这个功能不存在」。
    assert.equal(refused.status, 403, refused.text);
    assert.equal(refused.body.code, "ADMIN_REQUIRED");
    assert.match(refused.body.message, /admin\.mjs grant/, "要说清怎么成为管理员");
  });
});

test("管理员改完**当场生效**，不用重启；状态页说得出配置来自保存的那份", async () => {
  const { createAuth } = await import("../src/auth.mjs");
  await withServer({
    generationEnv: { ...MULTI, DEEPSEEK_API_KEY: "sk-x" }
  }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "root", password: PASSWORD, role: "admin" });
    const root = await login(baseUrl, "root");

    const before = await (await fetch(`${baseUrl}/api/model-status`, { headers: { cookie: root.cookie } })).json();
    assert.equal(before.connected, false, "改之前是内置假数据");
    assert.equal(before.config.source, "env");
    assert.equal(before.canEdit, true, "管理员看得到编辑入口");

    const saved = await put(baseUrl, { vendor: "deepseek", model: "some-model" }, { cookie: root.cookie });
    assert.equal(saved.status, 200, saved.text);
    const after = saved.body;
    // 保存的响应就是新状态：不用再问一次，也就不会看到一个中间态。
    assert.equal(after.connected, true);
    assert.equal(after.provider.vendor, "deepseek");
    assert.equal(after.provider.model, "some-model");
    assert.equal(after.config.source, "stored");
    assert.equal(after.config.updatedBy, "root", "谁改的要留痕——改厂商会直接改变账单");
  });
});

test("**装不出来就不保存**：缺凭证时拒绝、指名该配哪个环境变量，且配置一个字没变", async () => {
  const { createAuth } = await import("../src/auth.mjs");
  await withServer({ generationEnv: MULTI }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "root", password: PASSWORD, role: "admin" });
    const root = await login(baseUrl, "root");

    const refused = await put(baseUrl, { vendor: "deepseek", model: "m" }, { cookie: root.cookie });
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.body.code, "LLM_CREDENTIAL_MISSING");
    assert.match(refused.body.message, /DEEPSEEK_API_KEY/);

    // 顺序反过来的话，一次手滑能把服务改成一个坏配置，而界面已经答「保存成功」了。
    const after = await (await fetch(`${baseUrl}/api/model-status`, { headers: { cookie: root.cookie } })).json();
    assert.equal(after.config.source, "env", "拒绝之后不该留下任何保存痕迹");
  });
});

test("**往这里填 key 一律被拒**，并说清它该去哪", async () => {
  await withServer({}, async ({ baseUrl }) => {
    // 单用户模式下这台机器只有一个人，他就是管理员。
    const refused = await put(baseUrl, { vendor: "deepseek", model: "m", apiKey: "sk-nope" });
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.body.fieldErrors[0].code, "CREDENTIAL_NOT_ACCEPTED_HERE");
    assert.match(refused.body.fieldErrors[0].message, /环境变量/);
  });
});

test("DELETE 退回环境变量那一份", async () => {
  await withServer({ generationEnv: { DEEPSEEK_API_KEY: "sk-x" } }, async ({ baseUrl }) => {
    const saved = await put(baseUrl, { vendor: "deepseek", model: "some-model" });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.config.source, "stored");

    const cleared = await readOnce(await fetch(`${baseUrl}/api/model-config`, { method: "DELETE" }));
    assert.equal(cleared.status, 200, cleared.text);
    const after = cleared.body;
    assert.equal(after.config.source, "env");
    assert.equal(after.connected, false, "环境变量也没配厂商，就退回内置假数据");
  });
});

test("保存下来的配置在重启之后仍然生效——改完一重启就丢了才是最气人的", async () => {
  const { startupCreativeProvider } = await import("../src/web-server.mjs");
  await withServer({ generationEnv: { DEEPSEEK_API_KEY: "sk-x" } }, async ({ baseUrl, dataDir }) => {
    await put(baseUrl, { vendor: "deepseek", model: "some-model" });
    // 模拟重启：走启动那条路径，看它选的是哪一份。
    const provider = await startupCreativeProvider({ dataDir, env: { DEEPSEEK_API_KEY: "sk-x" } });
    assert.equal(provider.describe().vendor, "deepseek");
    assert.equal(provider.describe().model, "some-model");
  });
});

// ---- 概念图那条链路也要说得出接没接 ----

test("概念图没接真的时**明说出来的是配色色块**，不是「画得不好」", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.body.concept.connected, false, result.text);
    // 它产出的是一张真的图片文件，看起来像功能在跑——所以更要说清后果。
    assert.match(result.body.concept.message, /配色色块/, result.text);
    assert.match(result.body.concept.message, /CROCHETGEN_IMAGE_MODEL/, result.text);
    assert.equal(result.body.concept.provider, null);
  });
});

test("概念图接了真的就说得出是哪一家、哪个型号", async () => {
  const { createGoogleImageProvider } = await import("../src/google-image-provider.mjs");
  const conceptProvider = createGoogleImageProvider({
    apiKey: () => "AIza-not-real",
    model: "gemini-3.1-flash-image",
    prompt: { promptVersion: "concept-v1", systemPrompt: "画图" },
    fetch: async () => { throw new Error("状态页不该调用厂商"); }
  });
  await withServer({ conceptProvider }, async ({ baseUrl }) => {
    const result = await status(baseUrl);
    assert.equal(result.body.concept.connected, true, result.text);
    assert.equal(result.body.concept.provider.vendor, "google");
    assert.equal(result.body.concept.provider.model, "gemini-3.1-flash-image");
    // 凭证一个字符都不能出现。
    assert.equal(result.text.includes("AIza-not-real"), false);
  });
});

// ---- 普通用户不该看到部署细节 ----

test("**普通用户看不到厂商与型号**——那是部署的成本结构，不是他该知道的", async () => {
  const { createAuth } = await import("../src/auth.mjs");
  await withServer({
    generationEnv: { ...MULTI, DEEPSEEK_API_KEY: "sk-x" }
  }, async ({ baseUrl, dataDir }) => {
    const auth = createAuth({ dataDir });
    await auth.createUser({ username: "root", password: PASSWORD, role: "admin" });
    await auth.createUser({ username: "bob", password: PASSWORD });
    const root = await login(baseUrl, "root");
    await put(baseUrl, { vendor: "deepseek", model: "deepseek-chat" }, { cookie: root.cookie });

    const bob = await login(baseUrl, "bob");
    const seen = await readOnce(await fetch(`${baseUrl}/api/model-status`, { headers: { cookie: bob.cookie } }));

    // 「接没接通」他要知道——那句提示是给他看的（别照着假数据白做一遍）。
    assert.equal(seen.body.connected, true, seen.text);
    assert.equal(seen.body.canEdit, false);
    // 但**接的是哪一家、哪个型号、端点在哪**跟他无关。
    assert.equal(seen.body.provider, null, seen.text);
    assert.equal(seen.text.includes("deepseek"), false, "厂商名不该出现");
    assert.equal(seen.text.includes("api.deepseek.com"), false, "端点不该出现");
    assert.equal(seen.text.includes("DEEPSEEK_API_KEY"), false, "连环境变量名也不必给他");
    // 用量是**他自己的**，照常给——那是他该知道的。
    assert.ok(Object.hasOwn(seen.body, "quota"));
  });
});

test("管理员照常看得到全部细节——收紧的是普通用户，不是把功能砍掉", async () => {
  const { createAuth } = await import("../src/auth.mjs");
  await withServer({
    generationEnv: { ...MULTI, DEEPSEEK_API_KEY: "sk-x" }
  }, async ({ baseUrl, dataDir }) => {
    await createAuth({ dataDir }).createUser({ username: "root", password: PASSWORD, role: "admin" });
    const root = await login(baseUrl, "root");
    await put(baseUrl, { vendor: "deepseek", model: "deepseek-chat" }, { cookie: root.cookie });
    const seen = await readOnce(await fetch(`${baseUrl}/api/model-status`, { headers: { cookie: root.cookie } }));
    assert.equal(seen.body.provider.vendor, "deepseek", seen.text);
    assert.equal(seen.body.provider.model, "deepseek-chat");
  });
});

// ---- 多租户下必须配成本上限 ----

test("**多租户模式下没配成本上限就拒绝启动**——免费给别人用就是你付账单", async () => {
  const { assertQuotaConfigured } = await import("../src/usage-quota.mjs");
  const error = (() => {
    try {
      assertQuotaConfigured({ configured: false, source: "none" }, "multi");
      return null;
    } catch (caught) {
      return caught;
    }
  })();
  assert.ok(error, "没配上限必须抛");
  assert.equal(error.code, "USAGE_LIMITS_REQUIRED");
  // 和「配了厂商但缺凭证就拒绝启动」是同一条理由：一个跑起来了、
  // 要到账单来了才发现没限的服务，比起不来更糟。
  assert.match(error.message, /CROCHETGEN_USAGE_/, "要说清该配哪个环境变量");
});

test("单用户本机模式不强制——那台机器上花的是你自己的钱，你知道自己在做什么", async () => {
  const { assertQuotaConfigured } = await import("../src/usage-quota.mjs");
  assert.doesNotThrow(() => assertQuotaConfigured({ configured: false, source: "none" }, "single"));
});

test("配了上限就放行", async () => {
  const { assertQuotaConfigured } = await import("../src/usage-quota.mjs");
  assert.doesNotThrow(() => assertQuotaConfigured({ configured: true, source: "env" }, "multi"));
});
