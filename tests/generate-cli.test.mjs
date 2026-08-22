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
const fakeImpossibleHumanPatternValidatorPath = path.join(
  here,
  "helpers",
  "fake-validator-impossible-human-pattern.mjs"
);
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

function voxelStl(cells) {
  const occupied = new Set(cells.map(([x, y, z]) => `${x},${y},${z}`));
  const directions = [
    { offset: [-1, 0, 0], quad: ([x, y, z]) => [[x, y, z], [x, y, z + 1], [x, y + 1, z + 1], [x, y + 1, z]] },
    { offset: [1, 0, 0], quad: ([x, y, z]) => [[x + 1, y, z], [x + 1, y + 1, z], [x + 1, y + 1, z + 1], [x + 1, y, z + 1]] },
    { offset: [0, -1, 0], quad: ([x, y, z]) => [[x, y, z], [x + 1, y, z], [x + 1, y, z + 1], [x, y, z + 1]] },
    { offset: [0, 1, 0], quad: ([x, y, z]) => [[x, y + 1, z], [x, y + 1, z + 1], [x + 1, y + 1, z + 1], [x + 1, y + 1, z]] },
    { offset: [0, 0, -1], quad: ([x, y, z]) => [[x, y, z], [x, y + 1, z], [x + 1, y + 1, z], [x + 1, y, z]] },
    { offset: [0, 0, 1], quad: ([x, y, z]) => [[x, y, z + 1], [x + 1, y, z + 1], [x + 1, y + 1, z + 1], [x, y + 1, z + 1]] }
  ];
  const lines = ["solid voxels"];
  const facet = (vertices) => {
    lines.push("  facet normal 0 0 0", "    outer loop");
    for (const vertex of vertices) lines.push(`      vertex ${vertex.join(" ")}`);
    lines.push("    endloop", "  endfacet");
  };
  for (const cell of cells) {
    for (const { offset, quad } of directions) {
      const neighbor = cell.map((value, axis) => value + offset[axis]);
      if (occupied.has(neighbor.join(","))) continue;
      const [a, b, c, d] = quad(cell);
      facet([a, b, c]);
      facet([a, c, d]);
    }
  }
  lines.push("endsolid voxels", "");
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

test("generate exports a validated human pattern when explicitly enabled", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-human-pattern-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");

  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(
    configPath,
    `${JSON.stringify({ crochetgen: { pattern_export: { enabled: true } } })}\n`,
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
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const pattern = JSON.parse(await readFile(path.join(outputPath, "crochetgen-pattern.json"), "utf8"));
  const validation = JSON.parse(await readFile(path.join(outputPath, "pattern-validation.json"), "utf8"));
  assert.equal(pattern.status, "ready-for-physical-trial");
  assert.equal(validation.status, "pass");
  assert.match(await readFile(path.join(outputPath, "pattern-zh.md"), "utf8"), /MR/);
  const manifest = JSON.parse(await readFile(path.join(outputPath, "manifest.json"), "utf8"));
  assert.equal(manifest.checks.humanPattern, "pass");
});

test("generate publishes nothing when human-pattern normalization fails", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-human-pattern-fail-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");

  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(
    configPath,
    `${JSON.stringify({ crochetgen: { pattern_export: { enabled: true } } })}\n`,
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
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeImpossibleHumanPatternValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /human pattern export failed: cannot normalize round 2/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate derives Remesher L from target size and measured gauge", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-physical-scale-"));
  const inputPath = path.join(workDir, "model.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, VALID_TETRAHEDRON_STL, "utf8");
  await writeFile(
    configPath,
    `${JSON.stringify({
      seed_axis: [0, 0, 1],
      crochetgen: {
        physical: {
          target_longest_mm: 200,
          stitches_per_10cm: 20,
          rounds_per_10cm: 25
        }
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
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const effectiveConfig = JSON.parse(
    await readFile(path.join(outputPath, "config.effective.json"), "utf8")
  );
  assert.equal(effectiveConfig.auto_l, false);
  assert.equal(effectiveConfig.l, 0.025);
  const report = JSON.parse(await readFile(path.join(outputPath, "dimensions-report.json"), "utf8"));
  assert.deepEqual(report.target.boundingBoxMm, [200, 200, 200]);
  assert.equal(report.gauge.stitchWidthMm, 5);
  assert.equal(report.gauge.roundHeightMm, 4);
  assert.equal(report.remesher.lModelUnits, 0.025);
  assert.equal(report.estimates.roundsAlongAxis, 50);
  const manifest = JSON.parse(await readFile(path.join(outputPath, "manifest.json"), "utf8"));
  assert.equal(manifest.checks.physicalScale, "pass");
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

test("generate rejects a closed body with multiple contours in an axis slice", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-multi-contour-"));
  const inputPath = path.join(workDir, "u-shape.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  const cells = [
    [0, 0, 0], [1, 0, 0], [2, 0, 0],
    [0, 1, 0], [2, 1, 0],
    [0, 2, 0], [2, 2, 0]
  ];
  await writeFile(inputPath, voxelStl(cells), "utf8");
  await writeFile(configPath, `${JSON.stringify({ seed_axis: [0, 1, 0] })}\n`, "utf8");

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
  assert.match(result.stderr, /multiple contours.*axis slice/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects a physical target whose effective circumference is below four stitches", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-thin-target-"));
  const inputPath = path.join(workDir, "thin-column.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  const cells = Array.from({ length: 5 }, (_, y) => [0, y, 0]);
  await writeFile(inputPath, voxelStl(cells), "utf8");
  await writeFile(
    configPath,
    `${JSON.stringify({
      seed_axis: [0, 1, 0],
      crochetgen: {
        physical: {
          target_longest_mm: 50,
          stitches_per_10cm: 8,
          rounds_per_10cm: 10
        }
      }
    })}\n`,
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
        CROCHETGEN_REMESHER_PREFIX_ARGS: JSON.stringify([fakeValidRemesherPath]),
        CROCHETGEN_VALIDATOR_BIN: process.execPath,
        CROCHETGEN_VALIDATOR_PREFIX_ARGS: JSON.stringify([fakeValidatorPath])
      }
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /thin structure.*3\.2 stitches.*at least 4/i);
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

test("generate rejects near-degenerate STL triangles with non-zero area", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-near-degenerate-stl-"));
  const inputPath = path.join(workDir, "near-degenerate.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  const a = [0, 0, 0];
  const b = [1, 0, 0];
  const c = [1e-10, 1e-12, 0];
  const d = [0, 0, 1];
  await writeFile(
    inputPath,
    voxelStl([]).replace(
      "solid voxels\nendsolid voxels\n",
      `solid near_degenerate\n${[
        [a, c, b], [a, b, d], [a, d, c], [b, c, d]
      ].map((face) => `  facet normal 0 0 0\n    outer loop\n${face.map((vertex) => `      vertex ${vertex.join(" ")}`).join("\n")}\n    endloop\n  endfacet`).join("\n")}\nendsolid near_degenerate\n`
    ),
    "utf8"
  );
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
  assert.match(result.stderr, /near-degenerate triangle/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects intersecting triangle surfaces", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-self-intersection-"));
  const inputPath = path.join(workDir, "intersecting-tetrahedra.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  const tetraFaces = ([a, b, c, d]) => [
    [a, c, b], [a, b, d], [a, d, c], [b, c, d]
  ];
  const faces = [
    ...tetraFaces([[0, 0, 0], [2, 0, 0], [0, 2, 0], [0, 0, 2]]),
    ...tetraFaces([[0.5, 0.5, -0.5], [1.5, 0.5, 0.5], [0.5, 1.5, 0.5], [0.5, 0.5, 1.5]])
  ];
  const stl = [
    "solid self_intersection",
    ...faces.flatMap((face) => [
      "  facet normal 0 0 0",
      "    outer loop",
      ...face.map((vertex) => `      vertex ${vertex.join(" ")}`),
      "    endloop",
      "  endfacet"
    ]),
    "endsolid self_intersection",
    ""
  ].join("\n");
  await writeFile(inputPath, stl, "utf8");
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
  assert.match(result.stderr, /self-intersection.*triangles/i);
  await assert.rejects(readFile(path.join(outputPath, "manifest.json"), "utf8"), {
    code: "ENOENT"
  });
});

test("generate rejects coplanar overlapping triangle surfaces", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "crochetgen-coplanar-overlap-"));
  const inputPath = path.join(workDir, "coplanar-overlap.stl");
  const configPath = path.join(workDir, "config.json");
  const outputPath = path.join(workDir, "result");
  await writeFile(inputPath, `solid coplanar_overlap
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 2 0 0
      vertex 0 2 0
    endloop
  endfacet
  facet normal 0 0 1
    outer loop
      vertex 1 -0.5 0
      vertex 1 1.5 0
      vertex -0.5 1 0
    endloop
  endfacet
endsolid coplanar_overlap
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
  assert.match(result.stderr, /self-intersection.*triangles/i);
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
