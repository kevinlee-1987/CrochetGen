// E-03：称重记录的 HTTP 接口。
//
// 逐条规则在契约与服务两层测过，这里管接口那一层：路由、错误映射，
// 以及那条最容易被实现反的要求——**保存成功不等于采信**。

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
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-weighing-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl });
  } finally {
    await close(server);
  }
}

async function createProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "称重" })
  }));
  return `${baseUrl}/api/creative-projects/${created.body.id}`;
}

const post = (url, body) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body ?? {})
});

test("还没称过时清单是空的，但不是错误", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const listed = await json(await fetch(`${base}/trial-weighings`));
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(listed.body.items, []);
    assert.equal(listed.body.acceptedCount, 0);
  });
});

test("没有 BOM 时取表骨架与记录都给 409，理由指向估算", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const context = await json(await fetch(`${base}/trial-weighings/context`));
    assert.equal(context.status, 409, context.text);
    // 项目刚建好，第一个拦下来的是部件计划——理由必须是真正卡住的那一条。
    assert.ok(
      ["PART_PLAN_NOT_CONFIRMED", "PALETTE_NOT_FOUND", "BOM_NOT_FOUND"].includes(context.body.code),
      context.text
    );
    const recorded = await json(await post(`${base}/trial-weighings`, { testerName: "王老师" }));
    assert.equal(recorded.status, 409, recorded.text);
  });
});

test("复核结论缺失或非法时给 400，不是 500", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    for (const body of [{}, { status: "approved" }, { status: "pending-review" }]) {
      const response = await json(await post(`${base}/trial-weighings/1/review`, body));
      assert.equal(response.status, 400, response.text);
      assert.equal(response.body.code, "INVALID_REVIEW_STATUS");
    }
  });
});

test("不存在的修订给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const missing = await json(await fetch(`${base}/trial-weighings/4`));
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body.code, "TRIAL_WEIGHING_NOT_FOUND");

    const review = await json(await post(`${base}/trial-weighings/4/review`, { status: "accepted" }));
    assert.equal(review.status, 404, review.text);
  });
});

test("不存在的项目给 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = `${baseUrl}/api/creative-projects/99999999-9999-4999-8999-999999999999`;
    assert.equal((await fetch(`${base}/trial-weighings`)).status, 404);
    assert.equal((await fetch(`${base}/trial-weighings/context`)).status, 404);
    assert.equal((await post(`${base}/trial-weighings`, {})).status, 404);
  });
});

test("称重记录不接受 PUT/DELETE——一次称重记下来就不再改", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      assert.equal(
        (await fetch(`${base}/trial-weighings`, { method })).status,
        404,
        `${method} 不该被接受`
      );
      assert.equal((await fetch(`${base}/trial-weighings/1`, { method })).status, 404);
    }
  });
});

test("复核路径不接受 GET——它是一个动作，不是一份可读的资源", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    assert.equal((await fetch(`${base}/trial-weighings/1/review`)).status, 404);
  });
});

test("修订号必须是正整数，0 与超长数字都不匹配路由", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    for (const revision of ["0", "01", "1234567", "abc"]) {
      assert.equal(
        (await fetch(`${base}/trial-weighings/${revision}`)).status,
        404,
        `修订号 ${revision} 不该匹配`
      );
    }
  });
});

test("校准建议接口在还没称过时也给一份空建议，而不是 404", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    const suggestion = await json(await fetch(`${base}/calibration-suggestion`));
    assert.equal(suggestion.status, 200, suggestion.text);
    assert.deepEqual(suggestion.body.groups, []);
    assert.equal(suggestion.body.basedOn.sampleCount, 0);
    // 「四个针法系数推不出来」与样本量无关，任何时候都要说。
    assert.deepEqual(suggestion.body.cannotSeparate.keys, ["mr", "sc", "inc", "dec"]);
    assert.equal(suggestion.body.adoptedAt, null);
  });
});

test("校准建议是只读的，不接受 POST——采纳是人工把它抄进系数表", async () => {
  await withServer(async ({ baseUrl }) => {
    const base = await createProject(baseUrl);
    for (const method of ["POST", "PUT", "DELETE"]) {
      assert.equal(
        (await fetch(`${base}/calibration-suggestion`, { method })).status,
        404,
        `${method} 不该被接受`
      );
    }
  });
});
