# Creative projects v2 (Phase A)

Phase A adds an offline "idea → structured design specification" loop in front of the existing
"import model → pattern → multi-part project → PDF" flow. Nothing in Phase A calls a paid or public
network AI: the only design provider shipped today is a deterministic local fixture provider that the
UI always labels **本地研究模拟器** so it is never mistaken for a real assistant.

The existing Phase 0 upload/pattern flow is untouched and still reachable from the same page.

## Data directory layout

Creative data lives beside the existing job data under `CROCHETGEN_DATA_DIR` (default `.tmp/web-data`):

```text
<dataDir>/creative-projects/<project-uuid>/
├── project.json
├── conversations/<thread-uuid>.json
└── design-revisions/000001.json, 000002.json, …
```

- `project.json` is rewritten atomically (temp file + rename).
- Design revisions are **immutable**: they are published with temp file + `link`, so an existing
  revision number can never be overwritten. `EEXIST` is surfaced as a conflict rather than silently
  replacing the file.
- Writes to one project are serialised by an in-process lock keyed on the project id.
- Project ids must be UUIDs; the store rejects anything that could escape the project directory,
  including symlinked directories.

See [ADR-001](adr/001-creative-project-storage-and-revisions.md) for the reasoning.

## Objects

### CreativeProject

```json
{
  "schemaVersion": "2.0.0",
  "id": "15ffa760-36e1-407e-9aa7-f92823feeefc",
  "name": "Sitting fox",
  "status": "designing",
  "activeWorkspace": "creative",
  "activeConversationId": "a7b6e79d-d2fb-4fa1-89b2-4580098680f3",
  "activeDesignRevision": null,
  "confirmedDesignRevision": null,
  "downstreamState": {
    "concept": "not-started",
    "partPlan": "not-started",
    "models": "not-started",
    "patterns": "not-started",
    "assembly": "not-started",
    "bom": "not-started"
  },
  "createdAt": "2026-08-23T02:38:25.602Z",
  "updatedAt": "2026-08-23T02:38:25.602Z"
}
```

`GET /api/creative-projects/<id>` additionally inlines `activeDesign` and `confirmedDesign`
(full DesignSpec objects, or `null`).

There is no `archived` boolean. Archiving is expressed as `status: "archived"`.

### DesignSpec v2

The runtime authority is `src/design-spec.mjs`; the machine-readable contract is
`schemas/design-spec-v2.schema.json`. Unknown top-level or nested fields are rejected.

Field order as stored:

```text
name, promptSummary, targetDimensionsMm, style, pose, difficulty,
palette, parts, accessories, fieldSources,
schemaVersion, projectId, revision, status, createdAt, confirmedAt
```

Server-owned fields — `schemaVersion`, `projectId`, `revision`, `status`, `createdAt`, `confirmedAt` —
are always overwritten by the service. Clients must not send them, and providers must not return them.

`fieldSources` maps the first nine fields to `user-entered`, `ai-suggested` or `user-confirmed`.
Suggestions written by a provider are stamped `ai-suggested` for every field.

Parts use `x`/`y`/`z` dimensions (not `height`/`width`/`depth`) and express symmetric pieces through
`quantity`, never by duplicating a part record.

## State machine

```text
draft ──> designing ──> design_ready ──> design_confirmed
                            ^                  │
                            └──────────────────┘  (editing a confirmed design)
any state ──> archived
```

- `design_ready` is derived, not user-set: after each save the service re-validates the draft at
  confirmation level and promotes the project if it would pass.
- Confirming revision `N` publishes a **new** revision `N+1` with `status: "confirmed"`. Confirmation
  never mutates a stored revision in place.
- Editing a confirmed design creates a new draft; the confirmed revision stays readable and
  `confirmedDesignRevision` keeps pointing at it.
- Archived projects reject further design writes, confirmations and messages with `409`.

### downstreamState

`concept` is derived on every design write:

| Condition | `concept` |
|---|---|
| No design revision yet | `not-started` |
| Draft exists, never confirmed | `in-progress` |
| Active revision is the confirmed one | `ready` |
| Active revision is newer than the confirmed one | `stale` |

When `concept` becomes `stale`, any later stage that had already produced something is also marked
`stale`. Phase A never produces `partPlan`…`bom`, so in Phase A they stay `not-started`. Phase A
deletes no downstream data — it only records state.

## HTTP boundary

| Method | Path | Success | Notes |
|---|---|---:|---|
| GET | `/api/creative-projects` | 200 | `{ items, total, diagnostics }`, newest `updatedAt` first |
| POST | `/api/creative-projects` | 201 | `{ name?, initialIdea? }`, at least one required |
| GET | `/api/creative-projects/<id>` | 200 | project + `activeDesign` + `confirmedDesign` |
| PATCH | `/api/creative-projects/<id>` | 200 | only `name` and `activeWorkspace` |
| POST | `/api/creative-projects/<id>/archive` | 200 | idempotent |
| PUT | `/api/creative-projects/<id>/design-spec` | **201** | `{ baseRevision, designSpec }` |
| GET | `/api/creative-projects/<id>/design-revisions` | 200 | `{ items: [{ revision, status, name, createdAt, confirmedAt }], total }` |
| GET | `/api/creative-projects/<id>/design-revisions/<n>` | 200 | full DesignSpec |
| POST | `/api/creative-projects/<id>/design-revisions/<n>/confirm` | 200 | publishes revision `n+1` |
| GET | `/api/creative-projects/<id>/messages` | 200 | `{ messages: [...] }` |
| POST | `/api/creative-projects/<id>/messages` | 201 | `{ content, requestId, baseDesignRevision }` |

Request bodies are capped at 64 KB. `initialIdea` and `content` are capped at 5,000 characters,
`requestId` at 120, project names at 100.

### Errors

Every failure uses the same envelope:

```json
{
  "code": "DESIGN_REVISION_CONFLICT",
  "message": "设计已在其他页面更新，请刷新后比较两个版本。",
  "fieldErrors": [],
  "requestId": "0fa21285-a556-4e97-a47c-a0cef5c9a81f",
  "currentRevision": 1
}
```

`currentRevision` appears only on `DESIGN_REVISION_CONFLICT`. Error bodies never contain stack
frames, absolute paths, module paths or environment variable names; this is asserted in
`tests/web-server.test.mjs`.

| Code | Status | Meaning |
|---|---:|---|
| `INVALID_PROJECT_INPUT` | 400/422 | Malformed or missing input; see `fieldErrors` |
| `INVALID_JSON` | 400 | Body is not JSON |
| `REQUEST_TOO_LARGE` | 413 | Body over 64 KB |
| `CREATIVE_PROJECT_NOT_FOUND` | 404 | Unknown project, conversation or revision |
| `DESIGN_SPEC_INVALID` | 422 | Draft-level schema validation failed |
| `DESIGN_SPEC_INCOMPLETE` | 422 | Confirmation-level validation failed |
| `DESIGN_REVISION_CONFLICT` | 409 | `baseRevision` is not the active revision |
| `INVALID_STATE_TRANSITION` | 409 | e.g. writing to an archived project |
| `CREATIVE_PROVIDER_TIMEOUT` | 504 | Provider exceeded its timeout |
| `CREATIVE_PROVIDER_FAILED` | 502 | Provider errored or returned an unusable suggestion |

## Concept assets (Phase B)

Concept images hang off a **confirmed** design revision: uploading before any revision is confirmed
returns `409 DESIGN_NOT_CONFIRMED`, because an unconfirmed spec still describes an intent that can
change under the image.

| Method | Path | Success | Notes |
|---|---|---:|---|
| GET | `/api/creative-projects/<id>/concept-assets` | 200 | assets for the confirmed design revision |
| POST | `/api/creative-projects/<id>/concept-assets` | 201 | `multipart/form-data`: `image`, `role`, `unclearRegions` |
| GET | `/api/creative-projects/<id>/concept-assets/<assetId>` | 200 | metadata only |
| GET | `/api/creative-projects/<id>/concept-assets/<assetId>/image` | 200 | the binary, served with its sniffed type |
| POST | `/api/creative-projects/<id>/concept-assets/<assetId>/selection` | 200 | `{ status }` |

Storage rules, all enforced server-side:

- **The media type is sniffed from the bytes.** The uploaded file name and the client-declared MIME
  are recorded nowhere and influence nothing. A PNG named `trap.jpg` is stored as `image/png`.
- **Only PNG, JPEG and WebP are accepted.** GIF and SVG are refused with `415
  UNSUPPORTED_IMAGE_TYPE`; SVG is XML that can carry script, and GIF adds frame ambiguity for what is
  meant to be one reference picture.
- Rejection happens **before anything is written** — a refused upload leaves no directory behind.
- Stored file names are derived from a server-generated UUID; the client file name never reaches a path.
- One image is capped at 8 MB, one design revision at 24 images.
- Binary and metadata are both published with temp file + `link`, so nothing is ever overwritten.

### Generating candidates

`POST /api/creative-projects/<id>/concept-assets/generate` takes
`{ requestId, roles, seed?, referenceHashes? }` and asks the configured `ConceptProvider` for one
image per role, then stores each result as a `candidate`.

The provider shipped today is a **deterministic offline fixture** that renders a palette-derived
placeholder, not a real depiction. Every image it returns therefore carries `unclearRegions` saying
so. It performs no network access and costs nothing.

`requestId` is the idempotency key, with the same semantics as creative messages:

- A completed `requestId` replays the original batch. **Repeating a submission never produces a
  second batch** — the guarantee that matters once a billed provider is plugged in.
- A failed `requestId` replays the recorded error without calling the provider again, so a genuine
  retry must use a fresh `requestId`.
- An in-flight `requestId` returns `409 CONCEPT_GENERATION_IN_PROGRESS`. The reservation is written
  before the provider is called, so two concurrent submissions cannot both proceed.

Provider failures write **no assets at all** and leave any already-selected concept untouched.
Timeouts map to `504 CONCEPT_PROVIDER_TIMEOUT`; every other provider problem — including a
structurally invalid response — is sanitised to `502 CONCEPT_PROVIDER_FAILED` so provider internals
and credentials cannot escape through the API.

Selection is a state change, not an edit: it writes a **new metadata revision** and leaves the binary
and every earlier revision untouched. Selecting an image demotes any previously selected image **in
the same role** back to `candidate`, so a role never has two selected images at once. Rejection is
reversible by setting the status back to `candidate`, which again appends a revision.

`unclearRegions` travels with the upload as a JSON array. It is required by the schema (it may be
empty) so that structures which cannot be identified in the image are recorded explicitly rather
than silently assumed.

## Part plans (Phase B)

A `PartPlan` is the editable part tree that sits between design intent and one model task per part.

| Method | Path | Success | Notes |
|---|---|---:|---|
| GET | `/api/creative-projects/<id>/part-plan` | 200 | latest revision, `404 PART_PLAN_NOT_FOUND` if none |
| POST | `/api/creative-projects/<id>/part-plan` | 201 | derive a fresh draft from the confirmed design |
| PUT | `/api/creative-projects/<id>/part-plan` | 201 | `{ baseRevision, partPlan }` |
| GET | `/api/creative-projects/<id>/part-plan/revisions` | 200 | revision summaries |
| GET | `/api/creative-projects/<id>/part-plan/revisions/<n>` | 200 | one revision |
| POST | `/api/creative-projects/<id>/part-plan/revisions/<n>/confirm` | 200 | publishes revision `n+1` |

Revisions are immutable and use the same optimistic-concurrency contract as design revisions:
a stale `baseRevision` returns `409 PART_PLAN_CONFLICT` with `currentRevision`, and confirming
publishes a **new** revision rather than editing the stored one.

Rules worth knowing:

- **Derivation reads the design once.** `designRevision` records where a plan came from; after that
  the plan evolves on its own and is never synced back. Deriving again after the design changes
  produces a new plan revision, and the earlier one keeps its own `designRevision`.
- **Derivation never guesses.** `semanticType` is inferred only from unambiguous keywords in the id
  or name and falls back to `other`; `parentPartId` is always left empty, because assembly parentage
  is a design decision whose wrong guess would propagate into assembly notes and BOM.
- **Parent cycles are rejected** with `PART_PARENT_CYCLE` and no revision is written. Self-loops and
  chains of any length are covered; JSON Schema cannot express this, so the runtime validator owns it.
- **A gauge warning is advisory.** A crochet part whose smallest edge is under 20 mm gets a
  `gaugeWarning`, but it never blocks saving or confirming.
- **Confirmation requires a selected concept image** (`409 CONCEPT_NOT_SELECTED`) and records its id
  on the confirmed plan, so it is always visible which picture the part tree was cut from.
- Only the latest draft revision can be confirmed; confirming an older one returns `409`.

## Part tasks (Phase B)

One task per modelled part. Phase B ships only the `manual-upload` provider — no 3D service is
called and nothing is billed — but the state machine, idempotency key and cost record are already in
place so that plugging in a paid provider later needs no data migration.

| Method | Path | Success | Notes |
|---|---|---:|---|
| GET | `/api/creative-projects/<id>/part-tasks` | 200 | `{ items, total, diagnostics }` |
| POST | `/api/creative-projects/<id>/part-tasks` | 201 | create/reuse one task per modelled part |
| GET | `/api/creative-projects/<id>/part-tasks/<taskId>` | 200 | one task |
| POST | `/api/creative-projects/<id>/part-tasks/<taskId>/status` | 200 | `{ status, error?, modelJobId? }` |

**Idempotency.** `idempotencyKey = sha256(partPlanRevision + partId + provider)`. Re-posting the
batch returns the existing tasks and reports `created: 0`; it can never produce a second set. A new
confirmed plan revision has different keys, so it gets its own tasks while the previous ones stay.
Accessory parts get no task — there is no model to make.

**State machine.** Transitions are enforced; an illegal one returns `409 INVALID_TASK_TRANSITION`
rather than being silently corrected.

```text
draft ──> awaiting-confirmation ──> queued ──> running ──> succeeded
  │              │                    │           │
  │              └──> draft           └───────────┴──> failed ──> draft
  └──────────────┴────────────────────┴──> cancelled ──> draft
```

- `draft → queued` is **not** allowed: a task cannot skip the confirmation step where the user is
  shown the inputs, the part, the provider and the cost.
- `succeeded` is terminal. A bound model result must never be silently invalidated by a status edit.
- A `failed` task must carry `error.code` and `error.message`; a `succeeded` task must name its
  `modelJobId`. Moving back to `draft` clears both, so the UI never shows a failure reason that no
  longer holds.
- One part failing leaves every other part untouched — each task is independent.

**Cost.** `{ currency, amount, estimated }` is validated but is always `{ null, 0, false }` in
Phase B.

### Manual upload fallback

`POST /api/creative-projects/<id>/part-tasks/<taskId>/model` with `{ modelJobId }` binds a part task
to a result produced by the **existing** OBJ/STL generation flow. In Phase B this is the only path
that actually yields a model — no 3D service is called.

- The task must already be `queued` or `running`; binding from `draft` returns
  `409 INVALID_TASK_TRANSITION`, so the confirmation step cannot be skipped this way either.
- The referenced job must exist (`404 MODEL_JOB_NOT_FOUND`) **and** have status `succeeded`
  (`409 MODEL_JOB_NOT_SUCCEEDED`). A failed or still-running job has no usable artifact to bind.
- A refused binding leaves the task exactly as it was — status and `modelJobId` are untouched.
- Binding sets the task to `succeeded`. Because `succeeded` is terminal, unbinding is deliberately
  not a status edit: the result stays until a new plan revision produces a new task.
- One local result may back several part tasks; nothing about a job is consumed by binding it.

## Conversation and idempotency

`POST .../messages` persists the user message **before** calling the provider, then normalises and
validates the suggestion at draft level. A valid suggestion becomes a new revision; an invalid one
records a failed assistant message and creates no revision.

`requestId` is the idempotency key:

- A `requestId` that already has a **completed** assistant message replays the original result,
  including re-reading the stored revision. No duplicate message, no duplicate revision.
- A `requestId` that already has a **failed** assistant message re-throws the recorded error without
  calling the provider again.

That second rule matters for clients: reusing a `requestId` after a *recorded* failure can never
succeed. The shipped UI therefore splits retries by failure class — a transport failure (no HTTP
response, so the server may or may not have processed it) retries with the **same** `requestId`,
while a recorded provider failure retries with a **fresh** one.

The message created from `initialIdea` at project creation carries its own `requestId`, so the UI can
turn that first idea into a suggestion without appending a duplicate user message.

Assistant messages expose at most 3 `missingInformation` questions. Raw provider responses are kept
in an internal `diagnostic` field that is stripped from every API response.

## Provider contract (Phase B entry point)

`createCrochetGenServer({ creativeProvider, creativeProviderTimeoutMs })` accepts any object with:

```js
{
  async suggestDesign({ messages, currentDesign, locale, requestId, signal }) {
    return {
      provider: "fake",            // identifier shown in the UI
      model: "fixture-v1",
      promptVersion: "creative-v1",
      suggestion: { /* DesignSpec without server-owned fields */ },
      missingInformation: [],      // at most 3 are surfaced
      usage: null
    };
  }
}
```

Contract notes for a real Phase B provider:

- `signal` is an `AbortSignal`; honour it. The default timeout is 10,000 ms and a timeout maps to
  `CREATIVE_PROVIDER_TIMEOUT` (504).
- Returning any server-owned field is rejected. Returning a suggestion that fails draft-level
  validation is reported to the user as the sanitised `CREATIVE_PROVIDER_FAILED` (502) — the raw
  reason is kept only in the internal diagnostic field, so provider internals and credentials cannot
  leak through the API.
- `provider.name` is displayed verbatim in the UI **except** `"fake"`, which renders as
  本地研究模拟器. Pick a name that is honest about what generated the suggestion.
- The service, not the provider, owns revision numbering, `fieldSources` stamping and persistence.

Validation helpers live in `src/creative-provider.mjs`
(`validateCreativeProviderRequest`, `validateCreativeProviderResult`).

## Comparing revisions

The design workspace can compare any two stored revisions. The comparison is entirely read-only: it
issues two `GET .../design-revisions/<n>` requests and diffs them in the browser, so it never changes
`activeDesignRevision`, project status or any stored file.

Changes are grouped into 基本信息 / 总尺寸 / 风格标签 / 调色板 / 部件 and every entry carries an
explicit 新增 / 删除 / 修改 text label, so the result is readable without relying on colour.

Two rules keep the output honest:

- **Parts and palette entries are matched by `id`, never by index or name.** Renaming a part is
  therefore reported as a single "名称" modification, not as one part disappearing and another
  appearing, and it never shows up as a quantity change.
- **Values that differ only in spelling are not changes.** `#C96832` and `#c96832` are the same
  colour, so they are ignored — the fixture provider emits upper-case hex while the palette editor
  normalises to lower-case, and surfacing that would bury the real edits.

Free text such as `promptSummary` is reported as changed with its before and after values; there is
no character-level diff.

## Recovery

- All state is on disk; restarting the server restores projects, conversations and revisions
  unchanged. `npm run smoke:creative` asserts this by restarting the server mid-run and deep-comparing
  the project and message list before and after.
- The browser stores only `crochetgen.activeCreativeProjectId` in `localStorage`. On load the client
  restores that project if it still exists and is not archived, otherwise it falls back to the most
  recently updated non-archived project, otherwise it shows the empty state.
- `activeWorkspace` is persisted server-side through `PATCH`, so the workspace tab also survives a
  reload.

## Verification

```powershell
npm.cmd test
npm.cmd run smoke:web
npm.cmd run smoke:creative
```

`smoke:creative` covers the PRD §11.1 end-to-end list: create, suggest, edit, incomplete-confirm
rejection, confirm, stale-revision `409`, edit-after-confirm, restart recovery, and archive.
