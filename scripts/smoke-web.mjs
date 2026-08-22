#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCrochetGenServer } from "../src/web-server.mjs";

let server;
let dataDir;
let baseUrl = process.env.CROCHETGEN_WEB_URL;

try {
  if (!baseUrl) {
    dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-web-smoke-"));
    server = createCrochetGenServer({ dataDir });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }

  const form = new FormData();
  form.append(
    "model",
    new Blob([await readFile(path.resolve("benchmarks", "models", "sphere.stl"))]),
    "sphere.stl"
  );
  form.append("targetLongestMm", "50");
  form.append("stitchesPer10cm", "20");
  form.append("roundsPer10cm", "22");
  const createResponse = await fetch(`${baseUrl}/api/jobs`, { method: "POST", body: form });
  const createBody = await createResponse.text();
  assert.equal(createResponse.status, 202, createBody);
  let job = JSON.parse(createBody);

  for (let attempt = 0; attempt < 180; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const response = await fetch(`${baseUrl}/api/jobs/${job.id}`);
    assert.equal(response.status, 200);
    job = await response.json();
    if (job.status === "succeeded" || job.status === "failed") break;
  }
  assert.equal(job.status, "succeeded", job.error);
  const patternResponse = await fetch(
    `${baseUrl}${job.files.find(({ name }) => name === "crochetgen-pattern.json").url}`
  );
  const pattern = await patternResponse.json();
  assert.equal(pattern.status, "ready-for-physical-trial");
  assert.equal(pattern.rounds.length, 15);
  const feedbackResponse = await fetch(`${baseUrl}/api/jobs/${job.id}/feedback`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      outcome: "completed",
      actualWidthMm: 50,
      actualHeightMm: 50,
      problematicRounds: [],
      notes: "Synthetic measurements for the automated HTTP smoke test; not a physical trial."
    })
  });
  const feedbackBody = await feedbackResponse.text();
  assert.equal(feedbackResponse.status, 201, feedbackBody);
  const feedback = JSON.parse(feedbackBody);
  assert.equal(feedback.physicalStatus, "physically-verified");
  assert.equal(feedback.errorPercent.meanAbsolute, 0);
  const updatedJobResponse = await fetch(`${baseUrl}/api/jobs/${job.id}`);
  assert.equal(updatedJobResponse.status, 200);
  assert.equal((await updatedJobResponse.json()).physicalStatus, "physically-verified");
  const historyResponse = await fetch(`${baseUrl}/api/jobs`);
  assert.equal(historyResponse.status, 200);
  const history = await historyResponse.json();
  const historyItem = history.items.find(({ id }) => id === job.id);
  assert.ok(historyItem, "generated job must appear in local history");
  assert.equal(historyItem.provenance.inputSha256, "31bcafb42c6b82c4c2248fd7b42256ebe007af1cca00af5c2089bbd380b96b0f");
  assert.equal(historyItem.provenance.generatorVersion, "0.1.0");
  assert.equal(historyItem.provenance.patternSchemaVersion, "1.0.0");
  process.stdout.write(`${JSON.stringify({
    status: "pass",
    jobId: job.id,
    patternStatus: pattern.status,
    feedbackRevision: feedback.revision,
    historyTotal: history.total,
    inputSha256: historyItem.provenance.inputSha256,
    syntheticMeanAbsoluteErrorPercent: feedback.errorPercent.meanAbsolute,
    rounds: pattern.rounds.length,
    maximumStitches: Math.max(...pattern.rounds.map(({ endCount }) => endCount))
  })}\n`);
} finally {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (dataDir) {
    await rm(dataDir, { recursive: true, force: true });
  }
}
