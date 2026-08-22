# Geometric preview v1

The local Web MVP exposes an approximate, interactive comparison for every successful generation job. It is a research aid for locating geometric differences before a physical trial; it is not a yarn or stuffing simulation.

## User-visible behavior

- **Original** renders the uploaded STL or the normalized triangle mesh converted from an OBJ.
- **Generated** renders the triangle surface from `patch.gltf` and draws approximate round guides.
- **Overlay** renders both surfaces with transparency so shape differences are visible.
- The gold line is the generation main axis. Round guides are coral for increase rounds, blue for decrease rounds, and muted for neutral rounds.
- Drag rotates the view and the wheel zooms it.
- The summary shows symmetric P95 error, maximum error, and the current research warning line.
- The 20-bin chart shows P95 error from the bottom to the top of the main axis. Warning bins are highlighted.

The round guides are inferred from the generated surface and the round sequence. They show approximate layer locations, not exact yarn paths or stitch locations.

## HTTP contract

Successful jobs include:

```json
{
  "preview": {
    "url": "/api/jobs/<uuid>/preview"
  }
}
```

The descriptor returns curated percentages and three fixed asset URLs:

- `input.stl`: the source geometry used by the generator (native STL or normalized OBJ geometry);
- `patch.gltf`: the generated triangle mesh descriptor;
- `patch.bin`: the generated mesh buffer.

Only these exact names are accepted under the preview route. Failed, missing, and arbitrary job resources return `404`. The descriptor is unavailable until the job has succeeded.

## Error interpretation

Distances come from `geometry-report.json`, which uses deterministic sampled symmetric point-to-triangle surface distance. Values shown in the page are normalized by the input bounding-box diagonal and converted to percentages.

The current 5% axial-bin line is a non-blocking Phase 0 research warning. It is not a product acceptance threshold and does not establish physical accuracy. A generated result can pass geometry checks and still differ after crochet because the preview does not model:

- yarn elasticity or compression;
- stuffing amount and distribution;
- horizontal/vertical gauge variation;
- hook technique or personal tension.

Physical-trial feedback remains the source of truth for actual size and crochetability.

## Rendering and fallback

The viewer is a dependency-free WebGL 1 module. It supports binary and ASCII STL input and the triangle accessor layout emitted by the pinned CrochetPARADE Remesher. It deliberately rejects unsupported GLTF layouts instead of drawing ambiguous geometry.

If WebGL is unavailable, assets cannot be loaded, parsing fails, or the rendering context is lost, the page hides the canvas and shows an actionable static fallback. The pattern, downloads, error summary, axial chart, and physical-feedback workflow remain available.
