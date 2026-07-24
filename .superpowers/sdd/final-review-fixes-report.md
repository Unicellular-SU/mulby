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
