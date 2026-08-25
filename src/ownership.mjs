// 租户维度的最小内核：只回答「这条记录是谁的」和「当前是不是多租户」。
//
// 单独成一个模块，是为了让四处「列全部」共用同一个 assertOwnerId——
// 归属校验一旦被复制成四份，迟早会有一份写得不一样，而那一份就是泄漏口。
// 这里不碰 fs、不读 process.env、不认识 HTTP：模式由调用方显式传进来，
// 环境变量到模式的翻译只发生在 resolveOwnershipMode 一处，且只在启动入口调一次。
// 这样测试可以直接构造 { mode: "multi" }，不必污染全局环境。

// 本机单用户模式下所有记录的归属。
// 取这个刺眼的写法而不是 "local"，是因为它会被写进 job.json / project.json：
// 万一将来切到多租户，一眼能看出这条记录来自单用户时代，而不会跟某个真实用户名撞上。
export const LOCAL_OWNER_ID = "__local__";

const SINGLE = "single";
const MULTI = "multi";

// 环境变量名只在这里出现一次；错误文案里带上它，是为了让部署的人知道该改哪个变量。
const TENANCY_ENV_KEY = "CROCHETGEN_TENANCY";

export class OwnershipError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "OwnershipError";
    // code 供上层把归属问题映射成 404（而不是 403：403 会泄漏「这个 id 存在」）。
    this.code = code;
    this.details = details;
  }
}

// 把环境变量翻译成模式。认不出的值一律报错——
// 悄悄退回 single 等于在部署写错一个字母时把租户隔离整个关掉，而且没人会发现。
export function resolveOwnershipMode(env = {}) {
  const raw = env?.[TENANCY_ENV_KEY];
  if (raw === undefined || raw === null) return SINGLE;
  if (typeof raw !== "string") {
    throw new OwnershipError(
      "TENANCY_MODE_INVALID",
      `${TENANCY_ENV_KEY} 必须是字符串，当前是 ${typeof raw}。`
    );
  }
  const value = raw.trim().toLowerCase();
  // 没设＝没设：空字符串按未设置处理，保持「不设租户环境变量就与现在完全一致」。
  if (value === "") return SINGLE;
  if (value === SINGLE || value === MULTI) return value;
  throw new OwnershipError(
    "TENANCY_MODE_INVALID",
    `${TENANCY_ENV_KEY} 只接受 "single" 或 "multi"，当前是 ${JSON.stringify(raw)}。`,
    { value: raw }
  );
}

function requireMode(options) {
  const mode = options?.mode;
  if (mode !== SINGLE && mode !== MULTI) {
    throw new OwnershipError(
      "TENANCY_MODE_INVALID",
      `归属判断必须显式给出 mode（"single" 或 "multi"），当前是 ${JSON.stringify(mode ?? null)}。`
    );
  }
  return mode;
}

// 校验「调用方给的 ownerId」。四处枚举入口都从这里过一遍，
// 于是「不传 ownerId」就不是一种能编译通过的调用方式，而不是一条要靠人记住的纪律。
export function assertOwnerId(ownerId) {
  if (typeof ownerId !== "string") {
    throw new OwnershipError(
      "OWNER_ID_REQUIRED",
      `缺少 ownerId：列表与按 id 读取都必须指明是谁的，没有「不过滤」这种调用方式（当前是 ${JSON.stringify(ownerId ?? null)}）。`
    );
  }
  if (ownerId.trim() === "") {
    throw new OwnershipError("OWNER_ID_REQUIRED", "ownerId 不能是空白字符串。");
  }
  if (ownerId !== ownerId.trim()) {
    // 允许带空白会让同一个人有两个 id，过滤就会漏；宁可在入口报错。
    throw new OwnershipError("OWNER_ID_INVALID", "ownerId 首尾不能有空白。");
  }
  return ownerId;
}

// 把记录上的归属读成三态。这三态**不能**用一个 null 兼表，
// 因为「不知道」在单用户模式下是可读的，「不属于任何人」在哪种模式下都不可读。
//   owner   —— 记录里写了 ownerId
//   unknown —— 没有 ownerId 字段：多租户之前写下的老数据，归属未知
//   none    —— 显式 ownerId: null：写的时候就断定它不属于任何人
export function classifyOwnership(record) {
  if (record === null || typeof record !== "object") {
    throw new OwnershipError(
      "OWNER_RECORD_INVALID",
      `归属只能从一条记录对象上读，当前是 ${JSON.stringify(record ?? null)}。`
    );
  }
  if (!Object.hasOwn(record, "ownerId")) {
    return { kind: "unknown", ownerId: null };
  }
  const ownerId = record.ownerId;
  if (ownerId === null) {
    return { kind: "none", ownerId: null };
  }
  if (typeof ownerId !== "string" || ownerId.trim() === "") {
    // 坏数据要吵，不要静默当成「不知道」——那会让一条写坏的记录悄悄变成公开数据。
    throw new OwnershipError(
      "OWNER_ID_INVALID",
      `记录里的 ownerId 必须是非空字符串或 null，当前是 ${JSON.stringify(ownerId)}。`,
      { ownerId }
    );
  }
  return { kind: "owner", ownerId };
}

export function ownerOf(record, options) {
  const mode = requireMode(options);
  const classified = classifyOwnership(record);

  if (classified.kind === "owner") return classified.ownerId;

  if (classified.kind === "none") {
    throw new OwnershipError(
      "OWNER_NOT_APPLICABLE",
      "这条记录写的是「不属于任何人」，不能当成谁的数据来读。"
    );
  }

  // kind === "unknown"
  if (mode === SINGLE) {
    // 这不是猜：单用户本机应用写下的记录，只可能是这台机器的使用者的。
    return LOCAL_OWNER_ID;
  }
  throw new OwnershipError(
    "OWNER_MISSING",
    "这条记录早于多租户，没有记归属。多租户模式下不会默认归给任何人，需要人工指派后才能访问。"
  );
}

// 只回答「是不是同一个 owner」，归属读不出来时一律 false 而不是抛：
// 列表要能把读不出归属的记录跳过并在 diagnostics 里指名报出来，不该整份列表挂掉。
export function sameOwner(record, ownerId, options) {
  const expected = assertOwnerId(ownerId);
  const mode = requireMode(options);
  try {
    return ownerOf(record, { mode }) === expected;
  } catch (error) {
    if (error instanceof OwnershipError) return false;
    throw error;
  }
}
