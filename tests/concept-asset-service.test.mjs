// 概念图服务层的记账规矩。
//
// 这一组守的是一件很容易被写漏的事：**钱是在厂商返回的那一刻花掉的**，
// 不是在整条链路做完的那一刻。所以「厂商出了图但后面落盘失败」必须照样记账，
// 而「厂商根本没被调用」必须一笔都不记。两边都错得起，账就永远对不上。

import assert from "node:assert/strict";
import test from "node:test";

import { createConceptAssetService } from "../src/concept-asset-service.mjs";
import { USAGE_NOT_APPLICABLE } from "../src/usage-quota.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

/** 只实现 generateAssets 用得到的那几个方法；多余的方法一旦被调用就该报错。 */
function makeStores({ writeAssetWithId } = {}) {
  const completed = [];
  return {
    completed,
    projectStore: {
      async readProject() {
        return {
          id: PROJECT_ID,
          status: "active",
          confirmedDesignRevision: 1,
          activeDesignRevision: 1
        };
      },
      async readDesignRevision() {
        return { name: "坐姿小狐狸", palette: [{ id: "orange", hex: "#c96832" }] };
      }
    },
    store: {
      async readGeneration() {
        return null;
      },
      async reserveGeneration() {},
      async completeGeneration(projectId, requestId, payload) {
        completed.push({ requestId, ...payload });
      },
      writeAssetWithId: writeAssetWithId
        ?? (async (projectId, id, metadata) => ({ id, ...metadata, status: "candidate" }))
    }
  };
}

/** 厂商真的返回了用量。这是**已知事实**，不许在服务层降级成「不知道」。 */
const providerReporting = (usage) => ({
  async generateConcepts({ roles = ["primary"] } = {}) {
    return {
      provider: "fake",
      model: "fixture-v1",
      promptVersion: "concept-v1",
      images: roles.map((role, index) => ({
        role,
        seed: 100 + index,
        binary: PNG,
        unclearRegions: ["占位图未表现真实造型。"]
      })),
      usage
    };
  }
});

const generate = (service, overrides = {}) =>
  service.generateAssets(PROJECT_ID, { requestId: "req-1", roles: ["primary"], ...overrides });

test("**厂商已出图、落盘失败**，抛出的错误仍要带上 providerCall——钱花了就必须记这一笔", async () => {
  const stores = makeStores({
    writeAssetWithId: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
  });
  const service = createConceptAssetService({
    ...stores,
    conceptProvider: providerReporting({ totalTokens: 1000 })
  });

  const error = await generate(service).then(
    () => assert.fail("落盘失败时不该当成功返回"),
    (thrown) => thrown
  );
  assert.equal(
    error.providerCall?.calledProvider,
    true,
    "厂商一旦真的被调用，这笔账就必须记下，无论后面落盘成不成功"
  );
  assert.deepEqual(
    error.providerCall.usage,
    { totalTokens: 1000 },
    "落盘失败也不改变厂商报的用量：它照样是已知的"
  );
});

test("**完成生成那一步失败**也一样要带上 providerCall——图已经出了", async () => {
  const stores = makeStores();
  stores.store.completeGeneration = async () => {
    throw new Error("生成记录写不进去");
  };
  const service = createConceptAssetService({
    ...stores,
    conceptProvider: providerReporting(null)
  });

  const error = await generate(service).then(
    () => assert.fail("completeGeneration 抛错时不该当成功返回"),
    (thrown) => thrown
  );
  assert.equal(error.providerCall?.calledProvider, true);
  assert.equal(error.providerCall.usage, null, "厂商没报用量就是**不知道**，不是 0");
});

test("厂商报了用量就如实带出，不许硬写成 null——把已知事实降级成「不知道」也是编数字", async () => {
  const stores = makeStores();
  const service = createConceptAssetService({
    ...stores,
    conceptProvider: providerReporting({ promptTokens: 30, completionTokens: 12, totalTokens: 42 })
  });

  const result = await generate(service);
  assert.equal(result.providerCall.calledProvider, true);
  assert.deepEqual(result.providerCall.usage, { promptTokens: 30, completionTokens: 12, totalTokens: 42 });
});

test("厂商没报用量时才是 null，且与「一个字都没发出去」的重放区分得开", async () => {
  const stores = makeStores();
  const service = createConceptAssetService({ ...stores, conceptProvider: providerReporting(null) });
  const called = await generate(service);
  assert.equal(called.providerCall.calledProvider, true);
  assert.equal(called.providerCall.usage, null);

  const replayStores = makeStores();
  replayStores.store.readGeneration = async () => ({ status: "completed", assetIds: ["a1"] });
  replayStores.store.readAsset = async (projectId, assetId) => ({ id: assetId });
  const replayService = createConceptAssetService({
    ...replayStores,
    conceptProvider: providerReporting({ totalTokens: 9 })
  });
  const replayed = await generate(replayService);
  assert.equal(replayed.providerCall.calledProvider, false, "重放一个字都没发给厂商");
  assert.equal(
    replayed.providerCall.usage,
    USAGE_NOT_APPLICABLE,
    "重放没有厂商这回事，用量是**不适用**——用 null 表示就和「厂商没报」混成一件事了"
  );
  assert.notEqual(called.providerCall.usage, replayed.providerCall.usage, "两种 null 必须分得清");
});

test("厂商根本没被调用的失败不带 providerCall——不能替用户多记一笔", async () => {
  const stores = makeStores();
  const service = createConceptAssetService({ ...stores, conceptProvider: providerReporting(null) });
  const error = await service.generateAssets(PROJECT_ID, { requestId: "", roles: ["primary"] }).then(
    () => assert.fail("空 requestId 该被拒"),
    (thrown) => thrown
  );
  assert.equal(error.providerCall, undefined, "参数校验失败一个字都没发出去，不该记成一次生成");
});

test("源码里不许再声称「概念图 provider 的返回契约里没有用量字段」——注释不许说假话", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/concept-asset-service.mjs", import.meta.url), "utf8");
  // 用 includes 而不是 doesNotMatch：失败时不要把整份源码倒进断言输出里。
  assert.equal(
    source.includes("返回契约里没有用量字段"),
    false,
    "concept-provider 的 resultFields 明确包含 usage，这句注释与实现不符"
  );
});

test("**厂商根本没被调用**时一笔都不记——provider 入参校验失败不许被算成一次生成", async () => {
  // 上一条守的是**服务层**的参数校验（空 requestId），它抛在 try 之外，天然不带 providerCall。
  // 这一条守的是另一处：requestConceptImages 里的 validateConceptProviderRequest
  // 抛在 try **里面**，和真正的厂商失败落在同一个 catch。
  // 早先那里无条件挂 calledProvider: true，于是一分钱没花也会被结算一笔——
  // 任何人都能用格式错误的请求把自己当天的配额吃光。
  // 判据只能是「厂商到底被调用了没有」，不能是「有没有抛错」。
  let providerCalled = false;
  const stores = makeStores();
  // 设计规格读出来不是对象 → provider 请求契约当场判非法，走不到厂商。
  stores.projectStore.readDesignRevision = async () => null;
  const service = createConceptAssetService({
    ...stores,
    conceptProvider: {
      async generateConcepts() {
        providerCalled = true;
        throw new Error("这一支不该被走到");
      }
    }
  });

  const error = await generate(service).then(() => null, (caught) => caught);

  assert.ok(error, "非法的 provider 入参必须抛");
  assert.equal(providerCalled, false, "厂商不该被调用");
  assert.equal(error.code, "CONCEPT_PROVIDER_INVALID_REQUEST");
  assert.equal(
    error.providerCall?.calledProvider,
    false,
    "没打到厂商就不能记成一次生成——否则用户能用格式错误的请求把配额吃光"
  );
});
