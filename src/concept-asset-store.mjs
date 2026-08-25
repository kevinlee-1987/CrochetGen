// 概念图资产仓储：元数据是 JSON，二进制单独存放，两者都不可变。
// 这是 CrochetGen 里第一类用户上传的二进制，安全约束集中在这一层。

import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { validateConceptAsset } from "./concept-asset.mjs";
import { readImageDimensions } from "./image-dimensions.mjs";

export const MAX_CONCEPT_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_CONCEPT_ASSETS_PER_DESIGN = 24;
/**
 * 像素上限。**字节上限拦不住解压炸弹**：一张 8MB 的 PNG 可以声明 30000×30000，
 * 解开就是九亿像素。所以还要按声明的宽高判一次，且在任何解码之前判。
 *
 * 5000 万像素约等于 8000×6000，比任何相机直出都宽松，
 * 而离「打爆内存」还差两个数量级。
 */
export const MAX_CONCEPT_ASSET_PIXELS = 50_000_000;
/** 单边上限：总像素之外还要拦「1×2亿」这种极端长条。 */
export const MAX_CONCEPT_ASSET_EDGE = 20_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export class ConceptAssetStoreError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "ConceptAssetStoreError";
    this.code = code;
  }
}

function startsWith(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  return bytes.every((byte, index) => buffer[offset + index] === byte);
}

/**
 * 只按字节内容判断类型。客户端提交的文件名和 MIME 一律不信任，
 * 因为它们是攻击者可以自由控制的输入。
 */
export function sniffImageMediaType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(buffer, [0x52, 0x49, 0x46, 0x46]) && startsWith(buffer, [0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  return null;
}

/**
 * 按**声明的**宽高判像素预算，在任何解码之前。
 *
 * 读不出宽高时**拒绝**，不是放行：读不出来是「不知道这张图有多大」，
 * 而放行等于把「不知道」当成「没问题」——那正是解压炸弹要的那一步。
 * 真图片的头部一定读得出宽高；读不出的要么不是图片，要么头部被做过手脚。
 */
function assertPixelBudget(binary, mediaType) {
  const size = readImageDimensions(binary, mediaType);
  if (size === null) {
    throw new ConceptAssetStoreError(
      "CONCEPT_ASSET_DIMENSIONS_UNREADABLE",
      "concept asset dimensions could not be read from the file header"
    );
  }
  if (size.width < 1 || size.height < 1) {
    throw new ConceptAssetStoreError(
      "CONCEPT_ASSET_DIMENSIONS_UNREADABLE",
      "concept asset declares a zero dimension"
    );
  }
  if (size.width > MAX_CONCEPT_ASSET_EDGE || size.height > MAX_CONCEPT_ASSET_EDGE) {
    throw new ConceptAssetStoreError(
      "CONCEPT_ASSET_TOO_MANY_PIXELS",
      `concept asset edge exceeds ${MAX_CONCEPT_ASSET_EDGE} pixels`
    );
  }
  if (size.width * size.height > MAX_CONCEPT_ASSET_PIXELS) {
    throw new ConceptAssetStoreError(
      "CONCEPT_ASSET_TOO_MANY_PIXELS",
      `concept asset exceeds ${MAX_CONCEPT_ASSET_PIXELS} pixels`
    );
  }
}

function assertProjectId(id) {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new ConceptAssetStoreError("INVALID_PROJECT_ID", "project id must be a valid UUID");
  }
}

function assertAssetId(id) {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new ConceptAssetStoreError("INVALID_CONCEPT_ASSET_ID", "concept asset id must be a valid UUID");
  }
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

export function createConceptAssetStore({ dataDir }) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    throw new TypeError("dataDir is required");
  }
  const projectsRoot = path.join(path.resolve(dataDir), "creative-projects");

  const assetsDirectory = (projectId) => {
    assertProjectId(projectId);
    return path.join(projectsRoot, projectId, "concept-assets");
  };

  const assertSafeDirectory = async (directory) => {
    const stats = await lstat(directory);
    if (stats.isSymbolicLink()) {
      throw new ConceptAssetStoreError("SYMLINK_NOT_ALLOWED", "linked directories are not allowed in the concept asset store");
    }
    if (!stats.isDirectory()) {
      throw new ConceptAssetStoreError("INVALID_STORE_DIRECTORY", "concept asset path is not a directory");
    }
    const [resolvedRoot, resolvedDirectory] = await Promise.all([realpath(projectsRoot), realpath(directory)]);
    const relative = path.relative(resolvedRoot, resolvedDirectory);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new ConceptAssetStoreError("PATH_OUTSIDE_STORE", "concept asset path resolves outside the store root");
    }
  };

  // 每个资产的每个修订都是独立不可变文件；当前状态是修订号最大的那一个。
  const metadataPath = (projectId, assetId, revision) => {
    assertAssetId(assetId);
    const suffix = revision === undefined ? "" : `.${String(revision).padStart(4, "0")}`;
    return path.join(assetsDirectory(projectId), `${assetId}${suffix}.json`);
  };

  const binaryPath = (projectId, assetId, mediaType) => {
    assertAssetId(assetId);
    return path.join(assetsDirectory(projectId), `${assetId}.${EXTENSIONS[mediaType]}`);
  };

  const readRevisionFiles = async (projectId, assetId) => {
    assertAssetId(assetId);
    const directory = assetsDirectory(projectId);
    let entries;
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    return entries
      .filter((name) => name.startsWith(`${assetId}`) && name.endsWith(".json"))
      .sort();
  };

  const readMetadataFile = async (filePath) => {
    let text;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new ConceptAssetStoreError("CONCEPT_ASSET_NOT_FOUND", "concept asset does not exist", { cause: error });
      }
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new ConceptAssetStoreError("CONCEPT_ASSET_CORRUPTED", "concept asset metadata is not valid JSON", { cause: error });
    }
  };

  const persist = async (projectId, asset, binary) => {
    const validation = validateConceptAsset(asset);
    if (!validation.ok) {
      throw new ConceptAssetStoreError(
        "INVALID_CONCEPT_ASSET",
        `concept asset metadata failed validation: ${validation.errors.map((error) => error.path).join(", ")}`
      );
    }
    const directory = assetsDirectory(projectId);
    await mkdir(directory, { recursive: true });
    await assertSafeDirectory(directory);

    if (binary) {
      try {
        await immutableWrite(binaryPath(projectId, asset.id, asset.mediaType), binary);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new ConceptAssetStoreError("CONCEPT_ASSET_ALREADY_EXISTS", "concept asset binary already exists", { cause: error });
        }
        throw error;
      }
    }
    try {
      await immutableWrite(
        metadataPath(projectId, asset.id, asset.revision),
        `${JSON.stringify(validation.value, null, 2)}\n`
      );
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new ConceptAssetStoreError("CONCEPT_ASSET_ALREADY_EXISTS", "concept asset revision already exists", { cause: error });
      }
      throw error;
    }
    return validation.value;
  };

  const buildAsset = (projectId, assetId, input, binary, mediaType) => ({
    schemaVersion: "2.0.0",
    id: assetId,
    projectId,
    revision: 1,
    designRevision: input.designRevision,
    role: input.role,
    source: input.source,
    status: "candidate",
    mediaType,
    byteLength: binary.byteLength,
    sha256: createHash("sha256").update(binary).digest("hex"),
    unclearRegions: input.unclearRegions ?? [],
    provider: input.provider ?? null,
    referenceHashes: input.referenceHashes ?? [],
    createdAt: input.createdAt,
    selectedAt: null
  });

  // 生成请求按 requestId 记录，用于幂等重放。requestId 是任意文本，
  // 因此文件名用它的 SHA-256，绝不把用户输入直接拼进路径。
  const generationPath = (projectId, requestId, revision) => path.join(
    assetsDirectory(projectId),
    `generation-${createHash("sha256").update(String(requestId)).digest("hex")}.${String(revision).padStart(4, "0")}.json`
  );

  const readGenerationRevisions = async (projectId, requestId) => {
    const digest = createHash("sha256").update(String(requestId)).digest("hex");
    let entries;
    try {
      entries = await readdir(assetsDirectory(projectId));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    return entries.filter((name) => name.startsWith(`generation-${digest}.`)).sort();
  };

  const store = {
    async listAssets(projectId, { designRevision = null } = {}) {
      const directory = assetsDirectory(projectId);
      let entries;
      try {
        entries = await readdir(directory);
      } catch (error) {
        if (error?.code === "ENOENT") return { items: [], total: 0, diagnostics: [] };
        throw error;
      }
      // 每个资产只保留修订号最大的那一份作为当前状态。
      const latestByAsset = new Map();
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        const assetId = name.slice(0, 36);
        if (!UUID_PATTERN.test(assetId)) continue;
        const existing = latestByAsset.get(assetId);
        if (!existing || name > existing) latestByAsset.set(assetId, name);
      }

      const items = [];
      const diagnostics = [];
      for (const [assetId, fileName] of latestByAsset) {
        try {
          const asset = await readMetadataFile(path.join(directory, fileName));
          if (designRevision !== null && asset.designRevision !== designRevision) continue;
          items.push(asset);
        } catch (error) {
          diagnostics.push({ assetId, code: error?.code ?? "CONCEPT_ASSET_READ_FAILED" });
        }
      }
      items.sort((left, right) => (
        String(right.createdAt).localeCompare(String(left.createdAt)) || left.id.localeCompare(right.id)
      ));
      return { items, total: items.length, diagnostics };
    },

    async readAsset(projectId, assetId) {
      const revisions = await readRevisionFiles(projectId, assetId);
      if (!revisions.length) {
        throw new ConceptAssetStoreError("CONCEPT_ASSET_NOT_FOUND", "concept asset does not exist");
      }
      return readMetadataFile(path.join(assetsDirectory(projectId), revisions[revisions.length - 1]));
    },

    async listAssetRevisions(projectId, assetId) {
      const revisions = await readRevisionFiles(projectId, assetId);
      const directory = assetsDirectory(projectId);
      const items = [];
      for (const name of revisions) {
        items.push(await readMetadataFile(path.join(directory, name)));
      }
      return items.sort((left, right) => left.revision - right.revision);
    },

    async readAssetBinary(projectId, assetId) {
      const asset = await store.readAsset(projectId, assetId);
      try {
        return await readFile(binaryPath(projectId, assetId, asset.mediaType));
      } catch (error) {
        if (error?.code === "ENOENT") {
          throw new ConceptAssetStoreError("CONCEPT_ASSET_NOT_FOUND", "concept asset binary is missing", { cause: error });
        }
        throw error;
      }
    },

    async writeAsset(input, binary, options = {}) {
      return store.writeAssetWithId(input.projectId, randomUUID(), input, binary, options);
    },

    // options 里的 fileName 和 mediaType 只是客户端的声明，仅用于诊断，绝不影响存储决策。
    async writeAssetWithId(projectId, assetId, input, binary, _options = {}) {
      assertProjectId(projectId);
      assertAssetId(assetId);
      if (!Buffer.isBuffer(binary)) {
        throw new ConceptAssetStoreError("UNSUPPORTED_IMAGE_TYPE", "concept asset must be provided as a buffer");
      }
      if (binary.byteLength > MAX_CONCEPT_ASSET_BYTES) {
        throw new ConceptAssetStoreError(
          "CONCEPT_ASSET_TOO_LARGE",
          `concept asset exceeds ${MAX_CONCEPT_ASSET_BYTES} bytes`
        );
      }
      const mediaType = sniffImageMediaType(binary);
      if (!mediaType) {
        throw new ConceptAssetStoreError("UNSUPPORTED_IMAGE_TYPE", "concept asset must be a PNG, JPEG or WebP image");
      }
      assertPixelBudget(binary, mediaType);

      const existing = await store.listAssets(projectId, { designRevision: input.designRevision });
      if (existing.total >= MAX_CONCEPT_ASSETS_PER_DESIGN) {
        throw new ConceptAssetStoreError(
          "TOO_MANY_CONCEPT_ASSETS",
          `a design revision may hold at most ${MAX_CONCEPT_ASSETS_PER_DESIGN} concept assets`
        );
      }
      return persist(projectId, buildAsset(projectId, assetId, input, binary, mediaType), binary);
    },

    async readGeneration(projectId, requestId) {
      const revisions = await readGenerationRevisions(projectId, requestId);
      if (!revisions.length) return null;
      return readMetadataFile(path.join(assetsDirectory(projectId), revisions[revisions.length - 1]));
    },

    // 先占位再调用 Provider：同一 requestId 的并发提交只有一个能占到位。
    async reserveGeneration(projectId, { requestId, designRevision, createdAt }) {
      const directory = assetsDirectory(projectId);
      await mkdir(directory, { recursive: true });
      await assertSafeDirectory(directory);
      const record = {
        schemaVersion: "2.0.0",
        projectId,
        requestId,
        designRevision,
        revision: 1,
        status: "pending",
        assetIds: [],
        error: null,
        createdAt
      };
      try {
        await immutableWrite(generationPath(projectId, requestId, 1), `${JSON.stringify(record, null, 2)}
`);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new ConceptAssetStoreError(
            "CONCEPT_GENERATION_ALREADY_EXISTS",
            "a generation with this request id already exists",
            { cause: error }
          );
        }
        throw error;
      }
      return record;
    },

    async completeGeneration(projectId, requestId, { status, assetIds = [], error = null }) {
      const current = await store.readGeneration(projectId, requestId);
      if (!current) {
        throw new ConceptAssetStoreError("CONCEPT_GENERATION_NOT_FOUND", "generation record does not exist");
      }
      const next = { ...current, revision: current.revision + 1, status, assetIds, error };
      await immutableWrite(
        generationPath(projectId, requestId, next.revision),
        `${JSON.stringify(next, null, 2)}
`
      );
      return next;
    },

    // 状态变化写成新修订，既有文件永不改写。
    async recordSelection(projectId, assetId, { status, selectedAt }) {
      const current = await store.readAsset(projectId, assetId);
      const next = { ...current, revision: current.revision + 1, status, selectedAt };
      return persist(projectId, next, null);
    }
  };

  return store;
}
