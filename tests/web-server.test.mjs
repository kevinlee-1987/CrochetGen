import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createCrochetGenServer } from "../src/web-server.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakeRemesherPath = path.join(projectRoot, "tests", "helpers", "fake-remesher-valid.mjs");
const fakeValidatorPath = path.join(projectRoot, "tests", "helpers", "fake-validator-pass.mjs");

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("local web app serves the upload workflow", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-home-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const response = await fetch(`${baseUrl}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/html/);
    assert.match(response.headers.get("content-security-policy"), /default-src 'self'/);
    const html = await response.text();
    assert.match(html, /上传 STL/);
    assert.match(html, /目标尺寸/);
    assert.match(html, /开始生成/);
    assert.match(html, /id="generation-form"/);
    assert.match(html, /aria-live="polite"/);

    const [styleResponse, scriptResponse] = await Promise.all([
      fetch(`${baseUrl}/app.css`),
      fetch(`${baseUrl}/app.js`)
    ]);
    assert.equal(styleResponse.status, 200);
    assert.equal(scriptResponse.status, 200);
    assert.match(styleResponse.headers.get("content-type"), /^text\/css/);
    assert.match(scriptResponse.headers.get("content-type"), /^text\/javascript/);
    const script = await scriptResponse.text();
    assert.match(script, /\/api\/jobs/);
    assert.match(script, /crochetgen\.activeJobId/);
  } finally {
    await close(server);
  }
});

test("user uploads an STL and receives a completed pattern job", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-job-"));
  const generationEnv = {
    ...process.env,
    CROCHETGEN_REMESHER_BIN: process.execPath,
    CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeRemesherPath]),
    CROCHETGEN_VALIDATOR_BIN: process.execPath,
    CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
  };
  let server = createCrochetGenServer({ dataDir, generationEnv });
  let baseUrl = await listen(server);
  try {
    const form = new FormData();
    form.append(
      "model",
      new Blob([await readFile(path.join(projectRoot, "benchmarks", "models", "sphere.stl"))]),
      "sphere.stl"
    );
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");

    const createdResponse = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    const createdBody = await createdResponse.text();
    assert.equal(createdResponse.status, 202, createdBody);
    const created = JSON.parse(createdBody);
    assert.match(created.id, /^[0-9a-f-]{36}$/);
    assert.ok(["queued", "running"].includes(created.status));

    let job;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const statusResponse = await fetch(`${baseUrl}/api/jobs/${created.id}`);
      assert.equal(statusResponse.status, 200);
      job = await statusResponse.json();
      if (["succeeded", "failed"].includes(job.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.status, "succeeded", job.error);
    assert.deepEqual(job.files.map(({ name }) => name).sort(), [
      "crochetgen-pattern.json",
      "manifest.json",
      "pattern-validation.json",
      "pattern-zh.md"
    ]);

    const patternResponse = await fetch(
      `${baseUrl}/api/jobs/${created.id}/files/crochetgen-pattern.json`
    );
    assert.equal(patternResponse.status, 200);
    assert.equal((await patternResponse.json()).status, "ready-for-physical-trial");
    assert.equal(
      (await fetch(`${baseUrl}/api/jobs/${created.id}/files/job.json`)).status,
      404
    );

    await close(server);
    server = createCrochetGenServer({ dataDir, generationEnv });
    baseUrl = await listen(server);
    const recoveredResponse = await fetch(`${baseUrl}/api/jobs/${created.id}`);
    assert.equal(recoveredResponse.status, 200);
    assert.equal((await recoveredResponse.json()).status, "succeeded");
  } finally {
    await close(server);
  }
});

test("invalid uploaded geometry becomes a readable failed job", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-invalid-"));
  const server = createCrochetGenServer({ dataDir });
  const baseUrl = await listen(server);
  try {
    const form = new FormData();
    form.append("model", new Blob(["this is not an STL"]), "broken.stl");
    form.append("targetLongestMm", "50");
    form.append("stitchesPer10cm", "20");
    form.append("roundsPer10cm", "22");
    const response = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
    const created = await response.json();
    assert.equal(response.status, 202);

    let job;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      job = await responseJson(`${baseUrl}/api/jobs/${created.id}`);
      if (job.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.status, "failed");
    assert.match(job.error, /不是有效的 STL/);
    assert.match(job.error, /重新导出/);
    assert.deepEqual(job.files, []);
  } finally {
    await close(server);
  }
});

async function responseJson(url) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  return response.json();
}
