# Multi-part projects v1

Complex toys are handled as an explicit collection of simple generated parts. The local Web MVP lets the user generate each part independently, then group successful result versions into a named project.

## Workflow

1. Split the source design into crochetable parts such as body, head, ear, arm, or accessory.
2. Generate and validate each part as an independent OBJ/STL job.
3. In **组合多部件项目**, select at least two successful results.
4. Give every selected result a part name and a quantity. Use one result with quantity 2 for symmetric repeated pieces such as arms or ears.
5. Create the project. The saved project can be restored after restarting the local server, and each part can reopen its locked source result.
6. Choose one base part, then define where and how every other part connects. Save the ordered assembly plan.

## HTTP boundary

```text
GET  /api/projects
POST /api/projects
GET  /api/projects/<project-id>
PUT  /api/projects/<project-id>/assembly
```

Creation accepts 2–24 unique successful job IDs. Part names are limited to 80 characters, project names to 100 characters, and each quantity to an integer from 1–20. Repeating the same job ID is rejected; quantity is the canonical representation of repeated pieces.

Each project stores:

- a UUID, schema version, revision, name, and timestamps;
- the number of distinct parts and total physical pieces;
- immutable source job/result IDs;
- each part's source file name, target size, orientation, gauge, material/tool snapshot, provenance, and physical-trial state at creation time;
- each part's validated pattern round count, used to bound target-round input;
- allow-listed URLs for the part's Pattern JSON, project JSON, and geometric preview.

An assembly update must form one connected, acyclic attachment tree:

- exactly one project part remains the base;
- every other distinct part has exactly one attachment step;
- a step identifies the source part, target part, target round, human-readable position, orientation, joining method, and instructions;
- target rounds are checked against the target part's actual Pattern JSON;
- steps are stored in execution order, and a project/assembly revision is incremented on every successful save.

One step applies to the quantity recorded on its source part. For example, `手臂 ×2` can use the position “身体左右两侧，3 点与 9 点钟方向”.

Files are stored under `.tmp/web-data/projects/<uuid>.json`. This is localhost, single-user research storage.

## Current boundary

`parts-ready` means every selected component already has an individually validated pattern. `assembly-ready` means a structurally valid human-authored assembly plan has also been saved. Neither state means the complete toy has been physically assembled or validated. `assemblyStatus` starts as `not-planned` and becomes `planned` after a valid save.

Only an `assembly-ready` project shows **导出整套 PDF**. The browser reads every locked Pattern JSON and produces one A4 document containing a project cover, the part/material index, every distinct part's complete rounds, and the ordered assembly/finishing instructions. Repeated parts remain one pattern section with their quantity shown in the heading.

This version does not yet:

- split a complex mesh automatically;
- model color regions or yarn changes;
- infer attachment points or orientation automatically from mesh geometry;
- propagate later feedback changes into an existing project snapshot;
- revise a project's part composition/name or delete a saved project.

Those capabilities can build on this stable project/result boundary without changing the single-part generator.
