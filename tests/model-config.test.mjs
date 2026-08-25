// 管理员可改的那部分模型配置。
//
// 这一组守的是一条边界：**key 永远不进这里。**
// 凭证仍然只从环境变量读；能填 API Key 的界面会带来三个新泄漏面
// （浏览器历史与自动填充、反向代理的访问日志、明文落盘），
// 而这条边界不靠「记得别填」守，靠**拒收**守。

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ModelConfigError,
  assertUsable,
  createModelConfigStore,
  validateModelConfig
} from "../src/model-config.mjs";

const VALID = { vendor: "deepseek", model: "some-model" };

async function withStore(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-model-config-"));
  try {
    await run({ store: createModelConfigStore({ dataDir }), dataDir });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

// ---- 那条边界 ----

test("**任何看起来像凭证的字段一律当场拒收**，而不是静默忽略", () => {
  for (const field of ["apiKey", "api_key", "key", "secret", "token", "password"]) {
    const result = validateModelConfig({ ...VALID, [field]: "sk-whatever" });
    assert.equal(result.ok, false, `${field} 应当被拒`);
    const error = result.errors.find((entry) => entry.path === field);
    assert.equal(error?.code, "CREDENTIAL_NOT_ACCEPTED_HERE", JSON.stringify(result.errors));
    // 静默忽略会让人以为 key 存进去了，于是他不再去配环境变量，
    // 而服务一直在用旧凭证——「以为配好了其实没有」。
    assert.match(error.message, /环境变量/, "要说清楚它该去哪");
  }
});

test("凭证一个字符都不会落盘——它压根没被写进去过", async () => {
  await withStore(async ({ store }) => {
    await store.write(VALID, { updatedBy: "alice" });
    const raw = await readFile(store.filePath, "utf8");
    assert.equal(raw.includes("sk-"), false);
    // 按**字段名精确**判，不按子串：`apiKeyEnv` 是环境变量**名**，
    // 它合法地存在这里（缺凭证时人要去设的正是它），而它含有 apiKey 这个子串。
    // 用子串判会把一个正确的字段冤枉成泄漏，然后有人为了让测试变绿去删掉它。
    for (const field of Object.keys(JSON.parse(raw))) {
      assert.equal(
        /^(api[-_]?key|key|secret|token|password|credential)$/i.test(field),
        false,
        `落盘的记录里出现了凭证字段 ${field}`
      );
    }
  });
});

// ---- 契约 ----

test("型号必须显式给——和注册表同一条理由：猜一个默认值等于埋一颗 404 的雷", () => {
  const result = validateModelConfig({ vendor: "deepseek" });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.path === "model"));
});

test("不认识的厂商必须自己说清端点与凭证变量名，这里不猜", () => {
  const bare = validateModelConfig({ vendor: "自建", model: "m" });
  assert.equal(bare.ok, false);
  assert.ok(bare.errors.some((entry) => entry.path === "baseUrl"));
  assert.ok(bare.errors.some((entry) => entry.path === "apiKeyEnv"));

  const complete = validateModelConfig({
    vendor: "自建", model: "m", baseUrl: "https://llm.internal/v1", apiKeyEnv: "MY_KEY"
  });
  assert.equal(complete.ok, true, JSON.stringify(complete.errors));
});

test("多出来的字段要拒绝——这份配置是契约，不是随手放东西的地方", () => {
  const result = validateModelConfig({ ...VALID, temperature: 0.7 });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, "UNKNOWN_MODEL_CONFIG_FIELD");
});

test("structuredOutput 不给时取保守的 json_object，不按厂商各猜一套能力矩阵", () => {
  assert.equal(validateModelConfig(VALID).value.structuredOutput, "json_object");
});

// ---- 保存之前先装一遍 ----

test("**装不出来就不保存**：缺凭证时拒绝，并说清该配哪个环境变量", () => {
  const error = (() => {
    try {
      assertUsable(validateModelConfig(VALID).value, {});
      return null;
    } catch (caught) {
      return caught;
    }
  })();
  assert.ok(error instanceof ModelConfigError);
  assert.equal(error.code, "LLM_CREDENTIAL_MISSING");
  assert.match(error.message, /DEEPSEEK_API_KEY/);
});

test("凭证在环境变量里时装得出来", () => {
  assert.doesNotThrow(
    () => assertUsable(validateModelConfig(VALID).value, { DEEPSEEK_API_KEY: "sk-x" })
  );
});

// ---- 落盘 ----

test("写入前再校验一遍：写盘是唯一入口，不指望每个调用方都记得先校验", async () => {
  await withStore(async ({ store }) => {
    await assert.rejects(
      () => store.write({ vendor: "deepseek" }, { updatedBy: "alice" }),
      (error) => error instanceof ModelConfigError && error.code === "MODEL_CONFIG_INVALID"
    );
  });
});

test("谁改的要留痕——改厂商会直接改变账单，出事时得答得出是谁动的", async () => {
  await withStore(async ({ store }) => {
    const written = await store.write(VALID, { updatedBy: "alice" });
    assert.equal(written.updatedBy, "alice");
    assert.match(written.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(await store.read(), written);
  });
});

test("没保存过就是 null——**不是**一份空配置", async () => {
  await withStore(async ({ store }) => {
    assert.equal(await store.read(), null);
  });
});

test("保存下来的文件坏了要说出来，不能当成「没保存过」", async () => {
  await withStore(async ({ store }) => {
    await writeFile(store.filePath, "{ 坏掉的", "utf8");
    await assert.rejects(
      () => store.read(),
      (error) => error.code === "MODEL_CONFIG_CORRUPT"
    );
  });
});

test("不认识的版本一律拒认，绝不按旧结构猜着读——猜错的方向永远是放行", async () => {
  await withStore(async ({ store }) => {
    await writeFile(store.filePath, JSON.stringify({ schemaVersion: "9.9.9", vendor: "x" }), "utf8");
    await assert.rejects(
      () => store.read(),
      (error) => error.code === "MODEL_CONFIG_SCHEMA_UNSUPPORTED"
    );
  });
});

test("清掉保存的配置就退回环境变量那一份", async () => {
  await withStore(async ({ store }) => {
    await store.write(VALID, { updatedBy: "alice" });
    assert.equal(await store.clear(), true);
    assert.equal(await store.read(), null);
    // 已经没有了再清一次不是错误，但要答得出「本来就没有」。
    assert.equal(await store.clear(), false);
  });
});
