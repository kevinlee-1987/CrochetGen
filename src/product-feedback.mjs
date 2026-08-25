// 产品意见的收集通路。
//
// 这个项目已经有一条「试钩反馈」，但那是**校准用的**：它问的是尺寸和克数，
// 拿去改系数。**没有任何一个地方能收「这个功能难用」。**
// 而两个月免费内测的全部目的就是收这个。
//
// 刻意做得很小：一段话、一个可选的上下文（在哪个页面）、一个可选的联系方式。
// 做成一张问卷会让人不填；做成「打分 1-5」收不到任何可行动的东西。
//
// **不做的：** 不自动附带项目内容。用户的创意与图片是他的东西，
// 想让我们看哪一段，他自己贴进来——顺手把当前项目一起发过去，
// 是一种他没同意过的收集。

const MAX_MESSAGE = 4000;
const MAX_CONTEXT = 200;
const MAX_CONTACT = 200;

export const FEEDBACK_SCHEMA_VERSION = "1.0.0";

export class ProductFeedbackError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "ProductFeedbackError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export function validateFeedback(input) {
  const errors = [];
  const add = (path, message) => errors.push({ path, message });

  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ path: "$", message: "反馈必须是 JSON 对象。" }] };
  }
  for (const field of Object.keys(input)) {
    if (!["message", "context", "contact"].includes(field)) {
      add(field, "反馈只收这三项：message、context、contact。");
    }
  }

  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (message.length === 0) add("message", "说点什么吧，哪怕一句。");
  if (message.length > MAX_MESSAGE) add("message", `最多 ${MAX_MESSAGE} 个字。`);

  const text = (field, limit) => {
    const value = input[field];
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string") {
      add(field, `${field} 必须是文本。`);
      return null;
    }
    const trimmed = value.trim();
    if (trimmed.length > limit) add(field, `最多 ${limit} 个字。`);
    return trimmed;
  };
  const context = text("context", MAX_CONTEXT);
  const contact = text("contact", MAX_CONTACT);

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], value: { message, context, contact } };
}

export function createProductFeedbackService({
  store,
  newId = () => globalThis.crypto.randomUUID(),
  now = () => new Date().toISOString()
}) {
  if (!store) throw new TypeError("store is required");

  return {
    async submit(rawInput, { ownerId = null } = {}) {
      const validation = validateFeedback(rawInput);
      if (!validation.ok) {
        throw new ProductFeedbackError("FEEDBACK_INVALID", "反馈内容不合法。", {
          fieldErrors: validation.errors
        });
      }
      const record = {
        schemaVersion: FEEDBACK_SCHEMA_VERSION,
        id: newId(),
        ...validation.value,
        // 谁提的要记下来——不是为了追责，是为了能回过头去问他一句
        // 「你说的那个卡住的地方，是不是这个意思」。单用户模式下没有「谁」这个维度。
        ownerId,
        createdAt: now()
      };
      await store.writeFeedback(record);
      return { id: record.id, createdAt: record.createdAt };
    },

    /**
     * 读全部反馈。**只给管理员**——里面有别人写的话，还可能有联系方式。
     * 这不是一个按登录者过滤的列表：意见是提给项目的，不是提给某个租户的。
     */
    async list() {
      return store.listFeedback();
    }
  };
}
