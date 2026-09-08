// F-10：附给模型的参考图。
//
// 参考图本身不是新东西——它就是既有的概念图资产（`CONCEPT_SOURCES` 里的
// `user-upload`）。这个文件只管一件事：**把哪几张图、以什么形状交给 provider**，
// 以及交出去之前拦掉什么。
//
// 两条边界值得先说清楚：
//
// - **参考图挂在已确认的设计修订上**。概念图的既有规矩是「先确认一版设计，
//   再添加概念图」，参考图复用的正是它。所以读图这条路能做的是**照着图改**，
//   做不到「先传图、再让 AI 照着图出第一版设计」。
//   不为读图另开一套存储是刻意的：那要多一份契约、一份仓储、一处归属过滤，
//   而多一个「列全部」入口就多一处泄漏面。
// - **图不产生尺寸**。一张图没有比例尺，从图上估出来的毫米数会一路走到
//   线材用量和购买清单上。这条写在提示词里，也由「模型给的轮廓必须与
//   targetDimensionsMm 对得上」在数据层兜住。

/** 一次请求最多附几张图。多到某个数之后模型只会更糊涂，而每一张都在花钱。 */
export const MAX_REFERENCE_IMAGES = 4;

/**
 * 一次请求里所有参考图的原始字节上限。
 *
 * 单张的上限由概念图仓储管（8 MiB）。这里管的是**加起来**：四张 8 MiB 的图
 * 转成 base64 是四十多兆的请求体，厂商多半直接拒，而拒之前这次上传已经发出去了。
 * 取和单张同一个数，含义是「一次请求附的图，总量不超过一张图的上限」。
 */
export const MAX_REFERENCE_TOTAL_BYTES = 8 * 1024 * 1024;

export const REFERENCE_MEDIA_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * 校验一份要发给 provider 的参考图清单。
 *
 * 缺失与空数组是**同一个意思**（这次不附图），两者都合法：
 * 「没有参考图」不是一种错误状态，它是绝大多数请求的样子。
 */
export function validateReferenceImages(references, at = "references") {
  const errors = [];
  const addError = (path, code, message) => errors.push({ path, code, message });

  if (references === undefined || references === null) return { ok: true, errors };
  if (!Array.isArray(references)) {
    addError(at, "INVALID_REFERENCES", "参考图必须是列表。");
    return { ok: false, errors };
  }
  if (references.length > MAX_REFERENCE_IMAGES) {
    addError(at, "TOO_MANY_REFERENCES", `一次最多附 ${MAX_REFERENCE_IMAGES} 张参考图。`);
    return { ok: false, errors };
  }

  let totalBytes = 0;
  references.forEach((reference, index) => {
    const itemAt = `${at}[${index}]`;
    if (!isPlainObject(reference)) {
      addError(itemAt, "INVALID_REFERENCE", "参考图必须是结构化对象。");
      return;
    }
    if (typeof reference.id !== "string" || !UUID_PATTERN.test(reference.id)) {
      addError(`${itemAt}.id`, "INVALID_REFERENCE_ID", "参考图 ID 必须是 UUID。");
    }
    if (!REFERENCE_MEDIA_TYPES.includes(reference.mediaType)) {
      addError(`${itemAt}.mediaType`, "UNSUPPORTED_REFERENCE_TYPE", "参考图必须是 PNG、JPEG 或 WebP。");
    }
    if (typeof reference.base64 !== "string" || reference.base64.trim() === "") {
      addError(`${itemAt}.base64`, "INVALID_REFERENCE_BYTES", "参考图内容不能为空。");
    }
    // 指纹要跟着走：事后要答得出「这份规格是照哪一张图出的」，
    // 而 id 只说得出是哪一条记录，说不出那条记录当时是什么内容。
    if (typeof reference.sha256 !== "string" || !SHA256_PATTERN.test(reference.sha256)) {
      addError(`${itemAt}.sha256`, "INVALID_REFERENCE_SHA256", "参考图指纹必须是 64 位十六进制。");
    }
    if (!Number.isInteger(reference.byteLength) || reference.byteLength <= 0) {
      addError(`${itemAt}.byteLength`, "INVALID_REFERENCE_BYTES", "参考图字节数必须是正整数。");
    } else {
      totalBytes += reference.byteLength;
    }
  });

  if (totalBytes > MAX_REFERENCE_TOTAL_BYTES) {
    addError(
      at,
      "REFERENCES_TOO_LARGE",
      `这几张参考图加起来 ${totalBytes} 字节，超过一次请求 ${MAX_REFERENCE_TOTAL_BYTES} 字节的上限。`
      + "请少附几张，或先把图缩小。"
    );
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 参考图在谱系里的样子：**只留 id 与指纹，不留字节**。
 *
 * 留一份副本没有意义——图本身已经在概念图仓储里，那才是它该待的地方。
 * 要答的问题是「这份规格是照哪一张图、哪一个版本出来的」，
 * id 加指纹正好答得出，而且回答这个问题不需要把图再存一遍。
 */
export function referenceLineage(references) {
  if (!Array.isArray(references)) return [];
  return references.map((reference) => ({
    id: reference.id,
    sha256: reference.sha256,
    mediaType: reference.mediaType
  }));
}

/**
 * OpenAI 兼容接口的图片内容块。四家的多模态入口都长这个样子。
 *
 * data URI 而不是外链：外链要求厂商能访问到我们的部署，而这个部署可能压根
 * 不对公网开放；更要紧的是那等于把用户的参考图挂到一个可猜的地址上。
 */
export function toImageContentParts(references) {
  if (!Array.isArray(references)) return [];
  return references.map((reference) => ({
    type: "image_url",
    image_url: { url: `data:${reference.mediaType};base64,${reference.base64}` }
  }));
}
