# CrochetGen Phase 0

CrochetGen is a research project that evaluates whether a constrained 3D model can be converted into a validated crochet-pattern candidate using CrochetPARADE Remesher.

The current deliverable is a fail-closed command-line adapter, not the final product UI.

It also includes a localhost-only Web MVP for the self-use research workflow. This is not an authenticated or internet-facing deployment.

## Current architecture

```text
OBJ/STL + target size + measured gauge
        |
        v
OBJ normalization to an internal triangle STL
        |
        v
Topology and crochetability preflight
  - watertight, manifold, consistently wound sphere-like body
  - no self-intersections or near-degenerate faces
  - one contour per main-axis slice
  - at least four stitches around effective thin structures
        |
        v
Physical scale derivation
  - horizontal gauge -> nominal Remesher L
  - vertical gauge -> round-height estimate
  - signed X/Y/Z seed axis and explicit start end
  - declared model source unit plus optional yarn/fiber/hook provenance
        |
        v
CrochetPARADE Remesher (pinned Rust CLI)
        |
        v
CrochetGen candidate gates
  - upstream traversal/cleanup completed
  - single yarn
  - no sewing seams
  - all loops closed
        |
        v
CrochetPARADE validator
        |
        v
Round-by-round stitch conservation report
  - consecutive round numbering
  - every current stitch has a parent
  - previous parents + explicit skips = prior count
        |
        v
Optional human-pattern export
  - standard MR/sc/inc/dec/FO vocabulary
  - exact per-round consumption and production
  - deterministic even redistribution with visible warnings
  - machine JSON, Chinese pattern, validation report
        |
        v
Sampled geometric reconstruction report
  - input surface -> generated patch
  - generated patch -> input surface
  - normalized p95/max and axial warning bins
        |
        v
Atomic candidate publication
        |
        v
Local geometric preview
  - original, generated, and transparent overlay modes
  - main axis and approximate increase/decrease round guides
  - P95/max summary and 20 axial error bins
  - fail-soft static fallback when WebGL is unavailable
        |
        v
Synchronized pattern views
  - US-terminology text and compact two-dimensional symbols
  - one shared selected round across text, symbols, and WebGL guide
  - mouse, touch, and keyboard round navigation
        |
        v
Local export package
  - printable A4 PDF generated entirely in the browser
  - traceable project JSON binding pattern, validation, geometry, and provenance
  - fail-closed export visibility for unsuccessful jobs
        |
        v
Layered validation evidence
  - upload-time STL format, size, triangle-count, bounding-box, and unit summary
  - successful-job model, crochet-structure, human-pattern, and geometry report
  - safe failed-job diagnostic JSON with a stable stage, code, and next action
        |
        v
Optional physical-trial feedback
  - bound to the immutable job result fingerprint
  - actual width/height and problematic rounds
  - calculated signed and mean absolute size errors
  - revision history and explicit physical status
```

Generated files are written to a staging directory. The output directory is published only after every gate passes.

## Prerequisites

- Node.js 22 or newer.
- Rust stable with Cargo.
- Microsoft C++ Build Tools on Windows.
- Git submodules initialized.

## Setup

```powershell
git submodule update --init --recursive
& "$env:USERPROFILE\.cargo\bin\cargo.exe" test --locked --manifest-path vendor\crochetparade-remesher\Cargo.toml
& "$env:USERPROFILE\.cargo\bin\cargo.exe" build --release --locked --manifest-path vendor\crochetparade-remesher\Cargo.toml
npm.cmd test
```

## Generate a candidate

```powershell
node src\cli.mjs generate `
  --input path\to\model.stl `
  --config configs\phase0-default.json `
  --output .tmp\result
```

Success produces:

- `manifest.json`
- `pattern.json`
- `stitch-report.json`
- `geometry-report.json`
- `dimensions-report.json` when physical parameters are provided
- `crochetgen-pattern.json`, `pattern-zh.md`, and `pattern-validation.json` when human-pattern export is enabled
- `patch.gltf` and its associated binary when emitted upstream
- `remesher.log`
- `validator.log`
- validator diagnostic artifacts

Any failed gate returns a non-zero exit code and publishes no candidate directory.

## Run the local Web MVP

Build the pinned Remesher first, then start the local server:

```powershell
npm.cmd start
```

Open `http://127.0.0.1:4173`. The page supports:

- triangular OBJ plus ASCII/binary STL upload up to 25 MB and 50,000 triangles;
- target longest dimension from 50–500 mm;
- required measured horizontal and vertical gauge values with explicit user confirmation; no assumed defaults are submitted;
- explicit X/Y/Z main axis, positive/negative start end, and model source-unit declaration, supported by a local upload-time direction preview;
- optional yarn name, weight category, fiber, and hook size carried into saved results and exports;
- a visible “needs regeneration” state with proportional round/stitch estimates after parameter edits;
- asynchronous generation status and actionable failure messages;
- an upload preflight summary with OBJ/STL format, file size, triangle count, raw bounding box, and confirmed source unit;
- validated round-by-round pattern display;
- a four-section validation report that separates blocking errors, research warnings, and informational evidence;
- a safe diagnostic JSON download for failed topology or generation jobs, without model contents or raw logs;
- downloads for Chinese Markdown, Pattern JSON, validation report, and manifest;
- reusable local material/trial profiles with tester, yarn brand/specification/lot, hook brand, measured gauge, and stuffing level;
- optional physical-trial feedback with tester, duration, stuffing level, structured pattern changes, actual dimensions, problematic rounds, notes, and calculated error;
- persistent `awaiting-trial`, `physically-verified`, and `trial-failed` states;
- a result-first decision summary that separates structural validation, geometric risk, and physical-trial evidence;
- a local generation history that reopens prior result versions and exposes input/generator/Schema provenance;
- manual multi-part projects that group 2–24 successful result versions, with lazy model thumbnails, locked result versions, material identity, physical status, part names, and repeat quantities;
- validated assembly plans with one base part plus ordered target-part, target-round, position, orientation, joining-method, and finishing instructions;
- an interactive original/generated/overlay geometric preview with round guides and axial error warnings;
- a two-dimensional MR/sc/inc/dec symbol chart synchronized with the text row and three-dimensional round guide;
- a browser-local printable A4 PDF with metadata, warnings, glossary, rounds, symbols, and finishing instructions;
- an assembly-gated whole-project A4 PDF combining the cover, part/material index, every part pattern, and ordered assembly instructions;
- a deterministic project JSON export binding input hash, parameters, Pattern JSON, spatial round indices, validation, and geometry;
- recovery of the last browser job after refresh or local server restart;
- a Phase A creative workspace with 创意 / 设计 / 部件 tabs that turns an idea into a structured design specification before any model exists.

Jobs are isolated under `.tmp/web-data/jobs/<uuid>`. Only four allow-listed result files are downloadable; uploaded models, generated configs, logs, and arbitrary paths are not exposed through the HTTP API. The server binds to `127.0.0.1` by default. Do not set `CROCHETGEN_HOST` to a public interface without adding authentication, authorization, retention controls, and production-grade process isolation.

Physical feedback is optional and remains local. The latest record is stored as `feedback.json`; immutable revisions are retained under `feedback-revisions/` and bound to the generated Pattern JSON SHA-256 fingerprint. Reusable profiles are stored locally, while each generated job keeps an immutable profile snapshot so later preset edits do not rewrite old results. A successful automated generation remains `awaiting-trial` until the user explicitly submits a trial outcome. See [Generation parameters v1](docs/generation-parameters-v1.md) and [Physical-trial feedback v1](docs/physical-trial-feedback-v1.md).

`GET /api/jobs` returns the newest 50 local generation attempts. Every upload creates a new UUID result version rather than overwriting an earlier job. History items include the exact uploaded model SHA-256, generator version, Pattern Schema version, parameters, and generation/physical state. See [Local job history v1](docs/local-job-history-v1.md).

Multi-part projects are stored under `.tmp/web-data/projects/<uuid>.json`. A project snapshots each selected result version, its material/gauge parameters, physical state, artifact links, part name, quantity, and pattern round count, so it can be restored after a server restart without rewriting its source jobs. A saved assembly plan connects every non-base part to another project part with an ordered, round-specific instruction. Once that plan is valid, the browser can export one combined project PDF. Automatic model splitting and geometry-derived attachment coordinates remain later phases. See [Multi-part projects v1](docs/multi-part-projects-v1.md).

The creative workspace is an offline loop: describe an idea, let the bundled local fixture provider
propose a structured `DesignSpec` v2, then edit dimensions, style, pose, difficulty, parts and palette
directly and confirm an immutable revision. It never calls a paid or public network AI, and the
provider is always labelled 本地研究模拟器 in the interface. Creative data lives under
`.tmp/web-data/creative-projects/<uuid>/`; design revisions are immutable files, so confirming or
editing always publishes a new revision instead of overwriting history. Editing a confirmed design
marks the project as needing re-confirmation and flags the concept stage as stale, while later stages
that Phase A never produces stay `not-started`. Automatic part splitting, 3D generation and BOM
remain later phases. See [Creative projects v2](docs/creative-projects-v2.md).

Run a real Remesher sphere upload through the HTTP boundary with:

```powershell
npm.cmd run smoke:web
```

The smoke command uses synthetic 50 mm measurements in a temporary job to verify the HTTP feedback boundary; it does not count as a real physical validation record.

Run the Phase A creative loop end to end, including a mid-run server restart, with:

```powershell
npm.cmd run smoke:creative
```

Run the Phase B concept-to-part-task loop end to end, also including a mid-run server restart, with:

```powershell
npm.cmd run smoke:concept
```

Run the Phase C model normalization and pattern hand-off end to end with:

```powershell
npm.cmd run smoke:model
```

`stitch-report.json` derives round counts and parent/child coverage from the CrochetPARADE validator's base graph. Explicit `sk` instructions count as consumed previous-round stitches; they do not excuse a current-round stitch without a parent connection.

`geometry-report.json` records deterministic sampled symmetric point-to-triangle distances normalized by the input bounding-box diagonal. It also reports 20 axial bins. The current 5% line is a non-blocking Phase 0 research warning, not an approved release threshold and not a physical yarn simulation.

The Web preview renders the uploaded STL—or the normalized triangle mesh produced from an OBJ—and the generated patch locally without a third-party viewer dependency. Its round guides are geometric approximations, and the page falls back to the numeric error summary if WebGL or an asset is unavailable. See [Geometric preview v1](docs/geometric-preview-v1.md).

The two-dimensional chart reads the validated Pattern JSON tokens directly and uses a visible US-terminology legend. Selecting a round synchronizes the symbol row, text row, axial position track, and highlighted WebGL guide. See [Two-dimensional symbol chart v1](docs/symbol-chart-v1.md).

Both single-part and whole-project A4 PDFs are rendered locally in the browser and embed each page as an image so Chinese text and crochet symbols need no external font service. Successful jobs also expose a deterministic `crochetgen-project.json`; failed jobs expose neither ready-to-trial export. See [PDF and project JSON export v1](docs/export-v1.md).

Generation direction maps directly to CrochetPARADE's signed seed axis; preview round guides and axial error bins run from the chosen start end to the finish end. OBJ/STL units are recorded as provenance while target-size rescaling remains authoritative. See [Generation parameters v1](docs/generation-parameters-v1.md).

Upload parsing evidence, the successful-job aggregate validation endpoint, and the failed-job diagnostic boundary are documented in [Preflight, validation, and failure diagnostics v1](docs/preflight-validation-v1.md).

The optional `crochetgen.candidate_profiles` array in the config defines at most seven bounded fallback attempts. Each item has an `id` and shallow `overrides` for Remesher settings. CrochetGen tries them in order only when the baseline is rejected, records every attempt in `manifest.json`, and publishes the first fully validated candidate. `configs/phase0-default.json` currently uses the data-backed direction and opposite-pole fallbacks.

For a scale-aware research run, start from `configs/physical-example.json` and provide:

```json
{
  "crochetgen": {
    "physical": {
      "target_longest_mm": 150,
      "stitches_per_10cm": 20,
      "rounds_per_10cm": 22
    }
  }
}
```

`target_longest_mm` must be between 50 and 500 mm. Both gauge values must be measured positive numbers. CrochetGen derives `stitchWidth = 100 / stitchesPer10cm`, maps it into model units, and forces `auto_l=false` with the derived `l` for every candidate profile. It writes the calculation, target bounding box, axial size, round-height estimate, and minimum effective circumference to `dimensions-report.json`.

The upstream Remesher has one isotropic nominal stitch length. The horizontal gauge currently controls `L`; the vertical gauge is preserved separately and used to estimate axial round count. Physical trials are still required to determine whether anisotropic geometry compensation is needed.

To produce an executable physical-trial pattern, enable the fail-closed human-pattern export:

```json
{
  "crochetgen": {
    "pattern_export": {
      "enabled": true
    }
  }
}
```

The exporter uses the validator-approved round-count profile, replaces the CrochetPARADE chain foundation with a magic ring, and emits only `MR`, `sc`, `inc`, `dec`, and `FO` semantics. It evenly redistributes increases/decreases and records every normalization warning in `crochetgen-pattern.json`. It rejects non-final transitions that cannot conserve stitches using standard increases/decreases, and only replaces an extreme final decrease with a sewn closure when at most eight stitches remain. This status means “ready for physical trial,” not “physically verified.” See [Pattern JSON v1](docs/pattern-json-v1.md).

## Tests

```powershell
npm.cmd test
npm.cmd run smoke:web
npm.cmd run smoke:creative
npm.cmd run smoke:concept
npm.cmd run smoke:model
```

`smoke:web` drives the Phase 0 upload-to-pattern flow end to end. `smoke:creative` drives the Phase A
creative loop end to end, including a mid-run server restart that proves projects, conversations and
design revisions survive on disk. `smoke:concept` drives the Phase B loop — concept image upload and
offline generation, part-plan editing and confirmation, batched part tasks, manual model binding, and
invalidation after a design edit — and restarts the server to prove concept binaries, part plans and
part tasks all survive on disk. See [Phase B acceptance](docs/phase-b-acceptance.md).

`smoke:model` drives the Phase C loop — GLB upload, unit-explicit normalization, per-object splitting,
semantic mapping, the crochetability gate across all five verdicts, batched pattern generation through
the existing engine, and precise invalidation — and restarts the server to prove the retained original
and every normalized product come back byte for byte. Model normalization is pure JavaScript with zero
runtime dependencies; see [ADR-004](docs/adr/004-model-normalization.md) and
[Phase C acceptance](docs/phase-c-acceptance.md).

The tests exercise the public `generate` command. They cover incomplete upstream traversal, multi-yarn results, sewing seams, open loops, validator failure, bounded profile fallback, physical scale derivation, human-pattern export and arithmetic, thin-target rejection, main-axis multi-contour rejection, self-intersection, near-degenerate faces, STL topology rejection, and successful atomic publication.

## Phase 0 benchmark

Generate the deterministic sphere, egg, and drop fixtures, then run the bounded six-profile matrix:

```powershell
npm.cmd run benchmark:models
npm.cmd run benchmark:phase0
```

Set `CROCHETGEN_BENCHMARK_REPEATS=2` to compare exact Pattern JSON hashes across repeated runs. The generated reports are written to `benchmarks/results/latest.json` and `benchmarks/results/latest.md`.

The original promoted normalized research profile is `benchmarks/profiles/05-coarse-ccw-top-x.json`. Scale-aware runs should now use `crochetgen.physical`, which replaces raw `L`/`auto_l` values with a target-size and gauge-derived `L`.

Run the default bounded strategy against all 20 supported fixtures twice and require exact Pattern JSON reproducibility:

```powershell
$env:CROCHETGEN_SUPPORTED_REPEATS = "2"
npm.cmd run benchmark:supported
```

The current report records 20/20 supported models passing and 20/20 deterministic hashes.

Generate and verify the fixed unsupported-topology set:

```powershell
npm.cmd run benchmark:unsupported-models
npm.cmd run benchmark:topology
```

This currently covers fourteen deterministic cases and requires every case to exit non-zero, match its expected diagnostic category, and publish no candidate directory.

## Documents

- [Product requirements](CrochetGen_PRD_v1.1.0.md)
- [CrochetPARADE research](CrochetParade_research.md)
- [Phase 0 smoke-test status](docs/phase0-smoke.md)
- [Latest Phase 0 benchmark](benchmarks/results/latest.md)
- [Latest 20-model default-strategy benchmark](benchmarks/results/supported-default-latest.md)
- [Latest topology-rejection benchmark](benchmarks/results/topology-rejections-latest.md)
- [50 mm sphere physical trial package](trials/sphere-50mm-v1/README.md)
- [Physical-trial feedback v1](docs/physical-trial-feedback-v1.md)
- [Local job history v1](docs/local-job-history-v1.md)
- [Geometric preview v1](docs/geometric-preview-v1.md)
- [Two-dimensional symbol chart v1](docs/symbol-chart-v1.md)
- [PDF and project JSON export v1](docs/export-v1.md)
- [Generation parameters v1](docs/generation-parameters-v1.md)
- [Preflight, validation, and failure diagnostics v1](docs/preflight-validation-v1.md)
- [Creative projects v2 (Phase A)](docs/creative-projects-v2.md)
- [ADR-001 creative project storage and revisions](docs/adr/001-creative-project-storage-and-revisions.md)
- [Pinned upstream](UPSTREAM.md)
