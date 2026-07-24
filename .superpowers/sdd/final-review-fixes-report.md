# Mulby AI Images Final Review Fixes Report

## Result

Completed the final review fix wave in the required worktree without merging or pushing.

- Starting head: `c4e0c0927c2e56446807fa19947c350a001e87b4`
- Implementation commit: `3dc40454e51b6c61820662729f4ff152f219dee2`
- Implementation subject: `fix(ai-images): harden final review boundaries`

## Requirement coverage

1. Provider-returned task-control URLs are authenticated only when their origin is the configured provider origin or a pinned declarative allowlist origin. Cross-origin status/cancel URLs are rejected before provider headers or credentials are constructed.
2. Production provider and artifact HTTP(S) requests resolve once, validate every returned address, and connect to the selected validated address while retaining the original host header, TLS SNI, and certificate verification. Redirects remain manual and revalidated.
3. Restart ambiguity handling is limited to submission states. `downloading` remains recoverable from its encrypted pending-output envelope, including partial multi-output completion.
4. Tasks persist only a SHA-256 credential-generation fingerprint. Submit, upload, poll, cancel, and recovery resolve the exact pinned configured key; missing or ambiguous legacy credentials block safely without selecting another account.
5. Worker and restore loops isolate failures per task, transition corrupt tasks to an actionable `blocked` state, continue later tasks, release locks, and reschedule from `finally`.
6. Attachment MIME type, declared size, and actual byte length are checked against pinned capabilities before upload or billable submit, returning stable unbilled validation failures.
7. Persistent preview events contain sanitized metadata only; transient subscribers still receive the preview bytes/data URI.
8. The OpenAI-compatible adapter preserves HTTP status and a bounded safe provider code, applies pinned declarative error rules, and makes non-retryable submit or poll 4xx responses deterministic failed tasks.
9. Nested pre-dispatch DNS/refused/unreachable/TLS codes remain `failed` with `billed=no`; potentially dispatched timeout/reset/abort submissions remain `unknown` with `billed=unknown`.
10. SSE frames are parsed incrementally from `response.body`; preview/progress events are emitted before stream close. Persistent task-state events are translated to legacy status chunks.
11. Backend `tasks.onEvent` now uses a worker-local callback registry plus an explicit UtilityProcess delivery protocol. Host cleanup removes backend listeners/subscriptions only and does not call an owner-wide renderer unsubscribe.
12. `ImagePlatform.start()` loads an injected system-owned signed catalog cache before recovery, and exposes only an injected system-owned signed update surface. No endpoint or public key was invented and diagnostic redaction remains unchanged.
13. Task-input attachment relations are created transactionally with owner validation. Attachment deletion transactionally rejects generated-artifact or active-task references and only removes terminal input relations before deleting the row/file.
14. IPC and backend plugin pagination use an opaque base64url composite `(createdAt, taskId)` cursor and tuple predicate; legacy numeric cursors remain accepted.

## TDD evidence

The first consolidated focused run contained 41 tests with 18 expected failures across the review findings. Each production fix was made after observing its regression fail.

Additional self-review regressions were also observed red before implementation:

- Corrupt queued recovery: 4 passed / 1 failed because recovery aborted on corrupt encrypted data.
- UtilityProcess callback round trip: failed because the executable callback bridge module did not exist.
- Cross-plugin task input: 6 passed / 1 failed because a foreign-owned attachment relation was accepted.
- Poll 4xx classification: 6 passed / 1 failed because the worker retried until its idle guard failed.

Final focused command covered the amended production boundaries, lifecycle, recovery, storage, attachments, URL guard, legacy facade, IPC pagination, architecture invariants, and UtilityProcess callback bridge:

- `56` tests passed, `0` failed.

## Required verification

- `pnpm run typecheck`: passed.
- `pnpm run lint`: passed with `0` errors and 3 pre-existing `no-explicit-any` warnings (one in `ai-image-tasks.ts`, two in `plugin-view-focus-bridge.ts`).
- `pnpm run test:unit`: passed, `770/770`.
- `pnpm run bundle`: repository has no `bundle` script (`ERR_PNPM_NO_SCRIPT`).
- Repository-equivalent `pnpm run build:bundle`: passed for renderer, main, preload, and workers. It emitted the existing package-module-type performance warning from `postcss.config.js`.
- `node scripts/check-api-docs.mjs`: passed strict and full coverage.
- `git diff --check`: passed.
- Production static search excluding tests found no video image-platform surface and no removed heuristic protocol-probing symbols.

## Self-review

- Confirmed all sensitive recovery fields remain encrypted; the new credential generation, attachment relation, and cursor contain no provider secret, prompt, handle, signed URL, or inline output.
- Confirmed origin trust is derived from the task-pinned profile/provider configuration, so catalog changes cannot widen an in-flight task.
- Confirmed production uses the DNS-pinned transport; injectable fetch/request paths remain test seams.
- Confirmed task-input ownership is enforced inside the same transaction as task creation and deletion checks are owner-scoped.
- Confirmed backend event cleanup targets the backend subscription registry rather than renderer listeners.
- Confirmed no video surface or billable protocol probing was introduced.

## Concerns and operational notes

- No blocking code concern remains.
- The repository should add a `bundle` script alias if the literal verification command is intended to be mandatory; `build:bundle` is the current working equivalent.
- Signed catalog activation intentionally remains dependent on a system-supplied verified catalog service/signing key. The task explicitly prohibited inventing a production key or remote endpoint.

## Follow-up re-review fixes

This section records the second review wave and supersedes the earlier
`pnpm run bundle` operational note.

- Follow-up implementation commit: `8b6ba44208187387ee629e8ef8c7543715072a14`
- Follow-up implementation subject: `fix(ai-images): close follow-up review gaps`

### Follow-up requirement coverage

1. Response-derived status and cancel URLs now trust only the pinned provider
   base origin and pinned `allowedControlOrigins`. A separately configured
   cross-origin upload or submit endpoint authorizes only that declarative
   request itself and cannot widen task-control origin trust.
2. `legacy-unpinned` recovery never selects a currently configured key, even
   when exactly one key exists. It blocks with an explicit retry-to-pin
   message; no-key public providers remain possible without guessing a
   credential.
3. Main startup constructs and injects a system-owned catalog service with the
   real user-data cache path, application version, and a build/runtime-supplied
   verification key. An absent key fails closed; no key or remote URL is
   invented. The production service is exercised through
   `ImagePlatform.start()` against a genuinely signed cache.
4. Active pre-upgrade tasks carry an idempotent `input_links_migrated` marker.
   Recovery decrypts and validates the persisted request, transactionally
   rebuilds owner-checked `ai_image_task_inputs`, and marks completion.
   Corrupt requests or foreign/missing attachments become `blocked`; deletion
   is conservatively deferred for that owner while any active input relation
   remains unknown.
5. Startup idempotently rewrites every historical `preview` event to bounded
   metadata/reference fields only, removing inline image/data/base64 content.
6. The backend callback regression now crosses the worker AI proxy, the actual
   `PluginHostManager.handleApiCall` registration path, a typed
   `deliverImageTaskEvent` request, and the worker callback registry. Its
   teardown assertion proves only that callback's backend subscription is
   removed while an unrelated renderer listener continues receiving events.
7. `package.json` now provides `"bundle": "pnpm run build:bundle"`, and the
   literal required command is verified.

### Follow-up TDD evidence

Each new behavior was observed failing before its production change:

- Cross-origin upload endpoint: the returned same-origin status URL was polled,
  proving endpoint origins were incorrectly widening control trust.
- Single rotated key with `legacy-unpinned`: one provider call occurred,
  proving the lone key was guessed.
- Production catalog runtime: the system runtime module was missing.
- Historical preview migration: the stored data URI/base64 remained present.
- Legacy task inputs: relation count stayed zero and invalid tasks remained
  running.
- Real callback boundary: the worker proxy/delivery helpers used by the
  boundary test did not exist.

The consolidated follow-up focused command passed `31/31`, covering origin
trust, credential pinning, signed catalog startup, legacy input backfill,
preview migration, restart/attachment regressions, and the real
HostManager-to-worker callback path.

### Follow-up required verification

- `pnpm run typecheck`: passed.
- `pnpm run lint`: passed with `0` errors and the same 3 pre-existing
  `no-explicit-any` warnings.
- `pnpm run test:unit`: passed, `776/776`.
- `pnpm run bundle`: passed through the new alias for renderer, main, preload,
  and worker builds. It emitted only the existing `postcss.config.js`
  package-module-type performance warning.
- `pnpm run check:api-docs`: passed strict and full coverage.
- `git diff --check`: passed.
- Static review and the architecture-invariant tests found no video image
  surface or heuristic/billable protocol probing.

### Follow-up concerns

- No blocking code concern remains.
- Signed catalog activation remains deliberately fail-closed until release
  configuration supplies `MULBY_IMAGE_PROFILE_CATALOG_PUBLIC_KEY_PEM` at build
  or runtime.

## Preview migration re-review fixes

- Implementation commit: `f6e6ad2a3418e3044a3de6d95f7f2f3b22b67043`
- Implementation subject: `fix(ai-images): bound preview payload migration`

### Requirement coverage

1. Historical preview sanitization now reconstructs a strict safe payload:
   valid task `state`, finite normalized `progress`, and bounded preview
   metadata/reference fields. Inline `image`, `base64`, `data`, data URIs, and
   all other unrecognized fields are discarded.
2. The sanitizer preserves `state: "running"` for replay while still deriving
   only the non-sensitive `available` flag from removed inline preview bytes.
3. Preview cleanup is a versioned one-time migration recorded in
   `ai_image_store_migrations`.
4. The first migration uses a stable `event_id` cursor and `LIMIT 1`/`get()` in
   one transaction. At most one historical payload is materialized at a time,
   avoiding a full-table base64 memory peak; later store construction performs
   only the O(1) migration-marker check and does not rescan preview events.

### TDD evidence

Both regressions were observed red before production changes:

- Safe replay test failed because the migrated payload omitted
  `state: "running"`.
- Bounded migration test recorded one preview `.all()` call instead of zero,
  proving the full table was loaded.

After implementation, the store-focused suite passed `9/9`. The consolidated
focused suite covering store, legacy input migration, attachments, restore,
and final-review security regressions passed `29/29`.

### Required verification

- `pnpm run typecheck`: passed.
- `pnpm run lint`: passed with `0` errors and the same 3 pre-existing
  `no-explicit-any` warnings.
- `pnpm run test:unit`: passed, `777/777`.
- `pnpm run bundle`: passed for renderer, main, preload, and workers; only the
  existing package-module-type/plugin-timing warnings were emitted.
- `pnpm run check:api-docs`: passed strict and full coverage.
- `git diff --check`: passed.
- Static audit found no preview migration `.all()` path, video surface, or
  heuristic/billable protocol probing.

### Concerns

- No blocking code concern remains.

## Whole-branch final review remediation

This section records the final whole-branch review wave and supersedes every
earlier statement in this report that all hard constraints were already met or
that no blocking code concern remained. The later whole-branch review found
additional provider-call, submission-race, persistence, download, compatibility,
pagination, UI, and documentation gaps. Those findings were valid and required
this additional remediation.

- Implementation commit:
  `23fcf5b746598ee7258c4778de80b3460db5fb46`
- Implementation subject:
  `fix(ai-images): close final branch review gaps`

### Final requirement coverage

1. SDK image submissions now pass `maxRetries: 0` through both the injected
   contract and the real `generateImage()` call. The Gemini adapter regression
   proves an ambiguous provider failure invokes the underlying provider once.
2. Cancelling a submission after `submit_started_at` is advisory until terminal
   provider proof exists: billing becomes `unknown`, the active submission state
   remains reconcilable, and late synchronous outputs or asynchronous handles
   can still be persisted. Replacement retries are rejected for
   `queued`/`preparing`/`submitting`; uncertain replacement still requires
   `confirmBillableRisk: true`.
3. Legacy `size` handling is Profile-aware without changing the public facade:
   exact-size Profiles retain `exactSize`, while ratio Profiles receive the
   reduced ratio. Real legacy generate and edit calls verify
   `1536x1024 -> 3:2` and `1024x1024 -> 1:1` through the Gemini adapter, including
   the manga-style edit image input.
4. Accepted async handles remain in memory after the three immediate persistence
   attempts. Worker wakes continuously to retry handle persistence, never resubmits
   a stuck `submitting` task, and resumes polling after recovery. The regression
   injects three database failures, recovers without restart, completes, and
   observes exactly one provider submission.
5. Download retry scheduling now honors the classified `retryable` flag even
   when an encrypted pending-output envelope exists. HTTP 400/404/422 and
   permanent MIME, size, or content failures terminate; transient 5xx failures
   retry only artifact persistence and do not regenerate.
6. Legacy Base64 compatibility conversion preflights artifact metadata before
   reading bytes. The documented bounds are 16 MiB per image and 64 MiB per
   result, with stable `legacy_result_too_large`; task attachment APIs remain the
   path for larger batches. Boundary regressions prove oversized metadata causes
   zero attachment reads and aggregate limits are enforced.
7. IPC and backend `images.tasks.list` normalize the default to 20 and clamp the
   maximum to 100, fetch `effectiveLimit + 1`, return at most the effective
   limit, and emit `nextCursor` only when the extra row proves another page.
   Default, clamped, equal-timestamp composite-cursor, and exact-end behavior are
   covered.
8. Model-level Profile selectors no longer offer or persist the sentinel
   `custom` value. They include the actual provider/catalog Profile ID and retain
   an existing actual model Profile ID.
9. `docs/apis/ai.md` now documents UtilityProcess backend `tasks.onEvent` as a
   supported callback-ID bridge, including delivery, process-disconnect recovery,
   and callback/subscription cleanup semantics. It also documents Profile-aware
   legacy sizing, pagination, cancellation reconciliation, Base64 limits, and
   the stable oversize error.

### Final-wave TDD evidence

The following regressions were observed failing against the prior
implementation before their production fixes:

- Gemini SDK regression: injected input received no `maxRetries`.
- Gemini legacy sizing: ratio Profile validation rejected the legacy
  `exactSize`.
- In-flight sync cancellation: state became terminal `cancelled`, preventing the
  late result from completing.
- In-flight async cancellation: the late accepted handle could not transition
  the cancelled task to `submitted`.
- Active queued retry: replacement submission was accepted.
- Async-handle persistence: after three injected database failures the task
  remained stuck in `submitting` until restart.
- Permanent artifact failure: an HTTP 404 remained scheduled as
  `downloading`.
- Artifact classification: HTTP status and permanent MIME/size/content markers
  were absent.

The consolidated final focused matrix covered bootstrap/provider invocation,
legacy normalization/facade compatibility, submission safety, cancellation and
retry races, restart and worker recovery, artifact classification/persistence,
task storage, final-review security regressions, IPC pagination,
UtilityProcess callback bridging, and Profile UI contracts:

- `74` tests passed, `0` failed.

### Final required verification

- `pnpm run typecheck`: passed.
- `pnpm run lint`: passed with `0` errors and the same 3 pre-existing
  `no-explicit-any` warnings.
- `pnpm run test:unit`: passed, `790/790`.
- `pnpm run bundle`: passed for renderer, main, preload, and workers. It emitted
  only the existing `postcss.config.js` package-module-type performance warning.
- `pnpm run check:api-docs`: passed strict and full coverage.
- `git diff --check`: passed before the implementation commit and again during
  the final audit.
- Production static searches found no video image-platform surface, no removed
  heuristic/billable protocol-probing path, and no stale documentation claiming
  UtilityProcess backends must poll instead of using `onEvent`.

### Corrected final conclusion

After this remediation wave, all enumerated final-review hard constraints are
implemented and covered by focused regressions, and the complete required
verification set passes. No blocking code concern remains. The earlier
conclusions were premature and are superseded by this section.

## Final re-review remediation

This section records the remaining Important and Minor findings from the final
re-review.

- Implementation commit:
  `b3a89643444f5786df82265156c3a77b4bd2e0c0`
- Implementation subject:
  `fix(ai-images): close remaining review gaps`

### Re-review requirement coverage

1. URL validation and redirect-policy failures now use one shared typed
   permanent download error carrying `imageErrorCode: "download_failed"` and
   `imageErrorRetryable: false`. The existing central classifier consumes
   those markers, so tasks fail deterministically without `nextPollAt`.
2. Invalid schemes, credential-bearing URLs, private/reserved/loopback
   destinations, insecure non-local HTTP, missing or malformed redirect
   locations, redirect-limit exhaustion, and the unreachable redirect fallback
   all use the permanent marker. Transient DNS/network errors remain unmarked
   and retryable.
3. Model create and edit UI now use editable Profile ID inputs with datalist
   suggestions, preserving arbitrary real catalog IDs across save/reload and
   allowing a later change to a different real ID.
4. Suggestions contain built-ins plus only the system's currently verified
   catalog Profile IDs. The read-only IPC surface is restricted to the Mulby
   system UI; plugin callers are rejected, and no catalog mutation surface was
   exposed.
5. The old model-level `custom` sentinel is excluded from suggestions and
   normalized to an unset override instead of being persisted as a Profile ID.
   The public API documentation records the system-only suggestion contract.

### Re-review TDD evidence

The URL task-level regressions were observed red before production changes:
unsafe URL failures and redirect-policy failures remained in `downloading`
with retry scheduling. The transient DNS case was already retryable and
remained so.

The Profile regression matrix was also observed red before implementation:
the verified catalog listing function, system-only IPC handler, preload method,
and model Profile normalizer/edit flow were absent.

After implementation, the consolidated focused matrix covering URL guarding,
artifact redirects, task lifecycle, Profile registry, IPC, preload, and model
settings passed `38/38`.

### Re-review required verification

- `pnpm run typecheck`: passed.
- `pnpm run lint`: passed with `0` errors and the same 3 pre-existing
  `no-explicit-any` warnings.
- `pnpm run test:unit`: passed, `796/796`.
- Literal `pnpm run bundle`: passed for renderer, main, preload, and workers;
  it emitted only the existing package-module-type/plugin-timing warnings.
- `pnpm run check:api-docs`: passed strict and full coverage.
- `git diff --check`: passed before the implementation commit.
- Production static search found no video image-platform surface and no
  heuristic/billable protocol probing.

### Re-review self-review and conclusion

- Permanent URL-policy failures cannot enter the artifact retry loop, while
  transient transport failures retain the prior retry behavior.
- Profile suggestions are read-only and system-owned; exposing suggestions did
  not expose signed catalog installation or update.
- Arbitrary model Profile IDs remain editable and reloadable, and the sentinel
  `custom` is not a persisted model override.
- No blocking code concern remains.

## Incremental Profile input follow-up

This section records the final Minor follow-up from the merge-ready review.

- Implementation commit:
  `3a22d8ed1390ae7f884c3772c9d5aa08326b0f21`
- Implementation subject:
  `fix(ai-images): preserve profile input drafts`

### Follow-up requirement coverage

1. Model Profile ID inputs now retain a local raw draft while typing. Input
   events do not write a normalized value back into the controlled field, so
   the exact intermediate prefix `custom` no longer clears
   `custom-manga-v2`.
2. Existing model edits normalize and persist the draft on blur. New-model
   submission passes the current raw draft directly to the add/save boundary,
   where it is normalized independently of React blur/set-state ordering.
3. The exact sentinel `custom` still commits as an unset override. Complete
   real IDs such as `custom-manga-v2` remain intact across save/reload and
   later edits.
4. Built-in and system-verified catalog suggestions continue through the
   existing read-only, system-UI-only catalog suggestion path.

### Follow-up TDD evidence

The incremental controlled-input regression was added first and observed red:
the focused UI suite passed `7/8`; the new test failed because no raw draft
update boundary existed. It simulates every character of
`custom-manga-v2`, including the exact intermediate `custom`.

After the raw-draft implementation, the UI suite passed `8/8`. The broader
Profile registry, system-only IPC, preload, and UI focused matrix passed
`18/18`.

### Follow-up required verification

- `pnpm run typecheck`: passed.
- `pnpm run lint`: passed with `0` errors and the same 3 pre-existing
  `no-explicit-any` warnings.
- `pnpm run test:unit`: passed, `797/797`.
- Literal `pnpm run bundle`: passed for renderer, main, preload, and workers;
  it emitted only the existing package-module-type/plugin-timing warnings.
- `pnpm run check:api-docs`: passed strict and full coverage.
- `git diff --check`: passed before the implementation commit.
- Production static search found no video image-platform surface and no
  heuristic/billable protocol probing.

### Follow-up self-review and conclusion

- Editing no longer triggers auto-save for partial Profile input text; only a
  committed blur changes the persisted model draft.
- New-model save receives the raw input explicitly, so clicking the add button
  cannot race a blur-state update.
- Complete custom Profile IDs, sentinel normalization, and system-only catalog
  suggestions remain covered.
- No blocking code concern remains.
