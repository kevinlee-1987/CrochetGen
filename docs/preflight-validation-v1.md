# Preflight, validation, and failure diagnostics v1

The local Web MVP now exposes three separate levels of evidence instead of treating every check as one generic “validation” state.

## Upload preflight summary

Every accepted upload stores a deterministic `modelSummary` on the immutable job record:

- detected `obj`, `ascii-stl`, or `binary-stl` format;
- file size in bytes;
- triangle count;
- raw bounding-box dimensions in the declared STL source unit;
- explicit `user-confirmed` unit status.

The summary is returned by `POST /api/jobs`, `GET /api/jobs/:id`, and `GET /api/jobs`. It is shown immediately after job creation and restored with local history. A malformed OBJ/STL is rejected with HTTP 400 before an executable job is registered. OBJ input must use triangle faces; positive/negative vertex indices and `v/vt/vn` references are accepted, while materials and textures are ignored. Accepted OBJ geometry is converted to an internal ASCII STL and then passes through the same topology and crochetability gates as native STL. This summary proves only that the file can be parsed within the configured size and triangle limits; successful generation is still required for the full gates.

## Successful-job validation report

Successful jobs expose `GET /api/jobs/:id/validation`. The versioned report combines the published candidate artifacts into four sections:

1. model preflight;
2. CrochetPARADE and stitch-structure checks;
3. human-readable pattern checks;
4. sampled geometric approximation.

The top-level status is `fail`, `warning`, or `pass`. Errors, warnings, and informational evidence remain separate arrays with stable codes and source artifact names. Geometry warnings are intentionally non-blocking during Phase 0 and do not mean that the physical shape has been validated. The report also binds the job parameters, input provenance, generator version, result version, and generation time.

## Failed-job diagnostic JSON

Failed jobs expose `GET /api/jobs/:id/diagnostic.json` and a download link on the failure page. The report contains:

- job and result identifiers;
- safe input metadata and SHA-256 provenance;
- the parameters used for that attempt;
- a stable failure code and stage;
- a user-facing message and next action;
- generator provenance and failure time.

The public diagnostic deliberately excludes uploaded model bytes, normalized meshes, generated configs, command arguments, raw stderr, and local log contents. Detailed logs remain inside the local job directory for the researcher and are never served by the HTTP allow-list.

## Compatibility and trust boundary

These endpoints are localhost research interfaces, not authenticated production APIs. Older job directories can still be reopened; if a historical result lacks a newly required report artifact, the page keeps the pattern usable and marks the aggregate report unavailable. A `succeeded` job means the automated gates passed, while `awaiting-trial` still requires a real crochet trial before any physical claim can be made.
