# Image Reference Limit and Provider Errors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent Mulby from submitting more reference images than the resolved model supports, and preserve structured asynchronous provider failure messages from the host task through the technical-manga UI.

**Architecture:** Keep provider differences in the signed/declarative image protocol catalog. The host gains generic Binding response overrides and generic failed-poll extraction, while the ToAPIs Binding declares a six-input limit. The manga plugin consumes `ai.images.providers.describe({ model })`, applies a deterministic provider-agnostic reference selection policy before uploading, and continues using the existing single-submission image task facade.

**Tech Stack:** TypeScript, Node test runner, Electron IPC/preload API, SQLite-backed host image tasks, React hooks, pnpm.

## Global Constraints

- Host worktree: `/Users/zhuanz/workspace/other/mulby-all/mulby/.worktrees/ai-images-platform`, branch `feat/ai-images-platform`, approved-spec baseline `b139e68`.
- Plugin repository: `/Users/zhuanz/workspace/other/mulby-all/mulby-plugins`, branch `refactor/manga-core`, baseline `3477b3f`.
- Do not add TypeScript branches for `toapi`, `toapis.com`, or `gpt-image-2`.
- Do not call a real image provider in automated verification.
- Do not add plugin-side retries for failed or possibly billed image tasks.
- A ToAPIs `gpt-image-2` edit has one Mulby source image plus at most five Mulby reference images, yielding at most six `image_urls`.
- Provider error messages are trimmed and bounded to 2,048 characters; provider codes are bounded to 256 characters. Embedded JSON remains opaque text.
- Existing ToAPIs Gemini request mapping and all nonmatching models retain their current capabilities and response behavior.

---

### Task 1: Generic Binding Response Overrides and Failed-Poll Error Extraction

**Files:**
- Modify: `src/main/ai/images/provider-profile.ts`
- Modify: `src/main/ai/images/catalog-service.ts`
- Modify: `src/main/ai/images/profile-registry.ts`
- Modify: `src/main/ai/images/protocol-resolver.ts`
- Modify: `src/main/ai/images/declarative-response.ts`
- Test: `src/main/ai/__tests__/image-declarative-response.test.ts`
- Test: `src/main/ai/__tests__/image-catalog-service.test.ts`
- Test: `src/main/ai/__tests__/image-protocol-resolver.test.ts`

**Interfaces:**
- Consumes: existing `AiImageResponseExtraction.errorCodePath`, `AiImageResponseExtraction.errorMessagePath`, safe catalog dot paths, and `AiImageTaskError.providerCode`.
- Produces: `AiImageProtocolBinding.responseOverrides?: Partial<Pick<AiImageResponseExtraction, 'errorCodePath' | 'errorMessagePath'>>`; resolved profiles merge these fields before adapter parsing.

- [ ] **Step 1: Add failing declarative response tests**

Add two focused tests to `image-declarative-response.test.ts`. The first demonstrates the ToAPIs-shaped response without naming the provider in production code; the second proves the fallback remains stable.

```ts
it('extracts declared provider code and message from a failed async poll', () => {
  const result = extractDeclarativePoll({
    status: 200,
    body: {
      status: 'failed',
      error: {
        code: 'generation_failed',
        message: '参考图最多支持 6 张'
      }
    },
    profile: asyncProfile({
      statusPath: 'status',
      errorCodePath: 'error.code',
      errorMessagePath: 'error.message'
    }),
    handle: { providerTaskId: 'task-1', statusUrl: 'https://example.test/task-1' }
  })
  assert.deepEqual(result, {
    kind: 'failed',
    error: {
      code: 'provider_rejected',
      phase: 'poll',
      message: '参考图最多支持 6 张',
      retryable: false,
      billed: 'unknown',
      providerCode: 'generation_failed'
    }
  })
})

it('falls back when declared failed-poll error fields are absent', () => {
  const result = extractDeclarativePoll({
    status: 200,
    body: { status: 'failed' },
    profile: asyncProfile({
      statusPath: 'status',
      errorCodePath: 'error.code',
      errorMessagePath: 'error.message'
    }),
    handle: { providerTaskId: 'task-2', statusUrl: 'https://example.test/task-2' }
  })
  assert.equal(result.kind, 'failed')
  if (result.kind !== 'failed') assert.fail('expected failed result')
  assert.equal(result.error.message, 'Image provider task failed')
  assert.equal(result.error.providerCode, undefined)
})
```

Add a third case with a 3,000-character message and 300-character provider code; assert the stored values have lengths 2,048 and 256 respectively.

- [ ] **Step 2: Run the failed-poll tests and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-declarative-response.test.ts
```

Expected: the declared error test fails because the returned message is still `Image provider task failed` and `providerCode` is absent. Confirm existing response tests remain green.

- [ ] **Step 3: Add failing catalog and resolver tests for `responseOverrides`**

In `image-catalog-service.test.ts`, install a signed binding with:

```ts
responseOverrides: {
  errorCodePath: 'error.code',
  errorMessagePath: 'error.message'
}
```

Assert installation succeeds, then add a negative case using `errorMessagePath: '__proto__.message'` and assert it is rejected as an unsafe dot path. In `image-protocol-resolver.test.ts`, construct two equally specific bindings whose only outcome difference is `responseOverrides.errorMessagePath`; assert resolution reports `binding_conflict`.

- [ ] **Step 4: Run catalog/resolver tests and verify RED**

Run:

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-catalog-service.test.ts \
  src/main/ai/__tests__/image-protocol-resolver.test.ts
```

Expected: signed catalog validation rejects `responseOverrides` as an unknown Binding field, and the resolver conflict assertion fails because the outcome key ignores it.

- [ ] **Step 5: Implement the minimal generic response override contract**

In `provider-profile.ts`, add a focused alias and field:

```ts
export type AiImageBindingResponseOverrides = Partial<
  Pick<AiImageResponseExtraction, 'errorCodePath' | 'errorMessagePath'>
>

export interface AiImageProtocolBinding {
  // existing fields
  responseOverrides?: AiImageBindingResponseOverrides
}
```

In `catalog-service.ts`, add `responseOverrides` to `BINDING_FIELDS` and validate only `errorCodePath`/`errorMessagePath` with the existing `safeDotPath` helper:

```ts
const BINDING_RESPONSE_OVERRIDE_FIELDS = new Set([
  'errorCodePath',
  'errorMessagePath'
])

function validateBindingResponseOverrides(value: unknown): void {
  const response = object(value, 'binding response overrides')
  allowedKeys(
    response,
    BINDING_RESPONSE_OVERRIDE_FIELDS,
    'binding response overrides'
  )
  for (const key of BINDING_RESPONSE_OVERRIDE_FIELDS) {
    if (response[key] !== undefined) {
      safeDotPath(
        requiredString(response[key], `binding response override ${key}`),
        `binding response override ${key}`
      )
    }
  }
}
```

Call it from `validateBinding`. In `profile-registry.ts`, merge into the cloned Profile after Binding selection and before returning the resolved Profile:

```ts
if (binding?.responseOverrides) {
  profile.response = {
    ...profile.response,
    ...binding.responseOverrides
  }
}
```

Add `responseOverrides` to the canonicalized resolver outcome in `protocol-resolver.ts` so equal-score bindings with different extraction results conflict deterministically.

- [ ] **Step 6: Implement bounded failed-poll extraction**

In `declarative-response.ts`, add a private helper that reads only declared string paths, trims them, and slices message/code to the Global Constraint limits. Update the `state === 'failed'` branch:

```ts
const providerMessage = declaredText(
  body,
  profile.response.errorMessagePath,
  2_048
)
const providerCode = declaredText(
  body,
  profile.response.errorCodePath,
  256
)
return {
  kind: 'failed',
  error: {
    code: 'provider_rejected',
    phase: 'poll',
    message: providerMessage || 'Image provider task failed',
    retryable: false,
    billed: 'unknown',
    ...(providerCode ? { providerCode } : {})
  }
}
```

Do not parse nested JSON inside `providerMessage` and do not change HTTP error classification.

- [ ] **Step 7: Run focused tests and verify GREEN**

Run:

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-declarative-response.test.ts \
  src/main/ai/__tests__/image-catalog-service.test.ts \
  src/main/ai/__tests__/image-protocol-resolver.test.ts
```

Expected: all focused tests pass.

- [ ] **Step 8: Commit Task 1**

```bash
git add \
  src/main/ai/images/provider-profile.ts \
  src/main/ai/images/catalog-service.ts \
  src/main/ai/images/profile-registry.ts \
  src/main/ai/images/protocol-resolver.ts \
  src/main/ai/images/declarative-response.ts \
  src/main/ai/__tests__/image-declarative-response.test.ts \
  src/main/ai/__tests__/image-catalog-service.test.ts \
  src/main/ai/__tests__/image-protocol-resolver.test.ts
git commit -m "feat(ai): support binding response error paths"
```

---

### Task 2: Declarative ToAPIs Input Limit and Error Paths

**Files:**
- Modify: `src/shared/ai/data/image-protocol-bindings.json`
- Test: `src/main/ai/__tests__/image-protocol-contracts.test.ts`
- Verify: `src/main/ai/__tests__/image-profiles.test.ts`

**Interfaces:**
- Consumes: Task 1 `responseOverrides`, existing Binding `capabilityOverrides`, existing `requestOverrides.referenceImages.maxCount`, `resolveImageProfile`, and `validateImageRequest`.
- Produces: `toapis-gpt-image-2-async-v1` resolves to `maxSourceImages: 1`, `maxReferenceImages: 5`, request mapping `maxCount: 6`, and declared failed-poll paths.

- [ ] **Step 1: Add failing Binding contract assertions**

Extend `binds ToAPIs gpt-image-2...` in `image-protocol-contracts.test.ts`:

```ts
assert.equal(resolved.capabilities.input.maxSourceImages, 1)
assert.equal(resolved.capabilities.input.maxReferenceImages, 5)
assert.equal(
  (resolved.profile.request as AiImageRequestMappingV2)
    .referenceImages?.maxCount,
  6
)
assert.equal(resolved.profile.response.errorCodePath, 'error.code')
assert.equal(resolved.profile.response.errorMessagePath, 'error.message')
```

Add a validation test with one source plus six reference inputs and assert `validateImageRequest` returns an `unsupported_parameter` mentioning `At most 5 reference images`. Add the one-source-plus-five-reference control and assert it is valid. Finally, build an adapter plan with seven prepared URLs and assert the mapper throws `Declarative reference images exceed maxCount: 6` before any HTTP request can exist.

- [ ] **Step 2: Run the Binding contract test and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-protocol-contracts.test.ts
```

Expected: capability assertions report the inherited value `16`, `maxCount` is absent, and error paths are undefined.

- [ ] **Step 3: Update only the exact ToAPIs GPT-Image-2 Binding data**

Amend `toapis-gpt-image-2-async-v1` in `image-protocol-bindings.json` without changing the neighboring Gemini Binding:

```json
"capabilityOverrides": {
  "input": {
    "maxReferenceImages": 5
  }
},
"responseOverrides": {
  "errorCodePath": "error.code",
  "errorMessagePath": "error.message"
},
  "requestOverrides": {
    "fieldMappings": [
      { "source": "model", "target": "model", "transport": "json" },
      { "source": "prompt", "target": "prompt", "transport": "json" },
      {
        "source": "output.aspectRatio",
        "target": "size",
        "transport": "json",
        "transform": "aspect-ratio",
        "omitIfEmpty": true
      },
      {
        "source": "output.count",
        "target": "n",
        "transport": "json",
        "transform": "number"
      },
      {
        "source": "output.resolution",
        "target": "resolution",
        "transport": "json",
        "transform": "string",
        "omitIfEmpty": true
      },
      {
        "source": "preparedInputs.urls",
        "target": "image_urls",
        "transport": "json",
        "transform": "array",
        "omitIfEmpty": true
      },
      {
        "source": "task.id",
        "target": "client_business_id",
        "transport": "json"
      }
    ],
  "referenceImages": {
    "mode": "uploaded-urls",
    "target": "image_urls",
    "maxCount": 6
  }
}
```

- [ ] **Step 4: Run focused host contracts and verify GREEN**

Run:

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-protocol-contracts.test.ts \
  src/main/ai/__tests__/image-profiles.test.ts
```

Expected: all tests pass; the existing Gemini contract still asserts `metadata.resolution: '2K'`.

- [ ] **Step 5: Commit Task 2**

```bash
git add \
  src/shared/ai/data/image-protocol-bindings.json \
  src/main/ai/__tests__/image-protocol-contracts.test.ts
git commit -m "fix(ai): declare ToAPIs image input limit"
```

---

### Task 3: Provider-Agnostic Manga Reference Selection

**Files:**
- Create: `packages/manga-core/src/services/imageReferencePolicy.ts`
- Modify: `packages/manga-core/src/utils/promptBuilder.ts`
- Modify: `packages/manga-core/src/services/mulbyAiService.ts`
- Modify: `packages/manga-core/src/hooks/useImageQueue.ts`
- Modify: `packages/manga-core/src/MangaApp.tsx`
- Test: `packages/manga-core/src/__tests__/image-reference-policy.test.ts`
- Test: `packages/manga-core/src/__tests__/image-submit-once.test.tsx`

**Interfaces:**
- Consumes: host `ai.images.providers.describe({ model })`, `AiImageCapabilities.input.maxSourceImages`, `maxReferenceImages`, existing attachment cache, and existing `images.edit` single-submission flow.
- Produces:
  - `PageReferenceSet { ordered: string[]; characters: string[]; props: string[]; scenes: string[] }`
  - `ImageReferenceInput = string[] | PageReferenceSet`
  - `selectImageReferences(input, maxCount?) => string[]`
  - `resolveImageInputLimit(ai, model) => Promise<number | undefined>` with a model-keyed cache.

- [ ] **Step 1: Write failing pure policy tests**

Create `image-reference-policy.test.ts` with real data URLs represented by short stable strings:

```ts
test('preserves current order when references fit', () => {
  const refs: PageReferenceSet = {
    ordered: ['c1', 'c2', 'p1', 's1'],
    characters: ['c1', 'c2'],
    props: ['p1'],
    scenes: ['s1']
  }
  assert.deepEqual(selectImageReferences(refs, 6), refs.ordered)
})

test('reserves one scene slot while selecting six unique references', () => {
  const refs: PageReferenceSet = {
    ordered: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'p1', 's1'],
    characters: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
    props: ['p1'],
    scenes: ['s1']
  }
  assert.deepEqual(
    selectImageReferences(refs, 6),
    ['c1', 'c2', 'c3', 'c4', 'c5', 's1']
  )
})

test('uses character then scene then prop when capacity is one', () => {
  assert.deepEqual(selectImageReferences({
    ordered: ['p1', 's1', 'c1'],
    characters: ['c1'],
    props: ['p1'],
    scenes: ['s1']
  }, 1), ['c1'])
})
```

Add cases for cross-category duplicates and legacy `string[]` input (dedupe, preserve order, slice only when a limit is known).

- [ ] **Step 2: Run the pure policy test and verify RED**

Run:

```bash
node --import tsx --test packages/manga-core/src/__tests__/image-reference-policy.test.ts
```

Expected: test loading fails because `imageReferencePolicy.ts` and its exports do not exist.

- [ ] **Step 3: Implement the pure reference policy**

Create `imageReferencePolicy.ts`. Keep it independent of React, Mulby globals, and provider names.

```ts
export interface PageReferenceSet {
  ordered: string[]
  characters: string[]
  props: string[]
  scenes: string[]
}

export type ImageReferenceInput = string[] | PageReferenceSet

export function selectImageReferences(
  input: ImageReferenceInput,
  maxCount?: number
): string[] {
  const ordered = unique(Array.isArray(input) ? input : input.ordered)
  if (maxCount === undefined || ordered.length <= maxCount) return ordered
  const limit = Math.max(0, Math.floor(maxCount))
  if (Array.isArray(input)) return ordered.slice(0, limit)
  if (limit === 0) return []

  const characters = unique(input.characters)
  const props = unique(input.props).filter(
    (value) => !characters.includes(value)
  )
  const scenes = unique(input.scenes).filter(
    (value) => !characters.includes(value) && !props.includes(value)
  )
  if (limit === 1) {
    const only = characters[0] || scenes[0] || props[0]
    return only ? [only] : []
  }

  const reserveScene = scenes[0]
  const selected = characters.slice(0, limit - (reserveScene ? 1 : 0))
  if (reserveScene) selected.push(reserveScene)
  for (const candidate of [...props, ...scenes.slice(1)]) {
    if (selected.length >= limit) break
    if (!selected.includes(candidate)) selected.push(candidate)
  }
  return selected
}
```

Implement `unique` locally with trimmed nonempty string equality; do not hash or decode Base64.

- [ ] **Step 4: Verify the pure policy tests are GREEN**

Run the Step 2 command. Expected: all policy tests pass.

- [ ] **Step 5: Add a failing host-capability integration test**

Extend `image-submit-once.test.tsx` with a host stub whose description is:

```ts
providers: {
  describe: async () => ({
    capabilities: {
      operations: ['generate', 'edit'],
      input: {
        maxSourceImages: 1,
        maxReferenceImages: 5,
        supportsMask: false,
        acceptedMimeTypes: ['image/png']
      },
      output: { sizeMode: 'ratio', maxCount: 1 },
      lifecycle: { mode: 'async', nativePreview: false, cancellable: false }
    }
  })
}
```

Trigger one panel with eight structured candidates. Assert exactly six attachments are uploaded; `imageAttachmentId` plus `referenceAttachmentIds` total six; `images.edit` is called once; `providers.describe` is called once. Trigger a second panel with the same model and assert the model-keyed capability cache avoids a second describe call.

- [ ] **Step 6: Run the integration test and verify RED**

Run:

```bash
pnpm test:manga-image-once
```

Expected: the new test observes eight uploads because `generatePanelImage` still uploads every candidate and never calls `providers.describe`.

- [ ] **Step 7: Preserve reference categories in prompt preparation**

In `promptBuilder.ts`, collect `characterRefs`, `propRefs`, and `sceneRefs` separately while preserving the existing `character → prop → scene` `ordered` array. Change `prepareScenePages().resolvedRefs` and `resolvePageRefs().refs` to return `PageReferenceSet`.

Keep text context and Prompt assembly byte-for-byte unchanged. Import `PageReferenceSet` as a type only.

- [ ] **Step 8: Resolve and cache the generic model input limit**

In `mulbyAiService.ts`, add a model-keyed Promise cache. Feature-detect `ai.images.providers.describe` so old hosts retain existing behavior:

```ts
const imageInputLimitCache = new Map<string, Promise<number | undefined>>()

const resolveImageInputLimit = (
  ai: ReturnType<typeof getAi>,
  model: string
): Promise<number | undefined> => {
  const describe = ai.images?.providers?.describe
  if (typeof describe !== 'function') return Promise.resolve(undefined)
  const existing = imageInputLimitCache.get(model)
  if (existing) return existing
  const pending = Promise.resolve(describe({ model }))
    .then((description) => {
      const input = description?.capabilities?.input
      if (!input || input.maxSourceImages < 1) return undefined
      return 1 + Math.max(0, Math.floor(input.maxReferenceImages))
    })
    .catch(() => undefined)
  imageInputLimitCache.set(model, pending)
  return pending
}
```

Clear this cache when the active image model changes and from `clearReferenceAttachmentCache`, keeping test/project lifecycle isolation.

- [ ] **Step 9: Apply the limit before any reference upload**

Change the internal signatures in `mulbyAiService.ts`, `useImageQueue.ts`, and `MangaApp.tsx` from `string[]` to `ImageReferenceInput`. In `generatePanelImage`, resolve the limit and call `selectImageReferences` before calculating `hasRefs`, uploading attachments, or constructing `referenceAttachmentIds`:

```ts
const inputLimit = referenceImages
  ? await resolveImageInputLimit(ai, model)
  : undefined
const selectedReferences = referenceImages
  ? selectImageReferences(referenceImages, inputLimit)
  : []
const hasRefs = selectedReferences.length > 0
```

Iterate only `selectedReferences`. Keep the existing single `images.edit` call, request ID tracking, attachment caching, error propagation, and no-retry behavior unchanged.

- [ ] **Step 10: Run plugin tests and typechecks and verify GREEN**

Run:

```bash
node --import tsx --test \
  packages/manga-core/src/__tests__/image-reference-policy.test.ts \
  packages/manga-core/src/__tests__/image-submit-once.test.tsx
pnpm exec tsc --noEmit -p plugins/tech-manga/tsconfig.json
pnpm exec tsc --noEmit -p plugins/horror-manga/tsconfig.json
```

Expected: all tests and both theme typechecks pass.

- [ ] **Step 11: Commit Task 3 in the plugin repository**

```bash
git add \
  packages/manga-core/src/services/imageReferencePolicy.ts \
  packages/manga-core/src/utils/promptBuilder.ts \
  packages/manga-core/src/services/mulbyAiService.ts \
  packages/manga-core/src/hooks/useImageQueue.ts \
  packages/manga-core/src/MangaApp.tsx \
  packages/manga-core/src/__tests__/image-reference-policy.test.ts \
  packages/manga-core/src/__tests__/image-submit-once.test.tsx
git commit -m "fix(manga): respect image reference limits"
```

---

### Task 4: Cross-Repository Regression Verification and Manual Acceptance Runtime

**Files:**
- Verify only: host and plugin files changed by Tasks 1–3
- Update local execution ledger if the active SDD workflow uses one; do not commit generated logs or exported task data.

**Interfaces:**
- Consumes: committed host Binding/error extraction and committed plugin reference selection.
- Produces: fresh automated evidence and a restarted `pnpm dev` session ready for one user-controlled paid manual test.

- [ ] **Step 1: Run focused host tests**

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-declarative-response.test.ts \
  src/main/ai/__tests__/image-catalog-service.test.ts \
  src/main/ai/__tests__/image-protocol-resolver.test.ts \
  src/main/ai/__tests__/image-protocol-contracts.test.ts \
  src/main/ai/__tests__/image-profiles.test.ts
```

Expected: all focused tests pass.

- [ ] **Step 2: Run full host verification**

```bash
pnpm test:unit
pnpm typecheck
pnpm build:bundle
```

Expected: all commands exit 0. Record actual test totals rather than assuming the previous 1048 count.

- [ ] **Step 3: Run full relevant plugin verification**

```bash
node --import tsx --test \
  packages/manga-core/src/__tests__/image-reference-policy.test.ts \
  packages/manga-core/src/__tests__/image-submit-once.test.tsx
pnpm exec tsc --noEmit -p plugins/tech-manga/tsconfig.json
pnpm exec tsc --noEmit -p plugins/horror-manga/tsconfig.json
```

Expected: all commands exit 0; no test submits a real provider request.

- [ ] **Step 4: Inspect final diffs and repository state**

In each repository run:

```bash
git diff --check
git status --short
git log -5 --oneline
```

Expected: no uncommitted implementation changes, no secret/API key in diffs, and only the planned commits are new.

- [ ] **Step 5: Restart the host from final HEAD**

Stop only the known active `pnpm dev` session, then start:

```bash
pnpm dev
```

from the host worktree. Confirm Vite serves `http://localhost:5173/`, Electron remains alive, and startup logs contain no image platform initialization error. Native watcher fallback warnings are unrelated.

- [ ] **Step 6: Hand off one controlled manual test**

Ask the user to generate one previously failing comic page using `toapi:gpt-image-2`. Verify in “系统设置 → AI 配置中心 → AI 图片任务” that:

1. Binding is `toapis-gpt-image-2-async-v1` and Profile is `async-upload-reference-image-task-v1`.
2. Request summary/input links show no more than six input images.
3. ToAPIs receives exactly one generation submission for the Mulby task.
4. The page completes and displays the image.
5. For a deliberately mocked/local failed poll, the task and manga UI show the provider message; do not intentionally spend a real request merely to test failure text.

Manual acceptance is not complete until the user confirms the paid one-page result. Do not mark the development branch finished or offer merge actions before that confirmation.
