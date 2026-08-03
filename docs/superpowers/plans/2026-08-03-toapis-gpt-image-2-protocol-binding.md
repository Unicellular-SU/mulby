# ToAPIs GPT-Image-2 Protocol Binding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `https://toapis.com/v1` model `gpt-image-2` automatically use Mulby's existing asynchronous upload-reference image task runtime with top-level `resolution` request mapping.

**Architecture:** Keep all execution code provider-neutral. Add one declarative Binding that reuses `async-upload-reference-image-task-v1` and replaces only its field mappings through the existing `requestOverrides` schema; the generic adapter, uploader, poller, recovery lookup, result downloader, IPC, and plugin API remain unchanged.

**Tech Stack:** TypeScript, Node.js test runner, JSON protocol catalog, SQLite-backed Mulby image task platform, pnpm.

## Global Constraints

- Do not add `providerId === 'toapi'`, model-brand branching, a ToAPIs-specific Adapter, IPC, or settings field in production TypeScript.
- Match only Origin `https://toapis.com`, Base Path prefix `/v1`, and `exactProviderModelIds: ["gpt-image-2"]`; this field compares only the trim/lowercase raw provider model ID.
- Do not match `gpt-image-2-vip`, `gpt-image-1.5-official`, `openai/gpt-image-2`, `gpt-image-2-20260803`, another Origin, or another model.
- Preserve the existing `toapis-gemini-image-async-v1` Binding and its `metadata.resolution` mapping.
- Reuse `async-upload-reference-image-task-v1` upload, async polling, lookup recovery, and result extraction behavior.
- Send `output.aspectRatio` as `size` and `output.resolution` as top-level `resolution`.
- Do not restore plugin-level image retries or permit more than one initial paid submission for one host task.
- Automated tests must use local objects and mocked HTTP responses only; never call the real provider.
- Do not log API Keys, full Prompts, Base64 data, or signed result URL query parameters.

---

## File Structure Map

- Modify: `src/shared/ai/data/image-protocol-bindings.json` — add the verified provider/model-to-protocol catalog record and its declarative request field overrides.
- Modify: `src/main/ai/__tests__/image-protocol-contracts.test.ts` — prove exact matching, negative isolation, top-level resolution, async parsing, and reference-image mapping using real resolver/adapter code.
- Verify only: `src/main/ai/__tests__/image-architecture-invariants.test.ts` — ensure the new catalog data still satisfies architecture invariants.
- Verify only: `src/main/ai/__tests__/image-profiles.test.ts` — ensure request override merging and neighboring Profile behavior remain valid.

### Task 1: Add the declarative GPT-Image-2 protocol contract

**Files:**
- Modify: `src/main/ai/__tests__/image-protocol-contracts.test.ts:36-155`
- Modify: `src/shared/ai/data/image-protocol-bindings.json:1-16`

**Interfaces:**
- Consumes: `resolveImageProfile({ provider, model })`, `createDeclarativeHttpImagesAdapter()`, and existing Profile `async-upload-reference-image-task-v1`.
- Produces: bundled Binding ID `toapis-gpt-image-2-async-v1`, resolving to Profile `async-upload-reference-image-task-v1` version `1` with a replacement `fieldMappings` array.
- Produces request body fields: `model`, `prompt`, `size`, `n`, `resolution`, optional `image_urls`, and `client_business_id`.

- [ ] **Step 1: Write failing positive and isolation contract tests**

Add a request helper next to `generationRequest()`:

```ts
function gptImage2Request(
  operation: 'generate' | 'edit' = 'generate'
): AiImageRequest {
  return {
    operation,
    model: 'toapi:gpt-image-2',
    prompt:
      operation === 'generate'
        ? 'draw a character'
        : 'keep the character consistent',
    output: {
      aspectRatio: '3:2',
      resolution: '1K',
      count: 1
    }
  }
}
```

Add these tests inside `describe('generic image protocol contracts', ...)`:

```ts
it('binds ToAPIs gpt-image-2 to async tasks with top-level resolution', () => {
  const model = {
    id: 'toapi:gpt-image-2',
    label: 'gpt-image-2',
    description: '',
    providerRef: 'toapi'
  } as AiModel
  const resolved = resolveImageProfile({ provider, model })

  assert.equal(
    resolved.profile.id,
    'async-upload-reference-image-task-v1'
  )
  assert.equal(
    resolved.diagnostic?.matchedBindingId,
    'toapis-gpt-image-2-async-v1'
  )

  const adapter = createDeclarativeHttpImagesAdapter()
  const plan = adapter.buildSubmit({
    taskId: 'task-gpt-image-2',
    request: {
      ...gptImage2Request(),
      model: 'gpt-image-2'
    },
    profile: resolved.profile,
    provider,
    inputs: []
  })

  assert.equal(plan.kind, 'http')
  assert.equal(plan.url, 'https://toapis.com/v1/images/generations')
  assert.deepEqual(JSON.parse(String(plan.body)), {
    model: 'gpt-image-2',
    prompt: 'draw a character',
    size: '3:2',
    n: 1,
    resolution: '1K',
    client_business_id: 'task-gpt-image-2'
  })
})

it('maps ToAPIs gpt-image-2 references without changing the async endpoint', () => {
  const model = {
    id: 'toapi:gpt-image-2',
    label: 'gpt-image-2',
    description: '',
    providerRef: 'toapi'
  } as AiModel
  const resolved = resolveImageProfile({ provider, model })
  const adapter = createDeclarativeHttpImagesAdapter()
  const plan = adapter.buildSubmit({
    taskId: 'task-gpt-image-2-edit',
    request: {
      ...gptImage2Request('edit'),
      model: 'gpt-image-2'
    },
    profile: resolved.profile,
    provider,
    inputs: [
      {
        attachmentId: 'reference-1',
        role: 'reference',
        mimeType: 'image/png',
        providerUrl: 'https://cdn.example/reference.png'
      }
    ]
  })

  assert.equal(plan.kind, 'http')
  assert.equal(plan.url, 'https://toapis.com/v1/images/generations')
  assert.deepEqual(JSON.parse(String(plan.body)), {
    model: 'gpt-image-2',
    prompt: 'keep the character consistent',
    size: '3:2',
    n: 1,
    resolution: '1K',
    image_urls: ['https://cdn.example/reference.png'],
    client_business_id: 'task-gpt-image-2-edit'
  })
})

it('does not apply the ToAPIs gpt-image-2 binding outside its exact scope', () => {
  const vip = resolveImageProfile({
    provider,
    model: {
      id: 'toapi:gpt-image-2-vip',
      label: 'gpt-image-2-vip',
      description: '',
      providerRef: 'toapi'
    } as AiModel
  })
  const otherOrigin = resolveImageProfile({
    provider: {
      ...provider,
      id: 'other-gateway',
      baseURL: 'https://images.example/v1'
    },
    model: {
      id: 'other-gateway:gpt-image-2',
      label: 'gpt-image-2',
      description: '',
      providerRef: 'other-gateway'
    } as AiModel
  })

  assert.notEqual(
    vip.diagnostic?.matchedBindingId,
    'toapis-gpt-image-2-async-v1'
  )
  assert.notEqual(
    otherOrigin.diagnostic?.matchedBindingId,
    'toapis-gpt-image-2-async-v1'
  )
})
```

The first two tests are the RED gate. The isolation test is a characterization guard and may already pass before the Binding exists.

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-protocol-contracts.test.ts
```

Expected: FAIL in `binds ToAPIs gpt-image-2...`; the resolved Profile is `openai-compatible-images` or the matched Binding ID is missing. Confirm no failure is caused by syntax or test setup.

- [ ] **Step 3: Add the minimal declarative Binding**

Append this object to `src/shared/ai/data/image-protocol-bindings.json` without changing the existing Gemini object:

```json
{
  "id": "toapis-gpt-image-2-async-v1",
  "profileId": "async-upload-reference-image-task-v1",
  "profileVersion": "1",
  "match": {
    "origins": ["https://toapis.com"],
    "basePathPrefixes": ["/v1"],
    "exactProviderModelIds": ["gpt-image-2"]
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
    ]
  }
}
```

Do not add a TypeScript branch, new Profile, or new Adapter. `applyBindingRequestOverrides()` already replaces the base Profile's `fieldMappings` while preserving `referenceImages`, upload mapping, response extraction, status mapping, and lookup recovery.

- [ ] **Step 4: Run focused protocol and schema tests and verify GREEN**

Run:

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-protocol-contracts.test.ts \
  src/main/ai/__tests__/image-architecture-invariants.test.ts \
  src/main/ai/__tests__/image-profiles.test.ts
```

Expected: PASS. Confirm the existing `runs the ToAPIs-shaped async contract with one paid submission` test still asserts `metadata: { resolution: '2K' }` for `nano_banana_2`.

- [ ] **Step 5: Run static and full host regression verification**

Run:

```bash
pnpm typecheck
pnpm test:unit
pnpm build:bundle
```

Expected: all commands exit `0`; the full unit suite has zero failed tests.

- [ ] **Step 6: Run the plugin image-submission regression suite**

Run from `/Users/zhuanz/workspace/other/mulby-all/mulby-plugins`:

```bash
pnpm test:manga-image-once
```

Expected: five tests pass and no test reports an extra `images.generate` or `images.edit` submission.

- [ ] **Step 7: Commit the implementation**

Run:

```bash
git add \
  src/shared/ai/data/image-protocol-bindings.json \
  src/main/ai/__tests__/image-protocol-contracts.test.ts
git commit -m "fix(ai): bind ToAPIs gpt-image-2 protocol"
```

Expected: one focused implementation commit containing only the Binding data and its contract tests.

### Task 2: Restart the local app for paid manual acceptance

**Files:**
- No source changes expected.

**Interfaces:**
- Consumes: committed Binding `toapis-gpt-image-2-async-v1` and the user's existing `toapi:gpt-image-2` configuration.
- Produces: a running Electron development instance for user-controlled provider testing; Codex does not issue a paid request.

- [ ] **Step 1: Confirm the final worktree is clean and on the intended branch**

Run:

```bash
git status --short
git branch --show-current
```

Expected: no status output and branch `feat/ai-images-platform`.

- [ ] **Step 2: Stop only the current worktree's existing dev session if it is still running**

Use the recorded unified exec session ID when available and send `Ctrl-C`. Do not kill unrelated Electron, Vite, or Mulby processes by a broad pattern.

- [ ] **Step 3: Start the final worktree build**

Run:

```bash
pnpm dev
```

Expected: Vite reports ready, Electron initializes, and the process remains running.

- [ ] **Step 4: Hand off the paid acceptance checklist to the user**

Ask the user to generate one character with `toapi:gpt-image-2` and verify:

1. Task details show Binding `toapis-gpt-image-2-async-v1` and Profile `async-upload-reference-image-task-v1`.
2. The task advances from submitting to polling/downloading/completed.
3. The ToAPIs console records exactly one submission for that Mulby task.
4. The image appears in the plugin.
5. A later referenced-panel edit uploads the reference image and completes without switching to `/images/edits`.

Do not trigger this request automatically because it can incur provider charges.
