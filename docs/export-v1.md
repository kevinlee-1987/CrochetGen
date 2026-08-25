# PDF and project JSON export v1

The local Web MVP exposes export controls only after a job has succeeded and its human pattern has passed validation. A failed job has no PDF button or project export URL.

## A4 PDF

`web/pdf-export.js` creates the PDF entirely in the browser. No model, pattern, or preview data is sent to a third-party service.

Each page is rendered at 1240 × 1754 pixels and embedded on an A4 media box (`595.28 × 841.89` PDF points). Body copy is rendered at 19 pixels or larger, equivalent to at least 9 pt at the selected 150 dpi page scale. The document contains:

- source project name, immutable job/result ID, creation time, generator version, Pattern Schema version, and input SHA-256;
- target dimension, signed start/finish direction, OBJ/STL source format and unit, measured horizontal/vertical gauge, material, hook, selected trial-profile revision, tester, yarn lot/specification, stuffing level, and graph-validation status;
- US-terminology declaration and glossary;
- approximate P95/max geometry errors, warning threshold, and warning-bin count;
- normalization warnings and the physical-trial disclaimer;
- every numbered round, its Chinese instruction, start/end stitch counts, and MR/sc/inc/dec symbols;
- the finishing and default filling instructions.

The filename is `crochetgen-<first 8 job-id characters>-v1.pdf`. It identifies the project family and immutable result version without copying the uploaded filename into the download name.

The current PDF is image-backed so Chinese text and crochet symbols print consistently without an external font dependency. Text selection and search inside the PDF are therefore not guaranteed.

## Whole-project A4 PDF

A multi-part project exposes **导出整套 PDF** only after its assembly plan has passed validation. The browser fetches the allow-listed Pattern JSON belonging to each locked result version and creates one document locally. No project or pattern data is sent to a third-party service.

The combined document contains:

- a cover with project/revision IDs, assembly revision, base part, distinct-part count, total physical-piece count, and research disclaimer;
- a paginated part/material index with quantity, target dimension, measured gauge, yarn, hook, trial profile, result version, and round count;
- the complete numbered round instructions and MR/sc/inc/dec symbol sequences for every distinct part;
- ordered attachment steps with source and target parts, target round, position, orientation, joining method, and human instructions;
- project-level finishing and symmetry notes.

Overview pages contain at most six distinct parts, pattern pages contain at most nine rounds, and assembly pages contain at most four steps. The filename is `crochetgen-project-<first 8 project-id characters>-r<project revision>.pdf`. Repeated physical pieces share one part-pattern section and keep their quantity visible.

## Project JSON

Successful jobs expose:

```text
GET /api/jobs/<uuid>/export/project.json
```

The deterministic JSON envelope contains the immutable project/result ID, source filename and SHA-256, target size, signed main-axis vector, start side, source unit, measured gauge, material/hook parameters, the complete selected trial-profile snapshot, full Pattern JSON, a top-level rounds array with normalized start-to-finish spatial indices, validation result, warnings, and geometric error summary. Repeated requests for the same saved result return identical bytes.

The raw Pattern JSON remains available separately. The project envelope is the preferred artifact for traceability because it binds pattern, validation, geometry, parameters, and provenance in one file.

## Consistency contract

- The page, PDF, and project JSON all read the same saved Pattern JSON round/token data.
- PDF geometry values and project JSON geometry values read the same preview descriptor.
- PDF generation does not mutate the job or pattern.
- Whole-project PDF generation does not mutate the project or its assembly revision.
- A project without a validated assembly plan exposes no whole-project PDF button.
- Validation errors fail closed: no “ready for trial” PDF or project JSON is exposed.
- Warnings remain non-blocking but are included in the PDF and JSON.

Automated coverage lives in `tests/pdf-export.test.mjs` and `tests/web-server.test.mjs`. Browser acceptance also verifies the PDF MIME type, header/footer markers, page count, artifact size, repeatable project JSON, mobile layout, and failure-state visibility.

## Creative-project package (Phase D)

A creative project exposes two server-side endpoints and one browser-side export. All three read the **same** package document:

- `GET /api/creative-projects/:id/package.json` — the complete package model.
- `GET /api/creative-projects/:id/package.zip` — a store-mode ZIP containing that same model plus the pieces split out of it.
- **导出整套 PDF** in the creative workspace — `downloadProjectPackagePdf(pkg)` builds the PDF in the browser from the JSON returned by `package.json`.

This is the single-engine rule from the Phase D plan §9: the BOM and assembly numbers are read verbatim from the stored `BomRevision` and `AssemblyVersion`. No layer recomputes them, so page, PDF, JSON and ZIP cannot disagree.

### ZIP layout

```
project-package.json   the complete model, identical to GET /package.json
README.txt             plain text; gaps are listed before the contents
patterns/<partId>.json one file per part, the same Pattern JSON as in the model
assembly.json          present only when an assembly version exists
bom.json               present only when a BOM revision exists
```

The ZIP is written by `src/zip-store.mjs`: store mode (no compression), CRC-32 per entry, UTF-8 filenames with general-purpose bit 11 set, and a caller-supplied timestamp so the same inputs produce a byte-identical archive. There is no runtime dependency. Paths that are absolute, contain `..`, or use backslashes are rejected, and duplicate entry names are an error rather than a silent overwrite. The output has been verified against Python's `zipfile` module (`testzip()` reports no CRC errors; UTF-8 names, binary content and zero-byte entries all round-trip).

### Incomplete packages

A package can always be exported once at least one pattern exists. `completeness.missing` records every gap with a level:

- `blocking` — the package cannot be worked from as-is: a part has no pattern, a pattern is stale, the assembly is missing or stale, the BOM is missing, stale, or graded D, or a design colour is not yet bound to a material.
- `advisory` — worth knowing but not disqualifying, e.g. that `DesignSpec.accessories` records quantities but not lengths.

`completeness.complete` is false whenever any `blocking` gap exists. The README lists blocking gaps **before** the contents, and the PDF prints them on the **cover**, because a printed PDF is read as something you can start working from.

The download name is `crochetgen-<first 8 project-id characters>-d<design revision>-p<part-plan revision>.zip` (`.pdf` for the PDF). The project name is deliberately not copied into it: names can be edited, and two identically named files would then be different versions.

### Trial-feedback summary (Phase E)

Once a project has weighings marked `accepted`, the package gains a `trial` section and the ZIP a `trial-feedback.json`. It is also printed as the last page of the PDF.

The section carries, per weighing: who weighed it, the scale precision, the outcome, and the estimated/actual/error columns **verbatim** from the service-layer comparison. Nothing is recomputed at any of the three exits — page, PDF and JSON read the same numbers, which is the point of V2-FR-11's consistency requirement.

Two rules are worth stating because their opposites look reasonable:

- **Only weighings measured against the BOM revision in this package are included.** An error percentage computed against a different estimate does not belong in a document that contains only one estimate. Weighings against other revisions are counted and reported as an advisory gap, not silently dropped.
- **An empty calibration suggestion does not count as trial data.** A zero-sample suggestion in the package would make the reader expect something to look at, so the file is omitted entirely — the same rule the package already applies to assembly and BOM.

The suggestion travels with the package including its `cannotSeparate` block: whoever receives the package is entitled to know what this data can and cannot support. A whole-piece weighing yields one equation while `mr`/`sc`/`inc`/`dec` are four unknowns, so those four coefficients are never derived. `adoptedAt` stays null — adopting a suggestion means a person copies it into the coefficient table and writes a source.
