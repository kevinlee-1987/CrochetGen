// D-03：材料档案的 Phase D 扩展字段走 HTTP。
// 这一层只新增字段，既有 trial profile 的字段一个都不许改——
// Phase 0 的图解流程仍然锁着它们，动一个就会波及已经跑通的东西。

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function json(response) {
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text };
}

// 既有必填字段，一个都不能少——它们是 Phase 0 就锁定的。
const BASE_PROFILE = {
  name: "橙色棉线 3.0mm",
  testerName: "Kevin",
  yarnBrand: "某品牌",
  yarnName: "牛奶棉",
  yarnWeight: "worsted",
  fiber: "棉",
  yarnSpecification: "100g/200m",
  yarnLot: "L2026-09",
  hookBrand: "某钩",
  hookSizeMm: 3,
  stitchesPer10cm: 20,
  roundsPer10cm: 22,
  stuffingLevel: "standard"
};

const VENDOR_SOURCE = { kind: "vendor-spec", reference: "线标标称损耗 5%", sampleCount: null };

const MATERIAL_SPEC = {
  colorCode: "橙 402",
  skeinGrams: 100,
  skeinMetres: 200,
  suggestedWasteRate: { value: 0.05, source: VENDOR_SOURCE },
  vendorSku: "MK-402"
};

function create(baseUrl, body) {
  return fetch(`${baseUrl}/api/trial-profiles`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-material-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
  }
}

test("创建材料档案时可以带上 Phase D 的扩展字段", async () => {
  await withServer(async ({ baseUrl }) => {
    const response = await create(baseUrl, { ...BASE_PROFILE, materialSpec: MATERIAL_SPEC });
    const created = await json(response);
    assert.equal(response.status, 201, created.text);

    assert.deepEqual(created.body.materialSpec, MATERIAL_SPEC);
    // 既有字段原样保留。
    assert.equal(created.body.yarnName, "牛奶棉");
    assert.equal(created.body.stitchesPer10cm, 20);
    assert.equal(created.body.revision, 1);
  });
});

test("不带扩展字段的老档案照样能建，materialSpec 是 null", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await create(baseUrl, BASE_PROFILE));
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.materialSpec, null, "没填不是错误，是「还没填」");
    assert.equal(created.body.packagingComplete, false);
  });
});

test("包装规格齐全时明确标出来，缺任一项就不算齐", async () => {
  await withServer(async ({ baseUrl }) => {
    const complete = await json(await create(baseUrl, { ...BASE_PROFILE, materialSpec: MATERIAL_SPEC }));
    assert.equal(complete.body.packagingComplete, true);

    for (const missing of ["skeinGrams", "skeinMetres"]) {
      const partial = await json(await create(baseUrl, {
        ...BASE_PROFILE,
        materialSpec: { ...MATERIAL_SPEC, [missing]: null }
      }));
      assert.equal(partial.status, 201, `缺 ${missing} 不该是校验错误`);
      assert.equal(
        partial.body.packagingComplete,
        false,
        `缺 ${missing} 就算不出买几团，必须标出来让下游降级`
      );
    }
  });
});

test("建议损耗率必须带来源，裸数字被拒绝", async () => {
  await withServer(async ({ baseUrl }) => {
    const bare = await json(await create(baseUrl, {
      ...BASE_PROFILE,
      materialSpec: { ...MATERIAL_SPEC, suggestedWasteRate: 0.05 }
    }));
    assert.equal(bare.status, 400, bare.text);
    assert.match(bare.body.error, /损耗率|来源/);

    const noSource = await json(await create(baseUrl, {
      ...BASE_PROFILE,
      materialSpec: { ...MATERIAL_SPEC, suggestedWasteRate: { value: 0.05, source: null } }
    }));
    assert.equal(noSource.status, 400, noSource.text);
  });
});

test("扩展字段不合法时整个请求被拒绝，不落一份半对的档案", async () => {
  await withServer(async ({ baseUrl }) => {
    const rejected = await json(await create(baseUrl, {
      ...BASE_PROFILE,
      materialSpec: { ...MATERIAL_SPEC, skeinGrams: -1 }
    }));
    assert.equal(rejected.status, 400, rejected.text);

    const listed = await json(await fetch(`${baseUrl}/api/trial-profiles`));
    assert.equal(listed.body.total, 0, "校验失败不能留下任何档案");
  });
});

test("扩展字段里的未知字段被拒绝", async () => {
  await withServer(async ({ baseUrl }) => {
    const rejected = await json(await create(baseUrl, {
      ...BASE_PROFILE,
      materialSpec: { ...MATERIAL_SPEC, vendorPrice: 39.9 }
    }));
    assert.equal(rejected.status, 400, "采购比价不在本阶段范围内");
  });
});

test("更新档案会写成新修订，扩展字段跟着一起更新", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await create(baseUrl, { ...BASE_PROFILE, materialSpec: MATERIAL_SPEC }));

    const updated = await json(await fetch(`${baseUrl}/api/trial-profiles/${created.body.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...BASE_PROFILE,
        materialSpec: { ...MATERIAL_SPEC, colorCode: "橙 403", vendorSku: "MK-403" }
      })
    }));
    assert.equal(updated.status, 200, updated.text);
    assert.equal(updated.body.revision, 2);
    assert.equal(updated.body.colorCode, undefined, "色号只住在 materialSpec 里，不往顶层散");
    assert.equal(updated.body.materialSpec.colorCode, "橙 403");
    assert.equal(updated.body.createdAt, created.body.createdAt);
  });
});

test("更新时不带扩展字段会把它清空，而不是悄悄留着旧的", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await create(baseUrl, { ...BASE_PROFILE, materialSpec: MATERIAL_SPEC }));
    const updated = await json(await fetch(`${baseUrl}/api/trial-profiles/${created.body.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BASE_PROFILE)
    }));
    // 整份提交就是整份覆盖。留着旧的会让用户以为自己删掉了，其实没删。
    assert.equal(updated.body.materialSpec, null);
    assert.equal(updated.body.packagingComplete, false);
  });
});

test("列表里也能看到扩展字段与包装是否齐全", async () => {
  await withServer(async ({ baseUrl }) => {
    await create(baseUrl, { ...BASE_PROFILE, materialSpec: MATERIAL_SPEC });
    const listed = await json(await fetch(`${baseUrl}/api/trial-profiles`));
    assert.equal(listed.body.total, 1);
    assert.equal(listed.body.items[0].materialSpec.colorCode, "橙 402");
    assert.equal(listed.body.items[0].packagingComplete, true);
  });
});

test("重启后扩展字段完整恢复", async () => {
  await withServer(async ({ baseUrl, dataDir }) => {
    const created = await json(await create(baseUrl, { ...BASE_PROFILE, materialSpec: MATERIAL_SPEC }));

    const server = createCrochetGenServer({ dataDir });
    const restarted = await listen(server);
    try {
      const listed = await json(await fetch(`${restarted}/api/trial-profiles`));
      assert.deepEqual(listed.body.items[0].materialSpec, MATERIAL_SPEC);
      assert.equal(listed.body.items[0].packagingComplete, true);
      assert.equal(listed.body.items[0].id, created.body.id);
    } finally {
      await close(server);
    }
  });
});

test("Phase 0 的生成流程仍然只认既有字段，不受扩展影响", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await create(baseUrl, { ...BASE_PROFILE, materialSpec: MATERIAL_SPEC }));
    // 既有的 gauge 与线材字段必须原样在顶层，生成任务是照着它们锁快照的。
    for (const field of Object.keys(BASE_PROFILE)) {
      assert.deepEqual(created.body[field], BASE_PROFILE[field], `${field} 不能被扩展改动`);
    }
  });
});
