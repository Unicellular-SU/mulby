# Mulby models.dev 与声明式图片协议目录 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Mulby 用户只配置 Provider Base URL、API Key 和模型，就能通过 models.dev 模型身份、签名图片协议 binding 和声明式执行器，正确调用同步或异步图片生成/编辑 API；提交结果不确定时优先找回原任务，不能证明安全时绝不自动产生第二次计费提交。

**Architecture:** models.dev v2 只负责 Provider、模型身份和能力；Mulby 内置及签名目录负责图片协议、字段映射、生命周期、恢复策略和确定性 binding。运行时把解析后的 Profile、binding 诊断和凭据 generation 固定到任务中，使用同一个通用 HTTP 图片适配器执行 JSON、multipart、上传引用、轮询和恢复。ToAPIs 仅作为目录 binding 与契约夹具，不在执行代码中出现供应商条件分支。

**Tech Stack:** TypeScript 5、Electron 主进程、React 19、Node.js test runner、`tsx`、Zod/手写 fail-closed schema 校验、SQLite、Ed25519 签名目录、models.dev JSON API。

## Global Constraints

- 只集成文字模型和图片模型；不得新增视频或音频生成类型、配置、适配器、状态机或 UI。
- 普通用户默认只需要 Provider 类型、Base URL、API Key 和模型；图片 Profile、字段路径与恢复协议属于自动解析或高级诊断。
- models.dev 只提供模型身份和能力，不能单独决定同步/异步、编辑传输方式或计费重试策略。
- 不得使用真实图片生成请求探测协议；自动发现只允许读取本地目录、签名缓存和供应商的非计费模型列表。
- 不得在生产执行代码中加入 `providerId === 'toapis'`、Origin 品牌判断或模型品牌分支；供应商差异必须写成 binding/Profile 数据。
- 声明式目录不得执行脚本、任意表达式、任意正则或自定义鉴权；只允许 Mulby 发版内置的 source、transform、target path 和安全 header 白名单。
- 提交只允许在强幂等保证下复用同一个任务 ID 自动重试；业务 ID 查询只能找回原任务，权威不存在之前不得生成新计费请求。
- 无幂等、无恢复查询或恢复证据不足时，任务进入 `unknown`，保持 `billed='unknown'`，禁止自动重提。
- 运行中任务继续使用加密固定的 Profile 快照；目录更新、配置修改和凭据轮换不得改变已提交任务的协议。
- 用户配置的 Provider Origin 继续作为可信请求目标，兼容 Fake-IP、HTTP、localhost、局域网和自建服务；API Key 不得转发到未声明的其他 Origin。
- 保持 `mulby.ai.images.generate/edit`、现有 IPC、preload 和插件调用形态兼容。
- 所有新增日志和诊断必须脱敏：不得记录 API Key、完整 Prompt、Base64、附件内容或结果 URL 的签名查询参数。
- 每个任务遵循 RED → GREEN → REFACTOR；只有聚焦测试通过后才能提交该任务。

## Verified External Protocol Facts

以下事实于 2026-07-30 从供应商官方文档复核，实施 fixture 和 production binding 必须与其保持一致：

- [ToAPIs Gemini 3.1 Flash 图片生成](https://docs.toapis.com/docs/cn/api-reference/images/gemini-3.1-flash/generation)：`POST /v1/images/generations` 返回异步 `id/status`；比例字段是 `size`；分辨率位于 `metadata.resolution`；图生图使用 `image_urls`，且不再接受 Base64。
- [ToAPIs 图片上传](https://docs.toapis.com/docs/cn/api-reference/uploads/images)：`POST /v1/uploads/images` 使用 multipart `file`，响应 URL 位于 `data.url`，上传记录 ID 位于 `data.id`。
- [ToAPIs 图片任务状态](https://docs.toapis.com/docs/cn/api-reference/tasks/image-status)：`GET /v1/images/generations/{task_id}` 轮询 `queued/in_progress/completed/failed`，完成输出位于 `result.data[].url`；同一路径也接受提交时的 `client_business_id`，404 `task_not_found` 表示当前凭据下不存在。
- [models.dev](https://models.dev/) 的 `api.json` 与 `models.json` 只用于模型身份、模态和能力；图片调用协议仍由 Mulby Profile/binding 决定。

---

## File Structure Map

### models.dev 数据层

- Create: `src/shared/ai/modelsDevCatalog.ts` — v2 规范化类型、上游解析、别名索引和纯函数身份解析。
- Modify: `src/shared/ai/data/model-specs.json` — 升级为 schema v2 的打包快照。
- Modify: `scripts/sync-modelsdev.mjs` — 同步 `api.json` 与 `models.json`，生成 v2 快照。
- Modify: `scripts/check-modelsdev.mjs` — 校验 schema、索引、模态、别名和兼容查询。
- Modify: `src/main/ai/modelSpecs.ts` — 加载打包快照/磁盘缓存，暴露兼容规格查询和新身份查询。
- Modify: `src/main/ai/capabilityInference.ts` — 消费完整输入/输出模态，不把图片输出误当视觉输入。

### 图片目录与协议解析

- Modify: `src/main/ai/images/provider-profile.ts` — Profile v2、binding、字段映射、提交安全和诊断类型。
- Modify: `src/main/ai/images/catalog-service.ts` — Profile v2/binding fail-closed 校验、验签、原子激活、last-known-good。
- Modify: `src/main/ai/images/catalog-runtime.ts` — 合并内置目录与签名缓存。
- Modify: `src/main/ai/images/profile-registry.ts` — 原子保存 Profile/binding 集合并保留 legacy 显式配置优先级。
- Create: `src/main/ai/images/protocol-resolver.ts` — Origin、模型身份、模态和 specificity 的确定性匹配。
- Create: `src/shared/ai/data/image-protocol-bindings.json` — 受版本控制的内置 binding 数据；ToAPIs 兼容项只存在于此。

### 声明式执行器

- Create: `src/main/ai/images/declarative-mapper.ts` — 受限 JSON/multipart 字段映射和 endpoint 模板。
- Create: `src/main/ai/images/declarative-response.ts` — 点路径读取、输出/handle/status/error 提取和结构摘要。
- Create: `src/main/ai/images/adapters/declarative-http-images.ts` — 通用 HTTP submit/poll/recover/cancel 适配器。
- Modify: `src/main/ai/images/adapter.ts` — 提交 correlation、恢复 plan/result 和协议错误契约。
- Modify: `src/main/ai/images/adapters/openai-images.ts` — 保留兼容 ID，但复用通用映射/响应工具。
- Modify: `src/main/ai/images/task-service.ts` — 统一 adapter upload result 类型并保留现有远端输入缓存。
- Modify: `src/main/ai/images/bootstrap.ts` — 注册通用适配器、解析 binding、执行恢复请求和同源凭据策略。

### 任务持久化与费用安全

- Modify: `src/shared/types/ai.ts` — `reconciling`、`safe_to_retry`、新错误码和非敏感解析诊断。
- Modify: `src/main/ai/images/task-store.ts` — SQLite 增量 migration、correlation/binding/恢复状态持久化。
- Modify: `src/main/ai/images/task-service.ts` — 强幂等提交、业务 ID reconcile、权威不存在和显式安全重试。
- Modify: `src/main/ai/images/task-worker.ts` — 调度 `reconciling`，不让 worker 回到普通提交。
- Modify: `src/main/ai/images/errors.ts` — `protocol_response_mismatch`、`reconcile_failed` 和稳定提示。

### 配置、诊断与 UI

- Modify: `src/main/ai/config.ts` — 非破坏迁移、显式 override 保留和 legacy 双写收敛。
- Modify: `src/renderer/components/ai-settings/shared.tsx` — 自动匹配摘要和高级选项 view model。
- Modify: `src/renderer/components/ai-settings/ProviderConfigPanel.tsx` — 默认简化、只读识别结果和按需高级设置。
- Modify: `src/renderer/components/ai-settings/ProviderModelsPanel.tsx`
- Modify: `src/renderer/components/ai-settings/AiSettingsModals.tsx`
- Modify: `src/shared/ai/imageDiagnostics.ts` — 解析和响应结构摘要的统一脱敏。

### 主要测试

- Create: `src/main/ai/__tests__/models-dev-catalog.test.ts`
- Create: `src/main/ai/__tests__/image-protocol-resolver.test.ts`
- Create: `src/main/ai/__tests__/image-declarative-mapper.test.ts`
- Create: `src/main/ai/__tests__/image-declarative-response.test.ts`
- Create: `src/main/ai/__tests__/image-protocol-contracts.test.ts`
- Create: `src/main/ai/__tests__/fixtures/models-dev-api.json`
- Create: `src/main/ai/__tests__/fixtures/models-dev-models.json`
- Modify: `src/main/ai/__tests__/image-catalog-service.test.ts`
- Modify: `src/main/ai/__tests__/image-profiles.test.ts`
- Modify: `src/main/ai/__tests__/image-adapters.test.ts`
- Modify: `src/main/ai/__tests__/image-task-store.test.ts`
- Modify: `src/main/ai/__tests__/image-task-lifecycle.test.ts`
- Modify: `src/main/ai/__tests__/helpers/image-task-harness.ts`
- Modify: `src/main/ai/__tests__/image-bootstrap.test.ts`
- Modify: `src/main/ai/__tests__/image-settings-migration.test.ts`
- Modify: `src/renderer/__tests__/ai-image-settings.test.ts`
- Modify: `src/main/ai/__tests__/image-architecture-invariants.test.ts`

## Dependency Order

```text
Task 1 → Task 2 → Task 3
                  │
Task 4 → Task 5 ─┼→ Task 9 → Task 10
   │      │       │
   ├→ Task 6 → Task 7 → Task 8
   │                     │
   └─────────────────────┼→ Task 11 → Task 12 → Task 13
                         │
                         └→ Task 14 → Task 15 → Task 16
```

Tasks 1–3 建立模型身份；Tasks 4–10 建立协议数据和通用执行器；Tasks 11–13 完成持久化恢复与费用安全；Tasks 14–16 完成真实协议契约、迁移/UI 和发布级验证。

---

### Task 1: 建立 models.dev v2 规范化模型与纯函数身份解析

**Files:**

- Create: `src/shared/ai/modelsDevCatalog.ts`
- Create: `src/main/ai/__tests__/models-dev-catalog.test.ts`
- Create: `src/main/ai/__tests__/fixtures/models-dev-api.json`
- Create: `src/main/ai/__tests__/fixtures/models-dev-models.json`

**Interfaces:**

- Consumes: models.dev `api.json` 和 `models.json` 原始对象。
- Produces: `ModelsDevCatalogSnapshotV2`、`normalizeModelsDevCatalog()`、`resolveModelsDevIdentity()`。
- Invariant: 模型别名可生成候选身份，但不能输出图片协议 Profile。

- [ ] **Step 1: 写 v2 规范化失败测试**

在 `models-dev-catalog.test.ts` 写入完整的最小上游样本断言：

```ts
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  normalizeModelsDevCatalog,
  resolveModelsDevIdentity
} from '../../../shared/ai/modelsDevCatalog'

describe('models.dev v2 catalog', () => {
  it('preserves provider, image output, capabilities, limits, cost and lifecycle metadata', () => {
    const snapshot = normalizeModelsDevCatalog({
      api: {
        aggregator: {
          id: 'aggregator',
          name: 'Aggregator',
          npm: '@ai-sdk/openai-compatible',
          api: 'https://gateway.example/v1',
          doc: 'https://gateway.example/docs',
          env: ['AGGREGATOR_API_KEY'],
          models: {
            'org/gemini-3.1-flash-image-preview-20260701': {
              name: 'Gemini Image',
              family: 'gemini-image',
              modalities: {
                input: ['text', 'image'],
                output: ['image']
              },
              attachment: true,
              reasoning: false,
              tool_call: false,
              structured_output: true,
              temperature: true,
              limit: { context: 131072, input: 65536, output: 32768 },
              cost: { input: 0.2, output: 1.2 },
              status: 'beta',
              experimental: true,
              release_date: '2026-07-01',
              last_updated: '2026-07-20'
            }
          }
        }
      },
      models: {
        'google/gemini-3.1-flash-image-preview': {
          id: 'google/gemini-3.1-flash-image-preview',
          name: 'Gemini 3.1 Flash Image',
          family: 'gemini-image',
          open_weights: false
        }
      },
      generatedAt: '2026-07-30T00:00:00.000Z'
    })

    assert.equal(snapshot.schemaVersion, 2)
    assert.deepEqual(snapshot.providers.aggregator.env, [
      'AGGREGATOR_API_KEY'
    ])
    const model =
      snapshot.models[
        'aggregator/org/gemini-3.1-flash-image-preview-20260701'
      ]
    assert.deepEqual(model.modalities.output, ['image'])
    assert.equal(model.capabilities.attachment, true)
    assert.equal(model.limits?.context, 131072)
    assert.equal(model.cost?.output, 1.2)
    assert.equal(model.status, 'beta')
  })

  it('resolves provider-prefixed, path, case and dated aliases deterministically', () => {
    const snapshot = normalizeModelsDevCatalog({
      api: {
        aggregator: {
          id: 'aggregator',
          name: 'Aggregator',
          models: {
            'org/Gemini-3.1-Flash-Image-Preview-20260701': {
              name: 'Gemini Image',
              family: 'gemini-image',
              modalities: { input: ['text', 'image'], output: ['image'] }
            }
          }
        }
      },
      models: {},
      generatedAt: '2026-07-30T00:00:00.000Z'
    })

    const identity = resolveModelsDevIdentity(snapshot, {
      mulbyModelId:
        'aggregator:org/gemini-3.1-flash-image-preview-20260701',
      providerInstanceId: 'aggregator',
      providerType: 'new-api'
    })
    assert.equal(identity.match, 'exact-provider-model')
    assert.equal(identity.modelsDevProviderId, 'aggregator')
    assert.equal(identity.providerModelId.includes('org/'), true)
    assert.equal(identity.family, 'gemini-image')
    assert.deepEqual(identity.modalities.output, ['image'])
  })
})
```

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/models-dev-catalog.test.ts
```

Expected: FAIL，`modelsDevCatalog.ts` 和导出函数尚不存在。

- [ ] **Step 3: 实现 v2 类型、白名单规范化和别名索引**

在 `modelsDevCatalog.ts` 定义：

```ts
export type ModelsDevModality =
  | 'text'
  | 'image'
  | 'audio'
  | 'video'
  | 'pdf'

export interface ModelsDevProviderDescriptor {
  id: string
  name: string
  npm?: string
  api?: string
  doc?: string
  env?: string[]
}

export interface ModelsDevModelDescriptor {
  providerId: string
  providerModelId: string
  canonicalModelId?: string
  name: string
  description?: string
  family?: string
  modalities: {
    input: ModelsDevModality[]
    output: ModelsDevModality[]
  }
  capabilities: {
    attachment?: boolean
    reasoning?: boolean
    reasoningOptions?: unknown[]
    toolCall?: boolean
    structuredOutput?: boolean
    temperature?: boolean
    interleaved?: boolean | { field?: string }
  }
  limits?: {
    context?: number
    input?: number
    output?: number
  }
  cost?: {
    input?: number
    output?: number
    reasoning?: number
    cacheRead?: number
    cacheWrite?: number
    inputAudio?: number
    outputAudio?: number
    contextOver200k?: unknown
    tiers?: unknown
  }
  status?: 'alpha' | 'beta' | 'deprecated'
  experimental?: boolean
  knowledge?: string
  releaseDate?: string
  lastUpdated?: string
  openWeights?: boolean
}

export interface ModelsDevCatalogSnapshotV2 {
  schemaVersion: 2
  source: {
    api: string
    models: string
  }
  generatedAt: string
  providers: Record<string, ModelsDevProviderDescriptor>
  models: Record<string, ModelsDevModelDescriptor>
  aliases: Record<string, string[]>
}

export interface ModelsDevIdentity {
  match: 'exact-provider-model' | 'unique-alias' | 'none' | 'ambiguous'
  providerModelId: string
  modelsDevProviderId?: string
  canonicalModelId?: string
  family?: string
  modalities?: ModelsDevModelDescriptor['modalities']
  candidates: string[]
}
```

实现时只复制上述白名单字段；`weights`、`benchmarks`、未知对象和函数形态全部忽略。别名索引至少写入：

```ts
function modelAliases(providerId: string, modelId: string): string[] {
  const normalized = normalizeId(modelId)
  const bare = normalized.slice(normalized.lastIndexOf('/') + 1)
  const withoutDate = normalized.replace(/-\d{6,8}$/, '')
  const bareWithoutDate = bare.replace(/-\d{6,8}$/, '')
  return [
    `${normalizeId(providerId)}/${normalized}`,
    normalized,
    bare,
    withoutDate,
    bareWithoutDate
  ].filter((value, index, values) => value && values.indexOf(value) === index)
}
```

`resolveModelsDevIdentity()` 必须先查 `providerInstanceId/providerModelId` 精确键，再查唯一 alias；多个候选返回 `ambiguous`，不得自行选择。

- [ ] **Step 4: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/models-dev-catalog.test.ts
```

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/shared/ai/modelsDevCatalog.ts src/main/ai/__tests__/models-dev-catalog.test.ts src/main/ai/__tests__/fixtures/models-dev-api.json src/main/ai/__tests__/fixtures/models-dev-models.json
git commit -m "feat(ai): normalize models.dev v2 catalog"
```

---

### Task 2: 升级 models.dev 同步、检查、缓存与兼容查询

**Files:**

- Modify: `scripts/sync-modelsdev.mjs`
- Modify: `scripts/check-modelsdev.mjs`
- Modify: `src/main/ai/modelSpecs.ts`
- Modify: `src/shared/ai/data/model-specs.json`
- Modify: `src/main/ai/__tests__/models-dev-catalog.test.ts`

**Interfaces:**

- Consumes: Task 1 的 `normalizeModelsDevCatalog()` 和 `resolveModelsDevIdentity()`。
- Produces: `getModelDevIdentity()`、扩展后的 `getModelDevCaps()`，保留 `getModelSpec()`、`getModelContextWindow()`、`getModelMaxOutputTokens()`。
- Cache priority: 新鲜磁盘缓存 > 打包快照；用户 `contextTokens` 仍只覆盖上下文规格，不伪造 models.dev 身份。

- [ ] **Step 1: 增加缓存优先级与兼容 API 失败测试**

在 `models-dev-catalog.test.ts` 增加对纯 helper 的断言，并把 `modelSpecs.ts` 的 snapshot 选择提取为可测试的 `selectModelsDevCatalog()`：

```ts
it('prefers a valid fresh v2 cache and falls back from corrupt or v1 data', () => {
  const bundled = fixtureCatalog('bundled')
  const fresh = fixtureCatalog('fresh')
  assert.equal(
    selectModelsDevCatalog({
      bundled,
      disk: fresh,
      diskGeneratedAt: '2026-07-30T00:00:00.000Z',
      now: Date.parse('2026-07-30T01:00:00.000Z')
    }).generatedAt,
    fresh.generatedAt
  )
  assert.equal(
    selectModelsDevCatalog({
      bundled,
      disk: undefined,
      now: Date.parse('2026-07-30T01:00:00.000Z')
    }).generatedAt,
    bundled.generatedAt
  )
})
```

扩展能力断言：

```ts
assert.deepEqual(modelDevCapabilities(descriptor), {
  reasoning: false,
  toolCall: false,
  vision: true,
  imageOutput: true,
  inputModalities: ['text', 'image'],
  outputModalities: ['image']
})
```

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/models-dev-catalog.test.ts
```

Expected: FAIL，缓存选择和完整能力 helper 尚不存在。

- [ ] **Step 3: 修改同步器同时读取两个官方端点**

`sync-modelsdev.mjs` 支持离线 fixture：

```js
const API_SOURCE_URL =
  process.env.MODELS_DEV_API_URL || 'https://models.dev/api.json'
const MODELS_SOURCE_URL =
  process.env.MODELS_DEV_MODELS_URL || 'https://models.dev/models.json'

const args = parseArgs(process.argv.slice(2))
const [api, models] = await Promise.all([
  loadJson(args.input, API_SOURCE_URL),
  loadJson(args.modelsInput, MODELS_SOURCE_URL)
])
const snapshot = normalizeModelsDevCatalog({
  api,
  models,
  generatedAt: new Date().toISOString(),
  sources: {
    api: API_SOURCE_URL,
    models: MODELS_SOURCE_URL
  }
})
```

命令行新增 `--models-input`，`--dry-run` 不写磁盘。输出统计至少包含 Provider 数、模型数、图片输出模型数和 JSON 大小。

- [ ] **Step 4: 改造运行时加载器并保留旧查询**

`modelSpecs.ts` 使用 v2 descriptor 计算：

```ts
export interface ModelDevCaps {
  reasoning: boolean
  toolCall: boolean
  vision: boolean
  imageOutput: boolean
  inputModalities: ModelsDevModality[]
  outputModalities: ModelsDevModality[]
}

export function getModelDevIdentity(
  modelId?: string,
  input: {
    providerInstanceId?: string
    providerType?: string
  } = {}
): ModelsDevIdentity | undefined {
  if (!modelId) return undefined
  void ensureFreshCache()
  const catalog = activeCatalog()
  const identity = resolveModelsDevIdentity(catalog, {
    mulbyModelId: modelId,
    providerInstanceId: input.providerInstanceId,
    providerType: input.providerType
  })
  return identity.match === 'none' ? undefined : identity
}
```

`getModelSpec()` 从匹配 descriptor 的 `limits.context/output` 返回旧结构。后台刷新同时请求 `api.json` 与 `models.json`；任一请求、解析或写盘失败时保留原 `diskCatalog`，使用临时文件加 rename 原子替换。

- [ ] **Step 5: 更新检查脚本并使用 fixture 验证**

Run:

```bash
node scripts/sync-modelsdev.mjs --input src/main/ai/__tests__/fixtures/models-dev-api.json --models-input src/main/ai/__tests__/fixtures/models-dev-models.json --dry-run
node scripts/check-modelsdev.mjs
```

Expected: 两条命令退出码为 0；检查脚本报告 schema v2、至少一个图片输出模型，且上下文/工具/推理/视觉兼容查询通过。

- [ ] **Step 6: 生成并检查打包快照**

Run:

```bash
pnpm run sync:models-dev
pnpm run check:models-dev
```

Expected: `model-specs.json` 为 schema v2；同步统计不为零；检查无重复精确键、悬空 alias 或非法模态。

- [ ] **Step 7: 运行类型检查和聚焦测试**

```bash
pnpm run typecheck
node --import tsx --test src/main/ai/__tests__/models-dev-catalog.test.ts src/main/ai/__tests__/capabilities.test.ts
```

Expected: PASS。

- [ ] **Step 8: 提交**

```bash
git add scripts/sync-modelsdev.mjs scripts/check-modelsdev.mjs src/main/ai/modelSpecs.ts src/shared/ai/data/model-specs.json src/main/ai/__tests__/models-dev-catalog.test.ts
git commit -m "feat(ai): load full models.dev catalog metadata"
```

---

### Task 3: 区分图片输入能力与图片输出身份

**Files:**

- Modify: `src/main/ai/capabilityInference.ts`
- Modify: `src/main/ai/modelCapabilities.ts`
- Modify: `src/main/ai/models.ts`
- Modify: `src/main/ai/service/fetch-models.ts`
- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ai/__tests__/capabilities.test.ts`
- Modify: `src/main/ai/__tests__/providerMethodAdapters.test.ts`

**Interfaces:**

- Consumes: Task 2 的 `getModelDevCaps()` 与 `getModelDevIdentity()`。
- Produces: `AiModel` 上非协议性的 `catalogIdentity`/`modalities` 元数据，供图片 binding resolver 使用。
- Invariant: `output: ['image']` 表示可作为图片模型候选，不自动写入 `images.profileId`。

- [ ] **Step 1: 写输入/输出模态边界失败测试**

在 `capabilities.test.ts` 增加：

```ts
it('does not confuse image output with chat vision input', () => {
  const model = {
    id: 'demo:image-output-only',
    label: 'image-output-only',
    description: '',
    modalities: {
      input: ['text'],
      output: ['image']
    }
  } satisfies AiModel
  assert.equal(inferCapability('vision', model), false)
  assert.deepEqual(model.modalities.output, ['image'])
})
```

在 `providerMethodAdapters.test.ts` 对 `/models` 返回的实际 ID 断言只附加身份，不选择 Profile：

```ts
assert.deepEqual(result.models[0]?.modalities, {
  input: ['text', 'image'],
  output: ['image']
})
assert.equal(result.models[0]?.images?.profileId, undefined)
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/capabilities.test.ts src/main/ai/__tests__/providerMethodAdapters.test.ts
```

Expected: FAIL，当前 `AiModel` 没有完整模态，现有 flags 只有 vision。

- [ ] **Step 3: 扩展公共模型描述**

在 `AiModel` 增加只读目录元数据：

```ts
catalogIdentity?: {
  source: 'models.dev'
  providerId?: string
  providerModelId: string
  canonicalModelId?: string
  family?: string
  match: 'exact-provider-model' | 'unique-alias' | 'ambiguous'
}
modalities?: {
  input: Array<'text' | 'image' | 'audio' | 'video' | 'pdf'>
  output: Array<'text' | 'image' | 'audio' | 'video' | 'pdf'>
}
```

这些字段允许表示 models.dev 的音视频模态事实，但不得创建音视频生成 API 或 UI。

- [ ] **Step 4: 修改能力推断与模型拉取**

`capabilityInference.ts` 只用输入模态授予现有聊天视觉能力：

```ts
if (modelsDev?.inputModalities.includes('image')) {
  capabilities.add('vision')
}
```

图片输出候选直接读取 `AiModel.modalities.output`，不扩展现有聊天 `AiModelType`，也不把输出模态写成协议路由。`fetch-models.ts` 在非计费 `/models` 返回后调用 `getModelDevIdentity()`，只给确定身份附加 `catalogIdentity` 和 `modalities`。`ambiguous` 保留诊断候选，不自动套图片 Profile。

- [ ] **Step 5: 运行聚焦测试和类型检查**

```bash
node --import tsx --test src/main/ai/__tests__/capabilities.test.ts src/main/ai/__tests__/providerMethodAdapters.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/capabilityInference.ts src/main/ai/modelCapabilities.ts src/main/ai/models.ts src/main/ai/service/fetch-models.ts src/shared/types/ai.ts src/main/ai/__tests__/capabilities.test.ts src/main/ai/__tests__/providerMethodAdapters.test.ts
git commit -m "feat(ai): expose models.dev image output identity"
```

---

### Task 4: 定义 Profile v2、binding 和提交安全类型

**Files:**

- Modify: `src/main/ai/images/provider-profile.ts`
- Modify: `src/main/ai/images/catalog-service.ts`
- Modify: `src/main/ai/__tests__/image-catalog-service.test.ts`

**Interfaces:**

- Produces: `AiImageProviderProfileV2`、`AiImageProtocolBinding`、`AiImageSubmissionSafety`、`ImageProtocolCatalogV2`。
- Invariant: 目录只允许 `declarative-http-images` 和已有内置 SDK adapter；映射 source/transform/path/header 均 fail-closed。

- [ ] **Step 1: 写 schema 拒绝测试**

在 `image-catalog-service.test.ts` 增加表驱动用例：

```ts
for (const mutation of [
  { fieldMappings: [{ source: 'process.env', target: 'prompt', transport: 'json' }] },
  { fieldMappings: [{ source: 'prompt', target: '__proto__.polluted', transport: 'json' }] },
  { fieldMappings: [{ source: 'prompt', target: 'prompt', transport: 'json', transform: 'eval' }] }
]) {
  await assert.rejects(
    () => installCatalog(catalogWithRequest(mutation)),
    /mapping|source|target|transform/i
  )
}

await assert.rejects(
  () =>
    installCatalog(
      catalogWithSafety({
        mode: 'idempotency',
        location: 'header',
        target: 'Authorization'
      })
    ),
  /protected header/i
)
```

增加合法异步 Profile + binding：

```ts
const installed = await installCatalog({
  version: 'v2-test',
  minMulbyVersion: '0.9.10',
  profiles: [asyncJsonProfile()],
  bindings: [
    {
      id: 'gateway-image',
      profileId: 'async-json-image-task-v1',
      profileVersion: '1',
      match: {
        origins: ['https://gateway.example'],
        providerModelIds: ['image-model'],
        requiresOutputModalities: ['image']
      }
    }
  ]
})
assert.equal(installed.bindings[0]?.id, 'gateway-image')
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-catalog-service.test.ts
```

Expected: FAIL，现有目录没有 bindings、fieldMappings、recover 和 submissionSafety。

- [ ] **Step 3: 扩展类型**

在 `provider-profile.ts` 加入：

```ts
export type AiImageMappingSource =
  | 'model'
  | 'prompt'
  | 'output.count'
  | 'output.exactSize'
  | 'output.aspectRatio'
  | 'output.resolution'
  | 'output.format'
  | 'output.quality'
  | 'output.background'
  | 'preparedInputs.urls'
  | 'task.id'
  | 'request.clientTag'

export interface AiImageFieldMapping {
  source?: AiImageMappingSource
  constant?: string | number | boolean
  target: string
  transport: 'json' | 'multipart'
  transform?:
    | 'identity'
    | 'string'
    | 'number'
    | 'boolean'
    | 'array'
    | 'size-wxh'
    | 'aspect-ratio'
  omitIfEmpty?: boolean
}

export interface AiImageUploadMapping {
  encoding: 'multipart'
  fileField: string
  fieldMappings?: AiImageFieldMapping[]
  response: {
    fileIdPath: string
    urlPath: string
    expiresAtPath?: string
  }
}

export type AiImageSubmissionSafety =
  | {
      mode: 'idempotency'
      location: 'header' | 'json'
      target: string
    }
  | {
      mode: 'lookup'
      requestTarget: string
      recoverEndpoint: string
      recoverIdSource: 'task.id' | 'request.clientTag'
      consistencyWindowMs: number
      authoritativeNotFound: boolean
    }
  | { mode: 'none' }

export interface AiImageProtocolBinding {
  id: string
  profileId: string
  profileVersion: string
  match: {
    origins?: string[]
    basePathPrefixes?: string[]
    modelsDevProviderIds?: string[]
    providerTypes?: string[]
    providerModelIds?: string[]
    canonicalModelIds?: string[]
    modelAliases?: string[]
    families?: string[]
    requiresInputModalities?: string[]
    requiresOutputModalities?: string[]
  }
  canonicalModelId?: string
  endpointOverrides?: Partial<AiImageEndpointSet>
  capabilityOverrides?: AiImageCapabilityOverrides
  requestOverrides?: Partial<AiImageRequestMappingV2>
}
```

为 endpoint 增加 `recover`，为 response 增加 `progressPath`、`errorCodePath`、`errorMessagePath`，并把通用 adapter ID 加入显式 union。

`AiImageRequestMappingV2` 增加可选 `upload?: AiImageUploadMapping`。上传映射与生成映射使用同一套受限 target/constant/transform 规则；文件内容只能写入 `fileField`，不能由目录读取任意本地路径。

- [ ] **Step 4: 实现 fail-closed 目录校验**

Catalog validator 必须：

- `allowedKeys()` 校验 catalog/profile/binding/match/request/response/safety 每一层；
- `target` 只允许 `/^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z][A-Za-z0-9_-]*)*$/`；
- 显式拒绝 `__proto__`、`prototype`、`constructor`；
- idempotency header 只允许 `Idempotency-Key`、`X-Idempotency-Key`、`X-Request-Id`、`X-Correlation-Id`；
- async Profile 必须有 `statusUrlPath` 或含 `{providerTaskId}` 的 poll endpoint；
- lookup Profile 必须有 `recoverEndpoint` 且包含 `{recoveryId}`；
- `referenceImages.mode='uploaded-urls'` 必须同时声明 upload endpoint 和 upload mapping；
- upload response 的 file ID/URL path 必须是安全点路径；
- binding 引用的 Profile ID/version 必须存在于同一激活集合或内置集合。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-catalog-service.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/provider-profile.ts src/main/ai/images/catalog-service.ts src/main/ai/__tests__/image-catalog-service.test.ts
git commit -m "feat(ai): define image protocol catalog v2"
```

---

### Task 5: 实现确定性 binding 匹配与冲突诊断

**Files:**

- Create: `src/main/ai/images/protocol-resolver.ts`
- Create: `src/main/ai/__tests__/image-protocol-resolver.test.ts`
- Modify: `src/main/ai/images/profile-registry.ts`
- Modify: `src/main/ai/__tests__/image-profiles.test.ts`

**Interfaces:**

- Consumes: Provider URL/type、实际 provider model ID、Task 2 身份、Task 4 bindings。
- Produces: `resolveImageProtocolBinding()` 和完整 `ImageProtocolResolutionDiagnostic`。
- Priority: model override > provider override > exact Origin/model > Origin/canonical/family > models.dev provider/model > provider type/model > official default > unresolved。

- [ ] **Step 1: 写优先级、通配符和冲突失败测试**

```ts
it('prefers exact origin and provider model over family', () => {
  const result = resolveImageProtocolBinding({
    provider: {
      id: 'gateway',
      type: 'new-api',
      enabled: true,
      baseURL: 'https://image.gateway.example/v1'
    },
    providerModelId: 'nano-banana-2',
    identity: {
      match: 'unique-alias',
      providerModelId: 'nano-banana-2',
      canonicalModelId: 'google/gemini-image',
      family: 'gemini-image',
      modalities: { input: ['text', 'image'], output: ['image'] },
      candidates: ['google/gemini-image']
    },
    bindings: [
      familyBinding('family', 'family-profile'),
      exactBinding('exact', 'exact-profile')
    ]
  })
  assert.equal(result.binding?.id, 'exact')
  assert.equal(result.diagnostic.candidates[0]?.matched, true)
})

it('matches wildcard domains only at a label boundary', () => {
  assert.equal(originPatternMatches('*.example.com', 'https://a.example.com'), true)
  assert.equal(originPatternMatches('*.example.com', 'https://badexample.com'), false)
  assert.equal(originPatternMatches('*.example.com', 'https://example.com'), false)
})

it('returns a conflict instead of silently choosing equal bindings', () => {
  const result = resolveImageProtocolBinding(conflictingInput())
  assert.equal(result.binding, undefined)
  assert.equal(result.diagnostic.unresolvedReasons.includes('binding_conflict'), true)
})
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-protocol-resolver.test.ts
```

Expected: FAIL，resolver 尚不存在。

- [ ] **Step 3: 实现规范化匹配和 specificity tuple**

使用结构化分值而非模糊相似度：

```ts
type BindingScore = readonly [
  origin: 0 | 1 | 2,
  model: 0 | 1 | 2,
  identity: 0 | 1 | 2,
  modality: 0 | 1,
  conditionCount: number
]

function compareScore(left: BindingScore, right: BindingScore): number {
  for (let index = 0; index < left.length; index += 1) {
    const delta = left[index] - right[index]
    if (delta !== 0) return delta
  }
  return 0
}
```

Origin 解析必须比较 `URL.origin`；路径前缀按 segment 边界比较。模型 ID 只做 trim/lowercase、路径末段和日期后缀候选，不执行 contains/fuzzy match。分数相同且 Profile/override 不同即冲突。

- [ ] **Step 4: 接入 profile registry 的显式 override 优先级**

`resolveImageProfile()` 先处理现有 model/provider 显式配置和 legacy migration；仅当两者都未显式配置时调用 binding resolver。未匹配的官方 OpenAI/Gemini 仍使用内置已验证默认；未知 custom/new-api 返回 `requiresConfirmation=true` 和诊断，不发起生成探测。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-protocol-resolver.test.ts src/main/ai/__tests__/image-profiles.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/protocol-resolver.ts src/main/ai/images/profile-registry.ts src/main/ai/__tests__/image-protocol-resolver.test.ts src/main/ai/__tests__/image-profiles.test.ts
git commit -m "feat(ai): resolve image protocol bindings deterministically"
```

---

### Task 6: 实现受限声明式请求映射器

**Files:**

- Create: `src/main/ai/images/declarative-mapper.ts`
- Create: `src/main/ai/__tests__/image-declarative-mapper.test.ts`
- Modify: `src/main/ai/images/adapter.ts`

**Interfaces:**

- Consumes: `AdapterSubmitContext`、Mulby `taskId`、`AiImageRequestMappingV2`。
- Produces: 单个封闭 `AdapterSubmitPlan` 和 `buildDeclarativeUpload()`，支持 JSON、multipart、相对 endpoint、上传引用和安全 idempotency header/json。

- [ ] **Step 1: 写 JSON、嵌套 target、上传 URL 和 multipart 失败测试**

```ts
it('maps a ratio upload-reference edit to nested JSON', () => {
  const plan = buildDeclarativeSubmit({
    taskId: 'mulby-task-1',
    endpoint: '/images/generations',
    context: editContextWithUrls([
      'https://cdn.example/a.png',
      'https://cdn.example/b.png'
    ]),
    mapping: {
      encoding: 'json',
      responseMode: 'json',
      fieldMappings: [
        { source: 'model', target: 'model', transport: 'json' },
        { source: 'prompt', target: 'prompt', transport: 'json' },
        {
          source: 'output.aspectRatio',
          target: 'parameters.aspect_ratio',
          transport: 'json',
          transform: 'aspect-ratio',
          omitIfEmpty: true
        },
        {
          source: 'preparedInputs.urls',
          target: 'image_urls',
          transport: 'json',
          transform: 'array'
        },
        {
          source: 'task.id',
          target: 'client_business_id',
          transport: 'json'
        }
      ],
      referenceImages: {
        mode: 'uploaded-urls',
        target: 'image_urls',
        maxCount: 8
      }
    }
  })

  assert.deepEqual(JSON.parse(String(plan.body)), {
    model: 'nano-banana-2',
    prompt: 'keep the character',
    parameters: { aspect_ratio: '3:4' },
    image_urls: [
      'https://cdn.example/a.png',
      'https://cdn.example/b.png'
    ],
    client_business_id: 'mulby-task-1'
  })
})

it('creates multipart fields without setting a manual content-type boundary', () => {
  const plan = buildDeclarativeSubmit(multipartInput())
  assert.equal(plan.body instanceof FormData, true)
  assert.equal(plan.headers['Content-Type'], undefined)
  const form = plan.body as FormData
  assert.equal(form.get('model'), 'gpt-image-1')
  assert.equal(form.getAll('image').length, 1)
})

it('maps a generic upload without hard-coding supplier field names', () => {
  const plan = buildDeclarativeUpload({
    endpoint: 'https://gateway.example/v1/uploads/images',
    prepared: {
      attachmentId: 'source-1',
      role: 'source',
      data: new Uint8Array([1, 2, 3]).buffer,
      mimeType: 'image/png',
      filename: 'source.png'
    },
    mapping: {
      encoding: 'multipart',
      fileField: 'file',
      fieldMappings: [
        {
          constant: 'generation',
          target: 'purpose',
          transport: 'multipart'
        }
      ],
      response: {
        fileIdPath: 'data.id',
        urlPath: 'data.url'
      }
    }
  })
  assert.equal(plan.body instanceof FormData, true)
  assert.equal((plan.body as FormData).get('purpose'), 'generation')
  assert.equal((plan.body as FormData).getAll('file').length, 1)
})
```

增加非法路径和缺少 provider URL 的断言，必须在 dispatch 前抛错且 `dispatched !== true`。

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-declarative-mapper.test.ts
```

Expected: FAIL，映射器尚不存在。

- [ ] **Step 3: 实现 source 读取和安全 target 写入**

核心实现：

```ts
const BLOCKED_PATH_SEGMENTS = new Set([
  '__proto__',
  'prototype',
  'constructor'
])

function setJsonPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown
): void {
  const segments = path.split('.')
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        !/^[A-Za-z][A-Za-z0-9_-]*$/.test(segment) ||
        BLOCKED_PATH_SEGMENTS.has(segment)
    )
  ) {
    throw new Error(`Invalid declarative image target path: ${path}`)
  }
  let cursor = target
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment]
    if (next !== undefined && (!next || typeof next !== 'object' || Array.isArray(next))) {
      throw new Error(`Image target path collides with a scalar: ${path}`)
    }
    cursor[segment] = (next as Record<string, unknown> | undefined) || {}
    cursor = cursor[segment] as Record<string, unknown>
  }
  cursor[segments[segments.length - 1]] = value
}
```

`sourceValue()` 使用 exhaustive switch；`transformValue()` 使用 exhaustive switch；未识别值通过 `never` 编译检查。`omitIfEmpty` 只省略 `undefined`、`null`、空字符串和空数组，不省略 `false` 或 `0`。`buildDeclarativeUpload()` 只读取已经由 attachment store 准备好的 bytes，不接受目录提供文件路径。

- [ ] **Step 4: 实现提交安全 correlation 注入**

映射器接收稳定 `taskId`。`idempotency` header 只写 Profile 声明的已校验 header；JSON 模式通过安全 target 写入。普通 `task.id` field mapping 和 idempotency target 写同一稳定值。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-declarative-mapper.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/declarative-mapper.ts src/main/ai/images/adapter.ts src/main/ai/__tests__/image-declarative-mapper.test.ts
git commit -m "feat(ai): map declarative image requests"
```

---

### Task 7: 实现通用响应提取与协议结构错误

**Files:**

- Create: `src/main/ai/images/declarative-response.ts`
- Create: `src/main/ai/__tests__/image-declarative-response.test.ts`
- Modify: `src/main/ai/images/errors.ts`
- Modify: `src/shared/types/ai.ts`
- Modify: `src/shared/ai/imageDiagnostics.ts`

**Interfaces:**

- Produces: `extractDeclarativeSubmit()`、`extractDeclarativePoll()`、`extractDeclarativeUpload()`、`protocolResponseMismatch()`。
- New errors: `protocol_response_mismatch`、`reconcile_failed`。
- Invariant: HTTP 2xx 但缺少 Profile 期望字段属于协议不匹配，不属于网络歧义；结构摘要必须脱敏。

- [ ] **Step 1: 写嵌套结果、handle、状态和错误失败测试**

```ts
it('extracts an async handle and nested completed outputs', () => {
  const submitted = extractDeclarativeSubmit({
    status: 200,
    body: { id: 'provider-task-1', status: 'queued' },
    profile: asyncProfile({
      taskIdPath: 'id',
      statusPath: 'status',
      outputsPaths: ['result.data']
    }),
    providerBaseURL: 'https://toapis.example/v1'
  })
  assert.equal(submitted.kind, 'async')
  assert.equal(
    submitted.handle.statusUrl,
    'https://toapis.example/v1/images/generations/provider-task-1'
  )

  const completed = extractDeclarativePoll({
    status: 200,
    body: {
      status: 'completed',
      result: { data: [{ url: 'https://cdn.example/final.png' }] }
    },
    profile: asyncProfile({
      statusPath: 'status',
      outputsPaths: ['result.data']
    }),
    handle: submitted.handle
  })
  assert.deepEqual(completed, {
    kind: 'completed',
    outputs: [{ url: 'https://cdn.example/final.png' }]
  })
})

it('classifies a 2xx shape mismatch without exposing values', () => {
  assert.throws(
    () =>
      extractDeclarativeSubmit({
        status: 200,
        body: {
          secret: 'sk-never-log',
          prompt: 'private prompt',
          unexpected: { nested: true }
        },
        profile: asyncProfile({
          taskIdPath: 'id',
          outputsPaths: ['result.data']
        }),
        providerBaseURL: 'https://gateway.example/v1'
      }),
    (error: unknown) => {
      const value = error as {
        imageErrorCode?: string
        details?: Record<string, unknown>
      }
      assert.equal(value.imageErrorCode, 'protocol_response_mismatch')
      assert.deepEqual(value.details?.topLevelKeys, [
        'prompt',
        'secret',
        'unexpected'
      ])
      assert.equal(JSON.stringify(value.details).includes('sk-never-log'), false)
      return true
    }
  )
})

it('extracts upload id and URL from declared paths', () => {
  assert.deepEqual(
    extractDeclarativeUpload({
      status: 200,
      body: {
        success: true,
        data: {
          id: 'upload-1',
          url: 'https://files.example/source.png'
        }
      },
      mapping: {
        fileIdPath: 'data.id',
        urlPath: 'data.url'
      },
      now: 1_000
    }),
    {
      fileId: 'upload-1',
      uri: 'https://files.example/source.png',
      expiresAt: 3_601_000
    }
  )
})
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-declarative-response.test.ts
```

Expected: FAIL，提取器和错误码尚不存在。

- [ ] **Step 3: 实现安全点路径和输出归一化**

`readPath()` 与 Task 6 使用同样的受限 segment 规则。上传响应严格读取 Profile 声明的 ID、URL、过期时间路径；没有过期时间时使用平台固定的一小时缓存期。`normalizeImageOutput()` 仅接受：

- HTTP(S) URL；
- data image URL；
- `{url}`、`{image_url}`；
- `{b64_json}`、`{base64}`；
- 上述值组成的数组。

对候选对象只在 Profile 的 `outputsPaths` 下递归一层 `data/output/result/images`，设置最大节点数，避免不受限遍历。

- [ ] **Step 4: 实现结构摘要和稳定错误**

```ts
export function protocolResponseMismatch(input: {
  httpStatus: number
  lifecycle: 'sync' | 'stream' | 'async'
  expectedPaths: string[]
  body: unknown
  profileId: string
  bindingId?: string
}): Error {
  const topLevelKeys =
    input.body && typeof input.body === 'object' && !Array.isArray(input.body)
      ? Object.keys(input.body as Record<string, unknown>).sort().slice(0, 32)
      : []
  return Object.assign(
    new Error('Image provider response does not match the resolved protocol'),
    {
      imageErrorCode: 'protocol_response_mismatch' as const,
      imageErrorRetryable: false as const,
      dispatched: true,
      details: {
        httpStatus: input.httpStatus,
        lifecycle: input.lifecycle,
        expectedPaths: input.expectedPaths,
        topLevelKeys,
        profileId: input.profileId,
        bindingId: input.bindingId
      }
    }
  )
}
```

`classifyImageError()` 保留 `details` 的脱敏结构；submit 阶段的该错误不能被改写为 `submit_ambiguous`。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-declarative-response.test.ts src/main/ai/__tests__/image-redaction.test.ts src/main/ai/__tests__/image-diagnostics.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/declarative-response.ts src/main/ai/images/errors.ts src/shared/types/ai.ts src/shared/ai/imageDiagnostics.ts src/main/ai/__tests__/image-declarative-response.test.ts
git commit -m "feat(ai): extract declarative image responses"
```

---

### Task 8: 建立通用 HTTP 图片适配器并复用现有 OpenAI 行为

**Files:**

- Create: `src/main/ai/images/adapters/declarative-http-images.ts`
- Modify: `src/main/ai/images/adapters/openai-images.ts`
- Modify: `src/main/ai/images/adapter.ts`
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/images/bootstrap.ts`
- Modify: `src/main/ai/__tests__/image-adapters.test.ts`
- Modify: `src/main/ai/__tests__/image-bootstrap.test.ts`

**Interfaces:**

- Consumes: Tasks 6–7 mapper/extractor。
- Produces: adapter ID `declarative-http-images`，支持 submit/poll/recover/cancel。
- Compatibility: `openai-images` adapter ID 继续存在，现有固定任务快照可恢复。

- [ ] **Step 1: 写通用 adapter 失败测试**

```ts
it('uses one declarative adapter for async generation and upload-reference edit', () => {
  const adapter = createDeclarativeHttpImagesAdapter()
  const generated = adapter.buildSubmit({
    taskId: 'task-1',
    request: generationRequest(),
    profile: asyncUploadReferenceProfile(),
    provider: gatewayProvider(),
    inputs: []
  })
  const edited = adapter.buildSubmit({
    taskId: 'task-2',
    request: editRequest(),
    profile: asyncUploadReferenceProfile(),
    provider: gatewayProvider(),
    inputs: [
      preparedUrl('https://cdn.example/reference.png')
    ]
  })
  assert.equal(generated.kind, 'http')
  assert.equal(edited.kind, 'http')
  assert.equal(generated.url, edited.url)
  assert.equal(
    JSON.parse(String(edited.body)).image_urls[0],
    'https://cdn.example/reference.png'
  )
})
```

在 `image-bootstrap.test.ts` 断言注册表能解析新 adapter，且旧 `openai-images` 固定快照仍恢复成功。

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-adapters.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
```

Expected: FAIL，新 adapter 未实现/注册，`AdapterSubmitContext` 没有 taskId。

- [ ] **Step 3: 实现通用 adapter**

```ts
export function createDeclarativeHttpImagesAdapter(): AiImageAdapter {
  return {
    id: 'declarative-http-images',
    version: '1',
    buildSubmit(context) {
      return buildDeclarativeSubmit(context)
    },
    parseSubmit(response, profile, context) {
      return extractDeclarativeSubmit({
        status: response.status,
        body: response.body,
        profile,
        providerBaseURL: context.provider.baseURL,
        bindingId: context.bindingId
      })
    },
    buildPoll(handle) {
      return jsonGet(handle.statusUrl)
    },
    parsePoll(response, profile, handle) {
      return extractDeclarativePoll({
        status: response.status,
        body: response.body,
        profile,
        handle
      })
    },
    buildRecover(context) {
      return buildDeclarativeRecover(context)
    },
    parseRecover(response, profile, context) {
      return extractDeclarativeRecover({
        status: response.status,
        body: response.body,
        profile,
        context
      })
    },
    buildCancel(handle) {
      if (!handle.cancelUrl) {
        throw new Error('Image provider task has no cancel URL')
      }
      return jsonPost(handle.cancelUrl)
    },
    buildUpload(context) {
      return buildDeclarativeUpload(context)
    },
    parseUpload(response, profile) {
      return extractDeclarativeUpload({
        status: response.status,
        body: response.body,
        mapping: requiredUploadMapping(profile),
        now: Date.now()
      })
    }
  }
}
```

同步修改 `AiImageAdapter` contract，显式加入 `buildUpload`/`parseUpload` 和 `AdapterUploadResult`；把 `ImageInputUploadResult` 收敛为该公共 adapter result 或兼容 type alias。保持执行信息显式传递，不使用模块级可变“当前 Provider”。

- [ ] **Step 4: 让 OpenAI adapter 复用 mapper/extractor**

保留 `createOpenAiImagesAdapter()` 和 version `1`。把默认 OpenAI Profile 转换为声明式 mapping，旧 adapter 的方法调用共享 mapper/extractor；旧 Profile 快照缺少 v2 mapping 时使用确定的 OpenAI v1 compatibility mapping，不读取远程数据。

- [ ] **Step 5: 注册 adapter 并运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-adapters.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
pnpm run typecheck
```

Expected: PASS，旧 OpenAI JSON/multipart/SSE 测试不回归。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/adapters/declarative-http-images.ts src/main/ai/images/adapters/openai-images.ts src/main/ai/images/adapter.ts src/main/ai/images/task-service.ts src/main/ai/images/bootstrap.ts src/main/ai/__tests__/image-adapters.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
git commit -m "feat(ai): add declarative HTTP image adapter"
```

---

### Task 9: 让签名目录原子激活 Profile 与 bindings

**Files:**

- Modify: `src/main/ai/images/catalog-service.ts`
- Modify: `src/main/ai/images/catalog-runtime.ts`
- Modify: `src/main/ai/images/profile-registry.ts`
- Modify: `src/main/ai/__tests__/image-catalog-service.test.ts`
- Modify: `src/main/ai/__tests__/image-catalog-runtime.test.ts`

**Interfaces:**

- Produces: `replaceImageProtocolCatalog({profiles, bindings})`、`getImageProtocolBindings()`。
- Invariant: Profile 与 binding 必须作为单一已验签版本原子切换；失败后 registry 和缓存都保留 last-known-good。

- [ ] **Step 1: 写原子性失败测试**

```ts
it('activates profiles and bindings atomically', async () => {
  await service.installSignedUpdate(
    signedCatalog({
      version: 'catalog-1',
      profiles: [profile('profile-1')],
      bindings: [binding('binding-1', 'profile-1')]
    })
  )
  assert.equal(getImageProtocolBindings()[0]?.id, 'binding-1')

  await assert.rejects(
    () =>
      service.installSignedUpdate(
        signedCatalog({
          version: 'catalog-2',
          profiles: [profile('profile-2')],
          bindings: [binding('broken', 'missing-profile')]
        })
      ),
    /missing-profile/
  )
  assert.equal(getImageProtocolBindings()[0]?.id, 'binding-1')
  assert.equal(getImageProfile('profile-1').id, 'profile-1')
})
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-catalog-service.test.ts src/main/ai/__tests__/image-catalog-runtime.test.ts
```

Expected: FAIL，当前 activation 只传 profiles。

- [ ] **Step 3: 实现不可变 catalog snapshot**

Registry 内部保存：

```ts
interface ActiveImageProtocolCatalog {
  version: string
  profiles: ReadonlyMap<string, AiImageProviderProfile>
  bindings: readonly AiImageProtocolBinding[]
}
```

先完整 clone/validate next snapshot，再一次赋值替换引用。getter 返回 clone/frozen copy，调用方不能修改 registry。

- [ ] **Step 4: 保持签名缓存 last-known-good**

只有验签、版本、schema、引用完整性和 conflict 预检查全部通过后才：

1. 原子写临时缓存；
2. rename 到正式缓存；
3. 激活 registry；
4. 更新内存 last-known-good。

任何步骤失败不得清空已有 catalog。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-catalog-service.test.ts src/main/ai/__tests__/image-catalog-runtime.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/catalog-service.ts src/main/ai/images/catalog-runtime.ts src/main/ai/images/profile-registry.ts src/main/ai/__tests__/image-catalog-service.test.ts src/main/ai/__tests__/image-catalog-runtime.test.ts
git commit -m "feat(ai): activate image profiles and bindings atomically"
```

---

### Task 10: 在运行时自动解析模型身份、binding 与诊断

**Files:**

- Modify: `src/main/ai/images/bootstrap.ts`
- Modify: `src/main/ai/images/profile-registry.ts`
- Modify: `src/main/ai/images/provider-profile.ts`
- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ai/__tests__/image-bootstrap.test.ts`
- Modify: `src/main/ai/__tests__/image-profiles.test.ts`

**Interfaces:**

- Consumes: Provider 配置、选中模型、models.dev identity、active bindings。
- Produces: `ResolvedImageExecution.bindingId` 和 `AiImageProviderDescription.resolution`。
- Invariant: `describe()` 和真正 `submit()` 调用同一个 resolver，且都不发图片生成探测。

- [ ] **Step 1: 写自动解析和零生成探测失败测试**

```ts
it('resolves the same binding for describe and submit without a paid probe', async () => {
  const provider = {
    id: 'gateway',
    type: 'new-api',
    enabled: true,
    apiKey: 'host-secret',
    baseURL: 'https://gateway.example/v1'
  }
  const settings = {
    providers: [provider],
    models: [
      {
        id: 'gateway:nano-banana-2',
        label: 'nano-banana-2',
        description: '',
        providerRef: 'gateway',
        modalities: {
          input: ['text', 'image'],
          output: ['image']
        }
      }
    ]
  } as AiSettings
  let fetchCalls = 0
  const platform = createImagePlatform({
    db: new DatabaseSync(':memory:'),
    attachmentStore: {} as never,
    getSettings: () => settings,
    resolveProviderRuntime: () => ({
      providerType: 'new-api',
      providerConfig: provider
    }),
    secretCodec: codec,
    artifactRoot: () => '/tmp/mulby-image-binding-test',
    fetchImpl: async (_url, init) => {
      fetchCalls += 1
      assert.equal(init?.method, 'POST')
      return new Response(
        JSON.stringify({
          id: 'provider-task-1',
          status: 'queued'
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' }
        }
      )
    }
  })

  const description = await platform.describe({
    providerId: 'gateway',
    model: 'gateway:nano-banana-2'
  })
  assert.equal(fetchCalls, 0)
  assert.equal(description.resolution?.matchedBindingId, 'gateway-async-image')

  const task = await platform.tasks.submit(generationRequest(), {
    ownerPluginId: 'plugin-a'
  })
  assert.equal(fetchCalls, 1)
  assert.equal(task.state, 'submitted')
})
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-bootstrap.test.ts src/main/ai/__tests__/image-profiles.test.ts
```

Expected: FAIL，runtime 尚未传入 models.dev identity/bindings/diagnostic。

- [ ] **Step 3: 扩展解析诊断公共类型**

```ts
export interface ImageProtocolResolutionDiagnostic {
  providerId: string
  configuredOrigin: string
  providerModelId: string
  canonicalModelId?: string
  modelsDevProviderId?: string
  matchedBindingId?: string
  profileId?: string
  profileVersion?: string
  capabilitySources: Record<string, string>
  candidates: Array<{
    bindingId: string
    matched: boolean
    reason: string
  }>
  unresolvedReasons: string[]
}
```

`AiImageProviderDescription` 增加可选 `resolution`，不改变插件执行请求。

- [ ] **Step 4: 统一 describe/submit resolver**

`resolveExecution()`：

1. 用 `providerImageModelId()` 获得真实模型 ID；
2. 从保存的 `AiModel.catalogIdentity` 或 `getModelDevIdentity()` 得到身份；
3. 读取 active bindings；
4. 调用 `resolveImageProfile()`；
5. 返回最终 Profile、bindingId、诊断和凭据 generation。

Pinned task 路径继续使用固定 Profile；不因新 catalog 重算 binding。

`bootstrap.ts` 的 `uploadInput` 不再硬编码 `file`、`purpose` 和 `data.id/data.url`；它调用固定 adapter 的 `buildUpload`/`parseUpload`。旧 Profile 缺少 upload mapping 时只使用现有 legacy compatibility mapping，保证旧固定任务可恢复。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-bootstrap.test.ts src/main/ai/__tests__/image-profiles.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/bootstrap.ts src/main/ai/images/profile-registry.ts src/main/ai/images/provider-profile.ts src/shared/types/ai.ts src/main/ai/__tests__/image-bootstrap.test.ts src/main/ai/__tests__/image-profiles.test.ts
git commit -m "feat(ai): resolve image bindings at runtime"
```

---

### Task 11: 固定 binding/correlation 并扩展任务状态存储

**Files:**

- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ai/images/task-store.ts`
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/__tests__/image-task-store.test.ts`
- Modify: `src/main/ai/__tests__/image-task-restore.test.ts`

**Interfaces:**

- New states: `reconciling`、`safe_to_retry`。
- Persisted fields: `binding_id`、`correlation_id`、`submit_attempt`、`reconcile_started_at`、`resolution_diagnostic_json`。
- Invariant: correlation ID 默认等于 Mulby task ID；旧数据库增量升级不丢任务。

- [ ] **Step 1: 写数据库 migration 失败测试**

```ts
it('migrates an existing image task table with reconciliation columns', () => {
  const db = legacyImageTaskDatabase()
  const store = new ImageTaskStore(db)
  const columns = db
    .prepare('PRAGMA table_info(ai_image_tasks)')
    .all()
    .map((row) => String((row as { name: string }).name))
  assert.equal(columns.includes('binding_id'), true)
  assert.equal(columns.includes('correlation_id'), true)
  assert.equal(columns.includes('submit_attempt'), true)
  assert.equal(columns.includes('reconcile_started_at'), true)
  assert.equal(columns.includes('resolution_diagnostic_json'), true)
  assert.equal(store.get('legacy-task')?.state, 'unknown')
})
```

新增 insert/round-trip：

```ts
assert.equal(record.bindingId, 'gateway-async-image')
assert.equal(record.correlationId, record.taskId)
assert.equal(record.submitAttempt, 0)
assert.equal(record.reconcileStartedAt, undefined)
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-task-restore.test.ts
```

Expected: FAIL，新状态和列尚不存在。

- [ ] **Step 3: 扩展类型与 schema**

在 `AiImageTaskState` 加入两个状态；更新所有状态集合、IPC 校验和 event 类型。`ImageTaskInsert` 要求 `correlationId`，binding/diagnostic 可选。

Migration 使用逐列 `PRAGMA table_info` + `ALTER TABLE`：

```ts
if (!columns.has('correlation_id')) {
  db.exec('ALTER TABLE ai_image_tasks ADD COLUMN correlation_id TEXT')
  db.exec(
    'UPDATE ai_image_tasks SET correlation_id = task_id WHERE correlation_id IS NULL'
  )
}
```

不得重建或清空用户表。

- [ ] **Step 4: 创建任务时固定解析元数据**

`ImageTaskService.create()` 使用 `taskId` 作为 `correlationId`，保存 `bindingId` 和经过 `redactImageDiagnostic()` 的 JSON。Profile 快照仍加密保存，并已经包含 binding overrides 合并后的最终执行结构。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-task-restore.test.ts src/main/ipc/__tests__/ai-image-tasks.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/shared/types/ai.ts src/main/ai/images/task-store.ts src/main/ai/images/task-service.ts src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-task-restore.test.ts
git commit -m "feat(ai): persist image protocol reconciliation state"
```

---

### Task 12: 实现强幂等提交与业务 ID 恢复契约

**Files:**

- Modify: `src/main/ai/images/adapter.ts`
- Modify: `src/main/ai/images/adapters/declarative-http-images.ts`
- Modify: `src/main/ai/images/declarative-mapper.ts`
- Modify: `src/main/ai/images/declarative-response.ts`
- Modify: `src/main/ai/images/bootstrap.ts`
- Modify: `src/main/ai/__tests__/image-adapters.test.ts`
- Modify: `src/main/ai/__tests__/image-bootstrap.test.ts`

**Interfaces:**

- Produces: `AdapterRecoveryPlan`、`AdapterRecoveryResult`、`buildRecover()`、`parseRecover()`。
- Recovery result: found existing handle/completed output, pending consistency, authoritative absence, or failed.

- [ ] **Step 1: 写恢复请求和 404 语义失败测试**

```ts
it('builds recovery from the same stable correlation id', () => {
  const adapter = createDeclarativeHttpImagesAdapter()
  const plan = adapter.buildRecover?.({
    taskId: 'task-1',
    correlationId: 'task-1',
    profile: lookupProfile(),
    provider: gatewayProvider()
  })
  assert.equal(
    plan?.url,
    'https://gateway.example/v1/images/generations/by-business-id/task-1'
  )
  assert.equal(plan?.method, 'GET')
})

it('does not treat an early 404 as safe to retry', () => {
  const result = extractDeclarativeRecover({
    status: 404,
    body: { error: { code: 'not_found' } },
    profile: lookupProfile({ consistencyWindowMs: 30_000 }),
    elapsedMs: 5_000,
    context: recoveryContext()
  })
  assert.deepEqual(result, {
    kind: 'pending',
    retryAfterMs: 1_000
  })
})

it('returns authoritative absence only after the consistency window', () => {
  const result = extractDeclarativeRecover({
    status: 404,
    body: { error: { code: 'not_found' } },
    profile: lookupProfile({
      consistencyWindowMs: 30_000,
      authoritativeNotFound: true
    }),
    elapsedMs: 30_001,
    context: recoveryContext()
  })
  assert.deepEqual(result, { kind: 'not_found_authoritative' })
})
```

- [ ] **Step 2: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-adapters.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
```

Expected: FAIL，adapter contract 没有恢复操作。

- [ ] **Step 3: 扩展 adapter contract**

```ts
export type AdapterRecoveryResult =
  | { kind: 'found'; result: AdapterSubmitResult }
  | { kind: 'pending'; retryAfterMs?: number }
  | { kind: 'not_found_authoritative' }
  | { kind: 'failed'; error: AiImageTaskError }
```

`buildRecover()` 只能产生 GET；恢复端点模板只替换 URL-encoded `{recoveryId}`。恢复请求沿用 Profile 允许的同源/控制 Origin 检查。

- [ ] **Step 4: 实现强幂等的同 ID 重发边界**

HTTP executor 仍设置 `redirect: 'manual'`。只在 `submissionSafety.mode === 'idempotency'` 时允许 task-service 使用同一个 plan/correlationId 重试；adapter 本身不得根据超时自行重试。最大尝试次数和退避留给 Task 13 的固定平台策略。

- [ ] **Step 5: 运行测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-adapters.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/main/ai/images/adapter.ts src/main/ai/images/adapters/declarative-http-images.ts src/main/ai/images/declarative-mapper.ts src/main/ai/images/declarative-response.ts src/main/ai/images/bootstrap.ts src/main/ai/__tests__/image-adapters.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
git commit -m "feat(ai): add image submission recovery contract"
```

---

### Task 13: 落地 reconciling 状态机与费用安全重试

**Files:**

- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/images/task-worker.ts`
- Modify: `src/main/ai/images/errors.ts`
- Modify: `src/main/ai/__tests__/helpers/image-task-harness.ts`
- Modify: `src/main/ai/__tests__/image-task-lifecycle.test.ts`
- Modify: `src/main/ai/__tests__/image-task-worker-resilience.test.ts`

**Interfaces:**

- Consumes: Task 12 recovery contract。
- Produces: `submitting → reconciling → submitted/completed/safe_to_retry/unknown`。
- Invariant: lookup 恢复和轮询不增加 `submitCalls`；`safe_to_retry` 默认也不自动提交。

- [ ] **Step 1: 扩展 harness 计数并写找回原任务失败测试**

```ts
it('reconciles an ambiguous lookup submission without resubmitting', async () => {
  const harness = createImageTaskHarness({
    submissionSafety: 'lookup'
  })
  harness.onSubmit = () => {
    throw Object.assign(new Error('connection closed'), {
      dispatched: true
    })
  }
  harness.recoverResults.push({
    kind: 'found',
    result: {
      kind: 'async',
      handle: harness.asyncHandle
    }
  })

  const task = await harness.service.submit(harness.request, {
    ownerPluginId: 'plugin-a'
  })
  assert.equal(task.state, 'reconciling')

  await harness.worker.runUntilIdle()
  assert.equal(harness.store.get(task.taskId)?.state, 'submitted')
  assert.equal(harness.submitCalls, 1)
  assert.equal(harness.recoverCalls, 1)
})
```

- [ ] **Step 2: 写一致性窗口和无保证失败测试**

```ts
it('keeps early lookup absence reconciling', async () => {
  const harness = createImageTaskHarness({
    submissionSafety: 'lookup'
  })
  harness.failSubmitAfterDispatch()
  harness.recoverResults.push({ kind: 'pending', retryAfterMs: 1_000 })
  const task = await harness.service.submit(harness.request, owner())
  await harness.worker.runOnce()
  assert.equal(harness.store.get(task.taskId)?.state, 'reconciling')
  assert.equal(harness.submitCalls, 1)
})

it('marks authoritative absence safe without automatic submission', async () => {
  const harness = createImageTaskHarness({
    submissionSafety: 'lookup'
  })
  harness.failSubmitAfterDispatch()
  harness.recoverResults.push({ kind: 'not_found_authoritative' })
  const task = await harness.service.submit(harness.request, owner())
  await harness.worker.runUntilIdle()
  assert.equal(harness.store.get(task.taskId)?.state, 'safe_to_retry')
  assert.equal(harness.submitCalls, 1)
})

it('keeps no-guarantee ambiguous submissions unknown', async () => {
  const harness = createImageTaskHarness({
    submissionSafety: 'none'
  })
  harness.failSubmitAfterDispatch()
  const task = await harness.service.submit(harness.request, owner())
  assert.equal(task.state, 'unknown')
  assert.equal(harness.recoverCalls, 0)
  assert.equal(harness.submitCalls, 1)
})
```

- [ ] **Step 3: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-task-worker-resilience.test.ts
```

Expected: FAIL，harness、worker 和 task-service 尚不支持 reconciliation。

- [ ] **Step 4: 修改 submit 错误流**

核心控制流必须按以下确定逻辑实现：

```ts
if (classified.code === 'submit_ambiguous') {
  const safety = execution.profile.profile.submissionSafety || {
    mode: 'none'
  }
  if (safety.mode === 'lookup') {
    transition('submitting', {
      state: 'reconciling',
      billed: 'unknown',
      reconcileStartedAt: now(),
      nextPollAt: now(),
      errorJson: JSON.stringify(classified)
    })
    return
  }
  if (safety.mode === 'idempotency' && submitAttempt < MAX_IDEMPOTENT_ATTEMPTS) {
    store.incrementSubmitAttempt(taskId)
    await wait(idempotentSubmitDelay(submitAttempt))
    continue
  }
  transition('submitting', {
    state: 'unknown',
    billed: 'unknown',
    errorJson: JSON.stringify(classified)
  })
}
```

该分支位于一次 `executeSubmission()` 的有界循环内；每次调用 `executeSubmit()` 都使用同一个已构造 plan 和 correlation ID。强幂等重试必须在请求前持久化 `submit_attempt`，并重用同一个 task/correlation ID。`restore()` 遇到 `submit_started_at` 已存在、无 provider handle 且固定 Profile 为 `idempotency` 时，允许重新准备输入并用同一 correlation ID 恢复该有界循环；其他 Profile 仍按 lookup/none 规则进入 `reconciling` 或 `unknown`。进程重启后不能生成新 task ID。

- [ ] **Step 5: 实现 worker reconcile**

`WORKER_STATES` 增加 `reconciling`。`processPendingTask()` 在该状态只调用 `recoverTask`：

- `found.completed` → 下载/完成；
- `found.async` → 持久化 provider handle；
- `pending` → 保持 `reconciling` 并设置 nextPollAt；
- `not_found_authoritative` → `safe_to_retry`，不自动创建新任务；
- 非重试恢复错误或窗口耗尽无权威证据 → `unknown` + `reconcile_failed`。

- [ ] **Step 6: 修改显式 retry**

`safe_to_retry` 允许不带 `confirmBillableRisk` 创建新任务；`unknown` 继续要求显式费用风险确认；known handle 继续只恢复轮询。任何 retry 都不得修改原任务的 correlation/审计记录。

- [ ] **Step 7: 运行费用安全测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-task-worker-resilience.test.ts src/main/ai/__tests__/image-task-submit.test.ts src/main/ai/__tests__/image-task-restore.test.ts
pnpm run typecheck
```

Expected: PASS；所有用例明确断言 `submitCalls`。

- [ ] **Step 8: 提交**

```bash
git add src/main/ai/images/task-service.ts src/main/ai/images/task-worker.ts src/main/ai/images/errors.ts src/main/ai/__tests__/helpers/image-task-harness.ts src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-task-worker-resilience.test.ts
git commit -m "feat(ai): reconcile ambiguous image submissions"
```

---

### Task 14: 增加通用 Profile、ToAPIs 数据 binding 与双供应商契约

**Files:**

- Modify: `src/main/ai/images/profile-registry.ts`
- Create: `src/shared/ai/data/image-protocol-bindings.json`
- Create: `src/main/ai/__tests__/image-protocol-contracts.test.ts`
- Modify: `src/main/ai/__tests__/image-architecture-invariants.test.ts`

**Interfaces:**

- Produces built-in protocol families:
  - `sync-openai-images-v1`
  - `async-json-image-task-v1`
  - `async-upload-reference-image-task-v1`
  - `multipart-image-edit-v1`
  - `gemini-native-images-v1`
- ToAPIs compatibility is one binding record targeting a generic Profile.

- [ ] **Step 1: 写 ToAPIs 兼容契约失败测试**

用本地 mock，不调用真实供应商：

```ts
it('runs the ToAPIs-shaped async contract with one paid submission', async () => {
  const provider = mockProvider({
    id: 'toapi',
    type: 'new-api',
    baseURL: 'https://toapis.com/v1'
  })
  const mock = provider.sequence([
    {
      method: 'POST',
      path: '/v1/images/generations',
      body: {
        model: 'nano_banana_2',
        prompt: 'draw a character',
        size: '3:4',
        n: 1,
        metadata: {
          resolution: '2K'
        },
        client_business_id: 'task-1'
      },
      response: { id: 'remote-1', status: 'queued' }
    },
    {
      method: 'GET',
      path: '/v1/images/generations/remote-1',
      response: {
        id: 'remote-1',
        status: 'completed',
        result: {
          data: [{ url: 'https://cdn.example/character.png' }]
        }
      }
    }
  ])
  const task = await runContract(provider, mock)
  assert.equal(task.state, 'completed')
  assert.equal(mock.count('POST', '/v1/images/generations'), 1)
})
```

增加编辑输入断言：先向 `/v1/uploads/images` 发送 multipart `file`，mock 返回 `data.id/data.url`；再通过通用 `preparedInputs.urls` 把该 URL 写入 `image_urls`，仍走 `/images/generations`，不走 `/images/edits`。断言相同附件、Profile、凭据 generation 下第二次编辑复用远端上传缓存。

- [ ] **Step 2: 写第二品牌差异字段契约**

第二个 fixture 使用：

- submit 返回 `task.id`；
- poll endpoint `/jobs/{providerTaskId}`；
- status 在 `task.phase`；
- 输出在 `output.images[].image_url`；
- correlation 在 `metadata.request_id`。

两个 fixture 必须使用相同 `declarative-http-images` adapter；测试扫描生产 adapter 源码，确认不含 `toapis` 和两个 fixture 品牌名。

- [ ] **Step 3: 运行测试并确认 RED**

```bash
node --import tsx --test src/main/ai/__tests__/image-protocol-contracts.test.ts src/main/ai/__tests__/image-architecture-invariants.test.ts
```

Expected: FAIL，内置 Profile/binding 尚未加入。

- [ ] **Step 4: 添加协议族 Profile**

所有 Profile 使用 Task 4 的完整声明。ToAPIs 形态基线：

```ts
{
  id: 'async-upload-reference-image-task-v1',
  version: '1',
  adapter: 'declarative-http-images',
  endpoints: {
    generate: '/images/generations',
    edit: '/images/generations',
    upload: '/uploads/images',
    poll: '/images/generations/{providerTaskId}',
    recover: '/images/generations/{recoveryId}'
  },
  request: {
    encoding: 'json',
    responseMode: 'json',
    fieldMappings: [
      { source: 'model', target: 'model', transport: 'json' },
      { source: 'prompt', target: 'prompt', transport: 'json' },
      {
        source: 'output.aspectRatio',
        target: 'size',
        transport: 'json',
        transform: 'aspect-ratio',
        omitIfEmpty: true
      },
      {
        source: 'output.count',
        target: 'n',
        transport: 'json',
        transform: 'number'
      },
      {
        source: 'output.resolution',
        target: 'metadata.resolution',
        transport: 'json',
        transform: 'string',
        omitIfEmpty: true
      },
      {
        source: 'preparedInputs.urls',
        target: 'image_urls',
        transport: 'json',
        transform: 'array',
        omitIfEmpty: true
      },
      {
        source: 'task.id',
        target: 'client_business_id',
        transport: 'json'
      }
    ],
    referenceImages: {
      mode: 'uploaded-urls',
      target: 'image_urls'
    },
    upload: {
      encoding: 'multipart',
      fileField: 'file',
      fieldMappings: [
        {
          constant: 'generation',
          target: 'purpose',
          transport: 'multipart'
        }
      ],
      response: {
        fileIdPath: 'data.id',
        urlPath: 'data.url'
      }
    }
  },
  response: {
    lifecycle: 'async',
    taskIdPath: 'id',
    statusPath: 'status',
    progressPath: 'progress',
    outputsPaths: ['result.data']
  },
  submissionSafety: {
    mode: 'lookup',
    requestTarget: 'client_business_id',
    recoverEndpoint: '/images/generations/{recoveryId}',
    recoverIdSource: 'task.id',
    consistencyWindowMs: 30000,
    authoritativeNotFound: true
  },
  statusMapping: {
    queued: 'submitted',
    in_progress: 'running',
    completed: 'downloading',
    failed: 'failed'
  }
}
```

ToAPIs 当前任务管理文档明确允许把 `client_business_id` 直接放进同一个 `GET /v1/images/generations/{task_id}` 路径查询，并将当前 API Key 下不存在的任务定义为 404 `task_not_found`，因此该 binding 可以使用 `lookup`。一致性窗口内的 404 仍不能视为安全重提；只有窗口结束后的权威 404 才进入 `safe_to_retry`。

- [ ] **Step 5: 添加 ToAPIs binding 数据**

`image-protocol-bindings.json` 中只写数据：

```json
[
  {
    "id": "toapis-gemini-image-async-v1",
    "profileId": "async-upload-reference-image-task-v1",
    "profileVersion": "1",
    "match": {
      "origins": ["https://toapis.com"],
      "basePathPrefixes": ["/v1"],
      "providerModelIds": [
        "nano_banana_2",
        "gemini-3.1-flash-image-preview"
      ],
      "requiresOutputModalities": ["image"]
    },
    "canonicalModelId": "google/gemini-3.1-flash-image-preview"
  }
]
```

模型列表要依据同步时的官方文档/非计费 `/models` fixture 更新，不扩大到未验证模型。生产 TypeScript 不引用 binding ID。

- [ ] **Step 6: 运行契约与架构测试**

```bash
node --import tsx --test src/main/ai/__tests__/image-protocol-contracts.test.ts src/main/ai/__tests__/image-architecture-invariants.test.ts src/main/ai/__tests__/image-adapters.test.ts
pnpm run typecheck
```

Expected: PASS；两个异步 fixture 各自 `POST` 恰好一次；源码不含供应商执行分支；无视频接口。

- [ ] **Step 7: 提交**

```bash
git add src/main/ai/images/profile-registry.ts src/shared/ai/data/image-protocol-bindings.json src/main/ai/__tests__/image-protocol-contracts.test.ts src/main/ai/__tests__/image-architecture-invariants.test.ts
git commit -m "feat(ai): add reusable async image protocol bindings"
```

---

### Task 15: 简化默认配置 UI 并无损迁移旧图片设置

**Files:**

- Modify: `src/main/ai/config.ts`
- Modify: `src/renderer/components/ai-settings/shared.tsx`
- Modify: `src/renderer/components/ai-settings/ProviderConfigPanel.tsx`
- Modify: `src/renderer/components/ai-settings/ProviderModelsPanel.tsx`
- Modify: `src/renderer/components/ai-settings/AiSettingsModals.tsx`
- Modify: `src/main/ai/__tests__/image-settings-migration.test.ts`
- Modify: `src/renderer/__tests__/ai-image-settings.test.ts`

**Interfaces:**

- Default UI: Base URL、Key、模型与只读自动识别结果。
- Advanced UI: 仅 unresolved/conflict/主动展开时展示通用 Profile override。
- Migration: 显式旧配置不被静默覆盖；已在执行任务不重写。

- [ ] **Step 1: 写 UI 默认简化失败测试**

```ts
it('keeps protocol controls out of the default provider form', () => {
  const provider = source('ProviderConfigPanel.tsx')
  assert.match(provider, /Base URL/)
  assert.match(provider, /API Key/)
  assert.match(provider, /自动识别/)
  assert.match(provider, /matchedBindingId/)
  assert.match(provider, /高级图片协议设置/)
  assert.doesNotMatch(
    defaultSection(provider),
    /自定义 Profile ID|生成端点覆盖|轮询端点覆盖/
  )
})

it('does not label non-billable model discovery as a paid image test', () => {
  const provider = source('ProviderConfigPanel.tsx')
  assert.match(provider, /获取模型|刷新模型/)
  assert.doesNotMatch(provider, /测试连接（可能计费）/)
})
```

真实图片测试按钮如仍保留，必须放在高级诊断中并明确“会生成图片并可能计费”，不得作为保存配置的必需步骤。

- [ ] **Step 2: 写迁移失败测试**

```ts
it('keeps explicit legacy image settings until a deterministic binding exists', () => {
  const provider = normalizeImageProviderSettings({
    id: 'private-gateway',
    type: 'new-api',
    enabled: true,
    baseURL: 'http://192.168.1.20:3000/v1',
    imageSizeFormat: 'ratio',
    imageEditTransport: 'uploads'
  })
  assert.equal(provider.images?.profileId, 'legacy-openai-compatible')
})

it('preserves an explicit provider profile over a catalog binding', () => {
  const provider = normalizeImageProviderSettings({
    id: 'gateway',
    enabled: true,
    images: {
      profileId: 'multipart-image-edit-v1',
      profileVersion: '1'
    }
  })
  assert.deepEqual(provider.images, {
    profileId: 'multipart-image-edit-v1',
    profileVersion: '1'
  })
})
```

- [ ] **Step 3: 运行测试并确认 RED**

```bash
node --import tsx --test src/renderer/__tests__/ai-image-settings.test.ts src/main/ai/__tests__/image-settings-migration.test.ts
```

Expected: FAIL，当前默认设置仍把 Profile 选择作为主要交互并显示可能计费测试。

- [ ] **Step 4: 实现识别摘要 view model**

```ts
export interface AiImageProtocolSummary {
  status: 'matched' | 'explicit' | 'unresolved' | 'conflict'
  modelName: string
  modalities: string
  lifecycle: string
  operations: string
  profile: string
  source: string
  matchedBindingId?: string
  reasons: string[]
}
```

Provider 面板默认显示摘要。只有 `unresolved/conflict` 自动展开高级区域；matched/explicit 默认折叠。高级选择仍使用通用 Profile 名，不显示 ToAPIs 专用开关。

- [ ] **Step 5: 实现非破坏迁移**

配置归一化顺序：

1. 有 `images.profileId`：原样保留；
2. 有 legacy 图片字段：继续映射 `legacy-openai-compatible`；
3. 无图片配置：保持 `images` undefined，让 runtime 自动 binding；
4. 保存时不得把自动 binding 写成用户显式 override；
5. 只有用户在高级设置主动选择 Profile 时才持久化 `images.profileId`。

- [ ] **Step 6: 运行 UI、迁移和类型测试**

```bash
node --import tsx --test src/renderer/__tests__/ai-image-settings.test.ts src/main/ai/__tests__/image-settings-migration.test.ts src/main/ai/__tests__/image-profiles.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add src/main/ai/config.ts src/renderer/components/ai-settings/shared.tsx src/renderer/components/ai-settings/ProviderConfigPanel.tsx src/renderer/components/ai-settings/ProviderModelsPanel.tsx src/renderer/components/ai-settings/AiSettingsModals.tsx src/main/ai/__tests__/image-settings-migration.test.ts src/renderer/__tests__/ai-image-settings.test.ts
git commit -m "feat(ai): simplify automatic image protocol settings"
```

---

### Task 16: 完成端到端回归、离线回退、体积与发布验证

**Files:**

- Modify: `src/main/ai/__tests__/image-protocol-contracts.test.ts`
- Modify: `src/main/ai/__tests__/image-final-review-regressions.test.ts`
- Modify: `src/main/ai/__tests__/image-catalog-runtime.test.ts`
- Modify: `src/main/ai/__tests__/image-architecture-invariants.test.ts`
- Modify: `docs/superpowers/specs/2026-07-30-models-dev-image-protocol-catalog-design.md` only if implementation decisions require an accurate amendment
- Create: `docs/ai-image-protocol-catalog.md`

**Interfaces:**

- Produces: 运维/贡献文档、完整自动化验收和可复现的人工验证步骤。
- Invariant: 发布验证使用本地 mock；真实供应商手测只能在用户明确执行时进行，且不能作为自动测试。

- [ ] **Step 1: 补齐系统验收测试**

`image-final-review-regressions.test.ts` 至少覆盖：

- OpenAI 同步 JSON 生成；
- OpenAI multipart 编辑；
- Gemini SDK generate/edit；
- ToAPIs-shaped async generate/edit，POST 各一次；
- 第二品牌异步字段布局；
- submit response 丢失 + lookup 找回，POST 一次；
- lookup 早期 404 保持 reconciling；
- authoritative absence 进入 safe_to_retry，但 POST 仍一次；
- no-safety response 丢失进入 unknown；
- nested `result.data[].url` 下载并形成 artifact；
- 目录损坏保留 last-known-good；
- models.dev 离线使用打包快照；
- Fake-IP、localhost HTTP、局域网 Provider Origin；
- 跨 Origin 控制 URL 只有签名 allowlist 才允许；
- 旧固定 Profile 快照跨重启恢复；
- 源码中无视频生成 surface 和供应商执行分支。

- [ ] **Step 2: 运行所有图片测试**

```bash
node --import tsx --test src/main/ai/__tests__/models-dev-catalog.test.ts src/main/ai/__tests__/image-*.test.ts src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts src/renderer/__tests__/ai-image-settings.test.ts
```

Expected: PASS；无 flaky 网络依赖。

- [ ] **Step 3: 验证 models.dev 快照**

```bash
pnpm run check:models-dev
node -e "const s=require('./src/shared/ai/data/model-specs.json'); const bytes=Buffer.byteLength(JSON.stringify(s)); console.log({schemaVersion:s.schemaVersion,providers:Object.keys(s.providers).length,models:Object.keys(s.models).length,bytes}); if(s.schemaVersion!==2||bytes>12000000) process.exit(1)"
```

Expected: schema v2，Provider/模型数非零，打包 JSON 小于 12 MB。若超限，先优化 alias/index 表示，不删除协议解析需要的 Provider、模型、模态、能力、限制、成本或状态字段。

- [ ] **Step 4: 编写贡献与诊断文档**

`docs/ai-image-protocol-catalog.md` 必须说明：

- models.dev 与 Mulby 协议目录的职责边界；
- 如何增加一个无代码 binding；
- Profile field mapping 白名单；
- sync/async/upload-reference 示例；
- `idempotency`、`lookup`、`none` 的证据要求；
- 为什么 404 在一致性窗口内不代表安全重试；
- 签名、版本、last-known-good 和回滚流程；
- 本地 mock contract 测试写法；
- 明确禁止供应商条件分支和计费探测；
- 目录发布不包含 API Key 或用户配置。

- [ ] **Step 5: 运行完整验证**

```bash
pnpm run check:models-dev
pnpm run typecheck
pnpm run lint
pnpm run test:unit
pnpm run build:bundle
git diff --check
```

Expected: 全部退出码为 0。

- [ ] **Step 6: 人工本地验收**

启动：

```bash
pnpm run dev
```

使用本地 mock 或用户自愿提供的供应商配置验证：

1. Provider 只填 Base URL、Key；
2. 刷新模型列表并选择图片模型；
3. 查看自动识别的 Profile/binding；
4. 生成角色/场景；
5. 用生成结果做漫画图片编辑；
6. 观察 task ID、provider task ID、poll、artifact 回显；
7. 模拟提交响应断开，确认供应商控制台只有一次生成；
8. 重启应用，确认任务继续轮询/下载；
9. 日志中搜索 Key、Prompt 片段和 Base64，确认没有泄漏。

真实供应商测试前必须提醒可能计费；不得为“探测协议”额外生成图片。

- [ ] **Step 7: 提交**

```bash
git add src/main/ai/__tests__/image-protocol-contracts.test.ts src/main/ai/__tests__/image-final-review-regressions.test.ts src/main/ai/__tests__/image-catalog-runtime.test.ts src/main/ai/__tests__/image-architecture-invariants.test.ts docs/ai-image-protocol-catalog.md docs/superpowers/specs/2026-07-30-models-dev-image-protocol-catalog-design.md
git commit -m "test(ai): verify image protocol catalog end to end"
```

---

## Final Acceptance Checklist

- [ ] 用户只填写 Base URL、API Key、模型即可使用已收录的同步或异步图片供应商。
- [ ] models.dev v2 保留 Provider、输入/输出模态、能力、限制、成本、状态和日期元数据。
- [ ] 图片输出模态不会被误判成聊天视觉输入，也不会单独决定图片协议。
- [ ] 签名目录同时版本化 Profile 和 bindings，失败时保留 last-known-good。
- [ ] binding 匹配是确定性的；同分冲突不静默选择。
- [ ] 声明式 mapping 无任意脚本、正则、表达式或鉴权覆盖能力。
- [ ] ToAPIs 只出现在 binding 数据、fixture、测试和文档，不出现在通用执行分支。
- [ ] ToAPIs-shaped generate/edit 可轮询 `result.data[].url` 并回显 artifact。
- [ ] 第二个不同字段布局的供应商复用相同 adapter。
- [ ] 强幂等重试复用同一 task/correlation ID。
- [ ] lookup 能找回原任务，且 submit 计数保持 1。
- [ ] 一致性窗口内 404 不进入 `safe_to_retry`。
- [ ] 无权威不存在证据时进入 `unknown`，不自动重提。
- [ ] HTTP 2xx 响应结构不匹配使用 `protocol_response_mismatch`，不是 `submit_ambiguous`。
- [ ] Profile/binding/凭据 generation/诊断对运行任务固定，目录更新不改变旧任务。
- [ ] Fake-IP、HTTP、localhost、局域网和自建 Provider 不需要额外安全确认。
- [ ] API Key 不跨 Origin 转发；控制 Origin 只接受用户 Provider 或签名 allowlist。
- [ ] 旧配置、旧数据库和旧任务快照均能无损加载。
- [ ] `mulby.ai.images.generate/edit` 调用形态保持兼容。
- [ ] 图片模块没有视频生成类型、配置或执行路径。
- [ ] `pnpm run check:models-dev`、typecheck、lint、unit tests、bundle build 和 `git diff --check` 全部通过。

## Execution Notes

- 每完成一个 Task 都先运行该 Task 的聚焦测试并提交，避免把数据层、执行器、状态机和 UI 混成不可审查的大提交。
- 若实施中发现某供应商需要新的通用 transform，暂停该 binding，先为 transform 写跨两个供应商的通用性测试，再扩展 Mulby 发版代码；不得把供应商脚本塞入目录。
- 若官方文档只描述提交而未提供可验证恢复接口，`submissionSafety` 必须是 `none`；业务 ID 字段本身不等于存在恢复保证。
- 若 models.dev v2 快照体积或启动耗时超标，优化序列化和懒加载，不退回只保留三个 bit flags 的旧格式。
- 真实供应商的 API Key、费用记录和 Excel 日志不进入 fixture、源码、commit 或测试输出。
