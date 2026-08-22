# Physical-trial feedback v1

CrochetGen keeps physical-trial feedback local and binds every record to one completed generation job. Submitting feedback is optional; a generated pattern stays `awaiting-trial` until the user records an outcome.

## HTTP boundary

```text
GET /api/jobs/<job-id>/feedback
PUT /api/jobs/<job-id>/feedback
```

`GET` returns 204 when no trial has been recorded. `PUT` returns 201 for the first record and 200 for a revision. Feedback is accepted only after the generation job succeeds.

Example request:

```json
{
  "outcome": "completed",
  "actualWidthMm": 46,
  "actualHeightMm": 54,
  "testerName": "王老师",
  "stuffingLevel": "standard",
  "durationMinutes": 90,
  "patternModified": true,
  "modifications": [{ "round": 8, "note": "少钩 2 针后继续收口。" }],
  "problematicRounds": [4, 8],
  "notes": "The widest section is slightly flatter than expected."
}
```

`outcome` is `completed` or `blocked`. Width and height are required for a completed trial and optional for a blocked trial. Every record requires a tester, stuffing level (`light`, `standard`, or `firm`), integer duration from 1 to 1440 minutes, and an explicit `patternModified` boolean. When the pattern was modified, `modifications` must contain unique valid round numbers and non-empty notes; otherwise it must be empty. Measurements must be greater than zero and no more than 2000 mm. Problematic rounds must be unique integers that exist in the generated pattern. Notes are limited to 2000 characters, and the complete request is limited to 16 KB.

## Derived result

The server records:

- the generation job ID and SHA-256 fingerprint of `crochetgen-pattern.json`;
- the target and actual width and height;
- signed width and height error percentages;
- mean absolute size error percentage;
- tester, stuffing level, elapsed time, structured pattern changes, problematic rounds, notes, revision, and submission time;
- the immutable material/trial-profile snapshot selected when this result was generated;
- `physically-verified` for an explicitly completed trial or `trial-failed` for a blocked trial.

For the current main-axis workflow, target width is the larger X/Y value in `dimensions-report.json`; target height is the configured main-axis length. This is a known constraint until arbitrary measurement axes are added.

`physically-verified` means the user reported that this exact pattern could be completed. It does not mean the result meets the PRD's 15% size-error target; the calculated errors remain visible for that decision.

## Storage and revisions

Each job stores:

```text
jobs/<uuid>/feedback.json
jobs/<uuid>/feedback-revisions/0001.json
jobs/<uuid>/feedback-revisions/0002.json
...
```

The latest record can be revised without destroying earlier records. Uploaded models, feedback files, and revision history are not exposed by the result-download endpoint.
