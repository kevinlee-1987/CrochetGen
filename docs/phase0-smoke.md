# Phase 0 smoke-test status

> Last run: 2026-08-22  
> Upstream commit: `81f921d1ad2a5c2c975589361bd4e971f4c1c2c2`

## Environment

- Node.js `v24.14.1`
- Cargo `1.98.0`
- Rust `1.98.0`, MSVC target
- Windows x64

## Completed checks

| Check | Result |
|---|---|
| Remesher locked dependency build | Pass |
| Remesher upstream unit tests | Pass: 4/4 |
| CrochetGen automated tests | Pass: 30/30 |
| Remesher release build | Pass |
| Official `ellipse.stl` generation | Upstream exits successfully |
| CrochetPARADE base validation | Pass |
| CrochetPARADE full validation | Pass |
| CrochetGen gate on upstream `ellipse.stl` | Rejected: sewing seams present |
| Fixed supported benchmark fixtures | Pass: sphere, egg, drop generated deterministically |
| Bounded profile matrix | 14/18 profile combinations pass all gates |
| Supported-model success in initial set | 3/3 models have at least one valid profile |
| Exact repeated-output determinism | Pass: 18/18 combinations, two runs each |
| Public `crochetgen generate` verification | Pass: 3/3 fixtures with promoted profile |
| Fixed unsupported topology/geometry set | Pass: 14/14 rejected with expected diagnostics and no published candidate |
| Supported-set regression after STL preflight | Pass: sphere, egg, drop |
| PRD fixed supported-model set | Pass: 20/20 through the public CLI |
| Full supported-set determinism | Pass: 20/20 exact Pattern hashes across two runs |
| Round-by-round stitch conservation | Pass: 1,872/1,872 transitions across 40 runs |
| Atomic publication transient-lock retry | Pass: bounded EPERM/EBUSY retry |
| Sampled geometric reconstruction report | Pass: 20/20 models, two runs each |
| Geometry p95 range | 0.134%–0.222% of input bounding-box diagonal |
| Maximum sampled geometry error | 0.838%; 0/20 models cross the 5% research line |
| Human-readable pattern normalization | Pass: 50 mm sphere, 15 rounds, MR/sc/inc/dec/FO only |
| Human-pattern arithmetic validation | Pass: every round consumes and produces the declared stitch counts |
| Local Web API/UI tests | Pass: upload, async success/failure, allow-listed downloads, restart recovery |
| Real Web HTTP smoke test | Pass: 50 mm sphere, 15 rounds, maximum 31 stitches |
| Browser desktop/narrow-screen QA | Pass: empty, success, failure, refresh-recovery and synchronized symbol-chart states; no horizontal overflow |
| Lighthouse snapshot | 100 accessibility, 100 best practices, 100 SEO, 100 agentic browsing |

## Findings

1. The upstream validator creates a CommonJS runner named `cp_to_dot_runner.js`. When its output directory inherits CrochetGen's root `"type": "module"`, Node treats the runner as ESM and `require()` fails. The adapter now writes an isolated `validation/package.json` with `"type": "commonjs"` before validation.
2. The official ellipse example produced a structurally valid CrochetPARADE graph, but the point-seed run contained 12 `frontier_zip_edges`. The repository's default slit-chain profile produced 21. CrochetGen therefore rejected both under the confirmed “no sewing seam” MVP rule.
3. A bounded six-profile scan found seam-free, single-yarn, closed-loop, validator-passing results for sphere, egg, and drop fixtures. The exact Pattern JSON was deterministic across two runs for all 18 combinations.
4. The normalized `L=0.05`, CCW, top-seed profile passed all three fixtures in roughly 1.7–2.0 seconds per direct Remesher run. The fine `L=0.0333333333` profile also passed, but took roughly 14–24 seconds and did not improve the structural gates measured here.
5. Seed and traversal orientation remain meaningful. The drop failed with two sewing edges under the auto-L CCW top seed but passed after reversing traversal, moving the seed to the bottom, or using the coarse/fine resolution. The egg side seed failed with four sewing edges. CrochetGen must therefore keep the hard gate and eventually select among bounded candidates rather than assuming one orientation always works.
6. The original promoted profile uses an absolute `L` in model units and remains useful only for the normalized benchmark scale. The public CLI now optionally derives `L` from a 50–500 mm target longest dimension and measured horizontal gauge, applies it to every bounded profile, and records the calculation in `dimensions-report.json`.
7. The public CLI now supports at most seven explicitly configured fallback profiles. With the default bounded strategy, sphere and egg select `baseline`; drop rejects the baseline at two sewing edges and selects `reverse-direction` at zero sewing edges. All three publish through the same fail-closed `generate` boundary.
8. STL preflight now rejects open edges, multiple components, non-manifold edges, exact and near-degenerate triangles, intersecting/coplanar-overlapping surfaces, inconsistent face winding, non-spherical Euler topology, empty files, and the 50,000-triangle limit before Remesher starts.
9. Main-axis preflight samples 21 interior slices. It rejects multiple contours before Remesher; when physical parameters are present, central effective slices must have at least four stitches of circumference. The fixed unsupported set passes 14/14 and now verifies each expected diagnostic category.
10. The supported fixture set now contains 20 normalized shapes. All 20 pass the default bounded strategy in both runs, exceeding the PRD's 90% structural-generation threshold. Eighteen select `baseline`; drop and lemon consistently select `reverse-direction`.
11. Every published candidate now includes `stitch-report.json`. Across the final 20-model, two-run benchmark, all 1,872 round transitions pass: current stitches have parent connections, and previous parent connections plus explicit `sk` operations equal the prior-round stitch count. Models contain 40–53 rounds with observed per-round counts from 1 to 107 stitches.
12. CrochetPARADE uses explicit `sk` tokens in some valid closure/decrease rows. Treating every missing parent edge as an error falsely rejected egg, drop, and tall ellipsoid shapes; the report now distinguishes a declared skip from an unexplained orphan.
13. Windows briefly returned `EPERM` during one validated candidate's atomic directory rename. Publication now retries only `EPERM` and `EBUSY` up to four times with bounded exponential backoff; a fault-injection CLI test covers this path.
14. Every candidate now includes `geometry-report.json`, using deterministic bidirectional point-to-triangle samples normalized by the input bounding-box diagonal. The final 20-model, two-run benchmark reports symmetric p95 values from 0.134% to 0.222%, a worst sampled maximum of 0.838%, and no warning axis bins.
15. The geometry metric measures how closely the Remesher patch follows the source STL. It does not model yarn elasticity, stuffing, gauge variation, or hand tension. The 5% line is deliberately non-blocking and provisional because PRD section 17.2 still leaves the release metric and threshold open.
16. Geometry warnings are surfaced in both `geometry-report.json` and the candidate manifest as `GEOMETRY_P95_ABOVE_RESEARCH_THRESHOLD`; a warning does not bypass or weaken structural gates.
17. Horizontal and vertical gauge are stored separately. Horizontal gauge determines the nominal Remesher `L`; vertical gauge determines round height and the estimated axial round count. CrochetPARADE still uses one isotropic `L`, so physical trials must validate whether vertical compensation is needed.
18. A raw CrochetPARADE graph can pass structural validation while still containing non-MVP instructions or an instruction row whose textual consumption crosses a round boundary. Optional human-pattern export now rebuilds a deterministic executable sequence from the validated count profile, restricts output to MR/sc/inc/dec/FO, and validates consumption/production again before publication.
19. The 50 mm sphere automatically normalizes the source profile `1, 5, 11, ..., 8, 2` to `6, 11, ..., 8`: it removes the chain foundation, raises the first round to avoid a triple increase, and replaces the final 8-to-2 extreme decrease with a sewn closure. These transformations are visible warnings, and the result remains `ready-for-physical-trial` until measured by hand.
20. A localhost-only Web MVP now exposes the public upload and result workflow. Each task uses a UUID directory, survives page refresh, reloads completed metadata after a server restart, and exposes only four named result files. Common geometry failures are translated into Chinese messages that explain the blocker and the next corrective action.

## Benchmark artifacts

- Models: `benchmarks/models/*.stl`
- Profiles: `benchmarks/profiles/*.json`
- Machine-readable results: `benchmarks/results/latest.json`
- Human-readable results: `benchmarks/results/latest.md`
- Unsupported models: `benchmarks/unsupported/*.stl`
- Topology rejection results: `benchmarks/results/topology-rejections-latest.json` and `.md`
- Full supported-set results: `benchmarks/results/supported-default-latest.json` and `.md`

## Remaining Phase 0 work

- Complete physical crochet trials for at least three distinct shapes; the first 50 mm sphere package is prepared under `trials/sphere-50mm-v1`, but no physical result has been recorded yet.
- Approve the release geometry metric/threshold and correlate the sampled patch error with physical crochet measurements.
- Calibrate vertical gauge against physical results and decide whether the Remesher input needs anisotropic axial compensation.
