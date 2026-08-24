// D-11：项目包服务与 JSON / ZIP 一致性。
//
// 计划 §9 的头号风险是「PDF/JSON/页面三处各算一遍导致不一致」。
// 对策是只有一个引擎、三处消费同一份修订，所以这里最要紧的一组断言是：
// ZIP 里拆出来的每一份，都必须和 `/package.json` 那一份逐字段相同。

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCreativeProjectStore } from "../src/creative-project-store.mjs";
import { createProjectPackageService } from "../src/project-package-service.mjs";
import { crc32 } from "../src/zip-store.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const BODY_JOB = "44444444-4444-4444-8444-444444444444";
const HEAD_JOB = "55555555-5555-4555-8555-555555555555";

const decoder = new TextDecoder();

const pattern = (rounds) => ({
  status: "ready-for-physical-trial",
  rounds: Array.from({ length: rounds }, (unused, index) => ({
    round: index + 1,
    tokens: [{ type: "sc", count: 12 }]
  }))
});

const DESIGN = {
  revision: 2,
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  accessories: []
};

const PLAN = {
  revision: 6,
  designRevision: 2,
  conceptAssetId: "99999999-9999-4999-8999-999999999999",
  parts: [
    { id: "body", name: "身体", quantity: 1, construction: "crochet", paletteId: "orange", parentPartId: null },
    { id: "head", name: "头", quantity: 1, construction: "crochet", paletteId: "orange", parentPartId: "body" }
  ]
};

const PALETTE = {
  revision: 3,
  entries: [{
    designPaletteId: "orange",
    designHex: "#c96832",
    materialProfileId: "33333333-3333-4333-8333-333333333333",
    colorCode: "橙 402"
  }]
};

const ASSEMBLY_REPORT = {
  assembly: {
    revision: 1,
    basePartId: "body",
    steps: [{
      id: "66666666-6666-4666-8666-666666666666",
      order: 1,
      partId: "head",
      targetPartId: "body",
      targetRound: 18,
      position: "身体顶端居中",
      orientation: "upward",
      method: "sew",
      instructions: "沿一圈藏针缝合。"
    }],
    finishingNotes: "缝合后整形。"
  },
  invalidation: { stale: false, reasons: [], messages: [] }
};

const BOM_REPORT = {
  bom: {
    revision: 1,
    bomFormulaVersion: "1.0.0",
    confidence: "C",
    status: "uncalibrated",
    lockedInputs: { partPlanRevision: 6, paletteRevision: 3, coefficientsSha256: "c".repeat(64), patterns: [], materialProfiles: [] },
    items: [{
      kind: "yarn",
      paletteId: "orange",
      materialProfileId: "33333333-3333-4333-8333-333333333333",
      colorCode: "橙 402",
      partIds: ["body", "head"],
      baseMetres: 57.6,
      seamAllowanceMetres: 0.6,
      wasteMetres: 2.88,
      totalMetres: 61.08,
      estimatedGrams: 30.54,
      purchaseUnits: 1,
      confidence: "C",
      missing: []
    }]
  },
  missingSummary: [],
  notes: [],
  invalidation: { stale: false, reasons: [], messages: [] }
};

function task(partId, jobId, overrides = {}) {
  return {
    id: `task-${partId}`,
    partId,
    status: "succeeded",
    patternJobId: jobId,
    invalidation: { stale: false, reasons: [], messages: [] },
    ...overrides
  };
}

const rejecting = (code) => async () => {
  const error = new Error(code);
  error.code = code;
  throw error;
};

async function withService(overrides = {}, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-package-"));
  const store = createCreativeProjectStore({ dataDir });
  await store.createProject({
    schemaVersion: "2.0.0",
    id: PROJECT_ID,
    name: "坐姿小狐狸",
    status: "draft",
    activeWorkspace: "creative",
    activeConversationId: null,
    activeDesignRevision: 2,
    confirmedDesignRevision: 2,
    downstreamState: {
      concept: "not-started",
      partPlan: "not-started",
      models: "not-started",
      patterns: "not-started",
      assembly: "not-started",
      bom: "not-started"
    },
    createdAt: "2026-08-24T09:00:00.000Z",
    updatedAt: "2026-08-24T09:00:00.000Z"
  });

  const jobs = {
    [BODY_JOB]: { pattern: pattern(20), patternSha256: "a".repeat(64) },
    [HEAD_JOB]: { pattern: pattern(12), patternSha256: "b".repeat(64) }
  };

  const service = createProjectPackageService({
    store: {
      ...store,
      readProject: (id) => store.readProject(id),
      readDesignRevision: async () => ("design" in overrides ? overrides.design : DESIGN)
    },
    partPlanService: {
      getLatestConfirmed: async () => ("plan" in overrides ? overrides.plan : PLAN)
    },
    partTaskService: {
      listTasks: async () => ({
        items: overrides.tasks ?? [task("body", BODY_JOB), task("head", HEAD_JOB)]
      })
    },
    paletteService: {
      getPalette: "palette" in overrides
        ? (overrides.palette === null ? rejecting("PALETTE_NOT_FOUND") : async () => overrides.palette)
        : async () => PALETTE
    },
    assemblyService: {
      getLatest: "assembly" in overrides
        ? (overrides.assembly === null ? rejecting("ASSEMBLY_NOT_FOUND") : async () => overrides.assembly)
        : async () => ASSEMBLY_REPORT
    },
    bomService: {
      getLatest: "bom" in overrides
        ? (overrides.bom === null ? rejecting("BOM_NOT_FOUND") : async () => overrides.bom)
        : async () => BOM_REPORT
    },
    readPatternJob: async (jobId) => jobs[jobId] ?? null,
    now: () => "2026-08-24T10:00:00.000Z"
  });

  try {
    await run({ service, store });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** 一个只够本测试用的 store 模式 ZIP 读取器：按中央目录逐条取出内容。 */
function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50, "结尾必须是中央目录结束记录");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);

  const files = new Map();
  for (let index = 0; index < count; index += 1) {
    assert.equal(view.getUint32(offset, true), 0x02014b50);
    const checksum = view.getUint32(offset + 16, true);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));

    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(start, start + size);
    assert.equal(crc32(data), checksum, `${name} 的 CRC 对不上`);
    files.set(name, data);
    offset += 46 + nameLength;
  }
  return files;
}

test("取齐各份修订，产出一份完整的包", async () => {
  await withService({}, async ({ service }) => {
    const pkg = await service.getPackage(PROJECT_ID);
    assert.equal(pkg.completeness.complete, true, JSON.stringify(pkg.completeness.missing));
    assert.equal(pkg.design.revision, 2);
    assert.equal(pkg.partPlan.revision, 6);
    assert.deepEqual(pkg.patterns.map((entry) => entry.partId), ["body", "head"]);
    assert.equal(pkg.bom.revision, 1);
    assert.equal(pkg.assembly.revision, 1);
  });
});

test("ZIP 里的每一份都和 package.json 逐字段相同——只有一份真相", async () => {
  await withService({}, async ({ service }) => {
    const pkg = await service.getPackage(PROJECT_ID);
    const { bytes } = await service.getZip(PROJECT_ID);
    const files = readZip(bytes);

    const inZip = JSON.parse(decoder.decode(files.get("project-package.json")));
    assert.deepEqual(inZip, pkg, "顶层那份必须就是 /package.json 返回的那一份");
    assert.deepEqual(JSON.parse(decoder.decode(files.get("bom.json"))), pkg.bom);
    assert.deepEqual(JSON.parse(decoder.decode(files.get("assembly.json"))), pkg.assembly);
    assert.deepEqual(
      JSON.parse(decoder.decode(files.get("patterns/body.json"))),
      pkg.patterns.find((entry) => entry.partId === "body").pattern
    );
  });
});

test("ZIP 里的 BOM 数字和落盘修订逐字相同，没有被重算过", async () => {
  await withService({}, async ({ service }) => {
    const files = readZip((await service.getZip(PROJECT_ID)).bytes);
    const bom = JSON.parse(decoder.decode(files.get("bom.json")));
    assert.deepEqual(bom.items, BOM_REPORT.bom.items);
    assert.equal(bom.items[0].estimatedGrams, 30.54);
    assert.equal(bom.items[0].purchaseUnits, 1);
  });
});

test("ZIP 的条目清单与包内容对得上", async () => {
  await withService({}, async ({ service }) => {
    const files = readZip((await service.getZip(PROJECT_ID)).bytes);
    assert.deepEqual([...files.keys()], [
      "project-package.json",
      "README.txt",
      "patterns/body.json",
      "patterns/head.json",
      "assembly.json",
      "bom.json"
    ]);
  });
});

test("同一组修订重导一次，产出逐字节相同的 ZIP", async () => {
  await withService({}, async ({ service }) => {
    const first = await service.getZip(PROJECT_ID);
    const second = await service.getZip(PROJECT_ID);
    assert.deepEqual([...first.bytes], [...second.bytes]);
  });
});

test("下载名带项目 id 前缀与两个修订号，不抄项目名", async () => {
  await withService({}, async ({ service }) => {
    const { fileName } = await service.getZip(PROJECT_ID);
    assert.equal(fileName, "crochetgen-11111111-d2-p6.zip");
    assert.ok(!fileName.includes("狐狸"), "项目名可以随便改，抄进文件名会让两份同名文件其实是不同版本");
  });
});

test("没有装配和 BOM 时照样导得出草稿，缺口写在包里", async () => {
  await withService({ assembly: null, bom: null }, async ({ service }) => {
    const pkg = await service.getPackage(PROJECT_ID);
    assert.equal(pkg.completeness.complete, false);
    assert.deepEqual(
      pkg.completeness.missing.map((gap) => gap.area).sort(),
      ["assembly", "bom"]
    );
    // 草稿也要能下载，不能因为不完整就什么都拿不到。
    const files = readZip((await service.getZip(PROJECT_ID)).bytes);
    assert.ok(files.has("project-package.json"));
    assert.ok(!files.has("bom.json"));
    assert.match(decoder.decode(files.get("README.txt")), /并不完整/);
  });
});

test("图解过期的部件不放进包里，但要说清楚是过期不是没有", async () => {
  await withService({
    tasks: [
      task("body", BODY_JOB),
      task("head", HEAD_JOB, {
        invalidation: { stale: true, reasons: ["MODEL_STALE"], messages: ["模型已更新。"] }
      })
    ]
  }, async ({ service }) => {
    const pkg = await service.getPackage(PROJECT_ID);
    assert.deepEqual(pkg.patterns.map((entry) => entry.partId), ["body"]);
    const gap = pkg.completeness.missing.find((entry) => entry.area === "patterns");
    assert.match(gap.reason, /过期/);
    assert.match(gap.reason, /head/);
    assert.ok(!/还没有图解/.test(gap.reason), "过期和没有是两回事，说错会让用户白重跑一次");
  });
});

test("没有调色板时不算致命，但包里如实留空", async () => {
  await withService({ palette: null }, async ({ service }) => {
    const pkg = await service.getPackage(PROJECT_ID);
    assert.equal(pkg.palette, null);
  });
});

test("没有已确认部件计划时拒绝——这份包连由哪些部件组成都答不出来", async () => {
  await withService({ plan: null }, async ({ service }) => {
    await assert.rejects(
      () => service.getPackage(PROJECT_ID),
      (error) => error.code === "PART_PLAN_NOT_CONFIRMED" && error.statusCode === 409
    );
  });
});

test("部件计划照着的设计规格读不到时拒绝，不产出一份没有设计的包", async () => {
  await withService({ design: null }, async ({ service }) => {
    await assert.rejects(
      () => service.getPackage(PROJECT_ID),
      (error) => error.code === "PART_PLAN_NOT_CONFIRMED" || error.code === "DESIGN_NOT_FOUND"
    );
  });
});

test("不存在的项目直接报错，不产出空包", async () => {
  await withService({}, async ({ service }) => {
    await assert.rejects(() => service.getPackage("99999999-9999-4999-8999-999999999999"));
  });
});
