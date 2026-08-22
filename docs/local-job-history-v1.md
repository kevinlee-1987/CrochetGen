# Local job history v1

The localhost MVP keeps every generation attempt as a separate immutable job directory. A new upload always receives a new UUID and never overwrites an earlier result.

## HTTP boundary

```text
GET /api/jobs
GET /api/jobs/<job-id>
```

The collection endpoint returns up to the 50 newest jobs and the total number of valid local job records:

```json
{
  "items": [
    {
      "id": "6c3b...",
      "status": "succeeded",
      "physicalStatus": "awaiting-trial",
      "fileName": "sphere.stl",
      "parameters": {
        "targetLongestMm": 50,
        "stitchesPer10cm": 20,
        "roundsPer10cm": 22
      },
      "provenance": {
        "inputSha256": "31bc...",
        "generatorVersion": "0.1.0",
        "patternSchemaVersion": "1.0.0"
      }
    }
  ],
  "total": 1
}
```

Items are ordered by creation time, newest first. They include queued, running, failed, and successful attempts. The page can reopen a successful result or show the recorded error for a failed result.

## Traceability

Every new job records:

- SHA-256 of the exact uploaded OBJ/STL bytes;
- the CrochetGen generator version;
- the Pattern JSON schema version after successful generation;
- physical target and gauge parameters;
- generation and physical-trial states;
- creation and last-update timestamps.

Jobs created before this feature are backfilled when first read, using their retained input STL and result Pattern JSON. Invalid or corrupted directories are omitted instead of being exposed as history items.

This is local single-user storage, not a multi-user project service. Named multi-part projects can group successful immutable jobs, but deletion, retention policy, authentication, and server-side pagination beyond the newest 50 jobs are not provided.
