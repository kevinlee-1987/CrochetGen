// 成本上限（门槛 5）的可执行版本。
//
// 这一组测试守的不是「限流能不能跑通」，是几条更难守的规矩：
// 上限必须是配置（占位窗口也是）、拒绝必须说清何时恢复、累计值必须读时推导、
// 「厂商没告诉我们用了多少」和「这次用量是 0」必须分得清、
// 「不适用」和「不知道」也必须分得清、
// 一次调用出 N 份产物时那一份总用量既不复制 N 份也不除以 N，
// 以及一个占位只能有一条终结记录——重复结算宁可吵出来也不许静默多记一笔。

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  USAGE_NOT_APPLICABLE,
  USAGE_SCHEMA_VERSION,
  UsageQuotaError,
  createUsageQuota,
  describeQuotaConfig,
  loadQuotaConfig
} from "../src/usage-quota.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const temporaryDataDir = () => mkdtemp(path.join(os.tmpdir(), "crochetgen-usage-"));

/** 配置全部由测试显式给出——模块里不该有任何「合理默认上限」。 */
const configOf = async (values) => {
  const dataDir = await temporaryDataDir();
  const filePath = path.join(dataDir, "limits.json");
  await writeFile(filePath, JSON.stringify(values), "utf8");
  return loadQuotaConfig({ env: { CROCHETGEN_USAGE_LIMITS_PATH: filePath } });
};

const at = (iso) => new Date(iso);

test("没配上限就是不限，但必须明说「未设上限」——宁可吵也不要静默放行", async () => {
  const config = await loadQuotaConfig({ env: {} });
  assert.equal(config.configured, false);
  assert.equal(config.maxCallsPerDay, null);
  assert.equal(config.maxTokensPerDay, null);
  assert.match(describeQuotaConfig(config), /未设上限/);

  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const decision = await quota.check({ ownerId: "alice", at: at("2026-08-25T10:00:00.000Z") });
  assert.equal(decision.allowed, true);
  assert.equal(decision.calls.limit, null, "没设上限时 limit 是 null，不是某个数");
});

test("**上限是配置不是代码常量**——源码里没有任何默认阈值字面量", async () => {
  const source = await readFile(path.join(projectRoot, "src", "usage-quota.mjs"), "utf8");
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  assert.doesNotMatch(
    withoutComments,
    /(maxCallsPerDay|maxTokensPerDay)\s*[:=]\s*\d/,
    "上限一旦在代码里有默认值，改上限就变成了改代码"
  );
});

test("环境变量与配置文件两条来源给出同一份配置，且来源要记下来", async () => {
  const fromFile = await configOf({ maxCallsPerDay: 3, maxTokensPerDay: 100, onUnknownUsage: "allow" });
  const fromEnv = await loadQuotaConfig({
    env: {
      CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "3",
      CROCHETGEN_USAGE_MAX_TOKENS_PER_DAY: "100",
      CROCHETGEN_USAGE_ON_UNKNOWN_USAGE: "allow"
    }
  });
  assert.equal(fromEnv.maxCallsPerDay, fromFile.maxCallsPerDay);
  assert.equal(fromEnv.maxTokensPerDay, fromFile.maxTokensPerDay);
  assert.equal(fromEnv.source, "env");
  assert.equal(fromFile.source, "file");
});

test("两条来源同时给出就抛——不猜该听谁的", async () => {
  const dataDir = await temporaryDataDir();
  const filePath = path.join(dataDir, "limits.json");
  await writeFile(filePath, JSON.stringify({ maxCallsPerDay: 1 }), "utf8");
  await assert.rejects(
    () => loadQuotaConfig({
      env: { CROCHETGEN_USAGE_LIMITS_PATH: filePath, CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "2" }
    }),
    (error) => error instanceof UsageQuotaError && error.code === "USAGE_CONFIG_AMBIGUOUS"
  );
});

test("配置里的未知字段一律拒绝，不静默丢弃", async () => {
  await assert.rejects(
    () => configOf({ maxCallsPerDay: 1, maxRequestsPerHour: 5 }),
    (error) => error.code === "USAGE_CONFIG_INVALID" && /maxRequestsPerHour/.test(error.message)
  );
});

test("配了 token 上限却没说未知用量怎么办，加载时就抛——不知道就报错", async () => {
  await assert.rejects(
    () => configOf({ maxTokensPerDay: 100 }),
    (error) => error.code === "USAGE_CONFIG_INVALID" && /onUnknownUsage/.test(error.message)
  );
});

test("上限为 0 与「没设上限」不是同一件事", async () => {
  const zero = await configOf({ maxCallsPerDay: 0 });
  assert.equal(zero.maxCallsPerDay, 0);
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config: zero });
  const decision = await quota.check({ ownerId: "alice", at: at("2026-08-25T10:00:00.000Z") });
  assert.equal(decision.allowed, false, "上限 0 表示一次都不许调，不是不限");
});

test("超限即拒，并说明**具体**何时恢复而不是「稍后再试」", async () => {
  const config = await configOf({ maxCallsPerDay: 2 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T23:30:00.000Z");
  for (let i = 0; i < 2; i += 1) {
    await quota.record({ ownerId: "alice", at: moment, kind: "creative-suggestion", usage: null });
  }
  const decision = await quota.check({ ownerId: "alice", at: moment });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "USAGE_CALL_LIMIT_REACHED");
  assert.equal(decision.resetsAt, "2026-08-26T00:00:00.000Z");
  assert.match(decision.message, /2026-08-26T00:00:00\.000Z/, "拒绝文案必须带上恢复时刻本身");
  assert.doesNotMatch(decision.message, /稍后/);
});

test("日界随配置的时区偏移走，恢复时刻也跟着走", async () => {
  const config = await configOf({ maxCallsPerDay: 1, utcOffsetMinutes: 480 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  // UTC 的 2026-08-25T17:00Z 已经是东八区的 8-26 凌晨一点。
  const decision = await quota.check({ ownerId: "alice", at: at("2026-08-25T17:00:00.000Z") });
  assert.equal(decision.day, "2026-08-26");
  assert.equal(decision.resetsAt, "2026-08-26T16:00:00.000Z");
});

test("昨天的用量不计入今天", async () => {
  const config = await configOf({ maxCallsPerDay: 1 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  await quota.record({ ownerId: "alice", at: at("2026-08-24T10:00:00.000Z"), kind: "x", usage: null });
  const decision = await quota.check({ ownerId: "alice", at: at("2026-08-25T10:00:00.000Z") });
  assert.equal(decision.allowed, true);
  assert.equal(decision.calls.used, 0);
});

test("上限按 owner 分别算，一个人用完不影响另一个人", async () => {
  const config = await configOf({ maxCallsPerDay: 1 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.record({ ownerId: "alice", at: moment, kind: "x", usage: null });
  assert.equal((await quota.check({ ownerId: "alice", at: moment })).allowed, false);
  assert.equal((await quota.check({ ownerId: "bob", at: moment })).allowed, true);
});

test("**缺 ownerId 就抛**——没有「不分人统计」这个调用方式", async () => {
  const config = await loadQuotaConfig({ env: {} });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  for (const bad of [undefined, null, "", "   "]) {
    await assert.rejects(
      () => quota.check({ ownerId: bad, at: at("2026-08-25T10:00:00.000Z") }),
      (error) => error.code === "USAGE_OWNER_MISSING"
    );
  }
});

test("ownerId 进不了文件路径——含斜杠与 .. 的 owner 不能穿越目录", async () => {
  const config = await loadQuotaConfig({ env: {} });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const evil = "../../etc/alice";
  await quota.record({ ownerId: evil, at: at("2026-08-25T10:00:00.000Z"), kind: "x", usage: null });
  const owners = await readdir(path.join(dataDir, "usage"));
  assert.deepEqual(owners, [createHash("sha256").update(evil).digest("hex")]);
});

test("usage 逐次落盘，**累计值不另存**——盘上只有单次记录", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 900, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.record({
    ownerId: "alice", at: moment, kind: "creative-suggestion",
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
  });
  await quota.record({
    ownerId: "alice", at: moment, kind: "creative-suggestion",
    usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 }
  });

  const ownerDir = path.join(dataDir, "usage", createHash("sha256").update("alice").digest("hex"));
  const files = await readdir(ownerDir);
  assert.deepEqual(files, ["2026-08-25.jsonl"], "一天一个追加文件，没有第二份「汇总」文件");
  const lines = (await readFile(path.join(ownerDir, files[0]), "utf8")).trim().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const entry = JSON.parse(line);
    assert.equal(Object.hasOwn(entry, "cumulativeTokens"), false, "累计值是读时推导的，不许落盘");
    assert.equal(Object.hasOwn(entry, "remaining"), false);
  }
  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 2);
  assert.equal(summary.tokens.known, 18);
  assert.equal(summary.tokens.certainty, "exact");
});

test("**厂商没返回 usage** 与「用量为 0」必须分得清", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 900, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");

  const silent = await quota.record({ ownerId: "alice", at: moment, kind: "x", usage: null });
  assert.equal(silent.usage, null, "没有用量信息就存 null，绝不补一个 0");

  const zero = await quota.record({
    ownerId: "bob", at: moment, kind: "x",
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  });
  assert.equal(zero.usage.totalTokens, 0);

  const silentSummary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(silentSummary.tokens.known, 0);
  assert.equal(silentSummary.tokens.unknownCalls, 1);
  assert.equal(silentSummary.tokens.certainty, "lower-bound", "有未知用量时，已知总额只是下界");

  const zeroSummary = await quota.summary({ ownerId: "bob", at: moment });
  assert.equal(zeroSummary.tokens.known, 0);
  assert.equal(zeroSummary.tokens.unknownCalls, 0);
  assert.equal(zeroSummary.tokens.certainty, "exact", "用量确实是 0，这是知道的");
});

test("厂商只给了分项没给总数时，总数读时相加而不落盘", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 900, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const entry = await quota.record({
    ownerId: "alice", at: moment, kind: "x",
    usage: { promptTokens: 7, completionTokens: 4, totalTokens: null }
  });
  assert.equal(entry.usage.totalTokens, null, "厂商没给的数就是没给，不在落盘时替它填");
  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.tokens.known, 11);
  assert.equal(summary.tokens.certainty, "exact");
});

test("已知 token 用量超上限即拒，并说明何时恢复", async () => {
  const config = await configOf({ maxTokensPerDay: 20, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.record({
    ownerId: "alice", at: moment, kind: "x",
    usage: { promptTokens: 15, completionTokens: 10, totalTokens: 25 }
  });
  const decision = await quota.check({ ownerId: "alice", at: moment });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "USAGE_TOKEN_LIMIT_REACHED");
  assert.equal(decision.resetsAt, "2026-08-26T00:00:00.000Z");
  assert.match(decision.message, /2026-08-26T00:00:00\.000Z/);
});

test("onUnknownUsage=deny：证明不了在限内就拒，且说清是「不知道」而不是「超了」", async () => {
  const config = await configOf({ maxTokensPerDay: 100, onUnknownUsage: "deny" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.record({ ownerId: "alice", at: moment, kind: "x", usage: null });
  const decision = await quota.check({ ownerId: "alice", at: moment });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "USAGE_UNKNOWN_BLOCKED");
  assert.match(decision.message, /用量信息/);
  assert.match(decision.message, /2026-08-26T00:00:00\.000Z/);
});

test("onUnknownUsage=allow：放行，但把「这只是下界」如实带出来", async () => {
  const config = await configOf({ maxTokensPerDay: 100, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.record({ ownerId: "alice", at: moment, kind: "x", usage: null });
  const decision = await quota.check({ ownerId: "alice", at: moment });
  assert.equal(decision.allowed, true);
  assert.equal(decision.tokens.certainty, "lower-bound");
});

test("坏掉的用量日志要报出来，不静默跳过", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.record({ ownerId: "alice", at: moment, kind: "x", usage: null });
  const file = path.join(
    dataDir, "usage", createHash("sha256").update("alice").digest("hex"), "2026-08-25.jsonl"
  );
  await writeFile(file, `${await readFile(file, "utf8")}{"半行\n`, "utf8");
  await assert.rejects(
    () => quota.summary({ ownerId: "alice", at: moment }),
    (error) => error.code === "USAGE_LOG_CORRUPT" && /第 2 行/.test(error.message)
  );
});

test("record 的用量形状不合法就抛——脏数据不许进日志", async () => {
  const config = await loadQuotaConfig({ env: {} });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  for (const bad of [{ promptTokens: "10" }, { promptTokens: -1 }, { totalTokens: 1.5 }, "usage"]) {
    await assert.rejects(
      () => quota.record({ ownerId: "alice", at: moment, kind: "x", usage: bad }),
      (error) => error.code === "USAGE_ENTRY_INVALID"
    );
  }
});

// ── 占位与结算（reserve / settle / release）──────────────────────────────
//
// 「先查再记」这种写法在并发下等于没有上限：所有请求的查询都跑在第一笔记录落盘之前，
// 于是每一个都看到 used=0，超出量等于并发度而与上限值无关。下面这组守的就是这条。

test("**并发的多次占位不会各自看到 used=0**——超出量不该等于并发度", async () => {
  const config = await configOf({ maxCallsPerDay: 1 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");

  const decisions = await Promise.all(Array.from({ length: 8 }, () =>
    quota.reserve({ ownerId: "alice", at: moment, kind: "concept-image" })
  ));
  const granted = decisions.filter((decision) => decision.allowed);
  assert.equal(granted.length, 1, "上限是 1，八个并发也只能有一个拿到额度");
  assert.equal(granted[0].reservation.count, 1);
  for (const refused of decisions.filter((decision) => !decision.allowed)) {
    assert.equal(refused.code, "USAGE_CALL_LIMIT_REACHED");
    assert.equal(refused.reservation, null, "没拿到额度就没有占位，不给一个半吊子的句柄");
  }
});

test("占位当场就算进用量——不必等业务做完，后来的请求立刻看得见", async () => {
  const config = await configOf({ maxCallsPerDay: 2 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");

  await quota.reserve({ ownerId: "alice", at: moment, kind: "x" });
  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 1);
  assert.equal(summary.calls.pending, 1, "还没结算的那一笔要能被认出来是「在飞」");
  assert.equal(
    summary.tokens.certainty,
    "lower-bound",
    "正在进行中的调用用了多少 token 是**不知道**，不是 0"
  );
});

test("占位 N 笔、只发生了 M 笔，结算后多占的 N-M 笔立刻还回去", async () => {
  const config = await configOf({ maxCallsPerDay: 5 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");

  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "pattern", count: 3 });
  assert.equal(decision.allowed, true);
  assert.equal((await quota.summary({ ownerId: "alice", at: moment })).calls.used, 3);

  await quota.settle(decision.reservation, {
    at: moment,
    calls: [
      { usage: { totalTokens: 10 } },
      { usage: null }
    ]
  });
  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 2, "只发生两次就只记两笔，第三笔占位自动释放");
  assert.equal(summary.calls.pending, 0);
  assert.equal(summary.tokens.known, 10);
  assert.equal(summary.tokens.unknownCalls, 1, "第二笔厂商没报用量，仍然是「不知道」");
});

test("一次都没发生就释放整笔占位，账上一笔都不留", async () => {
  const config = await configOf({ maxCallsPerDay: 2 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");

  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "x", count: 2 });
  await quota.release(decision.reservation, { at: moment, reason: "请求在调用厂商之前就被拒了" });
  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 0);
  assert.equal((await quota.check({ ownerId: "alice", at: moment })).allowed, true);
});

test("**崩溃留下的占位超时后视为释放**——没人结算的占位不能永远占着配额", async () => {
  const config = await configOf({ maxCallsPerDay: 1 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config, reservationTtlMs: 60_000 });
  const reservedAt = at("2026-08-25T10:00:00.000Z");
  await quota.reserve({ ownerId: "alice", at: reservedAt, kind: "x" });

  assert.equal(
    (await quota.check({ ownerId: "alice", at: at("2026-08-25T10:00:59.000Z") })).allowed,
    false,
    "还在窗口内就仍然占着——这段时间里它可能真的在花钱"
  );
  assert.equal(
    (await quota.check({ ownerId: "alice", at: at("2026-08-25T10:01:01.000Z") })).allowed,
    true,
    "过了窗口就当它没发生：崩溃留下的占位不该把人锁到日界"
  );
});

test("迟到的结算照样记账——超时释放的是占位，不是已经花掉的钱", async () => {
  const config = await configOf({ maxCallsPerDay: 3 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config, reservationTtlMs: 60_000 });
  const reservedAt = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: reservedAt, kind: "x" });
  const late = at("2026-08-25T10:05:00.000Z");
  await quota.settle(decision.reservation, { at: late, calls: [{ usage: { totalTokens: 7 } }] });

  const summary = await quota.summary({ ownerId: "alice", at: late });
  assert.equal(summary.calls.used, 1);
  assert.equal(summary.tokens.known, 7);
});

test("跨日界的一次调用算在**占位那天**，不会在昨天留下一笔关不掉的占位", async () => {
  const config = await configOf({ maxCallsPerDay: 3 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const before = at("2026-08-25T23:59:50.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: before, kind: "x" });
  const after = at("2026-08-26T00:00:10.000Z");
  await quota.settle(decision.reservation, { at: after, calls: [{ usage: { totalTokens: 5 } }] });

  const yesterday = await quota.summary({ ownerId: "alice", at: before });
  assert.equal(yesterday.calls.used, 1);
  assert.equal(yesterday.calls.pending, 0, "结算必须落回占位那天，否则昨天永远挂着一笔在飞的账");
  assert.equal(yesterday.tokens.known, 5);
  const today = await quota.summary({ ownerId: "alice", at: after });
  assert.equal(today.calls.used, 0);
});

test("**count 大于 1 且 usage 非 null 直接抛**——说不清是各用这么多还是一共这么多，猜哪边都是编数字", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "pattern", count: 3 });

  await assert.rejects(
    () => quota.settle(decision.reservation, { at: moment, count: 3, usage: { totalTokens: 90 } }),
    // 报错要把「共用一份该怎么写」直接给出来，不然调用方只会退回去自己摊。
    (error) => error.code === "USAGE_ENTRY_INVALID"
      && /编数字/.test(error.message)
      && /count: 3/.test(error.message)
  );
  // 逐条报就没问题：那不是摊派，是各报各的。
  await quota.settle(decision.reservation, {
    at: moment,
    calls: [{ usage: { totalTokens: 30 } }, { usage: { totalTokens: 30 } }, { usage: { totalTokens: 30 } }]
  });
  assert.equal((await quota.summary({ ownerId: "alice", at: moment })).tokens.known, 90);
});

test("给不出逐条用量时可以只报「发生了 N 次」，N 笔都记成不知道", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 900, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "pattern", count: 4 });
  await quota.settle(decision.reservation, { at: moment, count: 4, usage: null });

  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 4);
  assert.equal(summary.tokens.unknownCalls, 4);
  assert.equal(summary.tokens.known, 0);
  assert.equal(summary.tokens.certainty, "lower-bound");
});

test("一笔账配一份总用量，没有任何摊派——count 为 1 时厂商报的那份如实记在这一笔上", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 9000, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "concept-image" });
  assert.equal(decision.reservation.count, 1, "要几笔由调用方按产出份数决定，这里要的是一笔");
  await quota.settle(decision.reservation, { at: moment, count: 1, usage: { totalTokens: 1000 } });

  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 1);
  assert.equal(summary.tokens.known, 1000, "一笔账配一份总用量，没有任何摊派");
  assert.equal(summary.tokens.certainty, "exact");
});

test("一次要 N 笔而只剩不到 N 笔时整笔拒绝，并说清缺多少——不做半截占位", async () => {
  const config = await configOf({ maxCallsPerDay: 5 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T20:00:00.000Z");
  const first = await quota.reserve({ ownerId: "alice", at: moment, kind: "pattern", count: 3 });
  assert.equal(first.allowed, true);

  const second = await quota.reserve({ ownerId: "alice", at: moment, kind: "pattern", count: 3 });
  assert.equal(second.allowed, false);
  assert.equal(second.code, "USAGE_CALL_LIMIT_REACHED");
  assert.match(second.message, /3/, "要几笔得说出来");
  assert.match(second.message, /2/, "还剩几笔也得说出来");
  assert.match(second.message, /2026-08-26T00:00:00\.000Z/, "何时恢复照样是具体时刻");
  assert.equal((await quota.summary({ ownerId: "alice", at: moment })).calls.used, 3, "被拒的请求不留下半截占位");
});

test("结算条数不能超过占位条数——超出的部分从来没被上限批准过", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "pattern", count: 2 });
  await assert.rejects(
    () => quota.settle(decision.reservation, { at: moment, calls: [{ usage: null }, { usage: null }, { usage: null }] }),
    (error) => error.code === "USAGE_ENTRY_INVALID"
  );
});

test("两种结算写法混着给就抛——不猜该听哪一份", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "pattern", count: 2 });
  await assert.rejects(
    () => quota.settle(decision.reservation, { at: moment, calls: [{ usage: null }], count: 2 }),
    (error) => error.code === "USAGE_ENTRY_INVALID"
  );
});

test("占位与结算沿用同一套 owner 隔离，别人的占位不占我的额度", async () => {
  const config = await configOf({ maxCallsPerDay: 1 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.reserve({ ownerId: "alice", at: moment, kind: "x" });
  assert.equal((await quota.reserve({ ownerId: "bob", at: moment, kind: "x" })).allowed, true);
});

test("**账本坏了要有一个说得出口的出口**——不能只剩一个 INTERNAL_ERROR", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  await quota.record({ ownerId: "alice", at: moment, kind: "x", usage: null });
  const file = path.join(
    dataDir, "usage", createHash("sha256").update("alice").digest("hex"), "2026-08-25.jsonl"
  );
  await writeFile(file, `${await readFile(file, "utf8")}{"半行\n`, "utf8");

  const error = await quota.check({ ownerId: "alice", at: moment }).then(
    () => assert.fail("账本坏了不该照常放行"),
    (thrown) => thrown
  );
  assert.equal(error.code, "USAGE_LOG_CORRUPT");
  assert.equal(error.statusCode, 503, "这是「暂时算不出来」而不是「服务器内部错误」");
  assert.equal(error.details.day, "2026-08-25");
  assert.equal(error.details.line, 2);
  assert.doesNotMatch(error.message, /[A-Za-z]:\\|\//, "对外的话里不能出现 dataDir 的路径");
});

test("结算记录找不到对应的占位也算账本坏了，不静默当成一笔新账", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "x" });
  const file = path.join(
    dataDir, "usage", createHash("sha256").update("alice").digest("hex"), "2026-08-25.jsonl"
  );
  // 只留结算、抹掉占位，模拟日志被截断或被人手改过。
  const settled = { schemaVersion: "1.1.0", type: "settle", reservationId: decision.reservation.id, calls: [] };
  await writeFile(file, `${JSON.stringify(settled)}\n`, "utf8");
  await assert.rejects(
    () => quota.summary({ ownerId: "alice", at: moment }),
    (error) => error.code === "USAGE_LOG_CORRUPT"
  );
});


// ---------------------------------------------------------------- M3：一次调用出 N 份产物

/** 直接读盘上那一天的原始行。账本形状本身就是被守的东西，不能只看推导结果。 */
const ledgerLines = async (dataDir, ownerId, day) => {
  const file = path.join(
    dataDir, "usage", createHash("sha256").update(ownerId).digest("hex"), `${day}.jsonl`
  );
  const text = await readFile(file, "utf8");
  return { text, entries: text.trim().split("\n").map((line) => JSON.parse(line)) };
};

test("**一次调用出 N 份产物、厂商只报一份总用量**：总量精确，且这 N 笔不退化成「不知道」", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 9000, onUnknownUsage: "deny" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "concept-image", count: 3 });
  await quota.settle(decision.reservation, {
    at: moment,
    calls: [{ count: 3, usage: { totalTokens: 900 } }]
  });

  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 3, "三份产物仍然是三笔，计费口径不变");
  assert.equal(summary.tokens.known, 900, "一份用量只算一次，总量仍然精确");
  assert.equal(summary.tokens.unknownCalls, 0, "「这三笔一共用了多少」是知道的，不许退成不知道");
  assert.equal(summary.tokens.certainty, "exact");
  // 这正是修之前的洞：deny 部署里，一次多图生成会把同一个 owner 后面的调用全挡掉。
  const next = await quota.reserve({ ownerId: "alice", at: moment, kind: "concept-image", count: 1 });
  assert.equal(next.allowed, true, "共用用量是已知的，不该触发 USAGE_UNKNOWN_BLOCKED");
});

test("共用的那份用量在账上只有一份——绝不除以 N 摊到每笔上", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "concept-image", count: 3 });
  await quota.settle(decision.reservation, { at: moment, calls: [{ count: 3, usage: { totalTokens: 900 } }] });

  const { text, entries } = await ledgerLines(dataDir, "alice", "2026-08-25");
  const settled = entries.find((entry) => entry.type === "settle");
  assert.equal(settled.calls.length, 1, "三份产物共用一份用量，就是一条 count=3 的记录");
  assert.equal(settled.calls[0].count, 3);
  assert.equal(settled.calls[0].usage.totalTokens, 900);
  assert.equal(text.includes("300"), false, "900÷3 这种数字是编出来的，账上不许出现");
});

test("共用条目的 count 同样受占位约束——三笔占位记不下四份产物", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "concept-image", count: 3 });
  await assert.rejects(
    () => quota.settle(decision.reservation, { at: moment, calls: [{ count: 4, usage: null }] }),
    (error) => error.code === "USAGE_ENTRY_INVALID"
  );
  assert.equal(
    (await quota.summary({ ownerId: "alice", at: moment })).calls.pending,
    3,
    "被拒的结算一个字都不该落盘"
  );
});

test("条目的 count 必须是至少为 1 的整数——半笔账、零笔账都不是账", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "x", count: 3 });
  for (const bad of [0, -1, 1.5, "3"]) {
    await assert.rejects(
      () => quota.settle(decision.reservation, { at: moment, calls: [{ count: bad, usage: null }] }),
      (error) => error.code === "USAGE_ENTRY_INVALID",
      `count=${JSON.stringify(bad)} 不该被收下`
    );
  }
});

test("盘上写着不合法的 count 就整份拒绝——不按半懂的理解算账", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "x", count: 2 });
  const file = path.join(
    dataDir, "usage", createHash("sha256").update("alice").digest("hex"), "2026-08-25.jsonl"
  );
  const broken = {
    schemaVersion: USAGE_SCHEMA_VERSION,
    type: "settle",
    reservationId: decision.reservation.id,
    calls: [{ count: "两笔", usage: null }]
  };
  await writeFile(file, `${await readFile(file, "utf8")}${JSON.stringify(broken)}\n`, "utf8");
  await assert.rejects(
    () => quota.summary({ ownerId: "alice", at: moment }),
    (error) => error.code === "USAGE_LOG_CORRUPT"
  );
});

// ---------------------------------------------------------------- M4：不适用 ≠ 不知道

test("**「不适用」与「不知道」必须分得清**——本机跑的活儿没有厂商，token 用量不适用", async () => {
  const config = await configOf({ maxCallsPerDay: 99, maxTokensPerDay: 9000, onUnknownUsage: "deny" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "part-shape-model", count: 24 });
  await quota.settle(decision.reservation, {
    at: moment,
    calls: [{ count: 24, usage: USAGE_NOT_APPLICABLE }]
  });

  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 24, "本机建模照样按份数计次");
  assert.equal(summary.tokens.known, 0);
  assert.equal(summary.tokens.unknownCalls, 0, "这不是「厂商没报」，是这条链路上根本没有厂商");
  assert.equal(summary.tokens.notApplicableCalls, 24);
  assert.equal(summary.tokens.certainty, "exact", "没有厂商就没有说不清的用量，总额仍然是精确的");
  // deny 部署里，一次 24 个部件的建模不该把当天剩下的调用全挡掉。
  const next = await quota.reserve({ ownerId: "alice", at: moment, kind: "creative-suggestion", count: 1 });
  assert.equal(next.allowed, true);
});

test("「不适用」在盘上有自己的写法，读回来也不会变成 null", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 900, onUnknownUsage: "deny" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const entry = await quota.record({
    ownerId: "alice", at: moment, kind: "part-shape-model", usage: USAGE_NOT_APPLICABLE
  });
  assert.equal(entry.usage, USAGE_NOT_APPLICABLE);
  const { entries } = await ledgerLines(dataDir, "alice", "2026-08-25");
  assert.equal(entries[0].usage, USAGE_NOT_APPLICABLE, "盘上写的就是「不适用」，不是 null");

  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.tokens.unknownCalls, 0);
  assert.equal(summary.tokens.notApplicableCalls, 1);
  assert.equal(summary.tokens.certainty, "exact");
});

test("usage 只能是 null、「不适用」或一份用量对象——别的字符串一律抛", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  for (const bad of ["not_applicable", "unknown", "", 0]) {
    await assert.rejects(
      () => quota.record({ ownerId: "alice", at: moment, kind: "x", usage: bad }),
      (error) => error.code === "USAGE_ENTRY_INVALID",
      `usage=${JSON.stringify(bad)} 不该被当成「不适用」收下`
    );
  }
});

// ---------------------------------------------------------------- M5：重复结算

test("**同一个占位结算两次要吵出来**——绝不静默多记一笔", async () => {
  const config = await configOf({ maxCallsPerDay: 9, maxTokensPerDay: 900, onUnknownUsage: "allow" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "x", count: 1 });
  await quota.settle(decision.reservation, { at: moment, calls: [{ usage: { totalTokens: 10 } }] });
  await assert.rejects(
    () => quota.settle(decision.reservation, { at: moment, calls: [{ usage: { totalTokens: 10 } }] }),
    (error) => error.code === "USAGE_RESERVATION_ALREADY_CLOSED"
  );
  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 1, "重复结算不能变成两笔");
  assert.equal(summary.tokens.known, 10, "更不能把这份用量算两遍");
});

test("先 release 后 settle 也不许再记账——已经还回去的占位不是一笔待结算的账", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "x", count: 2 });
  await quota.release(decision.reservation, { at: moment, reason: "没打到厂商" });
  await assert.rejects(
    () => quota.settle(decision.reservation, { at: moment, calls: [{ usage: null }] }),
    (error) => error.code === "USAGE_RESERVATION_ALREADY_CLOSED"
  );
  assert.equal((await quota.summary({ ownerId: "alice", at: moment })).calls.used, 0);
});

test("结算之后再释放同样要吵出来——一个占位只能有一条终结记录", async () => {
  const config = await configOf({ maxCallsPerDay: 9 });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "x", count: 1 });
  await quota.settle(decision.reservation, { at: moment, calls: [{ usage: null }] });
  await assert.rejects(
    () => quota.release(decision.reservation, { at: moment, reason: "兜底又释放了一次" }),
    (error) => error.code === "USAGE_RESERVATION_ALREADY_CLOSED"
  );
  assert.equal((await quota.summary({ ownerId: "alice", at: moment })).calls.used, 1, "已经花掉的钱不许被释放抹掉");
});

// ---------------------------------------------------------------- M6：占位有效期可配

test("**占位有效期是配置不是代码常量**——配置里给多久就是多久", async () => {
  const config = await configOf({ maxCallsPerDay: 1, reservationTtlMs: 60_000 });
  assert.equal(config.reservationTtlMs, 60_000);
  const dataDir = await temporaryDataDir();
  // 注意这里**没有**给 createUsageQuota 传 reservationTtlMs：窗口只从配置来。
  const quota = createUsageQuota({ dataDir, config });
  await quota.reserve({ ownerId: "alice", at: at("2026-08-25T10:00:00.000Z"), kind: "x" });
  assert.equal(
    (await quota.check({ ownerId: "alice", at: at("2026-08-25T10:00:59.000Z") })).allowed,
    false,
    "配置的窗口内照样占着"
  );
  assert.equal(
    (await quota.check({ ownerId: "alice", at: at("2026-08-25T10:01:01.000Z") })).allowed,
    true,
    "配置的窗口一过就当它没发生"
  );
});

test("没配占位有效期时用默认值，而默认是多少必须在启动日志里说出来", async () => {
  const configured = await configOf({ maxCallsPerDay: 1 });
  assert.equal(configured.reservationTtlMs, null, "没配就是没配，不在配置里替它填一个数");
  assert.match(describeQuotaConfig(configured), /占位有效期 900000 毫秒（默认）/);

  const explicit = await configOf({ maxCallsPerDay: 1, reservationTtlMs: 60_000 });
  assert.match(describeQuotaConfig(explicit), /占位有效期 60000 毫秒/);
  assert.doesNotMatch(describeQuotaConfig(explicit), /默认/);
});

test("占位有效期也能由环境变量给，且与配置文件同时出现照样抛", async () => {
  const config = await loadQuotaConfig({
    env: { CROCHETGEN_USAGE_MAX_CALLS_PER_DAY: "3", CROCHETGEN_USAGE_RESERVATION_TTL_MS: "60000" }
  });
  assert.equal(config.reservationTtlMs, 60_000);

  const dataDir = await temporaryDataDir();
  const filePath = path.join(dataDir, "limits.json");
  await writeFile(filePath, JSON.stringify({ maxCallsPerDay: 3 }), "utf8");
  await assert.rejects(
    () => loadQuotaConfig({
      env: { CROCHETGEN_USAGE_LIMITS_PATH: filePath, CROCHETGEN_USAGE_RESERVATION_TTL_MS: "60000" }
    }),
    (error) => error.code === "USAGE_CONFIG_AMBIGUOUS"
  );
});

test("不合法的占位有效期在启动时就抛——不静默换成默认值", async () => {
  for (const bad of [0, -1, 1.5, "十五分钟", 24 * 60 * 60 * 1000 + 1]) {
    await assert.rejects(
      () => configOf({ maxCallsPerDay: 1, reservationTtlMs: bad }),
      (error) => error.code === "USAGE_CONFIG_INVALID",
      `reservationTtlMs=${JSON.stringify(bad)} 不该被收下`
    );
  }
});

test("「不适用」不受「一份用量说不清怎么分」那条规矩管——没有厂商就没有可分的东西", async () => {
  const config = await configOf({ maxCallsPerDay: 99, maxTokensPerDay: 900, onUnknownUsage: "deny" });
  const dataDir = await temporaryDataDir();
  const quota = createUsageQuota({ dataDir, config });
  const moment = at("2026-08-25T10:00:00.000Z");
  const decision = await quota.reserve({ ownerId: "alice", at: moment, kind: "part-shape-model", count: 24 });
  // 只知道「发生了 24 份」的那种写法：换成一份用量数字会被拒，换成「不适用」不会——
  // 24 份产物各自都不适用是事实，不是把一个数分成 24 份。
  await quota.settle(decision.reservation, { at: moment, count: 24, usage: USAGE_NOT_APPLICABLE });

  const summary = await quota.summary({ ownerId: "alice", at: moment });
  assert.equal(summary.calls.used, 24);
  assert.equal(summary.tokens.notApplicableCalls, 24);
  assert.equal(summary.tokens.unknownCalls, 0);
  assert.equal(summary.tokens.certainty, "exact");
});
