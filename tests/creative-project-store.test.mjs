import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { LOCAL_OWNER_ID } from "../src/ownership.mjs";
import { createCreativeProjectStore } from "../src/creative-project-store.mjs";

const FIRST_ID = "11111111-1111-4111-8111-111111111111";
const SECOND_ID = "22222222-2222-4222-8222-222222222222";

function project(id, name, updatedAt) {
  return {
    schemaVersion: "2.0.0",
    id,
    name,
    status: "draft",
    activeWorkspace: "creative",
    activeDesignRevision: null,
    confirmedDesignRevision: null,
    downstreamState: {
      concept: "not-started",
      partPlan: "not-started",
      models: "not-started",
      patterns: "not-started",
      assembly: "not-started",
      bom: "not-started"
    },
    createdAt: updatedAt,
    updatedAt
  };
}

function designSpec(projectId, revision, name = "坐姿小狐狸") {
  return {
    schemaVersion: "2.0.0",
    projectId,
    revision,
    name,
    promptSummary: "大头、短肢、坐姿",
    targetDimensionsMm: { height: 220, width: null, depth: null },
    style: ["圆润"],
    pose: "坐姿",
    difficulty: "unspecified",
    palette: [],
    parts: [],
    accessories: [],
    fieldSources: { name: "user-entered" },
    status: "draft",
    createdAt: "2026-08-23T01:00:00.000Z",
    confirmedAt: null
  };
}

test("projects survive store recreation and list newest first", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-store-"));
  try {
    const store = createCreativeProjectStore({ dataDir });
    const first = project(FIRST_ID, "小狐狸", "2026-08-23T01:00:00.000Z");
    const second = project(SECOND_ID, "小兔子", "2026-08-23T02:00:00.000Z");

    await store.createProject(first);
    await store.createProject(second);

    assert.deepEqual(await store.readProject(FIRST_ID), first);
    assert.deepEqual(await store.listProjects({ ownerId: LOCAL_OWNER_ID }), {
      items: [second, first],
      total: 2,
      diagnostics: []
    });

    const restartedStore = createCreativeProjectStore({ dataDir });
    assert.deepEqual(await restartedStore.readProject(SECOND_ID), second);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("design revisions are immutable and isolated by project", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-revisions-"));
  try {
    const store = createCreativeProjectStore({ dataDir });
    await store.createProject(project(FIRST_ID, "小狐狸", "2026-08-23T01:00:00.000Z"));
    await store.createProject(project(SECOND_ID, "小兔子", "2026-08-23T02:00:00.000Z"));
    const firstRevision = designSpec(FIRST_ID, 1);
    const secondRevision = designSpec(FIRST_ID, 2, "坐姿小狐狸 v2");
    const otherProjectRevision = designSpec(SECOND_ID, 1, "坐姿小兔子");

    await store.writeDesignRevision(FIRST_ID, firstRevision);
    await store.writeDesignRevision(FIRST_ID, secondRevision);
    await store.writeDesignRevision(SECOND_ID, otherProjectRevision);

    assert.deepEqual(await store.readDesignRevision(FIRST_ID, 1), firstRevision);
    assert.deepEqual(await store.listDesignRevisions(FIRST_ID), [firstRevision, secondRevision]);
    assert.deepEqual(await store.listDesignRevisions(SECOND_ID), [otherProjectRevision]);
    await assert.rejects(
      store.writeDesignRevision(FIRST_ID, designSpec(FIRST_ID, 1, "覆盖历史")),
      (error) => error.code === "DESIGN_REVISION_EXISTS"
    );
    assert.deepEqual(await store.readDesignRevision(FIRST_ID, 1), firstRevision);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("conversation messages append without loss and survive restart", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-messages-"));
  try {
    const store = createCreativeProjectStore({ dataDir });
    await store.createProject(project(FIRST_ID, "小狐狸", "2026-08-23T01:00:00.000Z"));
    await store.createProject(project(SECOND_ID, "小兔子", "2026-08-23T02:00:00.000Z"));
    const conversation = await store.createConversation(FIRST_ID, {
      createdAt: "2026-08-23T03:00:00.000Z"
    });
    const messages = Array.from({ length: 20 }, (_, index) => ({
      id: `message-${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      content: `消息 ${index}`,
      status: "completed",
      createdAt: `2026-08-23T03:${String(index).padStart(2, "0")}:00.000Z`
    }));

    await Promise.all(messages.map((message) => (
      store.appendMessage(FIRST_ID, conversation.id, message)
    )));

    const restartedStore = createCreativeProjectStore({ dataDir });
    const restored = await restartedStore.readConversation(FIRST_ID, conversation.id);
    assert.equal(restored.id, conversation.id);
    assert.equal(restored.projectId, FIRST_ID);
    assert.deepEqual(restored.messages, messages);
    await assert.rejects(
      restartedStore.readConversation(SECOND_ID, conversation.id),
      (error) => error.code === "CONVERSATION_NOT_FOUND"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("project metadata updates are serialized and remain valid JSON", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-updates-"));
  try {
    const store = createCreativeProjectStore({ dataDir });
    const original = project(FIRST_ID, "小狐狸", "2026-08-23T01:00:00.000Z");
    await store.createProject(original);

    const updates = Array.from({ length: 20 }, (_, index) => ({
      ...original,
      name: `小狐狸 v${index + 1}`,
      updatedAt: `2026-08-23T04:${String(index).padStart(2, "0")}:00.000Z`
    }));
    await Promise.all(updates.map((updated) => store.updateProject(updated)));

    assert.deepEqual(await store.readProject(FIRST_ID), updates.at(-1));
    await assert.rejects(
      store.updateProject(project(SECOND_ID, "不存在", "2026-08-23T05:00:00.000Z")),
      (error) => error.code === "CREATIVE_PROJECT_NOT_FOUND"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("corrupt projects are diagnosed without blocking healthy projects", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-corrupt-"));
  try {
    const store = createCreativeProjectStore({ dataDir });
    const first = project(FIRST_ID, "小狐狸", "2026-08-23T01:00:00.000Z");
    const second = project(SECOND_ID, "小兔子", "2026-08-23T02:00:00.000Z");
    await store.createProject(first);
    await store.createProject(second);
    await writeFile(
      path.join(dataDir, "creative-projects", FIRST_ID, "project.json"),
      "{broken-json",
      "utf8"
    );

    assert.deepEqual(await store.listProjects({ ownerId: LOCAL_OWNER_ID }), {
      items: [second],
      total: 1,
      diagnostics: [{ projectId: FIRST_ID, code: "CREATIVE_PROJECT_CORRUPT" }]
    });
    await assert.rejects(
      store.readProject(FIRST_ID),
      (error) => error.code === "CREATIVE_PROJECT_CORRUPT"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("identifiers and linked project directories cannot escape the store root", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-paths-"));
  const outsideDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-outside-"));
  try {
    const store = createCreativeProjectStore({ dataDir });
    for (const invalidId of ["../outside", "%2e%2e%2foutside", "not-a-uuid", `${FIRST_ID}/extra`]) {
      await assert.rejects(
        store.readProject(invalidId),
        (error) => error.code === "INVALID_PROJECT_ID"
      );
    }
    await assert.rejects(
      store.readDesignRevision(FIRST_ID, 0),
      (error) => error.code === "INVALID_DESIGN_REVISION"
    );
    await assert.rejects(
      store.readConversation(FIRST_ID, "../conversation"),
      (error) => error.code === "INVALID_CONVERSATION_ID"
    );

    await mkdir(path.join(dataDir, "creative-projects"), { recursive: true });
    await writeFile(path.join(outsideDir, "project.json"), JSON.stringify(project(FIRST_ID, "越界", "2026-08-23T01:00:00.000Z")), "utf8");
    try {
      await symlink(outsideDir, path.join(dataDir, "creative-projects", FIRST_ID), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip(`symlink creation is unavailable: ${error.code}`);
        return;
      }
      throw error;
    }
    await assert.rejects(
      store.readProject(FIRST_ID),
      (error) => error.code === "SYMLINK_NOT_ALLOWED"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("one hundred projects list in stable updated order", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-creative-list-"));
  try {
    const store = createCreativeProjectStore({ dataDir });
    const projects = Array.from({ length: 100 }, (_, index) => {
      const value = index + 1;
      const id = `${value.toString(16).padStart(8, "0")}-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;
      return project(id, `项目 ${value}`, new Date(Date.UTC(2026, 7, 23, 0, 0, value)).toISOString());
    });

    for (const item of projects) await store.createProject(item);
    const listed = await store.listProjects({ ownerId: LOCAL_OWNER_ID });

    assert.equal(listed.total, 100);
    assert.deepEqual(listed.diagnostics, []);
    assert.deepEqual(listed.items.map(({ id }) => id), projects.toReversed().map(({ id }) => id));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
