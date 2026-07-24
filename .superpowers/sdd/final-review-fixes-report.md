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
