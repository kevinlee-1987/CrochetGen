// 部件任务服务的错误语义测试。
//
// 守的是一条规矩：服务抛给上层的每一条错误都自带 HTTP 语义。
// 仓储层的「任务不存在」原样漏出去时，web 层那张 storeStatusCodes 表里没有它，
// 就会落到 500——而「别人项目里的任务 id」和「随手编的 id」必须是同一个 404，
// 上层既分不出哪个存在，也不该把一次正常的找不到当成服务器故障。

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";
import { createPartTaskService } from "../src/part-task-service.mjs";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const MISSING_TASK_ID = "22222222-2222-4222-8222-222222222222";
const JOB_ID = "33333333-3333-4333-8333-333333333333";

/** 仓储层的错误只有 code 没有 statusCode，而且 message 里带着数据目录的绝对路径。 */
function storeError(code) {
  const error = new Error(`${code}: ${path.join("C:", "crochetgen-data", "creative-projects")} 下没有这个文件`);
  error.name = "CreativeProjectStoreError";
  error.code = code;
  return error;
}

/** 除了 readPartTask 一定失败，其余依赖都给到位，避免测试撞在别的前置检查上。 */
function serviceWithFailingRead(code) {
  return createPartTaskService({
    store: {
      async readProject() {
        return { id: PROJECT_ID, status: "active" };
      },
      async readPartTask() {
        throw storeError(code);
      },
      async listPartTasks() {
        return { total: 0, items: [] };
      },
      async readPartPlan() {
        return null;
      },
      async writePartTask(projectId, task) {
        return task;
      }
    },
    partPlanService: {
      async getLatest() {
        return { status: "confirmed", revision: 1, parts: [] };
      },
      async getLatestConfirmed() {
        return { revision: 1, parts: [] };
      }
    },
    lookupJob: async () => ({ id: JOB_ID, status: "succeeded" }),
    modelAssetStore: {
      async listAssets() {
        return { items: [] };
      },
      async readAsset() {
        throw new Error("读不到任务就不该走到读资产这一步");
      },
      async readPartStl() {
        throw new Error("读不到任务就不该走到读 STL 这一步");
      }
    },
    submitPatternJob: async () => {
      throw new Error("读不到任务就不该排图解任务");
    }
  });
}

/** 四条路由各自的入口，参数都填成合法值，唯一的失败原因只能是任务不存在。 */
function entryPoints(service) {
  return {
    getTask: () => service.getTask(PROJECT_ID, MISSING_TASK_ID),
    transition: () => service.transition(PROJECT_ID, MISSING_TASK_ID, { status: "queued" }),
    submitPattern: () => service.submitPattern(PROJECT_ID, MISSING_TASK_ID, {
      stitchesPer10cm: 20,
      roundsPer10cm: 22,
      modelAssetId: "44444444-4444-4444-8444-444444444444",
      objectName: "body"
    }),
    syncPattern: () => service.syncPattern(PROJECT_ID, MISSING_TASK_ID),
    bindModel: () => service.bindModel(PROJECT_ID, MISSING_TASK_ID, { modelJobId: JOB_ID })
  };
}

test("任务不存在时每个入口都抛出 404，而不是让仓储错误裸奔成 500", async () => {
  const service = serviceWithFailingRead("PART_TASK_NOT_FOUND");
  for (const [name, call] of Object.entries(entryPoints(service))) {
    await assert.rejects(call, (error) => {
      assert.equal(error.name, "PartTaskServiceError", `${name} 必须由服务层重新表述`);
      assert.equal(error.code, "PART_TASK_NOT_FOUND", name);
      assert.equal(error.statusCode, 404, `${name} 缺 statusCode 会在 web 层落到 500`);
      return true;
    }, name);
  }
});

test("重新表述后的「找不到任务」不再带出数据目录的绝对路径", async () => {
  const service = serviceWithFailingRead("PART_TASK_NOT_FOUND");
  for (const [name, call] of Object.entries(entryPoints(service))) {
    await assert.rejects(call, (error) => {
      assert.doesNotMatch(error.message, /crochetgen-data|creative-projects/, name);
      return true;
    }, name);
  }
});

test("任务 id 不是合法 UUID 是请求错误，返回 400 而不是 500", async () => {
  const service = serviceWithFailingRead("INVALID_PART_TASK_ID");
  for (const [name, call] of Object.entries(entryPoints(service))) {
    await assert.rejects(call, (error) => {
      assert.equal(error.code, "INVALID_PART_TASK_ID", name);
      assert.equal(error.statusCode, 400, name);
      return true;
    }, name);
  }
});

test("仓储抛出的其他错误照原样上抛，不被伪装成找不到", async () => {
  const service = serviceWithFailingRead("PART_TASK_CORRUPT");
  await assert.rejects(service.getTask(PROJECT_ID, MISSING_TASK_ID), (error) => {
    assert.equal(error.code, "PART_TASK_CORRUPT", "存坏了是服务器的问题，不能说成不存在");
    assert.equal(error.statusCode, undefined);
    return true;
  });
});

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("四条部件任务路由拿到不存在的任务 id 时，HTTP 上就是 404", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-part-task-service-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const created = await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "找不到的任务" })
    });
    const project = await created.json();
    assert.equal(created.status, 201, JSON.stringify(project));
    const tasksUrl = `${baseUrl}/api/creative-projects/${project.id}/part-tasks/${MISSING_TASK_ID}`;

    const routes = [
      ["GET", tasksUrl, null],
      ["POST", `${tasksUrl}/status`, { status: "queued" }],
      ["POST", `${tasksUrl}/pattern`, { stitchesPer10cm: 20, roundsPer10cm: 22 }],
      ["POST", `${tasksUrl}/pattern/sync`, null]
    ];
    for (const [method, url, body] of routes) {
      const response = await fetch(url, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})
      });
      const text = await response.text();
      assert.equal(response.status, 404, `${method} ${url} → ${response.status} ${text}`);
      assert.equal(JSON.parse(text).code, "PART_TASK_NOT_FOUND", `${method} ${url}`);
    }
  } finally {
    await close(server);
  }
});
