// D-11：store 模式 ZIP。
//
// 这个文件的产出要给别人的解压工具读，所以「我自己能读回来」不算验证过。
// 真正的验证在 tests/zip-store-interop.test.mjs：用系统上的 Python `zipfile`
// 独立解一遍。这里测的是格式细节与确定性。

import assert from "node:assert/strict";
import test from "node:test";

import { createStoreZip, crc32, dosDateTime } from "../src/zip-store.mjs";

const AT = "2026-08-24T10:20:30.000Z";
const decoder = new TextDecoder();

function readUint32(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function readUint16(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, true);
}

test("CRC-32 对得上已知值", () => {
  // "123456789" 的 CRC-32 是标准测试向量。
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test("打出来的是合法 ZIP：局部头、中央目录、结尾记录齐全", () => {
  const zip = createStoreZip([{ name: "a.txt", data: "hello" }], { modifiedAt: AT });
  assert.equal(readUint32(zip, 0), 0x04034b50, "开头是局部文件头");
  assert.equal(readUint32(zip, zip.length - 22), 0x06054b50, "结尾是中央目录结束记录");
  assert.equal(readUint16(zip, zip.length - 22 + 8), 1, "条目数是 1");
});

test("store 模式：压缩方法为 0，前后长度相同", () => {
  const zip = createStoreZip([{ name: "a.txt", data: "hello" }], { modifiedAt: AT });
  assert.equal(readUint16(zip, 8), 0, "压缩方法 0 = store");
  assert.equal(readUint32(zip, 18), 5, "压缩后长度");
  assert.equal(readUint32(zip, 22), 5, "压缩前长度");
});

test("文件名按 UTF-8 存，并置上通用标志位 11", () => {
  const zip = createStoreZip([{ name: "图解/身体.json", data: "{}" }], { modifiedAt: AT });
  assert.equal(readUint16(zip, 6) & 0x0800, 0x0800, "标志位 11 必须置上，否则中文名会乱码");
  const nameLength = readUint16(zip, 26);
  const name = decoder.decode(zip.subarray(30, 30 + nameLength));
  assert.equal(name, "图解/身体.json");
});

test("相同输入产出逐字节相同的 ZIP——项目包要能用 diff 复核", () => {
  const entries = [{ name: "a.txt", data: "hello" }, { name: "b/c.json", data: "{}" }];
  const first = createStoreZip(entries, { modifiedAt: AT });
  const second = createStoreZip(entries, { modifiedAt: AT });
  assert.deepEqual([...first], [...second]);
});

test("时间戳由调用方给，不取当前时间", () => {
  const early = createStoreZip([{ name: "a.txt", data: "x" }], { modifiedAt: AT });
  const later = createStoreZip([{ name: "a.txt", data: "x" }], {
    modifiedAt: "2026-08-25T10:20:30.000Z"
  });
  assert.notDeepEqual([...early], [...later], "时间戳真的进了字节流");
});

test("MS-DOS 时间字段按 2 秒精度换算", () => {
  const { date, time } = dosDateTime("1980-01-01T00:00:00.000Z");
  assert.equal(date, (0 << 9) | (1 << 5) | 1);
  assert.equal(time, 0);
  const noon = dosDateTime("2026-08-24T12:30:31.000Z");
  assert.equal(noon.time, (12 << 11) | (30 << 5) | 15, "31 秒存成 15");
});

test("1980 年以前的时间直接拒绝，不悄悄截断成一个假时间", () => {
  assert.throws(() => dosDateTime("1979-12-31T23:59:59.000Z"), RangeError);
  assert.throws(() => dosDateTime("不是时间"), TypeError);
});

test("拒绝会写到目录之外的路径——项目包是要发给别人的东西", () => {
  for (const name of ["/etc/passwd", "../outside.txt", "a/../../b.txt", "a\\b.txt"]) {
    assert.throws(
      () => createStoreZip([{ name, data: "x" }], { modifiedAt: AT }),
      TypeError,
      `${name} 本该被拒绝`
    );
  }
  // 中间出现的 ".." 才是问题，名字里带点不是。
  assert.doesNotThrow(() => createStoreZip([{ name: "a..b.txt", data: "x" }], { modifiedAt: AT }));
});

test("同名条目直接拒绝——解压时后者覆盖前者，看起来成功了但少一份文件", () => {
  assert.throws(
    () => createStoreZip(
      [{ name: "a.txt", data: "x" }, { name: "a.txt", data: "y" }],
      { modifiedAt: AT }
    ),
    /重复/
  );
});

test("空条目列表和非法 data 都拒绝", () => {
  assert.throws(() => createStoreZip([], { modifiedAt: AT }), TypeError);
  assert.throws(() => createStoreZip([{ name: "a", data: 42 }], { modifiedAt: AT }), TypeError);
  assert.throws(() => createStoreZip([{ data: "x" }], { modifiedAt: AT }), TypeError);
});

test("二进制内容原样存放，一个字节都不动", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const zip = createStoreZip([{ name: "concept.png", data: png }], { modifiedAt: AT });
  const nameLength = readUint16(zip, 26);
  const stored = zip.subarray(30 + nameLength, 30 + nameLength + png.length);
  assert.deepEqual([...stored], [...png]);
});

test("零字节文件也是合法条目", () => {
  const zip = createStoreZip([{ name: "empty.txt", data: new Uint8Array(0) }], { modifiedAt: AT });
  assert.equal(readUint32(zip, 14), 0, "空文件的 CRC 是 0");
  assert.equal(readUint32(zip, 18), 0);
});

test("多个条目的中央目录偏移指向各自的局部头", () => {
  const zip = createStoreZip(
    [{ name: "a.txt", data: "hello" }, { name: "b.txt", data: "world!" }],
    { modifiedAt: AT }
  );
  const centralOffset = readUint32(zip, zip.length - 22 + 16);
  assert.equal(readUint32(zip, centralOffset), 0x02014b50);
  // 第一条的局部头偏移是 0。
  assert.equal(readUint32(zip, centralOffset + 42), 0);
  const firstEntryLength = 46 + readUint16(zip, centralOffset + 28);
  const secondOffset = readUint32(zip, centralOffset + firstEntryLength + 42);
  assert.equal(readUint32(zip, secondOffset), 0x04034b50, "第二条的偏移要指到一个局部头上");
});
