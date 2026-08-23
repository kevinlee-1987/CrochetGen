// B-12：Phase B 退出门槛的可执行版本。
// 逐条对应 docs/phase-b-development-plan.md 第 8 节，凡是能自动判定的都在这里判定。
// Lighthouse accessibility 和浏览器控制台两条需要真实浏览器，记在 docs/phase-b-acceptance.md 里。

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a"
  + "49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);

// 用户自己补全的设计规格。假 Provider 认不出的创意会如实报告缺失项而不是瞎猜，
// 这时候由人把话说全——这条路径同样属于「稳定走完」。
const MANUAL_SPEC = {
  name: "圆滚滚小恐龙",
  promptSummary: "18cm 高、短腿圆肚、绿色的坐姿小恐龙。",
  targetDimensionsMm: { height: 180, width: 140, depth: 150 },
  style: ["圆润"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "green", label: "主体绿", hex: "#5c8a4a" }],
  parts: [
    {
      id: "body",
      name: "身体",
      quantity: 1,
      targetDimensionsMm: { x: 130, y: 120, z: 140 },
      mainAxis: "y",
      startSide: "negative",
      paletteId: "green",
      construction: "crochet"
    },
    {
      id: "leg",
      name: "腿",
      quantity: 2,
      targetDimensionsMm: { x: 40, y: 55, z: 40 },
      mainAxis: "y",
      startSide: "negative",
      paletteId: "green",
      construction: "crochet"
    }
  ],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

// PRD 的三个固定创意：假 Provider 对它们分别走狐狸、兔子和通用兜底三条路径。
const FIXED_IDEAS = [
  { name: "小狐狸", idea: "做一只 22cm 高的坐姿小狐狸", providerCanComplete: true },
  { name: "长耳兔", idea: "做一只长耳朵的白兔子", providerCanComplete: true },
  // 兜底路径：Provider 不认识就如实说缺什么，绝不编造尺寸和部件。
  { name: "小恐龙", idea: "做一只圆滚滚的小恐龙", providerCanComplete: false, manualSpec: MANUAL_SPEC }
];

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

async function call(baseUrl, pathname, { method = "GET", body, form } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    cache: "no-store",
    ...(form
      ? { body: form }
      : body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  });
  const text = await response.text();
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/, text.slice(0, 200));
  return { status: response.status, body: JSON.parse(text), text };
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-phase-b-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, dataDir });
  } finally {
    await close(server);
    await rm(dataDir, { recursive: true, force: true });
  }
}

// 走完「创意 → 设计规格 → 概念图 → 部件计划 → 部件任务」，全程只用离线假 Provider。
async function runFullChain(baseUrl, { name, idea, providerCanComplete, manualSpec }) {
  const created = await call(baseUrl, "/api/creative-projects", {
    method: "POST",
    body: { name, initialIdea: idea }
  });
  assert.equal(created.status, 201, created.text);
  const projectId = created.body.id;
  const projectPath = `/api/creative-projects/${projectId}`;

  const messages = await call(baseUrl, `${projectPath}/messages`);
  const first = messages.body.messages[0];
  const suggested = await call(baseUrl, `${projectPath}/messages`, {
    method: "POST",
    body: { content: first.content, requestId: first.requestId, baseDesignRevision: null }
  });
  assert.equal(suggested.status, 201, suggested.text);
  assert.equal(suggested.body.assistantMessage.provider.name, "fake", "全程不得调用真实服务");

  let confirmableRevision = suggested.body.designRevision.revision;
  if (!providerCanComplete) {
    // Provider 认不出时必须如实报告缺失项，而不是给一份编出来的规格。
    assert.ok(
      suggested.body.assistantMessage.missingInformation.length > 0,
      `${name}：认不出的创意必须说明缺什么`
    );
    const refused = await call(
      baseUrl,
      `${projectPath}/design-revisions/${confirmableRevision}/confirm`,
      { method: "POST" }
    );
    assert.equal(refused.status, 422, `${name}：信息不全时不能确认`);
    assert.equal(refused.body.code, "DESIGN_SPEC_INCOMPLETE");

    const completed = await call(baseUrl, `${projectPath}/design-spec`, {
      method: "PUT",
      body: { baseRevision: confirmableRevision, designSpec: manualSpec }
    });
    assert.equal(completed.status, 201, `${name}：${completed.text}`);
    confirmableRevision = completed.body.revision;
  }

  const confirmedDesign = await call(
    baseUrl,
    `${projectPath}/design-revisions/${confirmableRevision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmedDesign.status, 200, `${name}：${confirmedDesign.text}`);

  const form = new FormData();
  form.append("image", new Blob([PNG]), "concept.png");
  form.append("role", "primary");
  form.append("unclearRegions", JSON.stringify(["背面结构未在图中体现"]));
  const asset = await call(baseUrl, `${projectPath}/concept-assets`, { method: "POST", form });
  assert.equal(asset.status, 201, asset.text);
  const selected = await call(baseUrl, `${projectPath}/concept-assets/${asset.body.id}/selection`, {
    method: "POST",
    body: { status: "selected" }
  });
  assert.equal(selected.status, 200, selected.text);

  const plan = await call(baseUrl, `${projectPath}/part-plan`, { method: "POST" });
  assert.equal(plan.status, 201, plan.text);
  const confirmedPlan = await call(
    baseUrl,
    `${projectPath}/part-plan/revisions/${plan.body.revision}/confirm`,
    { method: "POST" }
  );
  assert.equal(confirmedPlan.status, 200, `${name}：${confirmedPlan.text}`);

  const batch = await call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} });
  assert.equal(batch.status, 201, batch.text);

  return {
    projectId,
    projectPath,
    designRevision: confirmedDesign.body.revision,
    planRevision: confirmedPlan.body.revision,
    tasks: batch.body
  };
}

test("三个固定创意都能稳定走完设计规格到部件任务", async () => {
  await withServer(async ({ baseUrl }) => {
    for (const fixture of FIXED_IDEAS) {
      const result = await runFullChain(baseUrl, fixture);
      assert.ok(result.tasks.created > 0, `${fixture.name} 应至少产出一个部件任务`);
      for (const task of result.tasks.items) {
        assert.equal(task.status, "draft");
        assert.equal(task.provider, "manual-upload");
        assert.deepEqual(
          task.cost,
          { currency: null, amount: 0, estimated: false },
          "本阶段任何路径都不得产生费用"
        );
      }
    }

    const listed = await call(baseUrl, "/api/creative-projects");
    assert.equal(listed.body.total, FIXED_IDEAS.length, "三个项目互不干扰地并存");
  });
});

test("三个固定创意的部件任务互不串项目", async () => {
  await withServer(async ({ baseUrl }) => {
    const results = [];
    for (const fixture of FIXED_IDEAS) results.push(await runFullChain(baseUrl, fixture));

    for (const result of results) {
      const tasks = await call(baseUrl, `${result.projectPath}/part-tasks`);
      for (const task of tasks.body.items) {
        assert.equal(task.projectId, result.projectId, "部件任务不能出现在别的项目下");
        assert.equal(task.partPlanRevision, result.planRevision);
      }
    }
  });
});

test("重复提交同一批部件任务永远不会产生第二批", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectPath } = await runFullChain(baseUrl, FIXED_IDEAS[0]);
    const first = await call(baseUrl, `${projectPath}/part-tasks`);

    // 连续重复提交，包括并发提交：幂等键必须在写锁下生效。
    const repeats = await Promise.all([
      call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} }),
      call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} }),
      call(baseUrl, `${projectPath}/part-tasks`, { method: "POST", body: {} })
    ]);
    for (const repeat of repeats) assert.equal(repeat.body.created, 0, repeat.text);

    const after = await call(baseUrl, `${projectPath}/part-tasks`);
    assert.equal(after.body.total, first.body.total, "任务总数不变");
    assert.deepEqual(
      after.body.items.map((task) => task.id).sort(),
      first.body.items.map((task) => task.id).sort()
    );
  });
});

test("单个部件失败不破坏项目，也不影响其他部件", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectPath, tasks } = await runFullChain(baseUrl, FIXED_IDEAS[0]);
    assert.ok(tasks.items.length >= 2, "这个用例需要至少两个部件");
    const [victim, bystander] = tasks.items;

    for (const status of ["awaiting-confirmation", "queued"]) {
      await call(baseUrl, `${projectPath}/part-tasks/${victim.id}/status`, {
        method: "POST",
        body: { status }
      });
    }
    const failed = await call(baseUrl, `${projectPath}/part-tasks/${victim.id}/status`, {
      method: "POST",
      body: { status: "failed", error: { code: "MANUAL_UPLOAD_REJECTED", message: "拓扑不通过。" } }
    });
    assert.equal(failed.status, 200, failed.text);

    const after = await call(baseUrl, `${projectPath}/part-tasks`);
    const other = after.body.items.find((task) => task.id === bystander.id);
    assert.equal(other.status, "draft", "旁观部件的状态不能被牵连");
    assert.equal(other.error, null);

    const project = await call(baseUrl, projectPath);
    assert.equal(project.body.status, "design_confirmed", "单件失败不改变项目状态");

    // 失败可以重来，且重来时清掉上一轮已经不成立的错误。
    const restarted = await call(baseUrl, `${projectPath}/part-tasks/${victim.id}/status`, {
      method: "POST",
      body: { status: "draft" }
    });
    assert.equal(restarted.status, 200, restarted.text);
    assert.equal(restarted.body.error, null, "重来时必须清掉上一轮的失败原因");
  });
});

test("整个 Phase B 流程不写入任何凭证或外部服务地址", async () => {
  await withServer(async ({ baseUrl, dataDir }) => {
    const { projectPath } = await runFullChain(baseUrl, FIXED_IDEAS[0]);
    await call(baseUrl, `${projectPath}/concept-assets/generate`, {
      method: "POST",
      body: { requestId: "acceptance-1", roles: ["primary"] }
    });

    const files = [];
    const walk = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".json")) files.push(full);
      }
    };
    await walk(dataDir);
    assert.ok(files.length > 0, "应该确实写了东西，否则这条断言没有意义");

    const { readFile } = await import("node:fs/promises");
    for (const file of files) {
      const content = await readFile(file, "utf8");
      assert.doesNotMatch(content, /https?:\/\/(?!127\.0\.0\.1|localhost)/, `${file} 不能记录外部地址`);
      assert.doesNotMatch(content, /sk-[A-Za-z0-9]{8,}|api[_-]?key/i, `${file} 不能记录凭证`);
      assert.doesNotMatch(content, /Bearer\s+[A-Za-z0-9._-]{8,}/, `${file} 不能记录令牌`);
    }
  });
});

test("Phase 0 与 Phase A 的入口在 Phase B 之后依然可用", async () => {
  await withServer(async ({ baseUrl }) => {
    // 新增的创意工作区不能遮挡原有的「导入模型 → 图解 → 多部件项目 → PDF」流程。
    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    for (const anchor of ["part-generation", "result-panel", "multi-part-projects", "job-history"]) {
      assert.ok(html.includes(anchor), `原有入口 #${anchor} 不能消失`);
    }

    const jobs = await fetch(`${baseUrl}/api/jobs`);
    assert.equal(jobs.status, 200, "既有生成结果列表仍然可读");
    const projects = await call(baseUrl, "/api/creative-projects");
    assert.equal(projects.status, 200, "创意项目列表仍然可读");
  });
});
