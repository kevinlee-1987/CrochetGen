// ZIP 打包（D-11）：store 模式，不压缩，零 runtime 依赖。
//
// 为什么自研而不是引一个库：`package.json` 保持零 runtime 依赖是 Phase D 的退出门槛
// （计划 §3.5）。而项目包要装的东西——图解 JSON、装配说明、BOM、概念图 PNG——
// 里面体积最大的是已经压过的 PNG，再压一遍省不下多少；store 模式的实现只有几十行，
// 且不需要任何压缩状态机，出错的余地小得多。
//
// 全部输出必须是**确定的**：同样的条目和同一个时间戳，产出逐字节相同的 ZIP。
// 所以时间戳由调用方传入，这里绝不取当前时间——项目包要能复核，
// 「两次导出内容一样」得是可以用 diff 验证的事实。

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;

// 通用标志位 11：文件名按 UTF-8 解释。中文路径靠它才能在各家解压工具里正确显示。
const UTF8_FLAG = 0x0800;
const VERSION_NEEDED = 20;
const METHOD_STORE = 0;

// ZIP 的时间字段是 1980 年起算的 MS-DOS 格式，秒只有 2 秒精度。
const DOS_EPOCH_YEAR = 1980;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 把 ISO 时间戳转成 MS-DOS 的日期与时间字段。
 *
 * 1980 年以前的时间在这个格式里无法表示。与其悄悄截断成 1980-01-01
 * （那会让「导出时间」变成一个假的事实），不如直接拒绝。
 */
export function dosDateTime(isoTimestamp) {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    throw new TypeError("ZIP 时间戳必须是合法的 ISO-8601 时间。");
  }
  const year = parsed.getUTCFullYear();
  if (year < DOS_EPOCH_YEAR || year > DOS_EPOCH_YEAR + 127) {
    throw new RangeError(`ZIP 的时间字段只能表示 ${DOS_EPOCH_YEAR} 至 ${DOS_EPOCH_YEAR + 127} 年。`);
  }
  const date = ((year - DOS_EPOCH_YEAR) << 9)
    | ((parsed.getUTCMonth() + 1) << 5)
    | parsed.getUTCDate();
  const time = (parsed.getUTCHours() << 11)
    | (parsed.getUTCMinutes() << 5)
    // 秒是 2 秒精度：存的是秒数的一半。
    | Math.floor(parsed.getUTCSeconds() / 2);
  return { date, time };
}

class ByteWriter {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  push(bytes) {
    this.chunks.push(bytes);
    this.length += bytes.length;
  }

  uint16(value) {
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setUint16(0, value, true);
    this.push(bytes);
  }

  uint32(value) {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
    this.push(bytes);
  }

  toUint8Array() {
    const result = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }
}

const encoder = new TextEncoder();

function normalizeEntry(entry, index) {
  const name = entry?.name;
  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError(`entries[${index}].name 必须是非空路径。`);
  }
  // 反斜杠、绝对路径和 .. 都能让解压时写到目录之外。项目包是要发给别人的东西，
  // 这条不是防御性编程，是这个文件唯一的安全边界。
  if (name.includes("\\") || name.startsWith("/") || name.split("/").includes("..")) {
    throw new TypeError(`entries[${index}].name 不能是绝对路径或包含 ..：${name}`);
  }
  const data = entry.data instanceof Uint8Array
    ? entry.data
    : typeof entry.data === "string"
      ? encoder.encode(entry.data)
      : null;
  if (data === null) {
    throw new TypeError(`entries[${index}].data 必须是字符串或 Uint8Array。`);
  }
  return { name, nameBytes: encoder.encode(name), data };
}

/**
 * 打一个 store 模式的 ZIP。
 *
 * `entries`：`[{ name, data }]`，data 是字符串或 Uint8Array。
 * `modifiedAt`：所有条目共用的时间戳。由调用方传入，这里不取当前时间——
 * 同样的输入必须产出逐字节相同的 ZIP。
 */
export function createStoreZip(entries, { modifiedAt }) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new TypeError("ZIP 至少要有一个条目。");
  }
  const { date, time } = dosDateTime(modifiedAt);
  const normalized = entries.map(normalizeEntry);

  const seen = new Set();
  for (const entry of normalized) {
    if (seen.has(entry.name)) {
      // 同名条目在解压时后者覆盖前者，看起来「成功了」但少了一份文件。
      throw new TypeError(`ZIP 条目路径重复：${entry.name}`);
    }
    seen.add(entry.name);
  }

  const body = new ByteWriter();
  const central = [];

  for (const entry of normalized) {
    const offset = body.length;
    const checksum = crc32(entry.data);

    body.uint32(LOCAL_FILE_HEADER);
    body.uint16(VERSION_NEEDED);
    body.uint16(UTF8_FLAG);
    body.uint16(METHOD_STORE);
    body.uint16(time);
    body.uint16(date);
    body.uint32(checksum);
    // store 模式下压缩前后长度相同。
    body.uint32(entry.data.length);
    body.uint32(entry.data.length);
    body.uint16(entry.nameBytes.length);
    body.uint16(0);
    body.push(entry.nameBytes);
    body.push(entry.data);

    central.push({ entry, checksum, offset });
  }

  const directory = new ByteWriter();
  for (const { entry, checksum, offset } of central) {
    directory.uint32(CENTRAL_DIRECTORY_HEADER);
    directory.uint16(VERSION_NEEDED);
    directory.uint16(VERSION_NEEDED);
    directory.uint16(UTF8_FLAG);
    directory.uint16(METHOD_STORE);
    directory.uint16(time);
    directory.uint16(date);
    directory.uint32(checksum);
    directory.uint32(entry.data.length);
    directory.uint32(entry.data.length);
    directory.uint16(entry.nameBytes.length);
    directory.uint16(0);
    directory.uint16(0);
    directory.uint16(0);
    directory.uint16(0);
    // 外部属性：0o644 放在高 16 位，让 Unix 解压出来的文件权限正常。
    directory.uint32(0o100644 << 16);
    directory.uint32(offset);
    directory.push(entry.nameBytes);
  }

  const end = new ByteWriter();
  end.uint32(END_OF_CENTRAL_DIRECTORY);
  end.uint16(0);
  end.uint16(0);
  end.uint16(normalized.length);
  end.uint16(normalized.length);
  end.uint32(directory.length);
  end.uint32(body.length);
  end.uint16(0);

  const result = new Uint8Array(body.length + directory.length + end.length);
  result.set(body.toUint8Array(), 0);
  result.set(directory.toUint8Array(), body.length);
  result.set(end.toUint8Array(), body.length + directory.length);
  return result;
}
