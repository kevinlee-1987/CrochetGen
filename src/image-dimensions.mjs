// 从图片**文件头**读出宽高，不解码整张图。
//
// 存在的理由是一个具体的攻击：**解压炸弹**。
// 一张 8MB 的 PNG 可以声明 30000×30000，解开就是几十亿像素——
// 字节上限一个字都拦不住它，而等到解码时内存已经没了。
//
// 所以这一层只读头部那几十个字节：**在任何解码发生之前**就把它拒掉。
// PRD §18.3 要求「类型、大小、**像素**、面数、超时和内存限制」，这是「像素」那一条。
//
// 零依赖：三种格式的头部结构都写在这里。

/** 读不出宽高时返回 null——那是**不知道**，不是「尺寸为 0」。 */
export function readImageDimensions(buffer, mediaType) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (mediaType === "image/png") return readPng(buffer);
  if (mediaType === "image/jpeg") return readJpeg(buffer);
  if (mediaType === "image/webp") return readWebp(buffer);
  return null;
}

/**
 * PNG：IHDR 必须是第一个块，宽高是偏移 16 与 20 处的大端 uint32。
 * 这是规范硬性要求的位置，不需要遍历块。
 */
function readPng(buffer) {
  if (buffer.length < 24) return null;
  // 第 12..16 字节必须是 "IHDR"，否则这不是一张结构正常的 PNG。
  if (buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * JPEG：要遍历段，找到 SOF（帧开始）那一段，宽高在它的 +5 / +7。
 *
 * 注意 SOF 有十几个变体（SOF0/1/2/3、SOF5..7、SOF9..11、SOF13..15），
 * 而 **0xC4 / 0xC8 / 0xCC 不是 SOF**（那是 DHT / JPG / DAC）——
 * 只判 `0xC0 <= marker <= 0xCF` 会把它们错当成 SOF，读出一个乱七八糟的尺寸。
 */
function readJpeg(buffer) {
  const SOF = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
    0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf
  ]);
  let offset = 2; // 跳过 SOI（0xFFD8）
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1; // 填充字节，往前挪一格继续找
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // 这些标记没有长度字段，也不该在这之前出现。
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (SOF.has(marker)) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/**
 * WebP：RIFF 容器里三种块各有各的写法。
 *
 * - `VP8 `（有损）：宽高是 14 字节起的两个 14 位小端值。
 * - `VP8L`（无损）：宽高打包在 21 号偏移起的 32 位里，各 14 位，且是**减一存的**。
 * - `VP8X`（扩展）：画布尺寸在 24 号偏移起的两个 24 位小端值，同样**减一存的**。
 */
function readWebp(buffer) {
  if (buffer.length < 30) return null;
  const chunk = buffer.toString("ascii", 12, 16);

  if (chunk === "VP8X") {
    const width = (buffer.readUIntLE(24, 3) & 0xffffff) + 1;
    const height = (buffer.readUIntLE(27, 3) & 0xffffff) + 1;
    return { width, height };
  }
  if (chunk === "VP8 ") {
    // 关键帧起始码之后才是尺寸；不校验起始码，只取尺寸位。
    return {
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff
    };
  }
  if (chunk === "VP8L") {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}
