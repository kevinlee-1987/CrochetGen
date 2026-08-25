// 按 owner、按天的 LLM 成本上限（门槛 5）。
//
// 三条规矩决定了这份实现的形状，其余都是细节：
//
// 1. **上限是配置不是代码常量**。这里一个默认阈值都没有——没配就是不限，
//    但不限这件事必须在启动日志里说出来（`describeQuotaConfig`）。
//    静默的「不限」和静默的「限了」一样危险：出事时没人知道当时是哪种。
// 2. **累计值是推导出来的**（ADR-003 读时推导）。盘上只有一条条单次记录，
//    没有任何「今日已用」字段。派生状态一旦落盘，就会有一天和事实对不上，
//    而那一天没人能判断是哪份对。
// 3. **usage 是模型返回的，不是我们数的**。厂商没返回用量时，那一次的 token
//    就是**不知道**，不是 0。这两者混一起，账面会永远显得比真实便宜。
//    所以日推导出来的不是一个数，而是「已知量 + 有几次不知道」，
//    并明确标出这个已知量到底是精确值还是下界。
//
// 4. **上限靠占位生效，不靠「先查一下」**。查询与落盘之间的那段时间里，
//    并发的每一个请求都会看到同一个「还没用」，超出量于是等于并发度而与上限值无关。
//    所以真正的入口是 `reserve`：读—判断—写占位这三步不许被打断，
//    业务做完再 `settle` 结算实际发生了几笔，多占的还回去。
//
// 拒绝时必须给出**具体恢复时刻**。「稍后再试」等于让用户轮询——
// 日界是算得出来的，算不出来才叫稍后。

import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;

/**
 * 占位的存活窗口：超过这么久还没结算的占位，读时视为已释放。
 *
 * 这个窗口意味着什么，两头都得说清：
 * - **窗口内**：进程崩在结算之前的那一笔仍然占着额度。这是刻意的——那一次很可能
 *   真的打到了厂商、真的花了钱，宁可多占一会儿也不要把它当没发生过。
 * - **窗口外**：占位被当作没发生。所以一次真的花了钱、但进程在结算前就崩掉的调用，
 *   超时之后会从账上消失，上限从那一刻起重新变宽。要收窄这个口子只能缩短窗口，
 *   而窗口一旦短过一次正常调用的耗时，正在进行中的调用就会提前不占位，
 *   并发又挤得进来。这里取 15 分钟：比任何一次模型调用的超时都长得多，
 *   又短到崩溃之后不至于把人锁到日界。
 */
const RESERVATION_TTL_MS = 15 * MS_PER_MINUTE;

/** 配置文件的字段白名单。多一个字段就抛——静默丢弃过的字段，事后没人查得出来。 */
const CONFIG_FIELDS = ["maxCallsPerDay", "maxTokensPerDay", "onUnknownUsage", "utcOffsetMinutes"];
const UNKNOWN_USAGE_POLICIES = ["allow", "deny"];
const USAGE_FIELDS = ["promptTokens", "completionTokens", "totalTokens"];
/** 一次结算里，单笔调用允许出现的字段。多一个就抛，理由同配置白名单。 */
const SETTLE_CALL_FIELDS = ["kind", "provider", "model", "requestId", "usage"];

// 1.1.0 起账本里多了 reserve / settle / release 三种事件；1.0.0 写下的行没有 type，
// 读时一律当作「一次已经发生的调用」，不需要迁移。
export const USAGE_SCHEMA_VERSION = "1.1.0";

export class UsageQuotaError extends Error {
  constructor(code, message, { statusCode = null, details = null, ...options } = {}) {
    super(message, options);
    this.name = "UsageQuotaError";
    this.code = code;
    // 有些错误得有一个说得出口的对外答复（比如账本坏了）。给不出合适答复的就是 null，
    // 由翻译层决定——这里不替它编一个「看起来合理」的状态码。
    this.statusCode = statusCode;
    this.details = details;
  }
}

const isNonNegativeInteger = (value) => Number.isInteger(value) && value >= 0;

function parseLimit(raw, field) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const value = Number(String(raw).trim());
  if (!isNonNegativeInteger(value)) {
    throw new UsageQuotaError("USAGE_CONFIG_INVALID", `${field} 必须是非负整数，收到的是 ${JSON.stringify(raw)}。`);
  }
  return value;
}

/**
 * 把一份原始配置收成定型的 config 对象。
 *
 * 注意这里对「没设上限」和「上限为 0」是两个不同的答案：`null` 是不限，
 * `0` 是一次都不许调。两者都合法且含义完全相反，所以绝不能用 falsy 判断合并。
 */
function finalizeConfig(raw, source) {
  const maxCallsPerDay = parseLimit(raw.maxCallsPerDay, "maxCallsPerDay");
  const maxTokensPerDay = parseLimit(raw.maxTokensPerDay, "maxTokensPerDay");

  const offsetRaw = raw.utcOffsetMinutes;
  const utcOffsetMinutes = offsetRaw === undefined || offsetRaw === null || String(offsetRaw).trim() === ""
    ? 0
    : Number(String(offsetRaw).trim());
  if (!Number.isInteger(utcOffsetMinutes) || Math.abs(utcOffsetMinutes) >= MS_PER_DAY / MS_PER_MINUTE) {
    throw new UsageQuotaError("USAGE_CONFIG_INVALID", "utcOffsetMinutes 必须是不足一整天的整数分钟。");
  }

  let onUnknownUsage = raw.onUnknownUsage === undefined || raw.onUnknownUsage === null
    ? null
    : String(raw.onUnknownUsage).trim();
  if (onUnknownUsage !== null && !UNKNOWN_USAGE_POLICIES.includes(onUnknownUsage)) {
    throw new UsageQuotaError(
      "USAGE_CONFIG_INVALID",
      `onUnknownUsage 只能是 ${UNKNOWN_USAGE_POLICIES.join(" 或 ")}。`
    );
  }
  // 设了 token 上限，就必然会遇到「厂商这次没报用量」。那时候是放行还是拒绝，
  // 是一个只有运营方能回答的取舍——这里不替他猜，缺了就在**启动时**抛。
  if (maxTokensPerDay !== null && onUnknownUsage === null) {
    throw new UsageQuotaError(
      "USAGE_CONFIG_INVALID",
      "设了 maxTokensPerDay 就必须一并给出 onUnknownUsage：厂商没返回用量时无法证明是否在限内，放行还是拒绝必须写明。"
    );
  }
  if (maxTokensPerDay === null) onUnknownUsage = null;

  return Object.freeze({
    configured: maxCallsPerDay !== null || maxTokensPerDay !== null,
    maxCallsPerDay,
    maxTokensPerDay,
    onUnknownUsage,
    utcOffsetMinutes,
    source
  });
}

/**
 * 从环境变量或配置文件读上限。两条来源同时出现就抛——
 * 「按哪一份算」如果要靠优先级规则记住，早晚有人记错，而记错的那次不会报警。
 */
export async function loadQuotaConfig({ env = {} } = {}) {
  const filePath = env.CROCHETGEN_USAGE_LIMITS_PATH?.trim();
  const inlineKeys = [
    "CROCHETGEN_USAGE_MAX_CALLS_PER_DAY",
    "CROCHETGEN_USAGE_MAX_TOKENS_PER_DAY",
    "CROCHETGEN_USAGE_ON_UNKNOWN_USAGE",
    "CROCHETGEN_USAGE_UTC_OFFSET_MINUTES"
  ].filter((key) => env[key] !== undefined && String(env[key]).trim() !== "");

  if (filePath && inlineKeys.length > 0) {
    throw new UsageQuotaError(
      "USAGE_CONFIG_AMBIGUOUS",
      `同时给了 CROCHETGEN_USAGE_LIMITS_PATH 和 ${inlineKeys.join("、")}，无法判断该按哪一份算。`
    );
  }

  if (!filePath) {
    return finalizeConfig({
      maxCallsPerDay: env.CROCHETGEN_USAGE_MAX_CALLS_PER_DAY,
      maxTokensPerDay: env.CROCHETGEN_USAGE_MAX_TOKENS_PER_DAY,
      onUnknownUsage: env.CROCHETGEN_USAGE_ON_UNKNOWN_USAGE,
      utcOffsetMinutes: env.CROCHETGEN_USAGE_UTC_OFFSET_MINUTES
    }, inlineKeys.length > 0 ? "env" : "none");
  }

  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      // 指了一份不存在的配置，最坏的处理是当成「没配上限」照常启动。
      throw new UsageQuotaError("USAGE_CONFIG_NOT_FOUND", "找不到成本上限配置文件。", { cause: error });
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UsageQuotaError("USAGE_CONFIG_INVALID", "成本上限配置不是合法的 JSON。", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageQuotaError("USAGE_CONFIG_INVALID", "成本上限配置必须是一个对象。");
  }
  const unknown = Object.keys(parsed).filter((key) => !CONFIG_FIELDS.includes(key));
  if (unknown.length > 0) {
    throw new UsageQuotaError("USAGE_CONFIG_INVALID", `成本上限配置里有无法识别的字段：${unknown.join("、")}。`);
  }
  return finalizeConfig(parsed, "file");
}

/** 启动日志用的一行字。没设上限这件事必须说出口，所以它不返回空串。 */
export function describeQuotaConfig(config) {
  if (!config?.configured) {
    return "成本上限：**未设上限**（没有 CROCHETGEN_USAGE_LIMITS_PATH，也没有 CROCHETGEN_USAGE_MAX_* 环境变量），LLM 调用不受限。";
  }
  const parts = [
    config.maxCallsPerDay === null ? "调用次数不限" : `每天每人 ${config.maxCallsPerDay} 次`,
    config.maxTokensPerDay === null ? "token 不限" : `每天每人 ${config.maxTokensPerDay} token`
  ];
  if (config.onUnknownUsage !== null) {
    parts.push(`厂商未返回用量时${config.onUnknownUsage === "deny" ? "拒绝" : "放行"}`);
  }
  parts.push(`日界为 UTC${config.utcOffsetMinutes >= 0 ? "+" : "-"}${Math.abs(config.utcOffsetMinutes)} 分钟`);
  return `成本上限（来源：${config.source}）：${parts.join("；")}。`;
}

function assertOwner(ownerId) {
  if (typeof ownerId !== "string" || ownerId.trim() === "") {
    throw new UsageQuotaError("USAGE_OWNER_MISSING", "统计用量必须指明 owner，没有「不分人统计」这种用法。");
  }
  return ownerId;
}

/**
 * 校验并原样收下厂商返回的用量。
 *
 * `null` 表示**这次没有用量信息**，字段为 `null` 表示**这一项没有用量信息**；
 * `0` 表示**确实是 0**。这三种情况这里一个都不合并，也不替厂商补数——
 * 补出来的数会被当成事实用在账单上。
 */
function normalizeEntryUsage(usage) {
  if (usage === null || usage === undefined) return null;
  if (typeof usage !== "object" || Array.isArray(usage)) {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", "usage 只能是 null 或对象。");
  }
  const unknown = Object.keys(usage).filter((key) => !USAGE_FIELDS.includes(key));
  if (unknown.length > 0) {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", `usage 里有无法识别的字段：${unknown.join("、")}。`);
  }
  const normalized = {};
  for (const field of USAGE_FIELDS) {
    const value = usage[field];
    if (value === undefined || value === null) {
      normalized[field] = null;
      continue;
    }
    if (!isNonNegativeInteger(value)) {
      throw new UsageQuotaError("USAGE_ENTRY_INVALID", `usage.${field} 必须是非负整数或 null。`);
    }
    normalized[field] = value;
  }
  return normalized;
}

/**
 * 一条记录到底用了多少 token——**读时**推导，不落盘。
 *
 * 厂商给了总数就用总数；只给了分项就把分项相加（这仍然是厂商报的数，不是我们数的）；
 * 都没有就返回 `null`，也就是「这一次不知道」。
 */
function tokensOf(usage) {
  if (!usage) return null;
  if (usage.totalTokens !== null) return usage.totalTokens;
  if (usage.promptTokens !== null && usage.completionTokens !== null) {
    return usage.promptTokens + usage.completionTokens;
  }
  return null;
}

/**
 * 账本读不下去时的唯一出口。
 *
 * fail-closed 是对的（算不出来就不许再花钱），但「算不出来」必须有个说得出口的答复：
 * 503 + 一个能辨认的 code + 出问题的那一天与那一行。翻译层据此告诉用户
 * 「不是你的操作有问题」，告诉运维「去看这一行」。文案里只有日期和行号，
 * 不含 dataDir 的绝对路径。
 */
function corruptLog(day, line, reason, cause) {
  return new UsageQuotaError(
    "USAGE_LOG_CORRUPT",
    `用量日志 ${day}.jsonl 第 ${line} 行${reason}，无法据此判断今天用了多少。`,
    { statusCode: 503, details: { day, line }, ...(cause === undefined ? {} : { cause }) }
  );
}

function assertKind(kind) {
  if (typeof kind !== "string" || kind.trim() === "") {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", "必须说明这次调用属于哪一类（kind）。");
  }
  return kind;
}

function assertAt(at, who) {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", `${who} 的 at 必须是合法时间。`);
  }
  return at;
}

/**
 * 校验一个占位句柄。
 *
 * 结算写回的是**占位那天**的文件，所以 day 必须由句柄带着走，不能按结算时刻重算：
 * 一次跨过日界的调用若按返回时刻结算，昨天就会永远挂着一笔关不掉的占位。
 */
function assertReservation(reservation) {
  const ok = reservation
    && typeof reservation === "object"
    && typeof reservation.id === "string" && reservation.id !== ""
    && typeof reservation.ownerId === "string" && reservation.ownerId !== ""
    && typeof reservation.day === "string" && reservation.day !== ""
    && typeof reservation.kind === "string" && reservation.kind !== ""
    && Number.isInteger(reservation.count) && reservation.count >= 1;
  if (!ok) {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", "结算与释放必须带上 reserve 返回的那个占位句柄。");
  }
  return reservation;
}

/** 把一次实际发生的调用收成定型的条目。字段白名单同样是「多一个就抛」。 */
function finalizeCall(reservation, call) {
  if (!call || typeof call !== "object" || Array.isArray(call)) {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", "每一笔结算都必须是一个对象。");
  }
  const unknown = Object.keys(call).filter((key) => !SETTLE_CALL_FIELDS.includes(key));
  if (unknown.length > 0) {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", `结算条目里有无法识别的字段：${unknown.join("、")}。`);
  }
  return {
    kind: call.kind === undefined || call.kind === null ? reservation.kind : assertKind(call.kind),
    provider: call.provider ?? null,
    model: call.model ?? null,
    requestId: call.requestId ?? null,
    usage: normalizeEntryUsage(call.usage ?? null)
  };
}

/**
 * 把 settle 的入参折成「实际发生了哪几笔」。
 *
 * 两种写法，取决于调用方手上有什么：
 * - `calls`：逐条给出每一次调用。N 次调用就是 N 个元素，各报各的用量。
 * - `count` + `usage`：只知道「发生了 N 次」而给不出逐条用量时用。
 *   **count 大于 1 且 usage 非 null 直接抛**——一份用量摊到 N 笔账上就是编数字，
 *   摊出来的数字会被当成事实用在账单上。给不出逐条用量，那 N 笔就都是
 *   `usage: null`＝不知道，账面会显得偏便宜但至少诚实。
 *
 * 「概念图一次出 5 张、厂商只报一个总 usage」是这条规矩的边界，说清楚它落在哪一边：
 * **计费单位是这次请求产出了几份要付钱的东西**——web-server 的六个计费点一律
 * 按份数占、按份数结（一批 N 条图解是 N 笔，一版 N 个部件的轮廓建模是 N 笔，
 * 一次要 5 张的概念图是 5 笔）。按厂商调用次数计的话，一次请求要五张图
 * 只占一笔，上限就会被整整放大五倍。
 *
 * 但那 5 笔只有一份用量，摊到 5 笔上仍然是编数字。所以调用方的做法是：
 * 整份如实记在其中一笔上，其余几笔 `usage: null`＝**这一笔单独用了多少不知道**。
 * 加起来的总量因此是准的，`certainty` 则保守地退成下界——偏保守的那一侧，
 * 不会让人误以为还没花到。要让「一次调用 N 份产物」记得再准一点，
 * 得让条目本身能表达「这 N 笔共用一份用量」，那是账本形状的改动，不在这一层。
 */
function planSettlement(reservation, options) {
  const hasList = options.calls !== undefined;
  const hasBulk = options.count !== undefined || options.usage !== undefined;
  if (hasList && hasBulk) {
    throw new UsageQuotaError(
      "USAGE_ENTRY_INVALID",
      "settle 的 calls 与 count/usage 只能给一种，两种都给就无法判断该按哪一份记。"
    );
  }
  if (hasList) {
    if (!Array.isArray(options.calls)) {
      throw new UsageQuotaError("USAGE_ENTRY_INVALID", "settle 的 calls 必须是列表。");
    }
    return options.calls.map((call) => finalizeCall(reservation, call));
  }
  const count = options.count === undefined ? 1 : options.count;
  if (!isNonNegativeInteger(count)) {
    throw new UsageQuotaError("USAGE_ENTRY_INVALID", "settle 的 count 必须是非负整数。");
  }
  const usage = options.usage === undefined ? null : options.usage;
  if (count > 1 && usage !== null) {
    throw new UsageQuotaError(
      "USAGE_ENTRY_INVALID",
      `settle 收到 ${count} 笔调用却只有一份用量：一份用量摊到 ${count} 笔账上就是编数字，请逐条给出 calls。`
    );
  }
  return Array.from({ length: count }, () => finalizeCall(reservation, { usage }));
}

export function createUsageQuota({
  dataDir,
  config,
  now = () => new Date(),
  reservationTtlMs = RESERVATION_TTL_MS,
  idFactory = randomUUID
} = {}) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new TypeError("dataDir is required");
  }
  if (!config || typeof config !== "object") {
    throw new TypeError("config must come from loadQuotaConfig");
  }
  if (!Number.isInteger(reservationTtlMs) || reservationTtlMs < 1) {
    throw new TypeError("reservationTtlMs must be a positive integer");
  }
  const usageRoot = path.join(path.resolve(dataDir), "usage");
  const offsetMs = config.utcOffsetMinutes * MS_PER_MINUTE;

  // ownerId 是外部输入（将来可能是邮箱），绝不能进路径。哈希一下既避免了穿越，
  // 也避免了大小写与文件名非法字符这一整类问题；owner 本身写在每条记录里。
  const ownerDirectory = (ownerId) =>
    path.join(usageRoot, createHash("sha256").update(ownerId).digest("hex"));

  const dayKeyFor = (date) => new Date(date.getTime() + offsetMs).toISOString().slice(0, 10);

  /** 下一个日界。这是「何时恢复」的唯一答案来源，拒绝文案与结构化字段共用它。 */
  const resetsAtFor = (date) => {
    const shifted = date.getTime() + offsetMs;
    return new Date(Math.floor(shifted / MS_PER_DAY) * MS_PER_DAY + MS_PER_DAY - offsetMs).toISOString();
  };

  const dayFile = (ownerId, day) => path.join(ownerDirectory(ownerId), `${day}.jsonl`);

  const readDay = async (ownerId, day) => {
    let text;
    try {
      text = await readFile(dayFile(ownerId, day), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    const lines = text.split("\n");
    const entries = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim() === "") continue;
      try {
        entries.push(JSON.parse(line));
      } catch (error) {
        // 崩溃留下的半行也要报出来。静默跳过一行，等于把账少算了却不告诉任何人。
        // 带上 statusCode 与 details，让翻译层能给出「账本坏了」这个说得出口的答复，
        // 而不是把它揉进一个谁都看不懂的 INTERNAL_ERROR。
        throw corruptLog(day, index + 1, "不是合法的 JSON", error);
      }
    }
    return entries;
  };

  /**
   * 把一天的原始事件折成「实际发生的调用列表」——仍然是读时推导（ADR-003）。
   *
   * 盘上只有事件：占位、结算、释放，以及 1.0.0 时代那种直接记录。
   * 「今天用了多少」是在这里当场折出来的，一个派生字段都不落盘。
   */
  const foldDay = (entries, day, nowMs) => {
    const calls = [];
    const reservations = new Map();
    for (const [index, entry] of entries.entries()) {
      const type = entry.type ?? "call";
      if (type === "call") {
        calls.push({ usage: entry.usage ?? null, pending: false });
        continue;
      }
      if (type === "reserve") {
        reservations.set(entry.reservationId, {
          count: entry.count,
          expiresAt: entry.expiresAt,
          closed: false,
          calls: []
        });
        continue;
      }
      if (type !== "settle" && type !== "release") {
        // 认不出来的事件多半是更新版本写下的。宁可整份拒绝也不要按半懂的理解算账。
        throw corruptLog(day, index + 1, `记录类型 ${JSON.stringify(type)} 无法识别`);
      }
      const reservation = reservations.get(entry.reservationId);
      if (!reservation) {
        throw corruptLog(day, index + 1, "结算或释放记录找不到对应的占位");
      }
      if (type === "settle") {
        for (const call of entry.calls ?? []) calls.push({ usage: call.usage ?? null, pending: false });
      }
      reservation.closed = true;
    }
    for (const reservation of reservations.values()) {
      if (reservation.closed) continue;
      // 还没结算的占位：窗口内照样占着（它可能正在花钱），过了窗口就当它没发生过。
      if (Date.parse(reservation.expiresAt) <= nowMs) continue;
      for (let index = 0; index < reservation.count; index += 1) {
        calls.push({ usage: null, pending: true });
      }
    }
    return calls;
  };

  const summarize = (calls) => {
    let known = 0;
    let unknownCalls = 0;
    let pendingCalls = 0;
    for (const call of calls) {
      if (call.pending) pendingCalls += 1;
      const tokens = tokensOf(call.usage ?? null);
      if (tokens === null) unknownCalls += 1;
      else known += tokens;
    }
    return {
      known,
      unknownCalls,
      // pendingCalls 是 unknownCalls 的一个子集：正在进行中的调用用了多少 token，
      // 此刻同样是**不知道**。分出来是为了让答复说得清是「厂商没报」还是「还没回来」。
      pendingCalls,
      // 有一次说不清，今天的总额就只是下界——这个区别必须一路带到调用方，
      // 否则「没超」这个结论会被当成确定的。
      certainty: unknownCalls > 0 ? "lower-bound" : "exact"
    };
  };

  const summaryFor = async (ownerId, date) => {
    const day = dayKeyFor(date);
    const calls = foldDay(await readDay(ownerId, day), day, date.getTime());
    const tokens = summarize(calls);
    return {
      day,
      resetsAt: resetsAtFor(date),
      calls: {
        used: calls.length,
        pending: tokens.pendingCalls,
        limit: config.maxCallsPerDay,
        remaining: config.maxCallsPerDay === null ? null : Math.max(0, config.maxCallsPerDay - calls.length)
      },
      tokens: { ...tokens, limit: config.maxTokensPerDay }
    };
  };

  /**
   * 判断「再来 count 笔」允不允许。check 与 reserve 共用它，
   * 两处的判据必须是同一份代码——各写一份，早晚会有一天两边给出不同的答案。
   */
  const evaluate = (state, count) => {
    const base = { allowed: true, code: null, message: null, ...state };

    if (config.maxCallsPerDay !== null && state.calls.used + count > config.maxCallsPerDay) {
      const left = Math.max(0, config.maxCallsPerDay - state.calls.used);
      return {
        ...base,
        allowed: false,
        code: "USAGE_CALL_LIMIT_REACHED",
        // 一次要 N 笔却只剩不到 N 笔时，得说清要几笔、还剩几笔——
        // 否则用户看到「已达上限」而账面还剩两笔，只会以为是我们算错了。
        message: count === 1
          ? `今天的模型调用次数已达上限（${config.maxCallsPerDay} 次/天），配额将在 ${state.resetsAt} 恢复。`
          : `本次请求需要 ${count} 次模型调用，今天只剩 ${left} 次（上限 ${config.maxCallsPerDay} 次/天），配额将在 ${state.resetsAt} 恢复。`
      };
    }

    if (config.maxTokensPerDay !== null) {
      if (state.tokens.known >= config.maxTokensPerDay) {
        return {
          ...base,
          allowed: false,
          code: "USAGE_TOKEN_LIMIT_REACHED",
          message: `今天的 token 用量已达上限（${config.maxTokensPerDay} token/天），配额将在 ${state.resetsAt} 恢复。`
        };
      }
      if (state.tokens.certainty === "lower-bound" && config.onUnknownUsage === "deny") {
        const pending = state.tokens.pendingCalls;
        return {
          ...base,
          allowed: false,
          code: "USAGE_UNKNOWN_BLOCKED",
          // 说清是「不知道」而不是「超了」：这两件事该由不同的人去处理。
          // 其中还没回来的那几次也要单说——那一种等一等就会有答案。
          message: `今天有 ${state.tokens.unknownCalls} 次调用**厂商没有返回用量信息**${
            pending > 0 ? `（其中 ${pending} 次仍在进行中）` : ""
          }，无法证明仍在 ${config.maxTokensPerDay} token/天 的上限内，按配置拒绝。计数将在 ${state.resetsAt} 重置。`
        };
      }
    }

    return base;
  };

  // 占位必须「读—判断—写」三步连着做完，否则并发的每一次都会看到同一个 used。
  // 单进程内按 owner 串成一条 promise 链就够了——这不是分布式锁，
  // 多进程部署下各进程各占各的，这一点写在文档里，不假装它是别的东西。
  const ownerLocks = new Map();
  const withOwnerLock = (ownerId, task) => {
    const previous = ownerLocks.get(ownerId) ?? Promise.resolve();
    const result = previous.then(task, task);
    const settled = result.then(() => {}, () => {});
    ownerLocks.set(ownerId, settled);
    settled.then(() => {
      if (ownerLocks.get(ownerId) === settled) ownerLocks.delete(ownerId);
    });
    return result;
  };

  const appendEntry = async (ownerId, day, entry) => {
    const directory = ownerDirectory(ownerId);
    await mkdir(directory, { recursive: true });
    // 单行 JSON + O_APPEND：多进程各写各的一行也不会互相截断。
    await appendFile(path.join(directory, `${day}.jsonl`), `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  };

  return {
    dayKeyFor,
    resetsAtFor,

    /** 今天这位 owner 用了多少。累计值在这里当场算出来，盘上没有它。 */
    async summary({ ownerId, at = now() } = {}) {
      return summaryFor(assertOwner(ownerId), at);
    },

    /**
     * 只是**问一句**还能不能调，不占位。
     *
     * 所以它不能用来放行：查询与落盘之间隔着整个业务流程，并发的每一个请求
     * 都会在第一笔落盘之前看到同一个 used，超出量等于并发度而与上限值无关。
     * 真正的放行入口是 `reserve`。这里留着是给「还剩多少」这类只读展示用的。
     */
    async check({ ownerId, at = now(), count = 1 } = {}) {
      const owner = assertOwner(ownerId);
      return evaluate(await summaryFor(owner, at), count);
    },

    /**
     * 调模型**之前**占住 count 笔额度，占不到就当场拒绝。
     *
     * 读—判断—写在一把 owner 粒度的锁里做完，所以并发的多次调用不会各自看到 used=0。
     * 占不到就整笔拒绝，不做半截占位：批量提交只批准一半，用户得到的是一个
     * 说不清做没做的结果，比直接拒绝更难处理。
     *
     * 返回 `allowed: false` 时 `reservation` 是 null——没有额度就没有句柄，
     * 不给一个「像是拿到了」的半成品。
     */
    async reserve({ ownerId, at = now(), kind, count = 1 } = {}) {
      const owner = assertOwner(ownerId);
      assertKind(kind);
      assertAt(at, "reserve");
      if (!Number.isInteger(count) || count < 1) {
        throw new UsageQuotaError("USAGE_ENTRY_INVALID", "reserve 的 count 必须是至少为 1 的整数。");
      }
      return withOwnerLock(owner, async () => {
        const decision = evaluate(await summaryFor(owner, at), count);
        if (!decision.allowed) return { ...decision, reservation: null };
        const day = dayKeyFor(at);
        const reservation = {
          id: idFactory(),
          ownerId: owner,
          day,
          kind,
          count,
          at: at.toISOString(),
          expiresAt: new Date(at.getTime() + reservationTtlMs).toISOString()
        };
        await appendEntry(owner, day, {
          schemaVersion: USAGE_SCHEMA_VERSION,
          type: "reserve",
          reservationId: reservation.id,
          ownerId: owner,
          at: reservation.at,
          kind,
          count,
          expiresAt: reservation.expiresAt
        });
        return { ...decision, reservation };
      });
    },

    /**
     * 业务做完之后结算：实际发生了几笔就记几笔，多占的当场还回去。
     *
     * 写回的是**占位那天**的文件（句柄里的 day），不按结算时刻重算日子。
     * 迟到的结算照样记账——超时释放的是占位，不是已经花掉的钱。
     */
    async settle(reservation, options = {}) {
      const handle = assertReservation(reservation);
      const at = options.at ?? now();
      assertAt(at, "settle");
      const calls = planSettlement(handle, options);
      if (calls.length > handle.count) {
        throw new UsageQuotaError(
          "USAGE_ENTRY_INVALID",
          `结算了 ${calls.length} 笔，但只占了 ${handle.count} 笔：多出来的那几笔从来没被上限批准过。`
        );
      }
      await appendEntry(handle.ownerId, handle.day, {
        schemaVersion: USAGE_SCHEMA_VERSION,
        type: "settle",
        reservationId: handle.id,
        ownerId: handle.ownerId,
        at: at.toISOString(),
        calls
      });
      return calls;
    },

    /** 一次都没发生就整笔还回去。reason 只是给人看的，可以是 null＝没说。 */
    async release(reservation, { at = now(), reason = null } = {}) {
      const handle = assertReservation(reservation);
      assertAt(at, "release");
      await appendEntry(handle.ownerId, handle.day, {
        schemaVersion: USAGE_SCHEMA_VERSION,
        type: "release",
        reservationId: handle.id,
        ownerId: handle.ownerId,
        at: at.toISOString(),
        reason
      });
    },

    /**
     * 不经占位、直接记一笔已经发生的调用。
     *
     * 它**不受上限保护**：记的时候钱已经花了，这里只负责让账目不缺这一笔。
     * 需要拦住花钱的地方一律走 reserve/settle，不要用它当放行手段。
     * 失败的调用也要记（`usage: null`）——它同样花了时间与配额。
     */
    async record({ ownerId, at = now(), kind, usage = null, provider = null, model = null, requestId = null } = {}) {
      const owner = assertOwner(ownerId);
      assertKind(kind);
      assertAt(at, "record");
      return appendEntry(owner, dayKeyFor(at), {
        schemaVersion: USAGE_SCHEMA_VERSION,
        type: "call",
        ownerId: owner,
        at: at.toISOString(),
        kind,
        provider,
        model,
        requestId,
        usage: normalizeEntryUsage(usage)
      });
    }
  };
}
