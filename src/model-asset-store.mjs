// 模型资产仓储：元数据是 JSON，原文件与每个部件的标准化 STL 单独存放，全部不可变。
//
// 沿用概念图资产那套做法（见 concept-asset-store.mjs），因为约束是一样的：
// 用户上传的二进制、可能带恶意的文件名、需要重启后逐字节恢复。
//
// 两条只在这一层能守住的规则：
// 客户端给的任何字符串都不进路径——文件名和对象名一律先散列；
// 二进制只在创建时写一次，后续修订只改元数据，所以产物哈希永远指向同一份字节。

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { MODEL_FORMATS, validateModelAsset } from "./model-asset.mjs";

export const MAX_MODEL_ASSET_BYTES = 25 * 1024 * 1024;
export const MAX_MODEL_ASSETS_PER_PLAN = 24;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ModelAssetStoreError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "ModelAssetStoreError";
    this.code = code;
  }
}

function startsWith(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  return bytes.every((byte, index) => buffer[offset + index] === byte);
}

/**
 * 只按字节内容判断格式。客户端提交的文件名和 MIME 一律不信任，
 * 它们是攻击者可以自由控制的输入。
 */
export function sniffModelFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;

  // GLB 的魔数就是 "glTF"。
  if (startsWith(buffer, [0x67, 0x6c, 0x54, 0x46])) return "glb";

  // 二进制 STL：80 字节头 + 4 字节面数 + 每面 50 字节，长度必须严丝合缝。
  if (buffer.length >= 84) {
    const triangleCount = buffer.readUInt32LE(80);
    if (84 + triangleCount * 50 === buffer.length) return "stl";
  }

  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString("utf8");
  const trimmed = head.trimStart();
  if (trimmed.startsWith("{")) {
    // glTF 文本必须真的是 JSON 且声明了 asset，否则只是个碰巧以大括号开头的文件。
    try {
      const parsed = JSON.parse(buffer.toString("utf8"));
      if (parsed && typeof parsed === "object" && parsed.asset) return "gltf";
    } catch {
      return null;
    }
    return null;
  }
  if (/^solid\b/.test(trimmed)) return "stl";
  // OBJ 至少要有顶点和面，只有 v 没有 f 的文件不是可钩织几何。
  if (/^v\s+-?\d/m.test(head) && /^f\s+\S/m.test(head)) return "obj";
  return null;
}

async function immutableWrite(targetPath, contents) {
  const temporaryPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${randomUUID()}.tmp`
  );
  try {
    await writeFile(temporaryPath, contents, { flag: "wx" });
    await link(temporaryPath, targetPath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

export function createModelAssetStore({ dataDir }) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new TypeError("dataDir is required");
  }
  const projectsRoot = path.join(path.resolve(dataDir), "creative-projects");

  const assertProjectId = (id) => {
    if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
      throw new ModelAssetStoreError("INVALID_PROJECT_ID", "project id must be a valid UUID");
    }
  };
  const assertAssetId = (id) => {
    if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
      throw new ModelAssetStoreError("INVALID_MODEL_ASSET_ID", "model asset id must be a valid UUID");
    }
  };

  const assetsDirectory = (projectId) => {
    assertProjectId(projectId);
    return path.join(projectsRoot, projectId, "model-assets");
  };

  const assertSafeDirectory = async (directory) => {
    const stats = await lstat(directory);
    if (stats.isSymbolicLink()) {
      throw new ModelAssetStoreError("SYMLINK_NOT_ALLOWED", "linked directories are not allowed in the model asset store");
    }
    if (!stats.isDirectory()) {
      throw new ModelAssetStoreError("INVALID_STORE_DIRECTORY", "model asset path is not a directory");
    }
    const [resolvedRoot, resolvedDirectory] = await Promise.all([realpath(projectsRoot), realpath(directory)]);
    const relative = path.relative(resolvedRoot, resolvedDirectory);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new ModelAssetStoreError("PATH_OUTSIDE_STORE", "model asset path resolves outside the store root");
    }
  };

  const metadataPath = (projectId, assetId, revision) => {
    assertAssetId(assetId);
    const suffix = revision === undefined ? "" : `.${String(revision).padStart(4, "0")}`;
    return path.join(assetsDirectory(projectId), `${assetId}${suffix}.json`);
  };

  const originalPath = (projectId, assetId, format) => {
    assertAssetId(assetId);
    if (!MODEL_FORMATS.includes(format)) {
      throw new ModelAssetStoreError("INVALID_MODEL_FORMAT", "unsupported original model format");
    }
    // 后缀只从白名单里取，绝不来自上传的文件名。
    return path.join(assetsDirectory(projectId), `${assetId}.original.${format}`);
  };

  // 对象名是建模软件里的任意文本，可能含路径分隔符甚至 ..。
  // 先散列再当文件名，路径里就不可能出现用户可控的内容。
  const partPath = (projectId, assetId, objectName) => {
    assertAssetId(assetId);
    const digest = createHash("sha256").update(String(objectName)).digest("hex");
    return path.join(assetsDirectory(projectId), `${assetId}.part-${digest}.stl`);
  };

  const readRevisionFiles = async (projectId, assetId) => {
    assertAssetId(assetId);
    let entries;
    try {
      entries = await readdir(assetsDirectory(projectId));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    return entries.filter((name) => name.startsWith(`${assetId}.`) && name.endsWith(".json")).sort();
  };

  const readMetadataFile = async (filePath) => {
    let text;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new ModelAssetStoreError("MODEL_ASSET_NOT_FOUND", "model asset does not exist", { cause: error });
      }
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new ModelAssetStoreError("MODEL_ASSET_CORRUPTED", "model asset metadata is not valid JSON", { cause: error });
    }
  };

  const readLatest = async (projectId, assetId) => {
    const revisions = await readRevisionFiles(projectId, assetId);
    if (!revisions.length) {
      throw new ModelAssetStoreError("MODEL_ASSET_NOT_FOUND", "model asset does not exist");
    }
    return readMetadataFile(path.join(assetsDirectory(projectId), revisions[revisions.length - 1]));
  };

  const writeMetadata = async (projectId, asset) => {
    const validation = validateModelAsset(asset);
    if (!validation.ok) {
      throw new ModelAssetStoreError(
        "INVALID_MODEL_ASSET",
        `model asset metadata failed validation: ${validation.errors.map((error) => error.path).join(", ")}`
      );
    }
    const directory = assetsDirectory(projectId);
    await mkdir(directory, { recursive: true });
    await assertSafeDirectory(directory);
    try {
      await immutableWrite(
        metadataPath(projectId, asset.id, asset.revision),
        `${JSON.stringify(validation.value, null, 2)}\n`
      );
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new ModelAssetStoreError("MODEL_ASSET_ALREADY_EXISTS", "model asset revision already exists", { cause: error });
      }
      throw error;
    }
    return validation.value;
  };

  return {
    async writeAssetWithId(projectId, assetId, input, { original, partBinaries = {} } = {}) {
      assertProjectId(projectId);
      assertAssetId(assetId);
      if (!Buffer.isBuffer(original) || original.length === 0) {
        throw new ModelAssetStoreError("INVALID_MODEL_BINARY", "original model bytes are required");
      }
      if (original.length > MAX_MODEL_ASSET_BYTES) {
        throw new ModelAssetStoreError(
          "MODEL_ASSET_TOO_LARGE",
          `original model exceeds the ${Math.round(MAX_MODEL_ASSET_BYTES / 1024 / 1024)} MB limit`
        );
      }
      // 每个部件都必须有自己的产物，否则下游会拿到一个指向空气的哈希。
      for (const part of input.parts ?? []) {
        if (!Buffer.isBuffer(partBinaries[part.objectName])) {
          throw new ModelAssetStoreError(
            "MISSING_PART_BINARY",
            `normalized product for object ${part.objectName} is missing`
          );
        }
      }

      const existing = await readRevisionFiles(projectId, assetId);
      if (existing.length) {
        throw new ModelAssetStoreError("MODEL_ASSET_ALREADY_EXISTS", "model asset already exists");
      }

      const asset = {
        schemaVersion: "2.0.0",
        id: assetId,
        projectId,
        revision: 1,
        partPlanRevision: input.partPlanRevision,
        source: input.source,
        // 生成的模型指得出是哪一版轮廓；上传的没有轮廓可言，显式 null。
        shapeRevision: input.shapeRevision ?? null,
        originalFormat: input.originalFormat,
        originalName: input.originalName,
        originalSha256: createHash("sha256").update(original).digest("hex"),
        byteLength: original.length,
        normalizer: input.normalizer,
        manifest: input.manifest,
        parts: input.parts,
        confirmedAt: null,
        createdAt: input.createdAt
      };
      // 先校验再落盘：元数据不合法时一个文件都不该留下。
      const validation = validateModelAsset(asset);
      if (!validation.ok) {
        throw new ModelAssetStoreError(
          "INVALID_MODEL_ASSET",
          `model asset metadata failed validation: ${validation.errors.map((error) => error.path).join(", ")}`
        );
      }

      const directory = assetsDirectory(projectId);
      await mkdir(directory, { recursive: true });
      await assertSafeDirectory(directory);

      try {
        await immutableWrite(originalPath(projectId, assetId, asset.originalFormat), original);
        for (const part of asset.parts) {
          await immutableWrite(partPath(projectId, assetId, part.objectName), partBinaries[part.objectName]);
        }
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new ModelAssetStoreError("MODEL_ASSET_ALREADY_EXISTS", "model asset binary already exists", { cause: error });
        }
        throw error;
      }
      return writeMetadata(projectId, asset);
    },

    async readAsset(projectId, assetId) {
      assertProjectId(projectId);
      return readLatest(projectId, assetId);
    },

    async readAssetRevision(projectId, assetId, revision) {
      assertProjectId(projectId);
      return readMetadataFile(metadataPath(projectId, assetId, revision));
    },

    async listAssets(projectId, { partPlanRevision = null } = {}) {
      assertProjectId(projectId);
      let entries;
      try {
        entries = await readdir(assetsDirectory(projectId));
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], total: 0 };
        throw error;
      }
      const ids = [...new Set(
        entries
          .filter((name) => name.endsWith(".json"))
          .map((name) => name.slice(0, 36))
          .filter((id) => UUID_PATTERN.test(id))
      )].sort();

      const items = [];
      for (const id of ids) {
        const asset = await readLatest(projectId, id);
        if (partPlanRevision !== null && asset.partPlanRevision !== partPlanRevision) continue;
        items.push(asset);
      }
      return { items, total: items.length };
    },

    async readOriginal(projectId, assetId) {
      assertProjectId(projectId);
      const asset = await readLatest(projectId, assetId);
      try {
        return await readFile(originalPath(projectId, assetId, asset.originalFormat));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new ModelAssetStoreError("MODEL_ASSET_NOT_FOUND", "original model file is missing", { cause: error });
        }
        throw error;
      }
    },

    async readPartStl(projectId, assetId, objectName) {
      assertProjectId(projectId);
      await readLatest(projectId, assetId);
      try {
        return await readFile(partPath(projectId, assetId, objectName));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new ModelAssetStoreError("MODEL_PART_NOT_FOUND", "normalized part file is missing", { cause: error });
        }
        throw error;
      }
    },

    // 改映射只写新修订，二进制不动——所以产物哈希永远指向同一份字节。
    async recordAssignments(projectId, assetId, { manifest, parts }) {
      assertProjectId(projectId);
      const current = await readLatest(projectId, assetId);
      return writeMetadata(projectId, {
        ...current,
        revision: current.revision + 1,
        manifest: manifest ?? current.manifest,
        parts: parts ?? current.parts
      });
    },

    async recordConfirmation(projectId, assetId, { confirmedAt }) {
      assertProjectId(projectId);
      const current = await readLatest(projectId, assetId);
      return writeMetadata(projectId, {
        ...current,
        revision: current.revision + 1,
        confirmedAt
      });
    }
  };
}
