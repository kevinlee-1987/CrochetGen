// 概念图适配器：谷歌 Gemini 图像接口。
//
// **只接这一家，不做注册表。** 创意对话那边能一套适配器打四家，是因为
// OpenAI 兼容的 `chat/completions` 已经是事实标准；**图像生成没有这个标准**——
// 各家请求响应结构差得很远，还有不少是异步任务制（提交 → 轮询 → 下载产物）。
// 提前抽象一个「兼容层」，只会抽象出一个错的形状。等真有第二家再看共同点。
//
// 接口形状按官方文档 2026-08 核实过：`POST /v1beta/interactions`，
// 凭证走 `x-goog-api-key` 头（不是 `Authorization: Bearer`），
// 图片在 `steps[].content[]` 里 `type` 为 `image` 的块，`data` 是 base64。
// **这个接口在 2026 年 5 月有过一次破坏性变更**，所以下次出问题先来核对这一段。
//
// 选它而不是异步任务制的那些，省掉的不只是代码量，还有一整块攻击面：
// 异步方案要从外部 URL 下载产物，就要处理 SSRF 防护、URL 过期、
// 以及「下载的外部资产必须校验大小、类型和内容哈希」。同步返回 base64 完全不碰这些。

import { ConceptProviderError } from "./concept-provider.mjs";
import { CONCEPT_MEDIA_TYPES } from "./concept-asset.mjs";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** 把凭证从任何要外泄的文本里抹掉。上游可能把 message 原样返给前端。 */
const scrub = (text, secret) => String(text ?? "").split(secret).join("[已隐藏的凭证]");

/**
 * 每张图都要说一句「哪里还看不准」。
 *
 * 这不是客套话：PRD 明确要求「概念图中无法清楚识别的背面或遮挡结构必须标记为待确认，
 * **不得由系统假装确定**」。厂商不会主动交这个，所以由这一层按角色说出来——
 * 一张正面图对背面结构确实什么都没说，这是事实不是猜测。
 */
const UNCLEAR_BY_ROLE = {
  primary: "这是单张主视图：背面与遮挡处的结构没有依据，需要人工确认。",
  front: "正面图对背面与内侧结构没有依据，需要人工确认。",
  side: "侧视图对正面细节与另一侧结构没有依据，需要人工确认。",
  back: "背面图对正面细节没有依据，需要人工确认。",
  other: "这一视图之外的结构没有依据，需要人工确认。"
};

const promptFor = (design, roles, systemPrompt) => [
  systemPrompt,
  `设计名称：${design?.name ?? "（未命名）"}`,
  design?.promptSummary ? `设计说明：${design.promptSummary}` : null,
  Array.isArray(design?.palette) && design.palette.length > 0
    ? `配色：${design.palette.map((color) => `${color.label ?? color.id}（${color.hex}）`).join("、")}`
    : null,
  `需要的视图：${roles.join("、")}`,
  // 说清楚要的是什么图：概念图是给人确认造型与配色的，不是渲染效果图。
  "画成干净的白底参考图，正对镜头、完整入镜、不要文字与水印。"
].filter(Boolean).join("\n");

export function createGoogleImageProvider({
  apiKey,
  model,
  prompt,
  baseUrl = DEFAULT_BASE_URL,
  aspectRatio = "1:1",
  imageSize = "1K",
  fetch: fetchImpl = globalThis.fetch
} = {}) {
  if (typeof apiKey !== "function") throw new TypeError("apiKey must be a function");
  if (typeof model !== "string" || model.trim() === "") throw new TypeError("model is required");
  if (!prompt?.promptVersion || !prompt?.systemPrompt) {
    throw new TypeError("prompt.promptVersion and prompt.systemPrompt are required");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetch is required");

  const endpoint = `${baseUrl.replace(/\/+$/, "")}/interactions`;

  return {
    /** 给状态页用。凭证不在这里——它只活在 apiKey 闭包里。 */
    describe: () => ({ vendor: "google", model, promptVersion: prompt.promptVersion }),

    async generateConcepts({ design, roles = ["primary"], referenceBinaries = [], signal } = {}) {
      const secret = apiKey();
      const input = [{ type: "text", text: promptFor(design, roles, prompt.systemPrompt) }];
      // 参考图要真的发出去。收下了却不发，等于让用户以为它起了作用。
      for (const reference of referenceBinaries) {
        input.push({
          type: "image",
          mime_type: reference.mediaType,
          data: Buffer.from(reference.binary).toString("base64")
        });
      }

      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          signal,
          headers: { "x-goog-api-key": secret, "content-type": "application/json" },
          body: JSON.stringify({
            model,
            input,
            response_format: {
              type: "image",
              mime_type: "image/png",
              aspect_ratio: aspectRatio,
              image_size: imageSize
            }
          })
        });
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        throw new ConceptProviderError(
          "CONCEPT_PROVIDER_FAILED",
          scrub(`调用概念图服务失败：${error?.message}`, secret)
        );
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        // 状态码要留着：401（凭证不对，永远不会自己好）与 429（超频，等等就好）
        // 的处置完全不同，合并成一句「调用失败」等于把这个区别丢掉。
        throw new ConceptProviderError(
          "CONCEPT_PROVIDER_FAILED",
          scrub(`概念图服务返回 ${response.status}：${detail}`, secret).slice(0, 500)
        );
      }

      const payload = await response.json();
      const blocks = (payload?.steps ?? [])
        .flatMap((step) => step?.content ?? [])
        .filter((block) => block?.type === "image");

      if (blocks.length === 0) {
        // 一张都没有要明说，绝不交一个空列表——空列表在下游会被当成「生成了零张」。
        throw new ConceptProviderError(
          "CONCEPT_PROVIDER_NO_IMAGE",
          "概念图服务这次一张图都没有返回。"
        );
      }

      const images = blocks.slice(0, roles.length).map((block, index) => {
        const mediaType = block.mime_type ?? "image/png";
        if (!CONCEPT_MEDIA_TYPES.includes(mediaType)) {
          // 落盘那一层只认 PNG / JPEG / WebP。在这里拒，比让它一路走到存储再炸要清楚。
          throw new ConceptProviderError(
            "CONCEPT_PROVIDER_UNSUPPORTED_MEDIA_TYPE",
            `概念图服务返回了不支持的图片类型：${mediaType}。`
          );
        }
        const binary = Buffer.from(String(block.data ?? ""), "base64");
        // Buffer.from 对非法 base64 不抛，只会得到一段短得离谱的东西——
        // 所以得自己判，否则会把垃圾当成图片落盘。
        if (binary.byteLength < 8) {
          throw new ConceptProviderError(
            "CONCEPT_PROVIDER_INVALID_IMAGE",
            "概念图服务返回的内容不是有效的图片字节。"
          );
        }
        const role = roles[index] ?? "other";
        return {
          role,
          // **谷歌的图像接口没有 seed 参数**（2026-08 核实）。
          // 编一个整数上去，等于对用户声称再点一次能得到同一张图，而实际不会。
          // null 在契约里的含义就是「这家厂商不支持复现」。
          seed: null,
          binary,
          unclearRegions: [UNCLEAR_BY_ROLE[role] ?? UNCLEAR_BY_ROLE.other]
        };
      });

      const usage = payload?.usage ?? null;
      return {
        provider: "google",
        model,
        promptVersion: prompt.promptVersion,
        images,
        // 厂商报了就如实带出。没报才是 null＝**不知道**，绝不拿 0 去填。
        usage: usage === null ? null : {
          promptTokens: usage.total_input_tokens ?? null,
          completionTokens: usage.total_output_tokens ?? null,
          totalTokens: usage.total_tokens ?? null
        }
      };
    }
  };
}

/**
 * 从环境变量装配概念图 provider。
 *
 * 和创意对话那条同一条规矩，三种状态必须分得清：
 *
 * - **没配型号** → 返回 `null`。由调用方决定用不用假 provider，
 *   而不是这里偷偷替换掉——替换发生在装配层，调用方就不知道自己在跟谁说话。
 * - **配了型号但缺凭证** → **抛，且在启动时抛**，不等到用户点下按钮。
 * - **配齐了** → 真 provider。
 */
export async function conceptProviderFromEnv({ env = {}, fetch: fetchImpl, promptPath } = {}) {
  const model = env.CROCHETGEN_IMAGE_MODEL?.trim();
  if (!model) return null;

  const apiKeyEnv = env.CROCHETGEN_IMAGE_API_KEY_ENV?.trim() || "GOOGLE_API_KEY";
  const key = env[apiKeyEnv];
  if (typeof key !== "string" || key.trim() === "") {
    // 绝不退回假实现：假图看起来完全正常（它是一块配色色块），
    // 人会以为已经接通了，而实际上一张真图都没有。
    throw new ConceptProviderError(
      "CONCEPT_CREDENTIAL_MISSING",
      `没有配置概念图服务的凭证：请设置环境变量 ${apiKeyEnv}。`
      + "在配好之前不会调用任何图像服务，也不会退回到假图。"
    );
  }
  const secret = key.trim();

  const { loadPrompt } = await import("./prompt-library.mjs");
  const prompt = await loadPrompt(promptPath ?? defaultConceptPromptPath());
  return createGoogleImageProvider({
    apiKey: () => secret,
    model,
    prompt,
    ...(env.CROCHETGEN_IMAGE_BASE_URL ? { baseUrl: env.CROCHETGEN_IMAGE_BASE_URL } : {}),
    ...(env.CROCHETGEN_IMAGE_ASPECT_RATIO ? { aspectRatio: env.CROCHETGEN_IMAGE_ASPECT_RATIO } : {}),
    ...(env.CROCHETGEN_IMAGE_SIZE ? { imageSize: env.CROCHETGEN_IMAGE_SIZE } : {}),
    fetch: fetchImpl
  });
}

function defaultConceptPromptPath() {
  const here = new URL("../configs/prompts/concept-v1.json", import.meta.url);
  return here;
}
