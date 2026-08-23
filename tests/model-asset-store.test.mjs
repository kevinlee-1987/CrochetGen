import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MAX_MODEL_ASSET_BYTES,
  ModelAssetStoreError,
  createModelAssetStore,
  sniffModelFormat
} from "../src/model-asset-store.mjs";
import { validateModelAsset } from "../src/model-asset.mjs";
import { parseGltf } from "../src/gltf-import.mjs";
import { normalizeModel } from "../src/model-normalizer.mjs";
import { extractSemantics } from "../src/model-semantics.mjs";
import { renderFixture } from "../scripts/glb-fixtures.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ASSET_ID = "22222222-2222-4222-8222-222222222222";
const PARTS = [
  { id: "body", name: "身体", quantity: 1 },
  { id: "head", name: "头部", quantity: 1 }
];
const PALETTE = [
  { id: "orange", label: "主体橙", hex: "#c96832" },
  { id: "cream", label: "腹部米", hex: "#f2e4ce" }
];

async function withStore(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-model-store-"));
  try {
    await run({ store: createModelAssetStore({ dataDir }), dataDir });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** 走完解析 → 标准化 → 语义提取，拿到可以入库的一整份材料。 */
function prepare(fixtureName = "two-objects") {
  const original = renderFixture(fixtureName);
  const normalized = normalizeModel(parseGltf(original), { sourceUnit: "meter" });
  const semantics = extractSemantics(normalized, { parts: PARTS, palette: PALETTE });
  const assigned = new Map(semantics.partAssignments.map((entry) => [entry.objectName, entry.partId]));
  return {
    original,
    input: {
      partPlanRevision: 4,
      source: "user-upload",
      originalFormat: "glb",
      originalName: `${fixtureName}.glb`,
      normalizer: normalized.normalizer,
      manifest: semantics.manifest,
      parts: normalized.parts.map((part) => ({
        objectName: part.objectName,
        partId: assigned.get(part.objectName) ?? null,
        normalizedSha256: part.sha256,
        triangleCount: part.triangleCount,
        boundingBoxMm: part.boundingBoxMm,
        worldTransform: part.worldTransform,
        gate: { outcome: "generatable", reasons: [], preflightVersion: "1.1.0" }
      })),
      createdAt: "2026-08-24T10:00:00.000Z"
    },
    partBinaries: Object.fromEntries(normalized.parts.map((part) => [part.objectName, part.stl]))
  };
}

async function expectRejection(run, code) {
  let error = null;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ModelAssetStoreError, `期望 ${code}，实际抛出 ${error?.name}：${error?.message}`);
  assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}`);
  return error;
}

test("写入后能读回一份合法的模型资产", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    const written = await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });

    assert.equal(written.id, ASSET_ID);
    assert.equal(written.projectId, PROJECT_ID);
    assert.equal(written.revision, 1);
    assert.equal(written.confirmedAt, null, "刚入库的资产还没有人工确认");
    assert.equal(written.byteLength, original.length);
    assert.equal(written.originalSha256, createHash("sha256").update(original).digest("hex"));
    assert.equal(validateModelAsset(written).ok, true, JSON.stringify(validateModelAsset(written).errors));

    const read = await store.readAsset(PROJECT_ID, ASSET_ID);
    assert.deepEqual(read, written);
  });
});

test("原文件逐字节保留，随时可以下载回来", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });
    // 标准化失败时用户至少还有自己的模型，所以原文件必须原样保留。
    assert.deepEqual(await store.readOriginal(PROJECT_ID, ASSET_ID), original);
  });
});

test("每个部件的标准化 STL 都能按对象名读回来", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });

    for (const [objectName, stl] of Object.entries(partBinaries)) {
      assert.deepEqual(await store.readPartStl(PROJECT_ID, ASSET_ID, objectName), stl);
    }
  });
});

test("部件清单里的对象没有对应产物时拒绝写入", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    const missing = { ...partBinaries };
    delete missing.Head;
    await expectRejection(
      () => store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries: missing }),
      "MISSING_PART_BINARY"
    );
  });
});

test("元数据不合法时拒绝写入，不留下半份数据", async () => {
  await withStore(async ({ store, dataDir }) => {
    const { original, input, partBinaries } = prepare();
    await expectRejection(
      () => store.writeAssetWithId(PROJECT_ID, ASSET_ID, { ...input, partPlanRevision: 0 }, { original, partBinaries }),
      "INVALID_MODEL_ASSET"
    );
    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "model-assets");
    const entries = await readdir(directory).catch(() => []);
    assert.deepEqual(entries, [], "校验失败不能落下任何文件");
  });
});

test("同一个资产 id 不能写两次", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });
    await expectRejection(
      () => store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries }),
      "MODEL_ASSET_ALREADY_EXISTS"
    );
  });
});

test("人工确认写成新修订，旧修订仍然可读", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    const first = await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });

    const confirmed = await store.recordConfirmation(PROJECT_ID, ASSET_ID, {
      confirmedAt: "2026-08-24T11:00:00.000Z"
    });
    assert.equal(confirmed.revision, 2);
    assert.equal(confirmed.confirmedAt, "2026-08-24T11:00:00.000Z");
    assert.deepEqual(await store.readAsset(PROJECT_ID, ASSET_ID), confirmed, "当前状态是最新修订");

    const historical = await store.readAssetRevision(PROJECT_ID, ASSET_ID, 1);
    assert.deepEqual(historical, first, "旧修订不可变，仍然原样可读");
  });
});

test("改映射只产生新修订，二进制一个字节都不动", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    const first = await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });

    const remapped = await store.recordAssignments(PROJECT_ID, ASSET_ID, {
      manifest: { ...first.manifest, unmapped: { objects: ["Head"], materials: [] } },
      parts: first.parts.map((part) => part.objectName === "Head" ? { ...part, partId: null } : part)
    });
    assert.equal(remapped.revision, 2);
    assert.equal(remapped.parts.find((part) => part.objectName === "Head").partId, null);

    assert.deepEqual(await store.readOriginal(PROJECT_ID, ASSET_ID), original);
    assert.deepEqual(
      remapped.parts.map((part) => part.normalizedSha256),
      first.parts.map((part) => part.normalizedSha256),
      "产物哈希不变，说明二进制没有被重写"
    );
  });
});

test("列出一个项目下的全部模型资产，可按部件计划修订筛选", async () => {
  await withStore(async ({ store }) => {
    const { original, input, partBinaries } = prepare();
    await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });
    const second = "33333333-3333-4333-8333-333333333333";
    await store.writeAssetWithId(
      PROJECT_ID,
      second,
      { ...input, partPlanRevision: 6 },
      { original, partBinaries }
    );

    const all = await store.listAssets(PROJECT_ID);
    assert.equal(all.total, 2);
    const filtered = await store.listAssets(PROJECT_ID, { partPlanRevision: 6 });
    assert.deepEqual(filtered.items.map((asset) => asset.id), [second]);
  });
});

test("对象名再古怪也不会被拼进文件路径", async () => {
  await withStore(async ({ store, dataDir }) => {
    const nasty = "../../../etc/passwd";
    const { original, input, partBinaries } = prepare("single-box");
    const patched = {
      ...input,
      manifest: {
        ...input.manifest,
        objects: input.manifest.objects.map((object) => ({ ...object, name: nasty })),
        unmapped: { objects: [nasty], materials: input.manifest.unmapped.materials }
      },
      parts: input.parts.map((part) => ({ ...part, objectName: nasty, partId: null }))
    };
    const binaries = { [nasty]: Object.values(partBinaries)[0] };

    await store.writeAssetWithId(PROJECT_ID, ASSET_ID, patched, { original, partBinaries: binaries });
    assert.deepEqual(await store.readPartStl(PROJECT_ID, ASSET_ID, nasty), binaries[nasty]);

    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "model-assets");
    for (const entry of await readdir(directory)) {
      assert.doesNotMatch(entry, /passwd|\.\./, "对象名必须先散列再当文件名");
    }
  });
});

test("上传时提供的文件名不参与路径构造", async () => {
  await withStore(async ({ store, dataDir }) => {
    const { original, input, partBinaries } = prepare("single-box");
    await store.writeAssetWithId(
      PROJECT_ID,
      ASSET_ID,
      { ...input, originalName: "../../evil.glb" },
      { original, partBinaries }
    );
    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "model-assets");
    for (const entry of await readdir(directory)) {
      assert.doesNotMatch(entry, /evil|\.\./);
    }
    const asset = await store.readAsset(PROJECT_ID, ASSET_ID);
    assert.equal(asset.originalName, "../../evil.glb", "原始文件名照实记录，但只用于展示");
  });
});

test("模型资产目录是符号链接时拒绝读写", async () => {
  await withStore(async ({ store, dataDir }) => {
    const outside = path.join(dataDir, "outside");
    await mkdir(outside, { recursive: true });
    const projectDirectory = path.join(dataDir, "creative-projects", PROJECT_ID);
    await mkdir(projectDirectory, { recursive: true });
    try {
      await symlink(outside, path.join(projectDirectory, "model-assets"), "junction");
    } catch {
      return; // 没有创建符号链接的权限时跳过，不把这条当成失败。
    }

    const { original, input, partBinaries } = prepare("single-box");
    await expectRejection(
      () => store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries }),
      "SYMLINK_NOT_ALLOWED"
    );
  });
});

test("超过大小上限的原文件被拒绝", async () => {
  await withStore(async ({ store }) => {
    const { input, partBinaries } = prepare("single-box");
    await expectRejection(
      () => store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, {
        original: Buffer.alloc(MAX_MODEL_ASSET_BYTES + 1),
        partBinaries
      }),
      "MODEL_ASSET_TOO_LARGE"
    );
  });
});

test("不存在的资产给出明确错误，不是空值", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(() => store.readAsset(PROJECT_ID, ASSET_ID), "MODEL_ASSET_NOT_FOUND");
    await expectRejection(() => store.readOriginal(PROJECT_ID, ASSET_ID), "MODEL_ASSET_NOT_FOUND");
  });
});

test("元数据损坏时报出来，不静默当成空", async () => {
  await withStore(async ({ store, dataDir }) => {
    const { original, input, partBinaries } = prepare("single-box");
    await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });

    const directory = path.join(dataDir, "creative-projects", PROJECT_ID, "model-assets");
    const [metadata] = (await readdir(directory)).filter((name) => name.endsWith(".json"));
    await writeFile(path.join(directory, metadata), "{ broken", "utf8");
    await expectRejection(() => store.readAsset(PROJECT_ID, ASSET_ID), "MODEL_ASSET_CORRUPTED");
  });
});

test("非法的项目或资产 id 立刻被拒绝", async () => {
  await withStore(async ({ store }) => {
    await expectRejection(() => store.readAsset("not-a-uuid", ASSET_ID), "INVALID_PROJECT_ID");
    await expectRejection(() => store.readAsset(PROJECT_ID, "nope"), "INVALID_MODEL_ASSET_ID");
  });
});

test("换一个 store 实例仍然能完整恢复，包括逐字节的产物", async () => {
  await withStore(async ({ store, dataDir }) => {
    const { original, input, partBinaries } = prepare();
    const written = await store.writeAssetWithId(PROJECT_ID, ASSET_ID, input, { original, partBinaries });
    await store.recordConfirmation(PROJECT_ID, ASSET_ID, { confirmedAt: "2026-08-24T11:00:00.000Z" });

    const restarted = createModelAssetStore({ dataDir });
    const recovered = await restarted.readAsset(PROJECT_ID, ASSET_ID);
    assert.equal(recovered.revision, 2);
    assert.deepEqual(recovered.parts, written.parts);
    assert.deepEqual(await restarted.readOriginal(PROJECT_ID, ASSET_ID), original);
    for (const [objectName, stl] of Object.entries(partBinaries)) {
      assert.deepEqual(await restarted.readPartStl(PROJECT_ID, ASSET_ID, objectName), stl);
    }
  });
});

test("按内容判断模型格式，不看文件名", () => {
  assert.equal(sniffModelFormat(renderFixture("single-box")), "glb");
  assert.equal(sniffModelFormat(renderFixture("embedded-buffer")), "gltf");
  assert.equal(sniffModelFormat(Buffer.from("solid box\nendsolid box\n", "utf8")), "stl");
  assert.equal(sniffModelFormat(Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "utf8")), "obj");

  // 二进制 STL：80 字节头 + 4 字节面数 + 每面 50 字节。
  const binaryStl = Buffer.alloc(84 + 50);
  binaryStl.writeUInt32LE(1, 80);
  assert.equal(sniffModelFormat(binaryStl), "stl");

  assert.equal(sniffModelFormat(Buffer.from("hello world", "utf8")), null);
  assert.equal(sniffModelFormat(Buffer.alloc(0)), null);
  assert.equal(sniffModelFormat("not a buffer"), null);
});

test("伪装成 GLB 的文本不会因为文件名就被当成 GLB", () => {
  // 内容说了算。名字叫 model.glb 的纯文本仍然只能按内容判定。
  assert.equal(sniffModelFormat(Buffer.from("this pretends to be a model", "utf8")), null);
});
