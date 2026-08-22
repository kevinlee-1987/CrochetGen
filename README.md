# CrochetGen Phase 0

CrochetGen is a research project that evaluates whether a constrained 3D model can be converted into a validated crochet-pattern candidate using CrochetPARADE Remesher.

The current deliverable is a fail-closed command-line adapter, not the final product UI.

## Current architecture

```text
STL + Remesher config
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
Sampled geometric reconstruction report
  - input surface -> generated patch
  - generated patch -> input surface
  - normalized p95/max and axial warning bins
        |
        v
Atomic candidate publication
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
- `patch.gltf` and its associated binary when emitted upstream
- `remesher.log`
- `validator.log`
- validator diagnostic artifacts

Any failed gate returns a non-zero exit code and publishes no candidate directory.

`stitch-report.json` derives round counts and parent/child coverage from the CrochetPARADE validator's base graph. Explicit `sk` instructions count as consumed previous-round stitches; they do not excuse a current-round stitch without a parent connection.

`geometry-report.json` records deterministic sampled symmetric point-to-triangle distances normalized by the input bounding-box diagonal. It also reports 20 axial bins. The current 5% line is a non-blocking Phase 0 research warning, not an approved release threshold and not a physical yarn simulation.

The optional `crochetgen.candidate_profiles` array in the config defines at most seven bounded fallback attempts. Each item has an `id` and shallow `overrides` for Remesher settings. CrochetGen tries them in order only when the baseline is rejected, records every attempt in `manifest.json`, and publishes the first fully validated candidate. `configs/phase0-default.json` currently uses the data-backed direction and opposite-pole fallbacks.

## Tests

```powershell
npm.cmd test
```

The tests exercise the public `generate` command. They cover incomplete upstream traversal, multi-yarn results, sewing seams, open loops, validator failure, bounded profile fallback, STL topology rejection, and successful atomic publication.

## Phase 0 benchmark

Generate the deterministic sphere, egg, and drop fixtures, then run the bounded six-profile matrix:

```powershell
npm.cmd run benchmark:models
npm.cmd run benchmark:phase0
```

Set `CROCHETGEN_BENCHMARK_REPEATS=2` to compare exact Pattern JSON hashes across repeated runs. The generated reports are written to `benchmarks/results/latest.json` and `benchmarks/results/latest.md`.

The current promoted research profile is `benchmarks/profiles/05-coarse-ccw-top-x.json`. It passed all candidate gates for all three initial fixtures; it is not yet a universal default for arbitrary-scale STL files because its `L` is expressed in model units.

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

This currently covers ten deterministic cases and requires all of them to exit non-zero without publishing a candidate directory.

## Documents

- [Product requirements](CrochetGen_PRD_v1.1.0.md)
- [CrochetPARADE research](CrochetParade_research.md)
- [Phase 0 smoke-test status](docs/phase0-smoke.md)
- [Latest Phase 0 benchmark](benchmarks/results/latest.md)
- [Latest 20-model default-strategy benchmark](benchmarks/results/supported-default-latest.md)
- [Latest topology-rejection benchmark](benchmarks/results/topology-rejections-latest.md)
- [Pinned upstream](UPSTREAM.md)
