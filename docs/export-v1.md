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
