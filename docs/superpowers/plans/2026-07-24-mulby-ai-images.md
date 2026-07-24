# Mulby AI Images Refactor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Mulby's image protocol-guessing pipeline with a profile-driven, persistent, restart-safe `mulby.ai.images` task platform while preserving the existing image API and `tech-manga` behavior.

**Architecture:** The implementation adds a dedicated `src/main/ai/images/` bounded context. Requests are normalized and validated against a resolved provider profile, then executed once by a pinned adapter through a SQLite-backed task state machine. Existing `generate`, `generateStream`, `edit`, attachment, and abort APIs become compatibility façades over the same task service; new `providers`, `validateInput`, and `tasks` APIs expose capability discovery and recovery.

**Tech Stack:** TypeScript 5.8, Electron 41, Node test runner, `tsx`, `better-sqlite3` in production, `node:sqlite` for store tests, React 19, existing AI SDK 6/provider packages, Node `crypto`, Electron `safeStorage`.

## Global Constraints

- Preserve the existing `ai.images.generate`, `generateStream`, `edit`, and `ai.abort` signatures and result shape.
- Preserve `tech-manga` no-reference generation, multi-reference edit, progress, Base64 result, and error behavior.
- Never automatically resubmit a request that may have reached a provider.
- Never switch adapters or protocols after a task's submit sentinel has been persisted.
- Never use billable image generation/edit requests to discover protocol compatibility.
- Pin provider ID, profile ID/version, and adapter ID/version on task creation.
- Persist asynchronous tasks and attachment metadata so they survive plugin window closure and Mulby restart.
- Plugins may not override URLs, HTTP methods, authentication headers, polling URLs, local paths, or task ownership through request data.
- Remote result downloads must validate every redirect and reject unsafe destinations unless a user-configured localhost provider explicitly permits its own origin.
- Keep legacy `imageSizeFormat`, `imageEditTransport`, and `imageUploadsURL` fields during migration and dual-write them when saving new image settings.
- Do not add video operations, video parameters, video adapters, video types, or video database tables.
- Do not add production dependencies; use the packages already present in `package.json`.
- Use TDD for every behavior change: write and run a failing focused test before production code.

## Verified Baseline

- Branch: `feat/image-size-format`
- Starting commit: `802ae6d`
- `pnpm run typecheck`: exits 0.
- `pnpm run test:unit` outside the restricted network sandbox: 733 tests passed, 0 failed,
  0 cancelled, 0 skipped.
- The same unit command inside the restricted sandbox cannot bind the renderer-dev-server test listener and
  cancels eight unrelated tests with `listen EPERM`; use the approved sandbox-external unit-test command for
  full-suite evidence.

---

## File Map

### Shared contracts

- Modify `src/shared/types/ai.ts`: public image request, capability, task, artifact, event, error, profile configuration, and API method types.
- Modify `src/main/ai/config.ts`: normalize and dual-write new/legacy image settings.

### Image domain

- Create `src/main/ai/images/request-normalizer.ts`: legacy/new request normalization and syntactic validation.
- Create `src/main/ai/images/provider-profile.ts`: internal profile and declarative mapping types.
- Create `src/main/ai/images/profile-registry.ts`: built-in profile resolution, precedence, migration, and pinned snapshots.
- Create `src/main/ai/images/capability-validator.ts`: operation/input/output/provider-option validation.
- Create `src/main/ai/images/adapter.ts`: adapter plans/results and registry contract.
- Create `src/main/ai/images/adapters/openai-images.ts`: OpenAI/Azure/OpenAI-compatible JSON, multipart, SSE, and explicit async profile support.
- Create `src/main/ai/images/adapters/gemini-images.ts`: explicit SDK-backed Gemini generation/edit plan.
- Create `src/main/ai/images/task-store.ts`: SQLite task, event, and artifact persistence with CAS transitions.
- Create `src/main/ai/images/secret-codec.ts`: Electron `safeStorage` encryption adapter with an injectable test codec.
- Create `src/main/ai/images/event-hub.ts`: owner-scoped subscriptions, revisions, and progress coalescing.
- Create `src/main/ai/images/errors.ts`: stable error classification and billable/retry metadata.
- Create `src/main/ai/images/redaction.ts`: diagnostic redaction.
- Create `src/main/ai/images/url-guard.ts`: SSRF and redirect destination validation.
- Create `src/main/ai/images/artifact-store.ts`: streamed downloads, inline Base64 persistence, hashes, dimensions, and atomic writes.
- Create `src/main/ai/images/task-service.ts`: create/submit/get/list/cancel/retry/wait and state invariants.
- Create `src/main/ai/images/task-worker.ts`: restart recovery, polling, downloading, and scheduled wake-ups.
- Create `src/main/ai/images/catalog-service.ts`: bundled/signed remote declarative profile catalog with last-known-good rollback.
- Create `src/main/ai/images/bootstrap.ts`: production composition and startup recovery.

### Existing integration

- Modify `src/main/db/index.ts`: create image task, event, artifact, attachment, and remote-input tables in a versioned migration.
- Modify `src/main/ai/attachments.ts`: replace in-memory-only metadata with injected persistent storage and scoped remote references.
- Modify `src/main/ai/service.ts`: expose task service and route legacy image methods through compatibility helpers.
- Create `src/main/ai/images/legacy-facade.ts`: exact legacy request/chunk/result/error conversion.
- Modify `src/main/ai/index.ts`: bootstrap the image platform and resume tasks once the app is ready.
- Modify `src/main/ipc/ai.ts`: owner resolution, image task handlers, event subscription, and existing handler routing.
- Modify `src/preload/apis/ai.ts`: new public methods and renderer event lifecycle.
- Modify `src/renderer/components/ai-settings/shared.tsx`: protocol profile options and compatibility mapping.
- Modify `src/renderer/components/ai-settings/ProviderConfigPanel.tsx`: provider image protocol and capability UI.
- Modify `src/renderer/components/ai-settings/ProviderModelsPanel.tsx`: model-level image profile/capability overrides.
- Modify `src/renderer/components/ai-settings/AiSettingsModals.tsx`: new model image configuration.
- Modify `docs/apis/ai.md`: document task API, persistence, cancellation, retry risk, and compatibility.

### Tests

- Create focused tests under `src/main/ai/__tests__/image-*.test.ts`.
- Extend `src/main/ipc/__tests__/ai-ipc-system-only.test.ts` for system-only configuration and plugin-owned task access.
- Create `src/preload/apis/__tests__/ai-images-api.test.ts` for listener cleanup and request routing.
- Run `mulby-plugins` build and add a `manga-core` service regression test only if its existing test harness supports deterministic Mulby API stubbing.

---

### Task 1: Public Contracts and Request Normalization

**Files:**
- Modify: `src/shared/types/ai.ts`
- Create: `src/main/ai/images/request-normalizer.ts`
- Test: `src/main/ai/__tests__/image-request-normalizer.test.ts`

**Interfaces:**
- Produces: `AiImageRequest`, `AiImageTask`, `AiImageTaskState`, `AiImageTaskError`, `AiImageCapabilities`, `AiImageArtifact`, `AiImageTaskEvent`, `AiImageProviderDescription`, `AiImageValidationResult`, `normalizeImageRequest()`, `normalizeLegacyGenerateInput()`, `normalizeLegacyEditInput()`.
- Consumes: existing `AiImageSizeFormat`, `AiImageEditTransport`, `AiTokenBreakdown`, `AiApi`.

- [ ] **Step 1: Write failing normalization tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  normalizeImageRequest,
  normalizeLegacyEditInput,
  normalizeLegacyGenerateInput
} from '../images/request-normalizer'

describe('image request normalization', () => {
  it('maps legacy size and count to an exact-size generate request', () => {
    assert.deepEqual(
      normalizeLegacyGenerateInput({
        prompt: 'page',
        model: 'openai:gpt-image-1',
        size: '1024x1536',
        count: 2
      }),
      {
        operation: 'generate',
        model: 'openai:gpt-image-1',
        prompt: 'page',
        output: { exactSize: { width: 1024, height: 1536 }, count: 2 }
      }
    )
  })

  it('maps a masked legacy edit to inpaint with ordered inputs', () => {
    const request = normalizeLegacyEditInput({
      imageAttachmentId: 'main',
      referenceAttachmentIds: ['ref'],
      maskAttachmentId: 'mask',
      prompt: 'replace',
      model: 'openai:gpt-image-1',
      aspectRatio: '2:3'
    })
    assert.equal(request.operation, 'inpaint')
    assert.deepEqual(request.inputs, [
      { attachmentId: 'main', role: 'source' },
      { attachmentId: 'ref', role: 'reference' },
      { attachmentId: 'mask', role: 'mask' }
    ])
  })

  it('rejects conflicting output selectors before provider resolution', () => {
    assert.throws(
      () => normalizeImageRequest({
        operation: 'generate',
        model: 'm',
        prompt: 'p',
        output: {
          exactSize: { width: 1024, height: 1024 },
          aspectRatio: '1:1'
        }
      }),
      /only one of exactSize, aspectRatio, or resolution/
    )
  })
})
```

- [ ] **Step 2: Run the test and verify the missing module failure**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-request-normalizer.test.ts
```

Expected: FAIL with `Cannot find module '../images/request-normalizer'`.

- [ ] **Step 3: Add the public types and minimal normalizer**

Add the exact contracts approved in the design to `src/shared/types/ai.ts`, extend
`AiProviderConfig` and `AiModel` with optional `images` configuration, and extend
`AiApi.images` with `providers`, `validateInput`, and `tasks`.

Implement these exports in `request-normalizer.ts`:

```ts
import type { AiImageRequest } from '../../../shared/types/ai'

export function parseExactSize(value?: string): { width: number; height: number } | undefined {
  const match = /^([1-9]\d*)x([1-9]\d*)$/i.exec(String(value || '').trim())
  return match ? { width: Number(match[1]), height: Number(match[2]) } : undefined
}

export function normalizeImageRequest(input: AiImageRequest): AiImageRequest {
  const selectors = [
    input.output?.exactSize,
    input.output?.aspectRatio,
    input.output?.resolution
  ].filter((value) => value !== undefined)
  if (selectors.length > 1) {
    throw new Error('Image output accepts only one of exactSize, aspectRatio, or resolution')
  }
  if (!input.model.trim()) throw new Error('Image model is required')
  if (!input.prompt.trim()) throw new Error('Image prompt is required')
  return {
    ...input,
    model: input.model.trim(),
    prompt: input.prompt.trim(),
    inputs: input.inputs?.map((item) => ({
      attachmentId: item.attachmentId.trim(),
      role: item.role
    })),
    output: input.output ? { ...input.output, count: input.output.count ?? 1 } : { count: 1 }
  }
}
```

Implement legacy mapping with `size` taking precedence only when `aspectRatio` is absent, reject an invalid
legacy `size`, map mask edits to `inpaint`, and preserve `requestId` outside the normalized payload for the
legacy façade.

- [ ] **Step 4: Run focused test and typecheck**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-request-normalizer.test.ts
pnpm run typecheck
```

Expected: all focused tests pass; typecheck passes.

- [ ] **Step 5: Commit**

```bash
git add src/shared/types/ai.ts src/main/ai/images/request-normalizer.ts src/main/ai/__tests__/image-request-normalizer.test.ts
git commit -m "feat(ai): add image task contracts and request normalization"
```

### Task 2: Provider Profiles, Legacy Migration, and Capability Validation

**Files:**
- Create: `src/main/ai/images/provider-profile.ts`
- Create: `src/main/ai/images/profile-registry.ts`
- Create: `src/main/ai/images/capability-validator.ts`
- Test: `src/main/ai/__tests__/image-profiles.test.ts`

**Interfaces:**
- Consumes: `AiImageRequest`, `AiImageCapabilities`, `AiProviderConfig`, `AiModel`.
- Produces: `AiImageProviderProfile`, `ResolvedImageProfile`, `getBuiltinImageProfile()`,
  `resolveImageProfile()`, `describeImageProvider()`, `validateImageRequest()`,
  `migrateLegacyImageConfig()`.

- [ ] **Step 1: Write failing profile and validation tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { resolveImageProfile } from '../images/profile-registry'
import { validateImageRequest } from '../images/capability-validator'

describe('image profile resolution', () => {
  it('migrates legacy upload transport without probing', () => {
    const resolved = resolveImageProfile({
      provider: {
        id: 'gateway',
        type: 'openai-compatible',
        enabled: true,
        baseURL: 'https://gateway.example/v1',
        imageSizeFormat: 'ratio',
        imageEditTransport: 'uploads',
        imageUploadsURL: 'https://uploads.example/images'
      },
      model: { id: 'gateway:image', label: 'Image', description: '' }
    })
    assert.equal(resolved.profile.id, 'legacy-openai-compatible')
    assert.equal(resolved.profile.request.editTransport, 'uploads')
    assert.equal(resolved.profile.endpoints.upload, 'https://uploads.example/images')
    assert.equal(resolved.capabilitySources.output, 'legacy')
  })

  it('applies model capability overrides before provider defaults', () => {
    const resolved = resolveImageProfile({
      provider: {
        id: 'openai',
        type: 'openai',
        enabled: true,
        images: { profileId: 'openai-images' }
      },
      model: {
        id: 'openai:gpt-image-1',
        label: 'Image',
        description: '',
        images: { capabilityOverrides: { output: { maxCount: 1 } } }
      }
    })
    assert.equal(resolved.capabilities.output.maxCount, 1)
  })

  it('rejects mask input when the profile does not support inpaint', () => {
    const result = validateImageRequest(
      {
        operation: 'inpaint',
        model: 'm',
        prompt: 'p',
        inputs: [
          { attachmentId: 'source', role: 'source' },
          { attachmentId: 'mask', role: 'mask' }
        ]
      },
      {
        operations: ['generate'],
        input: {
          maxSourceImages: 0,
          maxReferenceImages: 0,
          supportsMask: false,
          acceptedMimeTypes: ['image/png']
        },
        output: { sizeMode: 'omit', maxCount: 1 },
        lifecycle: { mode: 'sync', nativePreview: false, cancellable: false }
      }
    )
    assert.equal(result.valid, false)
    assert.equal(result.errors[0]?.code, 'unsupported_operation')
  })
})
```

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-profiles.test.ts
```

Expected: FAIL because profile modules do not exist.

- [ ] **Step 3: Implement built-in profiles and precedence**

Define immutable built-ins for:

```ts
export const BUILTIN_IMAGE_PROFILES = {
  'openai-images': {
    id: 'openai-images',
    version: '1',
    adapter: 'openai-images',
    operations: ['generate', 'edit', 'inpaint', 'variation'],
    lifecycle: 'sync'
  },
  'azure-openai-images': {
    id: 'azure-openai-images',
    version: '1',
    adapter: 'openai-images',
    operations: ['generate', 'edit', 'inpaint'],
    lifecycle: 'sync'
  },
  'gemini-images': {
    id: 'gemini-images',
    version: '1',
    adapter: 'gemini-images',
    operations: ['generate', 'edit'],
    lifecycle: 'sync'
  },
  'openai-compatible-images': {
    id: 'openai-compatible-images',
    version: '1',
    adapter: 'openai-images',
    operations: ['generate', 'edit'],
    lifecycle: 'sync'
  },
  'async-job-images': {
    id: 'async-job-images',
    version: '1',
    adapter: 'openai-images',
    operations: ['generate', 'edit'],
    lifecycle: 'async'
  },
  'legacy-openai-compatible': {
    id: 'legacy-openai-compatible',
    version: '1',
    adapter: 'openai-images',
    operations: ['generate', 'edit'],
    lifecycle: 'sync'
  }
} as const
```

Build complete `AiImageProviderProfile` records around these IDs, with explicit endpoints, request mapping,
response paths, status mappings, error rules, and allowed provider options. Use a deep merge that replaces
arrays and merges named objects. Resolve model override → provider config → built-in type default → legacy
migration. Return `requiresConfirmation=true` only for ambiguous custom legacy gateways.

Implement validation that returns stable issues for operation, source/reference/mask count, MIME/size metadata,
output selector, count, format, quality, background, and unknown provider options.

- [ ] **Step 4: Run focused tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-profiles.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/provider-profile.ts src/main/ai/images/profile-registry.ts src/main/ai/images/capability-validator.ts src/main/ai/__tests__/image-profiles.test.ts
git commit -m "feat(ai): add deterministic image provider profiles"
```

### Task 3: Adapter Contracts and Explicit Protocol Adapters

**Files:**
- Create: `src/main/ai/images/adapter.ts`
- Create: `src/main/ai/images/adapters/openai-images.ts`
- Create: `src/main/ai/images/adapters/gemini-images.ts`
- Test: `src/main/ai/__tests__/image-adapters.test.ts`

**Interfaces:**
- Consumes: `ResolvedImageProfile`, normalized requests, prepared attachment bytes, resolved provider runtime.
- Produces: `AiImageAdapter`, `AdapterSubmitPlan`, `AdapterSubmitResult`, `AdapterPollResult`, `ImageAdapterRegistry`.

- [ ] **Step 1: Write failing adapter contract tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createOpenAiImagesAdapter } from '../images/adapters/openai-images'
import { getBuiltinImageProfile } from '../images/profile-registry'

describe('OpenAI images adapter', () => {
  it('builds one JSON generation plan with no transport fallback', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = getBuiltinImageProfile('openai-images')
    const plan = adapter.buildSubmit({
      request: {
        operation: 'generate',
        model: 'gpt-image-1',
        prompt: 'page',
        output: { exactSize: { width: 1024, height: 1536 }, count: 1 }
      },
      profile,
      provider: {
        id: 'openai',
        type: 'openai',
        enabled: true,
        baseURL: 'https://api.openai.com/v1'
      },
      inputs: []
    })
    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://api.openai.com/v1/images/generations')
    assert.equal(plan.method, 'POST')
    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'gpt-image-1',
      prompt: 'page',
      n: 1,
      size: '1024x1536'
    })
  })

  it('uses only an explicitly returned status URL for async submission', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = getBuiltinImageProfile('async-job-images')
    const parsed = adapter.parseSubmit(
      {
        status: 200,
        headers: new Headers(),
        body: { id: 'task-1', status: 'queued', status_url: 'https://gateway.example/tasks/task-1' }
      },
      profile
    )
    assert.equal(parsed.kind, 'async')
    assert.equal(parsed.handle?.statusUrl, 'https://gateway.example/tasks/task-1')
  })

  it('does not invent an async poll URL when profile and response omit one', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = {
      ...getBuiltinImageProfile('async-job-images'),
      endpoints: {},
      response: {
        lifecycle: 'async' as const,
        taskIdPath: 'id',
        statusPath: 'status'
      }
    }
    assert.throws(
      () => adapter.parseSubmit(
        { status: 200, headers: new Headers(), body: { id: 'task-1', status: 'queued' } },
        profile
      ),
      /status URL or poll endpoint template/
    )
  })
})
```

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-adapters.test.ts
```

Expected: FAIL because adapter modules do not exist.

- [ ] **Step 3: Implement adapter plans and parsers**

Use a closed plan union:

```ts
export type AdapterSubmitPlan =
  | {
      kind: 'http'
      url: string
      method: 'POST'
      headers: Record<string, string>
      body: string | FormData
      responseMode: 'json' | 'sse'
    }
  | {
      kind: 'sdk'
      modelId: string
      prompt: string | { text: string; images: unknown[]; mask?: unknown }
      size?: string
      aspectRatio?: string
      count: number
    }

export type AdapterSubmitResult =
  | { kind: 'completed'; outputs: Array<{ base64?: string; url?: string; mimeType?: string }> }
  | { kind: 'async'; handle: { providerTaskId: string; statusUrl: string; resultUrl?: string; cancelUrl?: string } }
```

The OpenAI adapter must:

- build JSON generation, multipart edit/inpaint, and explicit upload-reference JSON plans;
- parse Base64, URL, output/result/data response shapes without submitting another request;
- parse SSE previews and final outputs when the selected Profile says `stream`;
- build poll/cancel plans only from returned URLs or explicit Profile templates;
- map status values through the Profile.

The Gemini adapter must produce a single `sdk` plan and parse the existing AI SDK result without invoking
direct/SDK decode fallback a second time.

- [ ] **Step 4: Run adapter and legacy fixture tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-adapters.test.ts src/main/ai/__tests__/imageSizeFormat.test.ts src/main/ai/__tests__/imageEditUploads.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/adapter.ts src/main/ai/images/adapters/openai-images.ts src/main/ai/images/adapters/gemini-images.ts src/main/ai/__tests__/image-adapters.test.ts
git commit -m "feat(ai): add explicit image protocol adapters"
```

### Task 4: SQLite Task, Event, and Artifact Store

**Files:**
- Modify: `src/main/db/index.ts`
- Create: `src/main/ai/images/task-store.ts`
- Create: `src/main/ai/images/secret-codec.ts`
- Test: `src/main/ai/__tests__/image-task-store.test.ts`

**Interfaces:**
- Produces: `ImageTaskStore`, `ImageTaskRecord`, `ImageTaskTransitionPatch`, `ImageSqliteLike`,
  `ImageSecretCodec`, `ElectronImageSecretCodec`.
- Consumes: shared task/error/artifact types.

- [ ] **Step 1: Write failing in-memory SQLite tests**

```ts
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { ImageTaskStore } from '../images/task-store'
import { ElectronImageSecretCodec } from '../images/secret-codec'

describe('ImageTaskStore', () => {
  it('sets the submit sentinel once and rejects a second submit claim', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 100 })
    store.insert({
      taskId: 't1',
      ownerPluginId: 'plugin-a',
      operation: 'generate',
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })
    assert.equal(store.markSubmitStarted('t1'), true)
    assert.equal(store.markSubmitStarted('t1'), false)
    assert.equal(store.get('t1')?.submitStartedAt, 100)
  })

  it('uses CAS state transitions and monotonic revisions', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 200 })
    store.insert({
      taskId: 't2',
      ownerPluginId: 'plugin-a',
      operation: 'generate',
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    })
    assert.equal(store.transition('t2', ['queued'], { state: 'preparing' }), true)
    assert.equal(store.transition('t2', ['queued'], { state: 'failed' }), false)
    assert.equal(store.get('t2')?.revision, 1)
  })

  it('never cleans unknown tasks as terminal history', () => {
    const db = new DatabaseSync(':memory:')
    const store = new ImageTaskStore(db, { now: () => 10_000 })
    // Insert an unknown task through the public insert/transition API.
    const base = {
      taskId: 't3',
      ownerPluginId: 'plugin-a',
      operation: 'generate' as const,
      model: 'm',
      providerId: 'p',
      profileId: 'openai-images',
      profileVersion: '1',
      adapterId: 'openai-images',
      adapterVersion: '1',
      profileSnapshotEncrypted: Buffer.from('profile'),
      requestEncrypted: Buffer.from('request'),
      requestSummaryJson: '{}'
    }
    store.insert(base)
    store.transition('t3', ['queued'], { state: 'unknown' })
    store.cleanupTerminal(1)
    assert.equal(store.get('t3')?.state, 'unknown')
  })

  it('fails closed when Electron secure storage is unavailable', () => {
    const codec = new ElectronImageSecretCodec({
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => ''
    })
    assert.throws(() => codec.encrypt('private prompt'), /secure storage unavailable/)
  })
})
```

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts
```

Expected: FAIL because `ImageTaskStore` does not exist.

- [ ] **Step 3: Implement schema and CAS store**

Increment `LATEST_SCHEMA_VERSION` and create:

```sql
CREATE TABLE IF NOT EXISTS ai_image_tasks (
  task_id TEXT PRIMARY KEY,
  owner_plugin_id TEXT NOT NULL,
  client_tag TEXT,
  operation TEXT NOT NULL,
  model TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_version TEXT NOT NULL,
  profile_snapshot_encrypted BLOB NOT NULL,
  adapter_id TEXT NOT NULL,
  adapter_version TEXT NOT NULL,
  request_encrypted BLOB NOT NULL,
  request_summary_json TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  progress REAL,
  submit_started_at INTEGER,
  provider_task_id_encrypted BLOB,
  status_url_encrypted BLOB,
  result_url_encrypted BLOB,
  cancel_url_encrypted BLOB,
  next_poll_at INTEGER,
  poll_attempt INTEGER NOT NULL DEFAULT 0,
  billed TEXT NOT NULL DEFAULT 'no',
  retry_of TEXT,
  cancellation_json TEXT,
  error_json TEXT,
  usage_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ai_image_tasks_owner_created
ON ai_image_tasks(owner_plugin_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_image_tasks_state_poll
ON ai_image_tasks(state, next_poll_at);

CREATE TABLE IF NOT EXISTS ai_image_task_events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(task_id, revision),
  FOREIGN KEY(task_id) REFERENCES ai_image_tasks(task_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_image_artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(task_id) REFERENCES ai_image_tasks(task_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_attachments (
  attachment_id TEXT PRIMARY KEY,
  owner_plugin_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  filename TEXT,
  purpose TEXT,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS ai_image_remote_inputs (
  attachment_id TEXT NOT NULL,
  attachment_sha256 TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_version TEXT NOT NULL,
  upload_endpoint TEXT NOT NULL,
  credential_generation TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  file_id TEXT NOT NULL,
  uri_encrypted BLOB,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (
    attachment_id,
    provider_id,
    profile_id,
    profile_version,
    upload_endpoint,
    credential_generation,
    purpose
  ),
  FOREIGN KEY(attachment_id) REFERENCES ai_attachments(attachment_id) ON DELETE CASCADE
);
```

Implement `ImageTaskStore` against the `exec/prepare/run/get/all` subset shared by `better-sqlite3` and
`node:sqlite`. Every transition must build a parameterized CAS update:

```ts
const placeholders = fromStates.map(() => '?').join(', ')
const result = db.prepare(
  `UPDATE ai_image_tasks
   SET state = ?, revision = revision + 1, updated_at = ?
   WHERE task_id = ? AND state IN (${placeholders})`
).run(nextState, now(), taskId, ...fromStates)
return Number(result.changes) === 1
```

Insert the matching event in the same SQLite transaction. `markSubmitStarted()` must only match
`submit_started_at IS NULL AND state IN ('queued','preparing','submitting')`.

Implement:

```ts
export interface ImageSecretCodec {
  isAvailable(): boolean
  encrypt(value: string): Buffer
  decrypt(value: Buffer): string
}
```

`ElectronImageSecretCodec` delegates to injected `safeStorage`. It must throw a stable
`secure storage unavailable` error instead of persisting plaintext.

- [ ] **Step 4: Run store tests and typecheck**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/db/index.ts src/main/ai/images/task-store.ts src/main/ai/images/secret-codec.ts src/main/ai/__tests__/image-task-store.test.ts
git commit -m "feat(ai): persist image tasks and state events"
```

### Task 5: Persistent Attachments and Scoped Remote Input Cache

**Files:**
- Modify: `src/main/ai/attachments.ts`
- Test: `src/main/ai/__tests__/image-attachments-persistence.test.ts`
- Test: `src/main/plugin/__tests__/ai-attachment-path-guard.test.ts`

**Interfaces:**
- Produces: injectable `AttachmentStore`, `AttachmentStoreLike`, `getRemote()`/`setRemote()` with
  provider/profile/endpoint/credential/content/purpose scope and expiry.
- Consumes: `ImageSqliteLike`, existing `AiAttachmentRef`.

- [ ] **Step 1: Write failing persistence and cache-scope tests**

```ts
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { AttachmentStore } from '../attachments'

describe('persistent AI attachments', () => {
  it('can read an attachment after reconstructing the store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-att-'))
    const db = new DatabaseSync(':memory:')
    const first = new AttachmentStore({ db, rootDir: root, randomId: () => 'att-1' })
    await first.upload(
      { buffer: new Uint8Array([1, 2, 3]).buffer, mimeType: 'image/png' },
      { ownerPluginId: 'plugin-a' }
    )
    const restored = new AttachmentStore({ db, rootDir: root })
    assert.deepEqual(
      await restored.read('att-1', { ownerPluginId: 'plugin-a' }),
      Buffer.from([1, 2, 3])
    )
    await assert.rejects(
      () => restored.read('att-1', { ownerPluginId: 'plugin-b' }),
      /Attachment not found/
    )
    assert.deepEqual(await readFile(join(root, 'att-1')), Buffer.from([1, 2, 3]))
  })

  it('does not reuse a remote reference across credential generations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-att-'))
    const db = new DatabaseSync(':memory:')
    const store = new AttachmentStore({ db, rootDir: root, randomId: () => 'att-2' })
    await store.upload(
      { buffer: new Uint8Array([9]).buffer, mimeType: 'image/png' },
      { ownerPluginId: 'plugin-a' }
    )
    store.setRemote('att-2', {
      providerId: 'p',
      profileId: 'uploads',
      profileVersion: '1',
      uploadEndpoint: 'https://upload.example',
      credentialGeneration: 'key-a',
      purpose: 'image-edit',
      fileId: 'file-a',
      expiresAt: Date.now() + 60_000
    })
    assert.equal(store.getRemote('att-2', {
      providerId: 'p',
      profileId: 'uploads',
      profileVersion: '1',
      uploadEndpoint: 'https://upload.example',
      credentialGeneration: 'key-b',
      purpose: 'image-edit'
    }), null)
  })
})
```

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-attachments-persistence.test.ts
```

Expected: FAIL because the current constructor is not injectable and metadata is in memory.

- [ ] **Step 3: Implement persistent attachment records**

Replace the in-memory `records` map as the source of truth with SQLite queries. Calculate SHA-256 on upload,
store app-data-relative paths, verify containment on every read/delete, and use atomic file creation.
Every upload/get/read/delete operation takes an internal owner context. `ownerPluginId='__app__'` may manage all
attachments; a plugin owner only matches its own rows. The public attachment API signature remains unchanged
because IPC injects this context.

Implement the remote cache key from:

```ts
interface RemoteAttachmentScope {
  providerId: string
  profileId: string
  profileVersion: string
  uploadEndpoint: string
  credentialGeneration: string
  purpose?: string
}
```

Require an unexpired row and matching attachment SHA-256. Keep the production singleton, composed with the
shared DB and `{userData}/ai/attachments`.

- [ ] **Step 4: Run attachment and path-guard tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-attachments-persistence.test.ts src/main/plugin/__tests__/ai-attachment-path-guard.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/attachments.ts src/main/ai/__tests__/image-attachments-persistence.test.ts src/main/plugin/__tests__/ai-attachment-path-guard.test.ts
git commit -m "feat(ai): persist attachments and scope remote references"
```

### Task 6: Safe Artifact Storage, URL Guard, and Redaction

**Files:**
- Create: `src/main/ai/images/url-guard.ts`
- Create: `src/main/ai/images/artifact-store.ts`
- Create: `src/main/ai/images/redaction.ts`
- Test: `src/main/ai/__tests__/image-artifact-store.test.ts`
- Test: `src/main/ai/__tests__/image-url-guard.test.ts`
- Test: `src/main/ai/__tests__/image-redaction.test.ts`

**Interfaces:**
- Produces: `assertImageUrlAllowed()`, `downloadImageArtifact()`, `persistInlineImageArtifact()`,
  `redactImageDiagnostic()`.
- Consumes: attachment store, artifact table, task ID/owner, abort signal.

- [ ] **Step 1: Write failing safety tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertImageUrlAllowed } from '../images/url-guard'
import { redactImageDiagnostic } from '../images/redaction'

describe('image URL guard', () => {
  it('rejects loopback and private destinations by default', async () => {
    await assert.rejects(() => assertImageUrlAllowed('http://127.0.0.1/image.png'), /private network/)
    await assert.rejects(() => assertImageUrlAllowed('http://10.0.0.1/image.png'), /private network/)
  })
})

describe('image diagnostic redaction', () => {
  it('removes signed query values, authorization and base64', () => {
    const output = redactImageDiagnostic({
      url: 'https://cdn.example/image.png?token=secret',
      headers: { Authorization: 'Bearer secret' },
      image: 'data:image/png;base64,aW1n',
      prompt: 'private prompt'
    })
    assert.equal(JSON.stringify(output).includes('secret'), false)
    assert.equal(JSON.stringify(output).includes('aW1n'), false)
    assert.equal(JSON.stringify(output).includes('private prompt'), false)
  })
})
```

Add an artifact test that serves a two-hop redirect, asserts the URL guard runs for both URLs, checks the
written SHA-256, and verifies no partial file remains after abort.

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-redaction.test.ts src/main/ai/__tests__/image-artifact-store.test.ts
```

Expected: FAIL because modules do not exist.

- [ ] **Step 3: Implement image-only artifact pipeline**

Adapt only the generic download/atomic-write principles from `feat/ai-media`:

```ts
export interface ImageArtifactWriteResult {
  artifactId: string
  attachmentId: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  size: number
  sha256: string
  width?: number
  height?: number
}
```

Follow at most five redirects manually and guard every hop. Allow only PNG/JPEG/WebP, stream to a randomized
temporary file while hashing, use `sharp.metadata()` for dimensions, then atomically rename and insert
artifact/attachment rows. Inline Base64 follows the same hash, MIME, metadata, and atomic write path.

Localhost exemption must require both `allowInsecureLocalhost=true` and the URL origin matching the configured
Provider origin.

- [ ] **Step 4: Run focused tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-redaction.test.ts src/main/ai/__tests__/image-artifact-store.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/url-guard.ts src/main/ai/images/artifact-store.ts src/main/ai/images/redaction.ts src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-redaction.test.ts src/main/ai/__tests__/image-artifact-store.test.ts
git commit -m "feat(ai): secure image artifact downloads"
```

### Task 7: Submission State Machine and Ambiguous-Submit Safety

**Files:**
- Create: `src/main/ai/images/errors.ts`
- Create: `src/main/ai/images/task-service.ts`
- Test: `src/main/ai/__tests__/image-task-submit.test.ts`

**Interfaces:**
- Consumes: profile resolver, validator, adapter registry, task store, attachment store, artifact store,
  Provider credential resolver, encryption codec.
- Produces: `ImageTaskService.submit()`, `get()`, `list()`, `waitForTerminal()`, and
  `classifyImageError()`.

- [ ] **Step 1: Write failing money-safety tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createImageTaskHarness } from './helpers/image-task-harness'

describe('image task submission safety', () => {
  it('persists submit_started_at before the provider call', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      assert.ok(harness.store.get(harness.taskId)?.submitStartedAt)
      return { kind: 'completed', outputs: [{ base64: 'aW1n', mimeType: 'image/png' }] }
    }
    const task = await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
    await harness.service.waitForTerminal(task.taskId)
    assert.equal(harness.submitCalls, 1)
  })

  it('marks a dispatched timeout unknown and never calls submit again', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      const error = Object.assign(new Error('response timeout'), { code: 'ETIMEDOUT', dispatched: true })
      throw error
    }
    const task = await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
    const terminal = await harness.service.waitForSettled(task.taskId)
    assert.equal(terminal.state, 'unknown')
    await harness.service.restore()
    assert.equal(harness.submitCalls, 1)
  })

  it('does not classify a generic 400 as protocol fallback', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      throw Object.assign(new Error('bad request'), { statusCode: 400 })
    }
    const task = await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
    const result = await harness.service.waitForSettled(task.taskId)
    assert.equal(result.state, 'failed')
    assert.equal(result.error?.code, 'provider_rejected')
    assert.equal(harness.submitCalls, 1)
  })

  it('never stores prompt, profile snapshot, task handle, or signed URL in plaintext', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    harness.request.prompt = 'private-prompt'
    harness.asyncHandle = {
      providerTaskId: 'provider-secret-id',
      statusUrl: 'https://gateway.example/tasks/1?token=signed-secret'
    }
    await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
    const raw = harness.dumpDatabaseText()
    assert.equal(raw.includes('private-prompt'), false)
    assert.equal(raw.includes('provider-secret-id'), false)
    assert.equal(raw.includes('signed-secret'), false)
  })

  it('blocks an ambiguous non-idempotent input upload before generation submit', async () => {
    const harness = createImageTaskHarness({ uploadTransport: true })
    harness.onUpload = () => {
      throw Object.assign(new Error('upload response timeout'), { dispatched: true })
    }
    const task = await harness.service.submit(harness.editRequest, { ownerPluginId: 'plugin-a' })
    const result = await harness.service.waitForSettled(task.taskId)
    assert.equal(result.state, 'blocked')
    assert.equal(result.error?.code, 'input_upload_failed')
    assert.equal(harness.submitCalls, 0)
  })
})
```

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-submit.test.ts
```

Expected: FAIL because the service and harness do not exist.

- [ ] **Step 3: Implement single-submit execution**

Add a deterministic injected harness under `src/main/ai/__tests__/helpers/image-task-harness.ts`. Implement
the service sequence:

```text
resolve + normalize + validate
→ insert queued
→ transition preparing
→ prepare/upload inputs
→ transition submitting
→ markSubmitStarted
→ execute exactly one adapter plan
→ persist completed output or async handle
```

Classify only DNS, connection-refused, unreachable, and TLS-handshake failures as proven `billed='no'`
before dispatch. All timeout/reset/abort errors after dispatch become
`code='submit_ambiguous'`, `state='unknown'`, `billed='unknown'`.

If persisting an accepted async handle fails, keep the handle in an in-memory non-resubmittable map and retry
persistence; never return the task to the submit queue.

Encrypt request JSON, pinned Profile snapshot, provider task ID, status/result/cancel URLs, and remote input URI
with `ImageSecretCodec` before writing them. The task's public summary and event rows must contain only
redacted fields.

For input uploads, reuse only an unexpired scoped cache row. A proven pre-dispatch failure may retry; an
ambiguous failure after a non-idempotent upload dispatch moves the task to `blocked` with
`input_upload_failed` and never sends the generation request.

- [ ] **Step 4: Run submit tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-submit.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/errors.ts src/main/ai/images/task-service.ts src/main/ai/__tests__/helpers/image-task-harness.ts src/main/ai/__tests__/image-task-submit.test.ts
git commit -m "feat(ai): enforce single-submit image task safety"
```

### Task 8: Polling, Downloads, Restart Recovery, Retry, and Cancellation

**Files:**
- Create: `src/main/ai/images/task-worker.ts`
- Extend: `src/main/ai/images/task-service.ts`
- Test: `src/main/ai/__tests__/image-task-lifecycle.test.ts`
- Test: `src/main/ai/__tests__/image-task-restore.test.ts`

**Interfaces:**
- Produces: `ImageTaskWorker.start()`, `stop()`, `wake()`, `restore()`;
  `ImageTaskService.cancel()`, `retry()`.
- Consumes: pinned adapter/profile snapshot, provider handle, task/artifact stores.

- [ ] **Step 1: Write failing lifecycle and recovery tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createImageTaskHarness } from './helpers/image-task-harness'

describe('image task lifecycle', () => {
  it('retries poll GET without resubmitting generation', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    harness.pollResults.push(
      Object.assign(new Error('gateway unavailable'), { statusCode: 503 }),
      { state: 'completed', outputs: [{ base64: 'aW1n', mimeType: 'image/png' }] }
    )
    const task = await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
    await harness.worker.runUntilIdle()
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.pollCalls, 2)
    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
  })

  it('restores a submitted task by polling its pinned handle', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true, autoRun: false })
    const task = await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
    const restarted = harness.restart()
    restarted.pollResults.push({
      state: 'completed',
      outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
    })
    await restarted.service.restore()
    await restarted.worker.runUntilIdle()
    assert.equal(restarted.submitCalls, 0)
    assert.equal(restarted.store.get(task.taskId)?.state, 'completed')
  })

  it('restores a sentinel-without-handle task as unknown', async () => {
    const harness = createImageTaskHarness({ autoRun: false })
    const task = await harness.service.create(harness.request, { ownerPluginId: 'plugin-a' })
    harness.store.transition(task.taskId, ['queued'], { state: 'submitting' })
    harness.store.markSubmitStarted(task.taskId)
    await harness.service.restore()
    assert.equal(harness.store.get(task.taskId)?.state, 'unknown')
    assert.equal(harness.submitCalls, 0)
  })
})
```

Add cancellation tests for remote cancel confirmation, cancel/complete race, and local-only cancellation with
`remoteMayContinue=true`. Add retry tests for safe poll/download resume and explicit
`confirmBillableRisk=true` creation of a new task from ambiguous submit.

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-task-restore.test.ts
```

Expected: FAIL because worker/lifecycle methods are absent.

- [ ] **Step 3: Implement worker and recovery matrix**

The worker must use persisted `next_poll_at`, a per-task single-flight lock, `Retry-After`, bounded exponential
backoff, and the pinned Profile snapshot. It may reschedule poll/download operations, never submit operations.

Implement restore branches:

```ts
switch (record.state) {
  case 'queued':
  case 'preparing':
    return record.submitStartedAt ? toUnknown(record) : requeue(record)
  case 'submitting':
    return record.providerTaskId ? resumePoll(record) : toUnknown(record)
  case 'submitted':
  case 'running':
  case 'cancelling':
    return resumePoll(record)
  case 'downloading':
    return resumeDownload(record)
  default:
    return keep(record)
}
```

Persist completed artifacts before the terminal transition. If the artifact row/file already exists with the
expected hash after a crash, finish without downloading again.

- [ ] **Step 4: Run lifecycle tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-task-restore.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/task-worker.ts src/main/ai/images/task-service.ts src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-task-restore.test.ts src/main/ai/__tests__/helpers/image-task-harness.ts
git commit -m "feat(ai): recover and manage async image task lifecycle"
```

### Task 9: Owner-Scoped Events and Subscriptions

**Files:**
- Create: `src/main/ai/images/event-hub.ts`
- Extend: `src/main/ai/images/task-service.ts`
- Test: `src/main/ai/__tests__/image-event-hub.test.ts`

**Interfaces:**
- Produces: `ImageEventHub.subscribe()`, `unsubscribe()`, `emit()`, `subscriberCount()`.
- Consumes: persisted task events and monotonic task revisions.

- [ ] **Step 1: Write failing event tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ImageEventHub } from '../images/event-hub'

describe('ImageEventHub', () => {
  it('isolates plugin events and lets the app observe all tasks', () => {
    const hub = new ImageEventHub({ now: () => 1000, progressThrottleMs: 500 })
    const a: unknown[] = []
    const b: unknown[] = []
    const app: unknown[] = []
    hub.subscribe({ id: 'a', owner: 'plugin-a', send: (event) => a.push(event) })
    hub.subscribe({ id: 'b', owner: 'plugin-b', send: (event) => b.push(event) })
    hub.subscribe({ id: 'app', owner: '__app__', send: (event) => app.push(event) })
    hub.emit('plugin-a', {
      eventId: 'e1',
      taskId: 't1',
      revision: 1,
      type: 'state_changed',
      state: 'running',
      timestamp: 1000
    })
    assert.equal(a.length, 1)
    assert.equal(b.length, 0)
    assert.equal(app.length, 1)
  })

  it('coalesces progress but never drops terminal events', () => {
    const hub = new ImageEventHub({ now: () => 1000, progressThrottleMs: 500 })
    const seen: string[] = []
    hub.subscribe({ id: 'a', owner: 'plugin-a', send: (event) => seen.push(event.type) })
    hub.emit('plugin-a', { eventId: 'p1', taskId: 't', revision: 1, type: 'progress', state: 'running', timestamp: 1000 })
    hub.emit('plugin-a', { eventId: 'p2', taskId: 't', revision: 2, type: 'progress', state: 'running', timestamp: 1000 })
    hub.emit('plugin-a', { eventId: 'x', taskId: 't', revision: 3, type: 'terminal', state: 'completed', timestamp: 1000 })
    assert.deepEqual(seen, ['progress', 'terminal'])
  })
})
```

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-event-hub.test.ts
```

Expected: FAIL because event hub does not exist.

- [ ] **Step 3: Implement subscriptions**

Use a stable subscription ID instead of only `webContents.id`, because one Renderer may have multiple filtered
subscriptions. A subscriber stores owner bucket, optional task/clientTag filters, and send callback. On
subscribe, the service returns owner-filtered snapshots from SQLite; live delivery remains at-least-once.

Clear failed/destroyed subscribers, and use task revision as the dedupe cursor.

- [ ] **Step 4: Run event tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-event-hub.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/event-hub.ts src/main/ai/images/task-service.ts src/main/ai/__tests__/image-event-hub.test.ts
git commit -m "feat(ai): add owner-scoped image task events"
```

### Task 10: Production Bootstrap, IPC, and Preload Task API

**Files:**
- Create: `src/main/ai/images/bootstrap.ts`
- Modify: `src/main/ai/index.ts`
- Modify: `src/main/ipc/ai.ts`
- Modify: `src/preload/apis/ai.ts`
- Test: `src/main/ipc/__tests__/ai-image-tasks.test.ts`
- Test: `src/preload/apis/__tests__/ai-images-api.test.ts`
- Extend: `src/main/ipc/__tests__/ai-ipc-system-only.test.ts`

**Interfaces:**
- Produces: production `imageTaskService`, `imageTaskWorker`, and all new `ai:images:*` channels.
- Consumes: caller identity resolver, Provider settings/runtime, shared DB, persistent attachment store.

- [ ] **Step 1: Write failing ownership and preload tests**

The IPC test must assert:

```ts
assert.equal(resolveImageOwner({ source: 'plugin', pluginId: 'a' }), 'a')
assert.equal(resolveImageOwner({ source: 'app' }), '__app__')
assert.throws(() => resolveImageOwner({ source: 'untrusted' }), /Access denied/)
```

The handler test must prove plugin A receives `null` for plugin B's task, while the app can read both. The
preload test must mock `ipcRenderer`, call:

```ts
const unsubscribe = api.images.tasks.onEvent(listener)
await api.images.tasks.subscribe({ clientTag: 'chapter-1' })
unsubscribe()
```

and assert exactly one `on`, one `removeListener`, and the correct invoke channels.
Also test the existing attachment handlers: plugin buffer upload records the caller plugin as owner, plugin
file-path upload remains denied, plugin A cannot get/delete plugin B's attachment, and the app can manage all
attachments.

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
```

Expected: FAIL because APIs/channels are missing.

- [ ] **Step 3: Compose production services and handlers**

Bootstrap with:

```ts
export const imagePlatform = createImagePlatform({
  db,
  attachmentStore,
  getSettings: getAiSettings,
  resolveProviderRuntime: resolveExecutionProviderContextHelper,
  secretCodec: new ElectronImageSecretCodec(safeStorage),
  artifactRoot: () => join(app.getPath('userData'), 'ai', 'images')
})
```

Start restore/worker only after Electron app readiness. Add handlers for describe, validate, submit, get, list,
cancel, retry, subscribe, and unsubscribe. Every task operation resolves the caller bucket and delegates owner
checks to the service.

Use `event.sender.once('destroyed', ...)` to remove that sender's subscriptions. Configuration/catalog update
channels remain system-only; capability description is plugin-readable and sanitized.
Inject the same owner bucket into attachment upload/get/delete and image task input reads.

- [ ] **Step 4: Run IPC/preload tests**

Run:

```bash
node --import tsx --test src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts src/main/ipc/__tests__/ai-ipc-system-only.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/bootstrap.ts src/main/ai/index.ts src/main/ipc/ai.ts src/preload/apis/ai.ts src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts src/main/ipc/__tests__/ai-ipc-system-only.test.ts
git commit -m "feat(ai): expose persistent image task API"
```

### Task 11: Legacy API Compatibility Façade

**Files:**
- Create: `src/main/ai/images/legacy-facade.ts`
- Modify: `src/main/ai/service.ts`
- Modify: `src/main/ipc/ai.ts`
- Modify: `src/preload/apis/ai.ts`
- Test: `src/main/ai/__tests__/image-legacy-facade.test.ts`
- Extend: `src/main/ai/__tests__/imageAbortAndSize.test.ts`

**Interfaces:**
- Produces: `generateLegacy()`, `generateStreamLegacy()`, `editLegacy()`, `abortLegacy()`.
- Consumes: image task service/events/artifacts and existing token estimator.

- [ ] **Step 1: Write failing compatibility tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLegacyImageFacadeHarness } from './helpers/image-legacy-harness'

describe('legacy image facade', () => {
  it('returns Base64 images and legacy tokens from completed artifacts', async () => {
    const harness = createLegacyImageFacadeHarness()
    harness.completeWith(Buffer.from('img'), 'image/png')
    const result = await harness.facade.generate({
      prompt: 'page',
      model: 'openai:gpt-image-1',
      size: '1024x1536',
      count: 1
    })
    assert.deepEqual(result.images, [Buffer.from('img').toString('base64')])
    assert.deepEqual(result.tokens, { inputTokens: 0, outputTokens: 0 })
  })

  it('maps native preview events and uses taskId as __requestId', async () => {
    const harness = createLegacyImageFacadeHarness()
    const chunks: unknown[] = []
    const promise = harness.facade.generateStream(
      { prompt: 'page', model: 'm' },
      (chunk) => chunks.push(chunk),
      'request-1'
    )
    harness.preview('request-1', 'data:image/png;base64,cHJldmlldw==')
    harness.completeWith(Buffer.from('final'), 'image/png', 'request-1')
    await promise
    assert.deepEqual(chunks[0], { __requestId: 'request-1' })
    assert.equal((chunks[1] as { type: string }).type, 'preview')
  })

  it('maps edit requestId to task cancellation', async () => {
    const harness = createLegacyImageFacadeHarness()
    const pending = harness.facade.edit({
      imageAttachmentId: 'source',
      prompt: 'edit',
      model: 'm',
      requestId: 'edit-1'
    })
    await harness.facade.abort('edit-1')
    await assert.rejects(pending, /cancel/i)
  })
})
```

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-legacy-facade.test.ts
```

Expected: FAIL because façade does not exist.

- [ ] **Step 3: Route existing APIs through task service**

Use one façade instance in `AiService`. `generateImages`, `generateImagesStream`, and `editImage` must stop
calling `executeImageWithRetry`, `generateImageWithProgress`, and `generateImageWithDecodeFallback`.

Convert each artifact file to Base64 only after completion. Attach stable fields to thrown errors:

```ts
Object.assign(new Error(task.error?.message || 'Image task failed'), {
  code: task.error?.code,
  taskId: task.taskId,
  retryable: task.error?.retryable,
  billed: task.error?.billed
})
```

`AiService.abort()` must first cancel an image task matching the request ID, then retain existing text/MCP abort
behavior.

- [ ] **Step 4: Run old and new compatibility tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-legacy-facade.test.ts src/main/ai/__tests__/imageAbortAndSize.test.ts src/main/ai/__tests__/imageEditUploads.test.ts src/main/ai/__tests__/imageAsyncTaskCompat.test.ts
pnpm run typecheck
```

Expected: PASS after rewriting obsolete strategy assertions to assert the new single-adapter behavior.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/legacy-facade.ts src/main/ai/service.ts src/main/ipc/ai.ts src/preload/apis/ai.ts src/main/ai/__tests__/helpers/image-legacy-harness.ts src/main/ai/__tests__/image-legacy-facade.test.ts src/main/ai/__tests__/imageAbortAndSize.test.ts src/main/ai/__tests__/imageEditUploads.test.ts src/main/ai/__tests__/imageAsyncTaskCompat.test.ts
git commit -m "refactor(ai): route legacy image APIs through tasks"
```

### Task 12: Image Settings Migration and Capability UI

**Files:**
- Modify: `src/main/ai/config.ts`
- Modify: `src/renderer/components/ai-settings/shared.tsx`
- Modify: `src/renderer/components/ai-settings/ProviderConfigPanel.tsx`
- Modify: `src/renderer/components/ai-settings/ProviderModelsPanel.tsx`
- Modify: `src/renderer/components/ai-settings/AiSettingsModals.tsx`
- Test: `src/main/ai/__tests__/image-settings-migration.test.ts`
- Test: `src/renderer/__tests__/ai-image-settings.test.ts`

**Interfaces:**
- Produces: normalized `provider.images`/`model.images`, legacy dual-write helper, profile selection UI.
- Consumes: profile IDs/capabilities and existing settings controllers.

- [ ] **Step 1: Write failing migration and UI contract tests**

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { normalizeImageProviderSettings, withLegacyImageFields } from '../config'

describe('image settings migration', () => {
  it('maps legacy task gateway fields to the legacy profile', () => {
    const provider = normalizeImageProviderSettings({
      id: 'gateway',
      enabled: true,
      type: 'openai-compatible',
      imageSizeFormat: 'ratio',
      imageEditTransport: 'uploads',
      imageUploadsURL: 'https://upload.example'
    })
    assert.equal(provider.images?.profileId, 'legacy-openai-compatible')
    assert.equal(provider.images?.endpointOverrides?.upload, 'https://upload.example')
  })

  it('dual-writes new profile settings to legacy fields', () => {
    const provider = withLegacyImageFields({
      id: 'openai',
      enabled: true,
      images: { profileId: 'openai-images' }
    })
    assert.equal(provider.imageSizeFormat, 'pixels')
    assert.equal(provider.imageEditTransport, 'multipart')
  })
})
```

The renderer source test must assert the protocol selector labels, a capability summary, a
`requiresConfirmation` warning, and an explicit “可能计费” label on the real test button.

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-settings-migration.test.ts src/renderer/__tests__/ai-image-settings.test.ts
```

Expected: FAIL because migration exports and UI labels are absent.

- [ ] **Step 3: Implement lazy migration and protocol UI**

Export pure normalization helpers from `config.ts` for tests. On load, derive `images` only when absent; on
save, preserve new fields and dual-write compatible legacy fields.

Replace the old four engine presets with:

```ts
export const IMAGE_PROFILE_OPTIONS = [
  'openai-images',
  'azure-openai-images',
  'gemini-images',
  'openai-compatible-images',
  'async-job-images',
  'multipart-images',
  'custom'
] as const
```

Show resolved operations, size mode, formats, max count, lifecycle, preview, cancel capability, field source,
and confirmation warnings. Custom endpoint/profile editing remains available only in the system settings UI.

- [ ] **Step 4: Run settings tests and build**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-settings-migration.test.ts src/renderer/__tests__/ai-image-settings.test.ts
pnpm run typecheck
pnpm run build:bundle
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/config.ts src/renderer/components/ai-settings/shared.tsx src/renderer/components/ai-settings/ProviderConfigPanel.tsx src/renderer/components/ai-settings/ProviderModelsPanel.tsx src/renderer/components/ai-settings/AiSettingsModals.tsx src/main/ai/__tests__/image-settings-migration.test.ts src/renderer/__tests__/ai-image-settings.test.ts
git commit -m "feat(ai): add image protocol settings and migration"
```

### Task 13: Signed Declarative Catalog and Diagnostics

**Files:**
- Create: `src/main/ai/images/catalog-service.ts`
- Extend: `src/main/ai/images/profile-registry.ts`
- Extend: `src/main/ai/images/redaction.ts`
- Test: `src/main/ai/__tests__/image-catalog-service.test.ts`
- Test: `src/main/ai/__tests__/image-diagnostics.test.ts`

**Interfaces:**
- Produces: `ImageProfileCatalogService.load()`, `installSignedUpdate()`, `getLastKnownGood()`,
  `buildImageTaskDiagnostic()`.
- Consumes: built-in profiles, Ed25519 public key, Mulby version, app-data cache directory.

- [ ] **Step 1: Write failing signature and rollback tests**

```ts
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, it } from 'node:test'
import { ImageProfileCatalogService } from '../images/catalog-service'

describe('signed image profile catalog', () => {
  it('accepts a valid declarative update and rejects executable fields', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const payload = JSON.stringify({
      version: '2',
      minMulbyVersion: '0.9.10',
      profiles: [{ id: 'gateway-v2', version: '2', adapter: 'openai-images', endpoints: { generate: '/images/generations' } }]
    })
    const service = new ImageProfileCatalogService({
      publicKey,
      appVersion: '0.9.10',
      readCached: async () => undefined,
      writeCached: async () => undefined
    })
    const installed = await service.installSignedUpdate({
      payload,
      signature: sign(null, Buffer.from(payload), privateKey).toString('base64')
    })
    assert.equal(installed.version, '2')
    const badPayload = JSON.stringify({
      version: '3',
      minMulbyVersion: '0.9.10',
      profiles: [{ id: 'bad', version: '1', adapter: 'openai-images', code: 'process.exit()' }]
    })
    await assert.rejects(
      () => service.installSignedUpdate({
        payload: badPayload,
        signature: sign(null, Buffer.from(badPayload), privateKey).toString('base64')
      }),
      /unknown profile field: code/
    )
  })
})
```

Add an invalid-signature test that keeps the previously installed version active, plus version-range tests.
Diagnostics tests must assert Profile/adapter/revision/state timing is present while secrets, prompt, signed
query values, and Base64 are absent.

- [ ] **Step 2: Run and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-catalog-service.test.ts src/main/ai/__tests__/image-diagnostics.test.ts
```

Expected: FAIL because catalog service does not exist.

- [ ] **Step 3: Implement signed catalog**

Validate a strict JSON schema with allowed keys only, verify Ed25519 before parsing into active profiles,
enforce Mulby version range, write through a temporary file and atomic rename, and retain the last-known-good
catalog on any failure. Remote data may select an existing adapter but cannot define JavaScript or arbitrary
headers.

Precedence remains model override → provider override → verified catalog/built-in → legacy migration. Running
tasks continue using their pinned snapshot.

- [ ] **Step 4: Run catalog tests**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-catalog-service.test.ts src/main/ai/__tests__/image-diagnostics.test.ts
pnpm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai/images/catalog-service.ts src/main/ai/images/profile-registry.ts src/main/ai/images/redaction.ts src/main/ai/__tests__/image-catalog-service.test.ts src/main/ai/__tests__/image-diagnostics.test.ts
git commit -m "feat(ai): add signed image capability catalog"
```

### Task 14: Remove Strategy Probing, Update Documentation, and Complete Cross-Repo Verification

**Files:**
- Delete after all call sites are gone: `src/main/ai/service/image-strategy-store.ts`
- Delete after all call sites are gone: `src/main/ai/service/image-strategy-persistence.ts`
- Delete or reduce to non-image helpers after all call sites are gone: `src/main/ai/service/image-helpers.ts`
- Delete or reduce to adapter-independent compatibility helpers: `src/main/ai/service/image-pipeline.ts`
- Delete or reduce to legacy request mapping only: `src/main/ai/service/image-orchestration.ts`
- Modify/delete obsolete tests: `src/main/ai/__tests__/imageStrategyPersistence.test.ts`
- Modify/delete obsolete strategy assertions: `src/main/ai/__tests__/imageAsyncTaskCompat.test.ts`
- Modify: `docs/apis/ai.md`
- Modify: `../mulby-plugins/packages/manga-core/README.md`

**Interfaces:**
- Produces: no runtime strategy probing, final API documentation, verified old/new integration.
- Consumes: all previous tasks.

- [ ] **Step 1: Write a failing source invariant test**

Create `src/main/ai/__tests__/image-architecture-invariants.test.ts`:

```ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

describe('image architecture invariants', () => {
  it('routes legacy calls through the image task facade without strategy probing', () => {
    const service = readFileSync(join(process.cwd(), 'src/main/ai/service.ts'), 'utf8')
    assert.match(service, /legacyImageFacade/)
    assert.doesNotMatch(service, /getImageStrategyOrder|markImageStrategyUnsupported|executeImageWithRetry/)
  })

  it('contains no video model or task surface in the image module', () => {
    const types = readFileSync(join(process.cwd(), 'src/shared/types/ai.ts'), 'utf8')
    assert.doesNotMatch(types, /AiImageVideo|images\\.video|videoGeneration/)
  })
})
```

- [ ] **Step 2: Run and verify RED before cleanup**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-architecture-invariants.test.ts
```

Expected: FAIL while old strategy imports/call sites remain.

- [ ] **Step 3: Remove dead strategy code and document the final API**

Use `rg` to prove there are no production imports before deleting each file. Update `docs/apis/ai.md` with:

- old method compatibility;
- new request/capability/task/event/error types;
- persistence and restart semantics;
- cancellation scope;
- retry and `confirmBillableRisk`;
- attachment/artifact usage;
- provider profile selection;
- no billable auto-probing;
- one complete `tech-manga`-style legacy example and one recoverable task example.

Update the stale `manga-core` README statement that says image edit does not accept output sizing. Document
the existing `size`/`aspectRatio` compatibility behavior. Do not migrate `manga-core` to task APIs in this
refactor.

- [ ] **Step 4: Run complete verification**

Run in `mulby`:

```bash
node --import tsx --test src/main/ai/__tests__/image-architecture-invariants.test.ts
pnpm run typecheck
pnpm run lint
pnpm run check:api-docs
pnpm run test:unit
pnpm run build:bundle
```

Expected: all commands exit 0; unit summary has zero failures and zero cancellations.

Run in `mulby-plugins`:

```bash
pnpm run build
```

Expected: `manga-core` and `tech-manga` compile against the preserved Mulby API.

Run final source audits:

```bash
rg -n "getImageStrategyOrder|markImageStrategyUnsupported|imageStrategyCapabilities" src/main
rg -n "AiImageVideo|images\\.video|videoGeneration" src/main/ai/images src/shared/types/ai.ts
```

Expected: both searches return no matches.

- [ ] **Step 5: Commit**

```bash
git add src/main/ai src/shared/types/ai.ts src/main/ipc/ai.ts src/preload/apis/ai.ts src/renderer/components/ai-settings docs/apis/ai.md src/main/ai/__tests__
git commit -m "refactor(ai): complete persistent image generation platform"
```

Commit the compatibility documentation in the separate `mulby-plugins` repository:

```bash
git -C ../mulby-plugins add packages/manga-core/README.md
git -C ../mulby-plugins commit -m "docs(manga-core): document image edit sizing support"
```

---

## Execution Order and Review Gates

1. Tasks 1–3 establish contracts and deterministic protocol selection.
2. Tasks 4–6 establish durable/safe storage.
3. Tasks 7–9 establish the funds-safe task lifecycle and events.
4. Tasks 10–11 expose the new API and preserve the old one.
5. Tasks 12–13 complete settings and catalog management.
6. Task 14 removes obsolete behavior and proves the full design.

At each commit:

```bash
git status --short
git diff --check HEAD^
```

Expected: only task-scoped files changed; no whitespace errors.

## Final Requirement Audit

Before declaring completion, map every item below to test output or inspected source:

- Old image API signatures/results/chunks/abort preserved.
- `tech-manga` build succeeds.
- Task API supports describe, validate, submit, get, list, cancel, retry, subscribe, unsubscribe, and events.
- Plugin owner isolation enforced in service and IPC.
- Attachments and tasks survive store reconstruction.
- Plugin attachment ownership is enforced without changing the public attachment method signatures.
- Task requests, Profile snapshots, provider handles, and signed URLs are encrypted at rest; unavailable
  secure storage blocks sensitive persistence instead of writing plaintext.
- Submit sentinel is persisted before network dispatch.
- Ambiguous submit never automatically resubmits.
- Poll/download retries never call submit.
- Restart recovery follows every state branch.
- Cancellation distinguishes provider and local scope.
- Artifacts are atomic, hashed, metadata-checked, and attachment-backed.
- Every redirect is URL-guarded.
- Remote input cache includes provider/profile/endpoint/credential/content/purpose/expiry.
- Profile resolution precedence and legacy migration are tested.
- Signed catalog verifies, version-gates, and rolls back.
- Running tasks pin Profile/adapter versions.
- No runtime billable protocol probing remains.
- No new video surface exists.
- Unit, typecheck, lint, API-doc, bundle, and plugin build verification all pass.
