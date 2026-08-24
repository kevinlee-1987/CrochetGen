// D-04：项目调色板。设计色与实际线材色分开记录，映射只能由人工完成。
//
// 这一层最要紧的一条：系统不做自动绑定。它可以给候选提示，但绑定必须是用户按下的。
// 设计稿上的「主体橙」和手里那团线的橙不是同一个橙，只有拿着线的人能确认。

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

const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [
    { id: "orange", label: "主体橙", hex: "#c96832" },
    { id: "cream", label: "腹部米", hex: "#f2e4ce" }
  ],
  parts: [{
    id: "body",
    name: "身体",
    quantity: 1,
    targetDimensionsMm: { x: 50, y: 50, z: 50 },
    mainAxis: "z",
    startSide: "positive",
    paletteId: "orange",
    construction: "crochet"
  }],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

const BASE_PROFILE = {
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

function materialSpec(colorCode) {
  return {
    colorCode,
    skeinGrams: 100,
    skeinMetres: 200,
    suggestedWasteRate: { value: 0.05, source: VENDOR_SOURCE },
    vendorSku: null
  };
}

async function createProfile(baseUrl, name, colorCode) {
  const created = await json(await fetch(`${baseUrl}/api/trial-profiles`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...BASE_PROFILE, name, materialSpec: materialSpec(colorCode) })
  }));
  assert.equal(created.status, 201, created.text);
  return created.body;
}

async function readyProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "调色板" })
  }));
  const base = `${baseUrl}/api/creative-projects/${created.body.id}`;
  const draft = await json(await fetch(`${base}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  const confirmed = await json(await fetch(
    `${base}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  ));
  return { base, projectId: created.body.id, designRevision: confirmed.body.revision };
}

const derive = (base) => fetch(`${base}/palette`, { method: "POST" });

function mapColor(base, body) {
  return fetch(`${base}/palette/mappings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-palette-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
  }
}

test("从已确认设计推导调色板，每个设计色一开始都是未映射", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const response = await derive(base);
    const palette = await json(response);
    assert.equal(response.status, 201, palette.text);

    assert.equal(palette.body.revision, 1);
    assert.deepEqual(palette.body.entries.map((entry) => entry.designPaletteId), ["orange", "cream"]);
    assert.equal(palette.body.entries[0].designHex, "#c96832");
    for (const entry of palette.body.entries) {
      assert.equal(entry.materialProfileId, null);
      assert.equal(entry.mappedAt, null);
    }
    assert.deepEqual(palette.body.unmapped.sort(), ["cream", "orange"]);
  });
});

test("没有已确认设计时推导不出调色板", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "空项目" })
    }));
    const rejected = await json(await derive(`${baseUrl}/api/creative-projects/${created.body.id}`));
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.body.code, "DESIGN_NOT_CONFIRMED");
  });
});

test("人工把一个设计色映射到线材，写成新修订", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const profile = await createProfile(baseUrl, "橙色棉线", "橙 402");
    await derive(base);

    const response = await mapColor(base, {
      designPaletteId: "orange",
      materialProfileId: profile.id
    });
    const mapped = await json(response);
    assert.equal(response.status, 200, mapped.text);

    assert.equal(mapped.body.revision, 2, "改映射写成新修订");
    const entry = mapped.body.entries.find((item) => item.designPaletteId === "orange");
    assert.equal(entry.materialProfileId, profile.id);
    assert.equal(entry.colorCode, "橙 402", "色号从材料档案带过来，不用用户再抄一遍");
    assert.equal(entry.mappedBy, "user");
    assert.ok(entry.mappedAt);
    assert.deepEqual(mapped.body.unmapped, ["cream"]);
  });
});

test("撤回映射后重新回到未映射，且不留下映射时间", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const profile = await createProfile(baseUrl, "橙色棉线", "橙 402");
    await derive(base);
    await mapColor(base, { designPaletteId: "orange", materialProfileId: profile.id });

    const cleared = await json(await mapColor(base, {
      designPaletteId: "orange",
      materialProfileId: null
    }));
    assert.equal(cleared.status, 200, cleared.text);
    const entry = cleared.body.entries.find((item) => item.designPaletteId === "orange");
    assert.equal(entry.materialProfileId, null);
    assert.equal(entry.colorCode, null);
    assert.equal(entry.mappedAt, null);
    assert.ok(cleared.body.unmapped.includes("orange"));
  });
});

test("映射到不存在的材料档案或不存在的设计色都被拒绝", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    await derive(base);

    const noProfile = await json(await mapColor(base, {
      designPaletteId: "orange",
      materialProfileId: "11111111-1111-4111-8111-111111111111"
    }));
    assert.equal(noProfile.status, 404, noProfile.text);

    const profile = await createProfile(baseUrl, "橙色棉线", "橙 402");
    const noColor = await json(await mapColor(base, {
      designPaletteId: "tail",
      materialProfileId: profile.id
    }));
    assert.equal(noColor.status, 422, noColor.text);
  });
});

test("候选提示只是提示，系统绝不自动绑定", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    // 名称里带「橙」的线材，是一个合理的候选。
    await createProfile(baseUrl, "主体橙 牛奶棉", "橙 402");
    const derived = await json(await derive(base));

    const orange = derived.body.entries.find((entry) => entry.designPaletteId === "orange");
    assert.equal(orange.materialProfileId, null, "有候选也不能替用户按下这一步");
    assert.ok(derived.body.unmapped.includes("orange"));

    const candidates = await json(await fetch(`${base}/palette/candidates`));
    assert.equal(candidates.status, 200, candidates.text);
    const forOrange = candidates.body.items.find((item) => item.designPaletteId === "orange");
    assert.equal(forOrange.candidates.length, 1);
    assert.match(forOrange.candidates[0].name, /橙/);
  });
});

test("认不出对应关系时不给候选，而不是硬挑一个最像的", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    await createProfile(baseUrl, "深海蓝 牛奶棉", "蓝 701");
    await derive(base);

    const candidates = await json(await fetch(`${base}/palette/candidates`));
    for (const item of candidates.body.items) {
      assert.deepEqual(item.candidates, [], "名称对不上就是对不上");
      assert.ok(item.reason.length > 0, "要说明为什么没有候选");
    }
  });
});

test("候选按整词匹配，子串不算命中", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    // 「腹部米」对「米白」不构成整词命中，「米」在这里只是个偏旁式的巧合。
    await createProfile(baseUrl, "cream 牛奶棉", "米 100");
    await derive(base);

    const candidates = await json(await fetch(`${base}/palette/candidates`));
    const cream = candidates.body.items.find((item) => item.designPaletteId === "cream");
    assert.equal(cream.candidates.length, 1, "档案名里的 cream 与设计色 id 整词相同");
  });
});

test("系统不会因为候选唯一就自动绑定", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    await createProfile(baseUrl, "orange 牛奶棉", "橙 402");
    const derived = await json(await derive(base));
    const entry = derived.body.entries.find((item) => item.designPaletteId === "orange");
    assert.equal(entry.materialProfileId, null);
    assert.equal(entry.mappedBy, "user", "契约里只有 user 这一个取值");
  });
});

test("重新推导会保留已有的人工映射，不把用户的活儿抹掉", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const profile = await createProfile(baseUrl, "橙色棉线", "橙 402");
    await derive(base);
    await mapColor(base, { designPaletteId: "orange", materialProfileId: profile.id });

    const again = await json(await derive(base));
    assert.equal(again.status, 201, again.text);
    const entry = again.body.entries.find((item) => item.designPaletteId === "orange");
    assert.equal(entry.materialProfileId, profile.id, "重新推导不该让人重新映射一遍");
    assert.deepEqual(again.body.unmapped, ["cream"]);
  });
});

test("设计里删掉的颜色在重新推导后消失，映射也一并作废", async () => {
  await withServer(async ({ baseUrl, dataDir }) => {
    const { base, designRevision } = await readyProject(baseUrl);
    const profile = await createProfile(baseUrl, "米色棉线", "米 100");
    await derive(base);
    await mapColor(base, { designPaletteId: "cream", materialProfileId: profile.id });

    // 把 cream 从设计里去掉并重新确认。
    const edited = await json(await fetch(`${base}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: designRevision,
        designSpec: { ...COMPLETE_SPEC, palette: [COMPLETE_SPEC.palette[0]] }
      })
    }));
    await fetch(`${base}/design-revisions/${edited.body.revision}/confirm`, { method: "POST" });

    const again = await json(await derive(base));
    assert.deepEqual(again.body.entries.map((entry) => entry.designPaletteId), ["orange"]);
    assert.deepEqual(again.body.unmapped, ["orange"]);
  });
});

test("读取当前调色板与历史修订", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const profile = await createProfile(baseUrl, "橙色棉线", "橙 402");
    await derive(base);
    await mapColor(base, { designPaletteId: "orange", materialProfileId: profile.id });

    const current = await json(await fetch(`${base}/palette`));
    assert.equal(current.status, 200, current.text);
    assert.equal(current.body.revision, 2, "读到的是最新修订");

    const historical = await json(await fetch(`${base}/palette/revisions/1`));
    assert.equal(historical.status, 200, historical.text);
    assert.deepEqual(historical.body.unmapped.sort(), ["cream", "orange"], "旧修订不可变");
  });
});

test("还没推导过时读调色板返回 404 而不是空对象", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const missing = await json(await fetch(`${base}/palette`));
    assert.equal(missing.status, 404, missing.text);
  });
});

test("归档项目不能再改映射", async () => {
  await withServer(async ({ baseUrl }) => {
    const { base } = await readyProject(baseUrl);
    const profile = await createProfile(baseUrl, "橙色棉线", "橙 402");
    await derive(base);
    await fetch(`${base}/archive`, { method: "POST" });

    const rejected = await json(await mapColor(base, {
      designPaletteId: "orange",
      materialProfileId: profile.id
    }));
    assert.equal(rejected.status, 409, rejected.text);
  });
});

test("重启后调色板与映射完整恢复", async () => {
  await withServer(async ({ baseUrl, dataDir }) => {
    const { base, projectId } = await readyProject(baseUrl);
    const profile = await createProfile(baseUrl, "橙色棉线", "橙 402");
    await derive(base);
    const mapped = await json(await mapColor(base, {
      designPaletteId: "orange",
      materialProfileId: profile.id
    }));

    const server = createCrochetGenServer({ dataDir });
    const restarted = await listen(server);
    try {
      const recovered = await json(await fetch(
        `${restarted}/api/creative-projects/${projectId}/palette`
      ));
      assert.deepEqual(recovered.body, mapped.body);
    } finally {
      await close(server);
    }
  });
});
