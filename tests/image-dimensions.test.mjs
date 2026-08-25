// 从图片文件头读宽高，用来挡解压炸弹。
//
// 这一组守的是一件字节上限拦不住的事：一张 8MB 的 PNG 可以声明 30000×30000，
// 解开就是几十亿像素，而等到解码时内存已经没了。
// 所以要在**任何解码发生之前**，只读头部那几十个字节就把它拒掉。
//
// 测试用的是**手工拼的头部**而不是真图片：要测的正是「解析器怎么读这几个字节」，
// 而一张真图片反而让人看不出宽高到底写在哪一位上。

import assert from "node:assert/strict";
import test from "node:test";

import { readImageDimensions } from "../src/image-dimensions.mjs";

/** PNG：8 字节签名 + 长度 + "IHDR" + 宽高各一个大端 uint32。 */
function png(width, height) {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

/** JPEG：SOI + 一段任意的 APP0 + SOF0，宽高在 SOF0 的 +5 / +7。 */
function jpeg(width, height, { marker = 0xc0, decoy = false } = {}) {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (decoy) {
    // DHT（0xC4）**不是** SOF。只判 0xC0..0xCF 的解析器会在这里读出乱七八糟的尺寸。
    const dht = Buffer.alloc(2 + 12);
    dht.writeUInt16BE(0xffc4, 0);
    dht.writeUInt16BE(12, 2);
    dht.writeUInt16BE(9999, 5);
    dht.writeUInt16BE(9999, 7);
    parts.push(dht);
  }
  const sof = Buffer.alloc(2 + 9);
  sof.writeUInt16BE(0xff00 | marker, 0);
  sof.writeUInt16BE(9, 2);      // 段长
  sof.writeUInt8(8, 4);         // 精度
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  parts.push(sof, Buffer.alloc(8));
  return Buffer.concat(parts);
}

/** WebP 扩展块：画布尺寸在 24 号偏移起的两个 24 位小端值，**减一存的**。 */
function webpX(width, height) {
  const buffer = Buffer.alloc(40);
  buffer.write("RIFF", 0, "ascii");
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8X", 12, "ascii");
  buffer.writeUIntLE(width - 1, 24, 3);
  buffer.writeUIntLE(height - 1, 27, 3);
  return buffer;
}

test("PNG 的宽高从 IHDR 读出来", () => {
  assert.deepEqual(readImageDimensions(png(1920, 1080), "image/png"), { width: 1920, height: 1080 });
});

test("**解压炸弹在解码之前就被看穿**：8 字节的头就说出了三万乘三万", () => {
  const bomb = png(30000, 30000);
  assert.equal(bomb.byteLength, 24, "读的只是文件头，不是整张图");
  const size = readImageDimensions(bomb, "image/png");
  assert.equal(size.width * size.height, 900_000_000);
});

test("JPEG 的宽高从 SOF 段读出来，注意高在前宽在后", () => {
  assert.deepEqual(readImageDimensions(jpeg(800, 600), "image/jpeg"), { width: 800, height: 600 });
});

test("**DHT 不是 SOF**——只判 0xC0..0xCF 会在这里读出一个假尺寸", () => {
  // 0xC4 是 DHT（霍夫曼表），不是帧开始。把它当成 SOF 读出来的是 9999×9999。
  assert.deepEqual(readImageDimensions(jpeg(800, 600, { decoy: true }), "image/jpeg"), {
    width: 800,
    height: 600
  });
});

test("渐进式 JPEG（SOF2）一样读得出来", () => {
  assert.deepEqual(readImageDimensions(jpeg(640, 480, { marker: 0xc2 }), "image/jpeg"), {
    width: 640,
    height: 480
  });
});

test("WebP 扩展块的画布尺寸是减一存的，要加回来", () => {
  assert.deepEqual(readImageDimensions(webpX(4000, 3000), "image/webp"), { width: 4000, height: 3000 });
});

test("**读不出来时返回 null＝不知道**，不是「尺寸为 0」", () => {
  // 两者混成一个 0，调用方会把「这张图读不出尺寸」当成「这张图是空的」而放行。
  assert.equal(readImageDimensions(Buffer.alloc(4), "image/png"), null);
  assert.equal(readImageDimensions(Buffer.from("不是图片"), "image/jpeg"), null);
  assert.equal(readImageDimensions(png(10, 10), "image/gif"), null);
  assert.equal(readImageDimensions("不是 Buffer", "image/png"), null);
});

test("PNG 的第一个块不是 IHDR 时说不知道，而不是硬读那四个字节", () => {
  const broken = png(100, 100);
  broken.write("IDAT", 12, "ascii");
  assert.equal(readImageDimensions(broken, "image/png"), null);
});
