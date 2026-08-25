// 管理员可改的那部分模型配置：**厂商与型号，不含凭证**。
//
// 这个模块存在的全部理由是一条边界：**key 永远不进这里。**
//
// 凭证仍然只从环境变量读（F-06）。一个能填 API Key 的界面会带来三个新的泄漏面：
// key 进浏览器历史与表单自动填充、进反向代理的访问日志、以及以明文落在服务端磁盘上
// （零依赖、没有密钥管理服务的前提下，"加密存储"是自欺欺人——解密用的密钥
// 只能放在同一台机器上、就在旁边）。所以这一层只管「接哪家、用哪个型号」。
//
// 这条边界不靠「记得别填」守，靠拒绝守：任何看起来像凭证的字段一律当场拒收，
// 并说清楚它该去哪。

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { LLM_VENDORS, resolveLlmConfig } from "./llm-providers.mjs";

export const MODEL_CONFIG_SCHEMA_VERSION = "1.0.0";

/** 允许出现在这份配置里的字段。多一个都不收。 */
const ALLOWED_FIELDS = new Set(["vendor", "model", "baseUrl", "apiKeyEnv", "structuredOutput"]);

/**
 * 看起来像凭证的字段名。
 *
 * 收到这些**不是静默忽略，是明确拒绝**：静默忽略会让人以为 key 存进去了，
 * 于是他不再去配环境变量，而服务一直在用旧凭证——那种「以为配好了其实没有」
 * 正是这个项目一路在防的东西。
 */
const CREDENTIAL_LIKE = /^(api[-_]?key|key|secret|token|password|credential)$/i;

export class ModelConfigError extends Error {
  constructor(code, message, { statusCode = 422, fieldErrors = [] } = {}) {
    super(message);
    this.name = "ModelConfigError";
    this.code = code;
    this.statusCode = statusCode;
    this.fieldErrors = fieldErrors;
  }
}

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export function validateModelConfig(input) {
  const errors = [];
  const add = (field, code, message) => errors.push({ path: field, code, message });

  if (!isPlainObject(input)) {
    add("$", "INVALID_MODEL_CONFIG", "模型配置必须是 JSON 对象。");
    return { ok: false, value: input, errors };
  }

  for (const field of Object.keys(input)) {
    if (CREDENTIAL_LIKE.test(field)) {
      add(
        field,
        "CREDENTIAL_NOT_ACCEPTED_HERE",
        "凭证不存在这里，也不会被保存。请把它设成环境变量（界面上写着是哪一个），"
        + "然后重启或直接切换厂商。"
      );
      continue;
    }
    if (!ALLOWED_FIELDS.has(field)) {
      add(field, "UNKNOWN_MODEL_CONFIG_FIELD", "模型配置不支持这个字段。");
    }
  }

  const text = (field, { required = false } = {}) => {
    const value = input[field];
    if (value === undefined || value === null || value === "") {
      if (required) add(field, "MODEL_CONFIG_FIELD_REQUIRED", `${field} 不能为空。`);
      return null;
    }
    if (typeof value !== "string") {
      add(field, "MODEL_CONFIG_FIELD_INVALID", `${field} 必须是文本。`);
      return null;
    }
    return value.trim();
  };

  const vendor = text("vendor", { required: true });
  // **型号必须显式给**，和注册表那边同一条理由：型号是迭代最快的一项，
  // 猜一个默认值等于埋一颗几个月后突然 404 的雷。
  const model = text("model", { required: true });
  const baseUrl = text("baseUrl");
  const apiKeyEnv = text("apiKeyEnv");
  const structuredOutput = text("structuredOutput");

  // 不在内置四家里的厂商，必须自己说清端点与凭证变量名——这里不猜。
  if (vendor !== null && !Object.hasOwn(LLM_VENDORS, vendor)) {
    if (baseUrl === null) {
      add("baseUrl", "MODEL_CONFIG_FIELD_REQUIRED", `不认识厂商「${vendor}」，请给出 baseUrl。`);
    }
    if (apiKeyEnv === null) {
      add("apiKeyEnv", "MODEL_CONFIG_FIELD_REQUIRED", `不认识厂商「${vendor}」，请给出凭证的环境变量名。`);
    }
  }

  if (errors.length > 0) return { ok: false, value: input, errors };
  return {
    ok: true,
    errors: [],
    value: {
      vendor,
      model,
      baseUrl,
      apiKeyEnv,
      structuredOutput: structuredOutput ?? "json_object"
    }
  };
}

export function createModelConfigStore({ dataDir, now = () => new Date().toISOString() }) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new TypeError("dataDir is required");
  }
  const filePath = path.join(path.resolve(dataDir), "model-config.json");

  return {
    filePath,

    /** 读出来的配置里**不可能**有凭证——它压根没被写进去过。 */
    async read() {
      let text;
      try {
        text = await readFile(filePath, "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw error;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new ModelConfigError(
          "MODEL_CONFIG_CORRUPT",
          "保存下来的模型配置不是有效的 JSON。",
          { statusCode: 500 }
        );
      }
      if (parsed?.schemaVersion !== MODEL_CONFIG_SCHEMA_VERSION) {
        // 不认识的版本一律拒认，绝不按旧结构猜着读：猜错的方向永远是放行。
        throw new ModelConfigError(
          "MODEL_CONFIG_SCHEMA_UNSUPPORTED",
          "保存下来的模型配置版本不认识。",
          { statusCode: 500 }
        );
      }
      return parsed;
    },

    /**
     * 写入前**再校验一遍**。
     *
     * 调用方已经校验过了，这里再来一次不是重复：写盘是这份配置的唯一入口，
     * 把「合法才落盘」钉在入口上，就不必指望每个调用方都记得先校验。
     */
    async write(config, { updatedBy }) {
      const validation = validateModelConfig(config);
      if (!validation.ok) {
        throw new ModelConfigError("MODEL_CONFIG_INVALID", "模型配置不合法。", {
          fieldErrors: validation.errors
        });
      }
      const record = {
        schemaVersion: MODEL_CONFIG_SCHEMA_VERSION,
        ...validation.value,
        updatedAt: now(),
        // 谁改的要留痕。改厂商会直接改变账单，出事时得答得出是谁动的。
        updatedBy: updatedBy ?? null
      };
      await mkdir(path.dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8");
      try {
        await rename(temporary, filePath);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
      return record;
    },

    /** 删掉保存的配置，退回环境变量那一份。 */
    async clear() {
      try {
        await unlink(filePath);
        return true;
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw error;
      }
    }
  };
}

/**
 * 把一份配置真的装配成可用的 provider 配置，顺便验证凭证在不在。
 *
 * 这一步是**保存之前**做的：装不出来就不保存。
 * 否则一次手滑能把服务改成一个坏配置，而那时界面已经答「保存成功」了。
 */
export function assertUsable(config, env) {
  try {
    resolveLlmConfig(config, env);
  } catch (error) {
    if (error?.name === "LlmConfigError") {
      throw new ModelConfigError(error.code, error.message, { statusCode: 422 });
    }
    throw error;
  }
}
