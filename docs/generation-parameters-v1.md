# Generation parameters v1

The local Web MVP records the model orientation, source-unit declaration, measured gauge, and optional material/tool notes with every immutable job result.

## Direction and units

The upload form requires:

- `mainAxis`: `x`, `y`, or `z`;
- `startSide`: `positive` or `negative`;
- `sourceUnit`: `mm`, `cm`, `m`, or `in`;
- `targetLongestMm`: 50–500 mm.

CrochetPARADE chooses the model point with the largest dot product along `seed_axis` as the magic-ring seed. CrochetGen therefore maps the chosen axis and side directly to a signed vector. For example, X axis plus negative start becomes `seed_axis: [-1, 0, 0]`. The bounded `opposite-pole` fallback receives the exact inverse vector.

OBJ/STL source units are provenance only. The generator still rescales the source bounding box to `targetLongestMm`, because these mesh files do not carry a dependable unit declaration for this workflow.

The preview reads the signed axis from the geometry report. Its main-axis line starts at the selected seed end, and its numbered round guides progress toward the opposite finish end. Axial error bins exposed by the Web API are ordered from start to finish.

## Gauge, material, and hook

The two measured gauge fields remain mandatory:

- stitches per 10 cm controls the physical stitch width and nominal Remesher `L`;
- rounds per 10 cm controls the estimated axial round height.

The page explicitly asks for a single-crochet swatch made with the intended yarn, hook, and technique. Yarn weight never substitutes for measured gauge.

Reusable local trial profiles record:

- profile name and tester;
- yarn brand and name;
- yarn weight category;
- fiber/material;
- yarn specification and lot/batch;
- hook brand and size in millimetres (0.1–30 mm);
- light, standard, or firm stuffing.

Profiles are stored locally through `GET/POST /api/trial-profiles` and `PUT /api/trial-profiles/<uuid>`. Updating a profile creates a new revision. Every generated job stores the complete selected profile and revision as an immutable snapshot, so later preset edits cannot rewrite an earlier result. If the selected preset changes while a form still contains its old values, generation fails with a conflict instead of silently combining revisions.

These values are descriptive in v1: they are persisted with the job and carried into the result page, project JSON, and A4 PDF, but they do not change the geometry algorithm independently of measured gauge.

## Parameter changes

Opening a saved result restores its parameters into the form. Any subsequent form edit marks the displayed result as `需要重新生成`. For changes to target size or measured gauge, the page shows an immediate proportional estimate:

```text
estimated maximum stitches = prior maximum × size ratio × stitch-gauge ratio
estimated round count      = prior rounds  × size ratio × round-gauge ratio
```

This estimate is guidance only. The immutable saved result, downloads, and provenance are not modified; submitting the form creates a new UUID result and runs all validation gates again.
