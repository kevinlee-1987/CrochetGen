import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const cliPath = path.join(projectRoot, "src", "cli.mjs");
const fakeRemesherPath = path.join(here, "helpers", "fake-remesher-warning.mjs");
const fakeValidRemesherPath = path.join(here, "helpers", "fake-remesher-valid.mjs");
const fakeMultiYarnRemesherPath = path.join(here, "helpers", "fake-remesher-multi-yarn.mjs");
const fakeSeamRemesherPath = path.join(here, "helpers", "fake-remesher-seam.mjs");
const fakeOpenLoopRemesherPath = path.join(here, "helpers", "fake-remesher-open-loop.mjs");
const fakeValidatorPath = path.join(here, "helpers", "fake-validator-pass.mjs");
const fakeFailingValidatorPath = path.join(here, "helpers", "fake-validator-fail.mjs");
const fakeProfileFallbackRemesherPath = path.join(here, "helpers", "fake-remesher-profile-fallback.mjs");
const fakeMissingYarnRemesherPath = path.join(here, "helpers", "fake-remesher-missing-yarn.mjs");
const fakeSkipValidatorPath = path.join(here, "helpers", "fake-validator-skip-pass.mjs");
const fakeGeometryWarningRemesherPath = path.join(here, "helpers", "fake-remesher-geometry-warning.mjs");

const VALID_TETRAHEDRON_STL = `solid tetrahedron
  facet normal 0 0 -1
    outer loop
      vertex 0 0 0
      vertex 0 1 0
      vertex 1 0 0
    endloop
  endfacet
  facet normal 0 -1 0
    outer loop
      vertex 0 0 0
      vertex 1 0 0
      vertex 0 0 1
    endloop
  endfacet
  facet normal -1 0 0
    outer loop
      vertex 0 0 0
      vertex 0 0 1
      vertex 0 1 0
    endloop
  endfacet
  facet normal 1 1 1
    outer loop
      vertex 1 0 0
      vertex 0 1 0
      vertex 0 0 1
    endloop
  endfacet
endsolid tetrahedron
`;

const OFFSET_TETRAHEDRON_STL = `solid offset_tetrahedron
  facet normal 0 0 -1
    outer loop
      vertex 3 0 0
      vertex 3 1 0
      vertex 4 0 0
    endloop
  endfacet
  facet normal 0 -1 0
    outer loop
      vertex 3 0 0
      vertex 4 0 0
      vertex 3 0 1
    endloop
  endfacet
  facet normal -1 0 0
    outer loop
      vertex 3 0 0
      vertex 3 0 1
      vertex 3 1 0
    endloop
  endfacet
  facet normal 1 1 1
    outer loop
      vertex 4 0 0
      vertex 3 1 0
      vertex 3 0 1
    endloop
  endfacet
endsolid offset_tetrahedron
`;

function torusStl(majorSegments = 8, minorSegments = 6) {
  const point = (major, minor) => {
    const theta = 2 * Math.PI * (major % majorSegments) / majorSegments;
    const phi = 2 * Math.PI * (minor % minorSegments) / minorSegments;
    const radius = 2 + 0.6 * Math.cos(phi);
    return [radius * Math.cos(theta), radius * Math.sin(theta), 0.6 * Math.sin(phi)]
      .map((value) => value.toFixed(8));
  };
  const lines = ["solid torus"];
  const facet = (vertices) => {
    lines.push("  facet normal 0 0 0", "    outer loop");
    for (const vertex of vertices) lines.push(`      vertex ${vertex.join(" ")}`);
    lines.push("    endloop", "  endfacet");
  };
  for (let major = 0; major < majorSegments; major += 1) {
    for (let minor = 0; minor < minorSegments; minor += 1) {
      const a = point(major, minor);
      const b = point(major + 1, minor);
      const c = point(major + 1, minor + 1);
      const d = point(major, minor + 1);
      facet([a, b, c]);
      facet([a, c, d]);
    }
  }
  lines.push("endsolid torus", "");
  return lines.join("\n");
}

test("generate rejects traversal warnings and publishes no result", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-warning-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");

  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeRemesherPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /traversal did not finish cleanly/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate publishes a validated candidate atomically", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-valid-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");

  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(await readFile(path.join(outputPath, "manifest.json"), "utf8"));
  assert.equal(manifest.status, "candidate");
  assert.equal(manifest.checks.validator, "pass");
  assert.match(await readFile(path.join(outputPath, "pattern.json"), "utf8"), /crochetparade/);
  const stitchReport = JSON.parse(await readFile(path.join(outputPath, "stitch-report.json"), "utf8"));
  assert.equal(stitchReport.status, "pass");
  assert.deepEqual(
    stitchReport.rounds.map(({ round, stitchCount }) => ({ round, stitchCount })),
    [{ round: 0, stitchCount: 1 }, { round: 1, stitchCount: 2 }]
  );
  assert.deepEqual(stitchReport.transitions, [{
    fromRound: 0,
    toRound: 1,
    previousStitches: 1,
    currentStitches: 2,
    attachmentCount: 2,
    previousCovered: 1,
    skippedPrevious: 0,
    currentCovered: 2,
    status: "pass"
  }]);
  const geometryReport = JSON.parse(await readFile(path.join(outputPath, "geometry-report.json"), "utf8"));
  assert.equal(geometryReport.status, "pass");
  assert.equal(geometryReport.metrics.symmetric.p95Normalized, 0);
  assert.equal(geometryReport.metrics.symmetric.maxNormalized, 0);
});

test("generate rejects a pattern that requires multiple yarns", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-multi-yarn-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeMultiYarnRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /single yarn/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects a pattern that requires sewing seams", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-seam-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeSeamRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sewing seam/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects a pattern with an open traversal loop", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-open-loop-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeOpenLoopRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /closed loop/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects a candidate when CrochetPARADE validation fails", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-validator-fail-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeFailingValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /validator failed/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate tries a bounded fallback profile after a structural rejection", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-profile-fallback-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(
    configPath,
    `${JSON.stringify({
      dir: "ccw",
      crochetgen: {
        candidate_profiles: [
          { id: "reverse-direction", overrides: { dir: "cw" } }
        ]
      }
    }, null, 2)}\n`,
    "utf8"
  );

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeProfileFallbackRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(await readFile(path.join(outputPath, "manifest.json"), "utf8"));
  assert.equal(manifest.selectedProfile, "reverse-direction");
  assert.deepEqual(manifest.attempts.map((attempt) => attempt.status), ["rejected", "selected"]);
});

test("generate rejects a pattern with no yarn assignment evidence", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-missing-yarn-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeMissingYarnRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /exactly one yarn/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects an open STL before invoking candidate generation", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-open-stl-"));
  const inputPath = path.join(workDir, "open.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, `solid open
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 1 0 0
      vertex 0 1 0
    endloop
  endfacet
endsolid open
`, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /open edges/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects an STL containing multiple closed components", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-multi-component-stl-"));
  const inputPath = path.join(workDir, "two-parts.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, `${VALID_TETRAHEDRON_STL}${OFFSET_TETRAHEDRON_STL}`, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /2 connected components/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate reports a non-manifold edge before secondary open edges", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-non-manifold-stl-"));
  const inputPath = path.join(workDir, "non-manifold.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  const extraFace = `solid extra_face
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 1 0 0
      vertex 0 -1 0
    endloop
  endfacet
endsolid extra_face
`;
  await writeFile(inputPath, `${VALID_TETRAHEDRON_STL}${extraFace}`, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /non-manifold edge/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects zero-area STL triangles", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-degenerate-stl-"));
  const inputPath = path.join(workDir, "degenerate.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, `solid degenerate
  facet normal 0 0 0
    outer loop
      vertex 0 0 0
      vertex 1 0 0
      vertex 2 0 0
    endloop
  endfacet
endsolid degenerate
`, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /1 degenerate triangle/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects a closed STL with through-hole topology", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-torus-stl-"));
  const inputPath = path.join(workDir, "torus.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, torusStl(), "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /through-hole topology.*Euler characteristic 0/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects inconsistent face winding", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-winding-stl-"));
  const inputPath = path.join(workDir, "flipped-face.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  const inconsistentStl = VALID_TETRAHEDRON_STL.replace(
    "      vertex 1 0 0\n      vertex 0 1 0\n      vertex 0 0 1",
    "      vertex 1 0 0\n      vertex 0 0 1\n      vertex 0 1 0"
  );
  await writeFile(inputPath, inconsistentStl, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /inconsistent face winding/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate counts an explicit skip as a consumed previous-round stitch", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-stitch-skip-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeSkipValidatorPath])
      }
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const stitchReport = JSON.parse(await readFile(path.join(outputPath, "stitch-report.json"), "utf8"));
  assert.deepEqual(stitchReport.transitions, [{
    fromRound: 0,
    toRound: 1,
    previousStitches: 2,
    currentStitches: 1,
    attachmentCount: 1,
    previousCovered: 1,
    skippedPrevious: 1,
    currentCovered: 1,
    status: "pass"
  }]);
});

test("generate retries a transient atomic-publication lock", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-publish-retry-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath]),
        CROCHETGEN_FAULT_RENAME_EPERM_COUNT: "1"
      }
    }
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /publication retry 1\/4 after EPERM/i);
  assert.equal(JSON.parse(await readFile(path.join(outputPath, "manifest.json"), "utf8")).status, "candidate");
});

test("generate publishes a non-blocking geometry warning in the manifest", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-geometry-warning-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(configPath, "{}\n", "utf8");

  const result = spawnSync(
    process.execPath,
    [cliPath, "generate", "--input", inputPath, "--config", configPath, "--output", outputPath],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CROCHETGEN_REMESHER_BIN: process.execPath,
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeGeometryWarningRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const geometryReport = JSON.parse(await readFile(path.join(outputPath, "geometry-report.json"), "utf8"));
  assert.equal(geometryReport.status, "warning");
  const manifest = JSON.parse(await readFile(path.join(outputPath, "manifest.json"), "utf8"));
  assert.equal(manifest.status, "candidate");
  assert.deepEqual(manifest.warnings.map((warning) => warning.code), [
    "GEOMETRY_P95_ABOVE_RESEARCH_THRESHOLD"
  ]);
});
