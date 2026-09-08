// F-10：上传参考图 → 模型读图 → 设计规格与轮廓。
//
// 这条路上有三件事必须成立，缺一件它就是「看起来读了其实没读」：
//
// 1. 图真的被交给了 provider——不是被安静地丢掉；
// 2. **谱系答得出这份规格是照哪一张图、哪一个版本出来的**，
//    而且只留 id 与指纹，不留字节副本；
// 3. 假 provider 读不了图这件事**说出来**——默默忽略掉，用户会以为它被读过了，
//    而产出看起来完全正常，他会照着它一路做下去。
//
// 还有一条边界写在这里免得以后重新发现：**参考图挂在已确认的设计修订上**。
// 概念图的既有规矩是「先确认一版设计，再添加概念图」（`DESIGN_NOT_CONFIRMED`），
// 参考图复用的正是它。所以读图这条路能做的是「照着图改」，
// **做不到「先传图、再让 AI 照着图出第一版设计」**。
// 这是复用既有概念图存储的代价，换来的是不多一套契约、一份仓储、一处归属过滤——
// 而多一个「列全部」入口就多一处泄漏面。

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63600000"
  + "02000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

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
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

const post = (url, body) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body)
});

async function withServer(options, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-reference-api-"));
  const server = createCrochetGenServer({ dataDir, ...options });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

/**
 * 建项目 → 走一轮对话拿到设计修订 1 → **确认它** → 传一张参考图。
 *
 * 那句「确认它」不是仪式：概念图只能挂在**已确认**的设计修订上
 * （`DESIGN_NOT_CONFIRMED`）。所以复用概念图存储的实际代价比
 * 「要先有一版设计」还要重一档——**要先确认一版设计**。
 * 也就是说「先传图、再让 AI 照着图出第一版设计」这条在当前存储下做不到，
 * 读图只能用在「已经有一版设计，照着图改」上。
 */
async function projectWithReference(baseUrl) {
  const created = await json(await post(`${baseUrl}/api/creative-projects`, { name: "读图" }));
  const base = `${baseUrl}/api/creative-projects/${created.body.id}`;
  const first = await json(await post(`${base}/messages`, {
    content: "做一只 22cm 高的坐姿小狐狸",
    baseDesignRevision: null,
    requestId: "seed-1"
  }));
  assert.equal(first.status, 201, first.text);
  // 确认会再落一版（草稿 → 已确认是一次新修订），所以下一条消息的 baseDesignRevision
  // 是确认之后那一版，不是刚建议出来的那一版。
  const confirmed = await json(await post(`${base}/design-revisions/${first.body.designRevision.revision}/confirm`));
  assert.equal(confirmed.status, 200, confirmed.text);

  const form = new FormData();
  form.append("image", new Blob([PNG]), "reference.png");
  form.append("role", "primary");
  const asset = await json(await fetch(`${base}/concept-assets`, { method: "POST", body: form }));
  assert.equal(asset.status, 201, asset.text);
  return {
    base,
    assetId: asset.body.id,
    assetSha256: asset.body.sha256,
    designRevision: confirmed.body.revision
  };
}

test("参考图真的交给了 provider——id、类型、指纹与字节都在", async () => {
  const seen = [];
  const recording = {
    describe: () => ({ vendor: "recorder", model: "m", promptVersion: "creative-v1", promptSha256: null }),
    suggestDesign: async ({ references = [] }) => {
      seen.push(references);
      return {
        provider: "recorder",
        model: "m",
        promptVersion: "creative-v1",
        promptSha256: null,
        suggestion: {
          name: "小狐狸",
          promptSummary: "照参考图来的小狐狸",
          targetDimensionsMm: { height: 220, width: 150, depth: 135 },
          style: ["大头"],
          pose: "坐姿",
          difficulty: "unspecified",
          palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
          parts: [{
            id: "head",
            name: "头部",
            quantity: 1,
            targetDimensionsMm: { x: 92, y: 86, z: 88 },
            mainAxis: "z",
            startSide: "negative",
            paletteId: "orange",
            construction: "crochet"
          }],
          accessories: [],
          fieldSources: Object.fromEntries([
            "name", "promptSummary", "targetDimensionsMm", "style", "pose",
            "difficulty", "palette", "parts", "accessories"
          ].map((field) => [field, "ai-suggested"]))
        },
        missingInformation: [],
        usage: null
      };
    }
  };
  await withServer({ creativeProvider: recording }, async ({ baseUrl }) => {
    const { base, assetId, assetSha256, designRevision } = await projectWithReference(baseUrl);
    const replied = await json(await post(`${base}/messages`, {
      content: "照这张图改一下耳朵",
      baseDesignRevision: designRevision,
      requestId: "with-reference-1",
      referenceAssetIds: [assetId]
    }));
    assert.equal(replied.status, 201, replied.text);

    const references = seen.at(-1);
    assert.equal(references.length, 1);
    assert.equal(references[0].id, assetId);
    assert.equal(references[0].mediaType, "image/png");
    assert.equal(references[0].sha256, assetSha256);
    assert.equal(Buffer.from(references[0].base64, "base64").equals(PNG), true, "交出去的必须是那张图本身");
  });
});

test("**谱系答得出照的是哪一张图、哪一个版本**，且不留字节副本", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { base, assetId, assetSha256, designRevision } = await projectWithReference(baseUrl);
    const replied = await json(await post(`${base}/messages`, {
      content: "照这张图改一下耳朵",
      baseDesignRevision: designRevision,
      requestId: "with-reference-2",
      referenceAssetIds: [assetId]
    }));
    assert.equal(replied.status, 201, replied.text);
    // id 只说得出是哪一条记录，说不出那条记录当时是什么内容——所以指纹必须跟着走。
    assert.deepEqual(replied.body.assistantMessage.references, [
      { id: assetId, sha256: assetSha256, mediaType: "image/png" }
    ]);
    assert.equal(replied.text.includes(PNG.toString("base64")), false, "字节副本没有理由留在这里");

    // 重新读一遍：谱系落在消息上，不是只在这一次响应里。
    const messages = await json(await fetch(`${base}/messages`));
    const assistant = messages.body.messages.findLast((message) => message.role === "assistant");
    assert.deepEqual(assistant.references, [{ id: assetId, sha256: assetSha256, mediaType: "image/png" }]);
  });
});

test("不附图时谱系是空清单——「没附图」是绝大多数请求的样子，不是一种缺失", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { base, designRevision } = await projectWithReference(baseUrl);
    const replied = await json(await post(`${base}/messages`, {
      content: "再大一点",
      baseDesignRevision: designRevision,
      requestId: "no-reference-1"
    }));
    assert.equal(replied.status, 201, replied.text);
    assert.deepEqual(replied.body.assistantMessage.references, []);
  });
});

test("**假数据读不了图这件事要说出来**，不能默默忽略掉", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { base, assetId, designRevision } = await projectWithReference(baseUrl);
    const replied = await json(await post(`${base}/messages`, {
      content: "照这张图来",
      baseDesignRevision: designRevision,
      requestId: "fake-reads-nothing",
      referenceAssetIds: [assetId]
    }));
    assert.equal(replied.status, 201, replied.text);
    assert.ok(
      replied.body.assistantMessage.missingInformation.some((item) => item.includes("参考图未被读取")),
      JSON.stringify(replied.body.assistantMessage.missingInformation)
    );
  });
});

test("读不到那张图时整次失败，不是跳过它再返回一份看起来正常的建议", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { base, designRevision } = await projectWithReference(baseUrl);
    const replied = await json(await post(`${base}/messages`, {
      content: "照这张图来",
      baseDesignRevision: designRevision,
      requestId: "missing-reference",
      referenceAssetIds: ["5c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f"]
    }));
    assert.equal(replied.status, 404, replied.text);
    assert.equal(replied.body.code, "REFERENCE_IMAGE_NOT_FOUND");
  });
});

test("张数超上限时是 400，并说得出上限是多少", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { base, assetId, designRevision } = await projectWithReference(baseUrl);
    const replied = await json(await post(`${base}/messages`, {
      content: "照这些图来",
      baseDesignRevision: designRevision,
      requestId: "too-many-references",
      referenceAssetIds: Array.from({ length: 5 }, () => assetId)
    }));
    assert.equal(replied.status, 400, replied.text);
    assert.equal(replied.body.code, "TOO_MANY_REFERENCES");
    assert.match(replied.body.message, /4/);
  });
});

test("轮廓建议也读得了参考图，且图不产生尺寸", async () => {
  const seen = [];
  const recording = {
    describe: () => ({ vendor: "recorder", model: "m", promptVersion: "shape-v1", promptSha256: null }),
    suggestDesignShapes: async ({ parts = [], references = [] }) => {
      seen.push(references);
      return {
        provider: "recorder",
        model: "m",
        promptVersion: "shape-v1",
        promptSha256: null,
        // 尺寸仍然从目标尺寸倒推——图上没有比例尺。
        shapes: parts.map((part) => {
          const radius = part.targetDimensionsMm.x / 2;
          return {
            partId: part.partId,
            mainAxis: part.mainAxis,
            lengthMm: part.targetDimensionsMm[part.mainAxis],
            crossSection: { x: 1, y: part.targetDimensionsMm.y / part.targetDimensionsMm.x },
            profile: Array.from({ length: 9 }, (_unused, index) => ({
              t: index / 8,
              radiusMm: Math.round(radius * Math.sin(Math.PI * index / 8) * 1000) / 1000
            })),
            caps: { start: "closed", end: "closed" }
          };
        }),
        missingInformation: [],
        usage: null
      };
    }
  };

  await withServer({ shapeProvider: recording }, async ({ baseUrl }) => {
    const created = await json(await post(`${baseUrl}/api/creative-projects`, { name: "读图轮廓" }));
    const base = `${baseUrl}/api/creative-projects/${created.body.id}`;
    const draft = await json(await fetch(`${base}/design-spec`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseRevision: null,
        designSpec: {
          name: "轮廓小球",
          promptSummary: "一个用来跑读图闭环的橙色小球。",
          targetDimensionsMm: { height: 60, width: 60, depth: 60 },
          style: ["简单"],
          pose: "站姿",
          difficulty: "beginner",
          palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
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
        }
      })
    }));
    await post(`${base}/design-revisions/${draft.body.revision}/confirm`);

    const form = new FormData();
    form.append("image", new Blob([PNG]), "reference.png");
    form.append("role", "primary");
    const asset = await json(await fetch(`${base}/concept-assets`, { method: "POST", body: form }));
    await post(`${base}/concept-assets/${asset.body.id}/selection`, { status: "selected" });

    const plan = await json(await post(`${base}/part-plan`));
    await post(`${base}/part-plan/revisions/${plan.body.revision}/confirm`);

    const suggested = await json(await post(`${base}/part-shapes/suggestion`, {
      requestId: "shape-with-reference",
      referenceAssetIds: [asset.body.id]
    }));
    assert.equal(suggested.status, 201, suggested.text);
    assert.equal(seen.at(-1).length, 1);
    assert.equal(seen.at(-1)[0].id, asset.body.id);
    // 图给的是形状，尺寸仍以目标尺寸为准——这一条由比对在数据层兜住。
    assert.deepEqual(suggested.body.checkedDimensions, ["body"]);
  });
});
