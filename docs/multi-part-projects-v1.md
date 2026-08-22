# Multi-part projects v1

Complex toys are handled as an explicit collection of simple generated parts. The local Web MVP lets the user generate each part independently, then group successful result versions into a named project.

## Workflow

1. Split the source design into crochetable parts such as body, head, ear, arm, or accessory.
2. Generate and validate each part as an independent OBJ/STL job.
3. In **组合多部件项目**, select at least two successful results.
4. Give every selected result a part name and a quantity. Use one result with quantity 2 for symmetric repeated pieces such as arms or ears.
5. Create the project. The saved project can be restored after restarting the local server, and each part can reopen its locked source result.

## HTTP boundary

```text
GET  /api/projects
POST /api/projects
GET  /api/projects/<project-id>
```

Creation accepts 2–24 unique successful job IDs. Part names are limited to 80 characters, project names to 100 characters, and each quantity to an integer from 1–20. Repeating the same job ID is rejected; quantity is the canonical representation of repeated pieces.

Each project stores:

- a UUID, schema version, revision, name, and timestamps;
- the number of distinct parts and total physical pieces;
- immutable source job/result IDs;
- each part's source file name, target size, orientation, gauge, material/tool snapshot, provenance, and physical-trial state at creation time;
- allow-listed URLs for the part's Pattern JSON, project JSON, and geometric preview.

Files are stored under `.tmp/web-data/projects/<uuid>.json`. This is localhost, single-user research storage.

## Current boundary

`parts-ready` means every selected component already has an individually validated pattern. It does not mean the complete toy has been physically assembled or validated. `assemblyStatus` therefore starts as `not-planned`.

This version does not yet:

- split a complex mesh automatically;
- define attachment anchors, relative placement, orientation, or seam instructions;
- model color regions or yarn changes;
- generate an assembly sequence or combined project PDF;
- propagate later feedback changes into an existing project snapshot;
- revise or delete a saved project.

Those capabilities can build on this stable project/result boundary without changing the single-part generator.
