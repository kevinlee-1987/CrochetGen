import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
  "hex"
);
const JPEG = Buffer.concat([
  Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex"),
  // SOF0：8 位精度、8×8、一个分量。没有这一段的 JPEG 任何浏览器也显示不出来，
  // 而像素预算要真的从这里读出宽高——夹具当初只是为了让魔数认得出是 JPEG。
  Buffer.from("ffc0000b0800080008011100", "hex"),
  Buffer.from("ffd9", "hex")
]);
const GIF = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.alloc(10)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");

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
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  return { text, body: JSON.parse(text) };
}

const COMPLETE_SPEC = {
  name: "坐姿小狐狸",
  promptSummary: "橙色坐姿小狐狸。",
  targetDimensionsMm: { height: 220, width: 150, depth: 135 },
  style: ["大头"],
  pose: "坐姿",
  difficulty: "beginner",
  palette: [{ id: "orange", label: "主体橙", hex: "#c96832" }],
  parts: [{
    id: "head",
    name: "头部",
    quantity: 1,
    targetDimensionsMm: { x: 92, y: 86, z: 88 },
    mainAxis: "y",
    startSide: "negative",
    paletteId: "orange",
    construction: "crochet"
  }],
  accessories: [],
  fieldSources: Object.fromEntries([
    "name", "promptSummary", "targetDimensionsMm", "style", "pose",
    "difficulty", "palette", "parts", "accessories"
  ].map((field) => [field, "user-entered"]))
};

async function makeConfirmedProject(baseUrl) {
  const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "概念图项目" })
  }));
  const projectId = created.body.id;
  const draft = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/design-spec`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision: null, designSpec: COMPLETE_SPEC })
  }));
  const confirmed = await json(await fetch(
    `${baseUrl}/api/creative-projects/${projectId}/design-revisions/${draft.body.revision}/confirm`,
    { method: "POST" }
  ));
  return { projectId, designRevision: confirmed.body.revision };
}

function uploadForm(buffer, { fileName = "concept.png", role = "primary", unclearRegions } = {}) {
  const form = new FormData();
  form.append("image", new Blob([buffer]), fileName);
  form.append("role", role);
  if (unclearRegions !== undefined) form.append("unclearRegions", JSON.stringify(unclearRegions));
  return form;
}

async function withServer(run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-concept-api-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    await run({ baseUrl, server, dataDir });
  } finally {
    await close(server);
  }
}

test("a user uploads their own concept image and it becomes a candidate", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId, designRevision } = await makeConfirmedProject(baseUrl);

    const response = await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(PNG, { unclearRegions: ["背面结构未在图中体现"] })
    });
    const created = await json(response);
    assert.equal(response.status, 201, created.text);
    assert.equal(created.body.source, "user-upload");
    assert.equal(created.body.status, "candidate");
    assert.equal(created.body.role, "primary");
    assert.equal(created.body.mediaType, "image/png");
    assert.equal(created.body.designRevision, designRevision);
    assert.equal(created.body.provider, null);
    assert.deepEqual(created.body.unclearRegions, ["背面结构未在图中体现"]);
    assert.equal(created.body.sha256, createHash("sha256").update(PNG).digest("hex"));

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    assert.equal(listed.body.total, 1);
    assert.equal(listed.body.items[0].id, created.body.id);
  });
});

test("the stored image can be downloaded back with its sniffed content type", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const created = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(JPEG, { fileName: "lying-name.png" })
    }));
    assert.equal(created.body.mediaType, "image/jpeg", "类型来自内容而不是文件名");

    const download = await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/concept-assets/${created.body.id}/image`
    );
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-type"), /^image\/jpeg/);
    assert.equal(download.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), JPEG);
  });
});

test("GIF and SVG uploads are rejected with a safe error", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    for (const [label, buffer] of [["gif", GIF], ["svg", SVG]]) {
      const response = await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
        method: "POST",
        body: uploadForm(buffer, { fileName: `evil.${label}` })
      });
      const rejected = await json(response);
      assert.equal(response.status, 415, `${label}: ${rejected.text}`);
      assert.equal(rejected.body.code, "UNSUPPORTED_IMAGE_TYPE");
      assert.doesNotMatch(rejected.text, /at [A-Za-z]+ \(/);
    }
  });
});

test("uploads require a confirmed design revision", async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await json(await fetch(`${baseUrl}/api/creative-projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "还没有设计" })
    }));
    const response = await fetch(`${baseUrl}/api/creative-projects/${created.body.id}/concept-assets`, {
      method: "POST",
      body: uploadForm(PNG)
    });
    const rejected = await json(response);
    assert.equal(response.status, 409, rejected.text);
    assert.equal(rejected.body.code, "DESIGN_NOT_CONFIRMED");
  });
});

test("an invalid role or malformed unclear regions are rejected with field errors", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);

    const badRole = await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(PNG, { role: "poster" })
    });
    const roleError = await json(badRole);
    assert.equal(badRole.status, 422, roleError.text);
    assert.ok(roleError.body.fieldErrors.some((error) => error.path === "role"));

    const badRegions = new FormData();
    badRegions.append("image", new Blob([PNG]), "concept.png");
    badRegions.append("role", "primary");
    badRegions.append("unclearRegions", "not json");
    const regionsResponse = await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: badRegions
    });
    const regionsError = await json(regionsResponse);
    assert.equal(regionsResponse.status, 422, regionsError.text);
    assert.ok(regionsError.body.fieldErrors.some((error) => error.path === "unclearRegions"));
  });
});

test("a request without an image part is rejected", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const form = new FormData();
    form.append("role", "primary");
    const response = await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: form
    });
    const rejected = await json(response);
    assert.equal(response.status, 422, rejected.text);
    assert.ok(rejected.body.fieldErrors.some((error) => error.path === "image"));
  });
});

test("an oversized upload is refused with 413 before the body is buffered", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const oversized = Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024)]);
    const response = await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(oversized)
    });
    const rejected = await json(response);
    assert.equal(response.status, 413, rejected.text);
    assert.equal(rejected.body.code, "REQUEST_TOO_LARGE");
  });
});

test("uploading to an unknown or archived project fails without touching storage", async () => {
  await withServer(async ({ baseUrl }) => {
    const missing = await fetch(
      `${baseUrl}/api/creative-projects/00000000-0000-4000-8000-000000000000/concept-assets`,
      { method: "POST", body: uploadForm(PNG) }
    );
    assert.equal(missing.status, 404);

    const { projectId } = await makeConfirmedProject(baseUrl);
    await fetch(`${baseUrl}/api/creative-projects/${projectId}/archive`, { method: "POST" });
    const archived = await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(PNG)
    });
    const rejected = await json(archived);
    assert.equal(archived.status, 409, rejected.text);
    assert.equal(rejected.body.code, "INVALID_STATE_TRANSITION");
  });
});

test("selecting a candidate marks it selected and demotes any previously selected asset in the same role", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const first = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(PNG)
    }));
    const second = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(JPEG)
    }));

    const selectFirst = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/concept-assets/${first.body.id}/selection`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "selected" }) }
    ));
    assert.equal(selectFirst.body.status, "selected");
    assert.match(selectFirst.body.selectedAt, /^\d{4}-\d{2}-\d{2}T/);

    await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/concept-assets/${second.body.id}/selection`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "selected" }) }
    );

    const listed = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`));
    const selected = listed.body.items.filter((item) => item.status === "selected");
    assert.equal(selected.length, 1, "同一角色下只能有一张已选择的概念图");
    assert.equal(selected[0].id, second.body.id);
    const demoted = listed.body.items.find((item) => item.id === first.body.id);
    assert.equal(demoted.status, "candidate");
    assert.equal(demoted.selectedAt, null);
  });
});

test("a candidate can be rejected and rejection is reversible through a new revision", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const asset = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(PNG)
    }));

    const rejected = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/concept-assets/${asset.body.id}/selection`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "rejected" }) }
    ));
    assert.equal(rejected.body.status, "rejected");
    assert.equal(rejected.body.selectedAt, null);
    assert.equal(rejected.body.revision, 2);

    const restored = await json(await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/concept-assets/${asset.body.id}/selection`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "candidate" }) }
    ));
    assert.equal(restored.body.status, "candidate");
    assert.equal(restored.body.revision, 3);
  });
});

test("concept asset routes never leak stacks, paths or environment variables", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const samples = await Promise.all([
      fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets/not-a-uuid/image`),
      fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets/33333333-3333-4333-8333-333333333333`),
      fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, { method: "POST", body: uploadForm(SVG) })
    ]);
    for (const response of samples) {
      assert.ok(response.status >= 400);
      const text = await response.text();
      assert.doesNotMatch(text, /at [A-Za-z]+ \(/);
      assert.doesNotMatch(text, /node_modules|file:\/\/\//);
      assert.doesNotMatch(text, /[A-Za-z]:\\\\|\/home\/[a-z]+\/|\/Users\/[A-Za-z]+\//);
      assert.doesNotMatch(text, /CROCHETGEN_[A-Z_]+/);
    }
  });
});

test("text responses do carry charset=utf-8 — the other half of the same rule", async () => {
  // 这条和下面那条是一体两面。曾经因为正则里混进一个不可见控制字符，
  // 「二进制不挂 charset」还在生效，「文本要挂 charset」却静默失效了半程，
  // 而当时只测了前一半。两边都测，才不会再出现只坏一半的情况。
  await withServer(async ({ baseUrl }) => {
    const listing = await fetch(`${baseUrl}/api/creative-projects`);
    assert.equal(listing.headers.get("content-type"), "application/json; charset=utf-8");
    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    const script = await fetch(`${baseUrl}/app.js`);
    assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
  });
});

test("binary downloads are not labelled with a text charset", async () => {
  await withServer(async ({ baseUrl }) => {
    const { projectId } = await makeConfirmedProject(baseUrl);
    const created = await json(await fetch(`${baseUrl}/api/creative-projects/${projectId}/concept-assets`, {
      method: "POST",
      body: uploadForm(PNG)
    }));
    const download = await fetch(
      `${baseUrl}/api/creative-projects/${projectId}/concept-assets/${created.body.id}/image`
    );
    // charset 只对文本有意义。给 PNG 挂 charset 会让严格的客户端把二进制当文本解码。
    assert.equal(download.headers.get("content-type"), "image/png");
    assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  });
});
