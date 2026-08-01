# Mulby AI 图片任务中心 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在系统设置的 AI 配置中心增加独立“AI 图片任务”页面，让用户跨插件查看实时进度与历史详情，确认后取消或重试任务，并按可选范围和敏感内容生成 ZIP 记录包。

**Architecture:** 保留现有 `images.tasks` 的 owner-scoped 插件接口，在宿主图片平台内增加只允许 app renderer 调用的 `images.systemTasks` 查询与导出服务。系统摘要由 SQLite 做状态、搜索和游标分页，完整请求、来源 URL 与图片内容仅在详情或显式导出时读取；ZIP 在主进程流式写入由原生保存对话框选定的目标。React 子页面先建立全局事件订阅再读取列表，并以轮询做降级和校准。

**Tech Stack:** TypeScript 5、Electron 41、React 19、SQLite、Node.js test runner + `tsx`、Sharp、Archiver 8、Tailwind CSS。

## Global Constraints

- 只处理 `mulby.ai.images` 的图片生成与编辑任务；不得增加视频或音频任务类型、状态机、接口或 UI。
- 普通插件继续只能读取、订阅、取消和重试自己的图片任务；系统查询、缩略图和导出 handler 必须拒绝 plugin、utility process 与 untrusted caller。
- 不改变提交、轮询、恢复、取消、重试与计费风险语义；不得新增自动重试或自动重新提交。
- 所有重试都必须经用户确认；`unknown`、`submit_ambiguous` 或 `billed='unknown'` 必须传 `confirmBillableRisk=true`。
- 列表查询不得解密 `request_encrypted`、`profile_snapshot_encrypted` 或 `output_sources_encrypted`。
- 新增 `output_sources_encrypted` 只保存最终 Provider 输出 URL 列表；不得保存 Base64、Authorization、Cookie、请求 header、轮询 URL、取消 URL或 Profile 快照副本。
- Prompt、Base64、来源 URL、图片二进制默认不导出；只有用户主动勾选并确认敏感数据提示后才允许写入 ZIP。
- ZIP entry 只能由任务 ID、artifact ID 与 MIME 映射生成；不得使用 Provider 文件名、URL path 或本地绝对路径。
- v1 不提供删除、批量删除或清理图片任务历史的 UI。
- 页面错误、日志和导出错误不得包含 API Key、Authorization、Base64 正文或完整签名 URL。
- 每个任务遵循 RED → GREEN → REFACTOR；聚焦测试通过后才提交该任务。

## Verified Dependency Fact

2026-08-01 已核对 [Archiver 官方 npm 页面](https://www.npmjs.com/package/archiver)：8.0.0 提供 Node stream ZIP 写入、`append`、`file` 和 `finalize` 接口；计划固定使用 `archiver@^8.0.0` 与 `@types/archiver@^8.0.0`。

---

## File Structure Map

### 共享契约

- Modify: `src/shared/types/ai.ts` — 系统任务摘要、详情、事件页、预览、导出选择和结果类型；在 `images.systemTasks` 下声明 app-only API。

### 主进程数据与服务

- Modify: `src/main/ai/images/task-store.ts` — 系统级筛选/搜索、事件分页、artifact 精确读取、`output_sources_encrypted` 字段。
- Modify: `src/main/db/index.ts` — schema v2 → v3 增量迁移。
- Modify: `src/main/ai/images/task-service.ts` — 最终输出 URL 加密快照保留。
- Create: `src/main/ai/images/system-task-service.ts` — 系统摘要、详情、事件页、缩略图和导出选择快照。
- Create: `src/main/ai/images/system-task-export.ts` — 导出预览、manifest 流和 ZIP 原子写入。
- Modify: `src/main/ai/images/bootstrap.ts` — 构造并暴露 `systemTasks` 服务。

### IPC 与 preload

- Modify: `src/main/ipc/ai-image-tasks.ts` — app-only system task handlers 与专用保存对话框回调。
- Modify: `src/main/ipc/ai.ts` — 注入有父窗口的原生 ZIP 保存对话框。
- Modify: `src/preload/apis/ai.ts` — 路由 `images.systemTasks` 调用。

### 系统页导航

- Create: `src/shared/system-page-route.ts` — 系统页 ID、标题和简单 renderer event 的纯路由定义。
- Modify: `src/main/services/system-page-window-manager.ts` — `ai-image-tasks` route、标题与事件。
- Modify: `src/main/ipc/system-page.ts` — 允许新系统页 ID。
- Modify: `src/preload/apis/app-plugin-api.ts` — 新系统页 route 与 `onOpenAiImageTasks`。
- Modify: `src/shared/types/electron.d.ts` — renderer 的系统页与 app event 类型。
- Modify: `src/renderer/App.tsx` — lazy view、ViewMode、route 解析与返回关系。
- Modify: `src/renderer/components/AiSettingsView.tsx`
- Modify: `src/renderer/components/ai-settings/AiSettingsHeader.tsx`
- Modify: `src/renderer/components/ai-settings/useAiSettingsViewModel.ts` — AI 配置中心右上角入口。

### 图片任务页面

- Create: `src/renderer/components/AiImageTasksView.tsx` — 页面壳与整体编排。
- Create: `src/renderer/components/ai-image-tasks/state.ts` — 状态分组、事件合并和计费风险纯函数。
- Create: `src/renderer/components/ai-image-tasks/useAiImageTasksViewModel.ts` — 订阅、分页、详情、轮询和 action orchestration。
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskFilters.tsx`
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskList.tsx`
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskDetail.tsx`
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskExportDialog.tsx`
- Create: `src/renderer/components/ai-image-tasks/shared.tsx` — 状态文案、徽标和格式化组件。

### 测试与文档

- Modify: `src/main/ai/__tests__/image-task-store.test.ts`
- Modify: `src/main/ai/__tests__/image-task-lifecycle.test.ts`
- Create: `src/main/ai/__tests__/image-system-task-service.test.ts`
- Create: `src/main/ai/__tests__/image-system-task-export.test.ts`
- Modify: `src/main/ipc/__tests__/ai-image-tasks.test.ts`
- Modify: `src/preload/apis/__tests__/ai-images-api.test.ts`
- Create: `src/main/services/__tests__/ai-image-task-system-page.test.ts`
- Create: `src/renderer/__tests__/ai-image-task-center-state.test.ts`
- Create: `src/renderer/__tests__/ai-image-task-center-ui.test.ts`
- Modify: `docs/apis/ai.md` — 明确 `systemTasks` 只供 Mulby 系统 UI 使用，插件调用会被拒绝。

## Dependency Order

```text
Task 1 ─┬→ Task 3 → Task 4 ─┬→ Task 8 → Task 9
        │         │         │
Task 2 ─┴─────────┴→ Task 5 → Task 6 ┘

Task 7 ─────────────────────→ Task 9

Tasks 1–9 → Task 10
```

---

### Task 1: 建立系统任务筛选、搜索与游标分页

**Files:**

- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ai/images/task-store.ts`
- Modify: `src/main/ai/__tests__/image-task-store.test.ts`

**Interfaces:**

- Produces: `AiImageSystemTaskGroup`、`AiImageSystemTaskListInput`、`ImageTaskStore.listSystem()`。
- `listSystem()` consumes normalized group/query plus decoded `beforeCreatedAt` and `beforeTaskId`; it never decrypts blobs.
- Later tasks use the exact group names `all | active | completed | failed_or_blocked | billing_risk`.

- [ ] **Step 1: 写系统查询 RED 测试**

在 `image-task-store.test.ts` 增加 fixture helper，插入不同 owner、状态、billed、provider、model、clientTag 和同毫秒创建时间的任务，然后加入以下核心断言：

```ts
function insertTask(
  store: ImageTaskStore,
  input: {
    taskId: string
    ownerPluginId: string
    state: AiImageTaskState
    providerId: string
    model?: string
    clientTag?: string
    billed?: 'yes' | 'no' | 'unknown'
  }
): void {
  store.insert({
    taskId: input.taskId,
    correlationId: input.taskId,
    ownerPluginId: input.ownerPluginId,
    clientTag: input.clientTag,
    operation: 'generate',
    model: input.model || 'image-model',
    providerId: input.providerId,
    profileId: 'openai-images',
    profileVersion: '1',
    profileSnapshotEncrypted: Buffer.from('profile'),
    adapterId: 'openai-images',
    adapterVersion: '1',
    requestEncrypted: Buffer.from('request'),
    requestSummaryJson: '{}',
    billed: input.billed || 'no'
  })
  if (input.state !== 'queued') {
    assert.equal(store.transition(input.taskId, ['queued'], {
      state: input.state,
      billed: input.billed || 'no'
    }), true)
  }
}

it('filters and searches global image tasks in stable keyset order', () => {
  const db = new DatabaseSync(':memory:')
  let now = 1_000
  const store = new ImageTaskStore(db, { now: () => now })
  insertTask(store, { taskId: 'run-b', ownerPluginId: 'manga', state: 'running', providerId: 'vibe' })
  insertTask(store, { taskId: 'run-a', ownerPluginId: 'other', state: 'running', providerId: 'toapis' })
  now = 2_000
  insertTask(store, { taskId: 'risk', ownerPluginId: 'manga', state: 'failed', billed: 'unknown', model: 'gemini-image' })

  assert.deepEqual(
    store.listSystem({ group: 'active', limit: 10 }).map((task) => task.taskId),
    ['run-b', 'run-a']
  )
  assert.deepEqual(
    store.listSystem({ group: 'billing_risk', query: 'GEMINI', limit: 10 }).map((task) => task.taskId),
    ['risk']
  )
  assert.deepEqual(
    store.listSystem({
      group: 'active',
      limit: 10,
      beforeCreatedAt: 1_000,
      beforeTaskId: 'run-b'
    }).map((task) => task.taskId),
    ['run-a']
  )
})
```

测试还要逐项证明搜索覆盖 `task_id`、`owner_plugin_id`、`model`、`provider_id` 和 `client_tag`，并证明插件现有 `store.list({ ownerPluginId: 'manga' })` 仍看不到其他 owner。

- [ ] **Step 2: 运行聚焦测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts
```

Expected: FAIL，`listSystem` 和系统分组类型尚不存在。

- [ ] **Step 3: 定义共享查询类型和固定状态集合**

在 `src/shared/types/ai.ts` 增加：

```ts
export type AiImageSystemTaskGroup =
  | 'all'
  | 'active'
  | 'completed'
  | 'failed_or_blocked'
  | 'billing_risk'

export interface AiImageSystemTaskListInput {
  group?: AiImageSystemTaskGroup
  query?: string
  limit?: number
  cursor?: string
}
```

在 `task-store.ts` 导出不可变状态映射，供 SQL 查询和 renderer 测试共享语义：

```ts
export const IMAGE_SYSTEM_TASK_GROUP_STATES = {
  active: [
    'queued', 'preparing', 'submitting', 'submitted',
    'running', 'cancelling', 'downloading', 'reconciling'
  ],
  completed: ['completed'],
  failed_or_blocked: ['failed', 'blocked', 'cancelled'],
  billing_risk: ['unknown', 'safe_to_retry']
} as const satisfies Record<
  Exclude<AiImageSystemTaskGroup, 'all'>,
  readonly AiImageTaskState[]
>
```

- [ ] **Step 4: 实现参数化 DB-side 查询**

给 `ImageTaskStore` 增加：

```ts
listSystem(input: {
  group?: AiImageSystemTaskGroup
  query?: string
  limit?: number
  beforeCreatedAt?: number
  beforeTaskId?: string
}): ImageTaskRecord[]
```

实现时遵守以下具体 SQL 规则：

```ts
const search = input.query?.trim().slice(0, 200).toLowerCase()
const escaped = search?.replace(/[\\%_]/g, '\\$&')

// billing_risk: state 风险或 billed 未知；其他组只使用 state IN (...)
clauses.push("(state IN ('unknown', 'safe_to_retry') OR billed = 'unknown')")

clauses.push(`(
  LOWER(task_id) LIKE ? ESCAPE '\\' OR
  LOWER(owner_plugin_id) LIKE ? ESCAPE '\\' OR
  LOWER(model) LIKE ? ESCAPE '\\' OR
  LOWER(provider_id) LIKE ? ESCAPE '\\' OR
  LOWER(COALESCE(client_tag, '')) LIKE ? ESCAPE '\\'
)`)
```

继续使用 `(created_at < ? OR (created_at = ? AND task_id < ?))` 和 `ORDER BY created_at DESC, task_id DESC`；limit 必须夹在 `1..101`，以兼容上层读取一条额外记录判断 next cursor。

- [ ] **Step 5: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts
```

Expected: PASS，包括 legacy owner 隔离、搜索、billing risk 和同毫秒游标测试。

- [ ] **Step 6: 提交 Task 1**

```bash
git add src/shared/types/ai.ts src/main/ai/images/task-store.ts src/main/ai/__tests__/image-task-store.test.ts
git commit -m "feat(ai): add system image task queries"
```

---

### Task 2: 迁移 schema v3 并保留加密输出来源

**Files:**

- Modify: `src/main/db/index.ts`
- Modify: `src/main/ai/images/task-store.ts`
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/__tests__/helpers/image-task-harness.ts`
- Modify: `src/main/ai/__tests__/image-task-store.test.ts`
- Modify: `src/main/ai/__tests__/image-task-lifecycle.test.ts`

**Interfaces:**

- Produces: nullable `ImageTaskRecord.outputSourcesEncrypted` 与 `ImageTaskStore.setOutputSources(taskId, value)`。
- The encrypted payload is exactly JSON `string[]` containing only final `AdapterImageOutput.url` values.
- Task 3 and Task 5 decrypt this field; no other URL field is used as an export source.

- [ ] **Step 1: 写迁移与持久化 RED 测试**

在 `image-task-store.test.ts` 的 legacy schema 测试中加入：

```ts
assert.equal(columns.includes('output_sources_encrypted'), true)
assert.equal(store.get('legacy-task')?.outputSourcesEncrypted, undefined)

store.setOutputSources('legacy-task', Buffer.from('encrypted-urls'))
assert.equal(
  store.get('legacy-task')?.outputSourcesEncrypted?.toString(),
  'encrypted-urls'
)
```

在 `image-task-lifecycle.test.ts` 增加两个场景：

```ts
it('retains encrypted final output URLs after artifacts complete', async () => {
  const harness = createImageTaskHarness()
  harness.onSubmit = () => ({
    kind: 'completed',
    outputs: [{ url: 'https://cdn.example/signed.png?token=secret' }]
  })
  await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
  const record = harness.store.get(harness.taskId)
  assert.deepEqual(
    JSON.parse(harness.codec.decrypt(record!.outputSourcesEncrypted!)),
    ['https://cdn.example/signed.png?token=secret']
  )
  assert.equal(record?.resultUrlEncrypted, undefined)
  assert.doesNotMatch(
    harness.dumpDatabaseText(),
    /cdn\.example|signed\.png|token=secret/
  )
})

it('does not duplicate inline Base64 in the output source snapshot', async () => {
  const harness = createImageTaskHarness()
  harness.onSubmit = () => ({
    kind: 'completed',
    outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
  })
  await harness.service.submit(harness.request, { ownerPluginId: 'plugin-a' })
  assert.deepEqual(
    JSON.parse(harness.codec.decrypt(
      harness.store.get(harness.taskId)!.outputSourcesEncrypted!
    )),
    []
  )
})
```

在 `ImageTaskHarness` interface 和返回对象中暴露现有测试 codec：

```ts
codec: ImageSecretCodec
```

这只是测试能力，用于证明持久化 payload 的精确内容；生产接口不暴露 codec。

同时把 `hex(output_sources_encrypted) AS output_sources_encrypted` 加入 `dumpDatabaseText()` 的 SELECT，确保上面的断言确实覆盖新增列，而不是漏查该列。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-task-lifecycle.test.ts
```

Expected: FAIL，字段和 setter 尚不存在。

- [ ] **Step 3: 增加 schema 字段和 record 映射**

在 `ai_image_tasks` 建表 SQL 中加入：

```sql
output_sources_encrypted BLOB,
```

把字段加入 `ImageTaskRecord`、`taskFromRow()`，并在 `ImageTaskStore` 构造函数中用 `PRAGMA table_info(ai_image_tasks)` 做幂等升级：

```ts
if (!columns.includes('output_sources_encrypted')) {
  this.db.exec(
    'ALTER TABLE ai_image_tasks ADD COLUMN output_sources_encrypted BLOB'
  )
}
```

setter 只按 task ID 更新，不改变 state/revision，避免生成多余任务事件：

```ts
setOutputSources(taskId: string, encrypted: Buffer): boolean {
  const result = this.db.prepare(
    `UPDATE ai_image_tasks
     SET output_sources_encrypted = ?, updated_at = ?
     WHERE task_id = ?`
  ).run(encrypted, this.now(), taskId)
  return Number(result.changes || 0) === 1
}
```

- [ ] **Step 4: 把主数据库版本升级到 v3**

在 `src/main/db/index.ts` 把 `LATEST_SCHEMA_VERSION` 改为 `3`。v2 创建完成后把 `currentSchemaVersion` 明确设为 `2`，再执行幂等 v3 migration；fresh database 因建表 SQL 已含新列而跳过 ALTER，但仍设置 `user_version=3`：

```ts
if (currentSchemaVersion < 2) {
  db.exec(IMAGE_TASK_SCHEMA_SQL)
  db.pragma('user_version = 2')
  currentSchemaVersion = 2
  log.info('[DB] Schema 迁移完成: v1 → v2 (增加 AI 图片任务与附件表)')
}

if (currentSchemaVersion < 3) {
  const taskColumns = db.prepare('PRAGMA table_info(ai_image_tasks)')
    .all()
    .map((row) => String((row as { name: string }).name))
  if (!taskColumns.includes('output_sources_encrypted')) {
    db.exec(
      'ALTER TABLE ai_image_tasks ADD COLUMN output_sources_encrypted BLOB'
    )
  }
  db.pragma('user_version = 3')
  currentSchemaVersion = 3
  log.info('[DB] Schema 迁移完成: v2 → v3 (保留 AI 图片输出来源快照)')
}
```

- [ ] **Step 5: 在 artifact 落盘前保存 URL 快照**

在 `ImageTaskService.completeOutputs()` 的 existing-artifact early return 之前执行：

```ts
const sourceUrls = outputs
  .map((output) => output.url?.trim())
  .filter((url): url is string => Boolean(url))

if (outputs.length > 0) {
  const encrypted = this.deps.codec.encrypt(
    JSON.stringify([...new Set(sourceUrls)])
  )
  if (!this.deps.store.setOutputSources(record.taskId, encrypted)) {
    throw new Error(`Image task not found: ${record.taskId}`)
  }
}
```

有最终输出但全部为 Base64 时保存加密 `[]`，不保存 Base64 本身。这样新任务可明确报告 `provider_returned_no_urls`，而升级前 completed task 的 NULL 才报告 `historical_source_not_retained`。

不要从 `handle.resultUrl`、`statusUrlEncrypted` 或 `resultUrlEncrypted` 复制 URL；后者继续只作为任务恢复和待下载临时状态，并在完成后清理。

- [ ] **Step 6: 运行聚焦测试和 typecheck**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-task-lifecycle.test.ts
pnpm run typecheck
```

Expected: 两条命令均 PASS。

- [ ] **Step 7: 提交 Task 2**

```bash
git add src/main/db/index.ts src/main/ai/images/task-store.ts src/main/ai/images/task-service.ts src/main/ai/__tests__/helpers/image-task-harness.ts src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-task-lifecycle.test.ts
git commit -m "feat(ai): retain encrypted image output sources"
```

---

### Task 3: 建立系统摘要、详情、事件页和安全缩略图服务

**Files:**

- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ai/images/task-store.ts`
- Create: `src/main/ai/images/system-task-service.ts`
- Modify: `src/main/ai/images/bootstrap.ts`
- Create: `src/main/ai/__tests__/image-system-task-service.test.ts`

**Interfaces:**

- Consumes: `ImageTaskStore.listSystem()`、`ImageTaskService.get()`、`ImageSecretCodec`、`AttachmentStoreLike`。
- Produces: `ImageSystemTaskService.list/getDetail/listEvents/getArtifactPreview`。
- `getArtifactPreview` returns a maximum 512×512 WebP data URL and never returns a local path.

- [ ] **Step 1: 定义系统 DTO**

在 `src/shared/types/ai.ts` 增加以下精确契约：

```ts
export interface AiImageSystemTaskSummary extends AiImageTask {
  ownerPluginId: string
  providerId: string
  profileId: string
  profileVersion: string
  bindingId?: string
  adapter: { id: string; version: string }
  resolution?: ImageProtocolResolutionDiagnostic
}

export type AiImageSystemTaskUnavailableReason =
  | 'historical_source_not_retained'
  | 'provider_returned_no_urls'
  | 'task_not_completed'
  | 'decrypt_failed'

export interface AiImageSystemTaskDetail
  extends AiImageSystemTaskSummary {
  fullRequest?: AiImageRequest
  fullRequestUnavailableReason?: 'decrypt_failed'
  lifecycle?: AiImageCapabilities['lifecycle']
  sourceExport: {
    available: boolean
    urlCount: number
    unavailableReason?: AiImageSystemTaskUnavailableReason
  }
}

export interface AiImageSystemTaskEvent {
  eventId: string
  taskId: string
  revision: number
  type: AiImageTaskEvent['type']
  state: AiImageTaskState
  progress?: number
  preview?: {
    available: boolean
    index?: number
    mimeType?: string
  }
  artifact?: AiImageArtifact
  error?: AiImageTaskError
  usage?: AiImageUsage
  timestamp: number
}

export interface AiImageSystemTaskEventPage {
  events: AiImageSystemTaskEvent[]
  nextCursor?: string
}

export interface AiImageArtifactPreview {
  artifactId: string
  mimeType: 'image/webp'
  width?: number
  height?: number
  dataUrl: string
}
```

- [ ] **Step 2: 写服务 RED 测试**

在新测试中使用内存 SQLite、测试 codec 和真实 1×1 PNG attachment fixture，覆盖：

```ts
it('lists cross-owner summaries without decrypting requests', async () => {
  const fixture = await createSystemTaskFixture()
  fixture.codec.failOnDecrypt = true
  const page = fixture.systemTasks.list({ group: 'all', limit: 20 })
  assert.deepEqual(page.tasks.map((task) => task.ownerPluginId), ['plugin-b', 'plugin-a'])
  assert.equal(fixture.codec.decryptCalls, 0)
})

it('decrypts details lazily and paginates sanitized events', async () => {
  const fixture = await createSystemTaskFixture()
  const detail = fixture.systemTasks.getDetail({ taskId: 'task-a' })
  assert.equal(detail?.fullRequest?.prompt, 'draw secret prompt')
  assert.equal(detail?.ownerPluginId, 'plugin-a')
  const first = fixture.systemTasks.listEvents({ taskId: 'task-a', limit: 1 })
  assert.equal(first.events.length, 1)
  assert.ok(first.nextCursor)
  assert.doesNotMatch(JSON.stringify(first), /data:image|base64/)
})

it('returns only a bounded system thumbnail for a task artifact', async () => {
  const fixture = await createSystemTaskFixture()
  const preview = await fixture.systemTasks.getArtifactPreview({
    taskId: 'task-a', artifactId: 'artifact-a'
  })
  assert.equal(preview.mimeType, 'image/webp')
  assert.match(preview.dataUrl, /^data:image\/webp;base64,/)
})
```

另加断言：不存在/不属于 task 的 artifact 返回稳定错误；旧 completed task 无快照时返回 `historical_source_not_retained`；Base64-only 新任务返回 `provider_returned_no_urls`；详情解密失败仍返回公开摘要。

- [ ] **Step 3: 运行服务测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-system-task-service.test.ts
```

Expected: FAIL，系统服务和 DTO 尚不存在。

- [ ] **Step 4: 增加事件页和 artifact 精确查询**

给 `ImageTaskStore` 增加：

```ts
listEventsPage(input: {
  taskId: string
  afterRevision?: number
  limit: number
}): ImageTaskEventRecord[]

getArtifact(taskId: string, artifactId: string): ImageArtifactRecord | null
```

事件 SQL 使用 `revision > ? ORDER BY revision ASC LIMIT ?`，limit 夹在 `1..101`。事件 cursor 使用现有 base64url 思路编码 `{ revision: number }`，不接受 renderer 传 SQL offset。

- [ ] **Step 5: 实现 `ImageSystemTaskService`**

构造器和公开方法固定为：

```ts
export class ImageSystemTaskService {
  constructor(private readonly deps: {
    store: ImageTaskStore
    tasks: ImageTaskService
    codec: ImageSecretCodec
    attachmentStore: AttachmentStoreLike
  }) {}

  list(input?: AiImageSystemTaskListInput): {
    tasks: AiImageSystemTaskSummary[]
    nextCursor?: string
  }
  getDetail(input: { taskId: string }): AiImageSystemTaskDetail | null
  listEvents(input: {
    taskId: string
    cursor?: string
    limit?: number
  }): AiImageSystemTaskEventPage
  getArtifactPreview(input: {
    taskId: string
    artifactId: string
  }): Promise<AiImageArtifactPreview>
}
```

`list()` 先取 `limit + 1` records，再对每条用 `tasks.get(taskId, { ownerPluginId: '__app__' })` 构造 summary。`getDetail()` 分别 try/catch 解密 request 与 Profile snapshot；只从 Profile 返回 `capabilities.lifecycle`，不返回 endpoint/header/profile 原文。协议诊断只解析已脱敏的 `resolutionDiagnosticJson`。

`listEvents()` 把持久化 payload 映射到独立的 `AiImageSystemTaskEvent`，preview 只返回 `{ available, index, mimeType }`，绝不伪造 `AiImagePreview.image`。解析 `outputSourcesEncrypted` 时只接受最多 100 个非空字符串组成的 JSON array；格式错误返回 `decrypt_failed`，不得把 payload 或 URL写入错误消息。

`getArtifactPreview()` 必须先用 `store.getArtifact(taskId, artifactId)` 确认关系，再按 record 的真实 owner 调用 `attachmentStore.read()`，最后执行：

```ts
const image = sharp(content).rotate().resize({
  width: 512,
  height: 512,
  fit: 'inside',
  withoutEnlargement: true
})
const { data, info } = await image.webp({ quality: 80 }).toBuffer({
  resolveWithObject: true
})
```

只返回 `data:image/webp;base64,...`；错误消息只包含 task/artifact ID，不包含路径。

- [ ] **Step 6: 在图片平台中构造服务**

把 `ImagePlatform` 扩展为：

```ts
export interface ImagePlatform {
  store: ImageTaskStore
  tasks: ImageTaskService
  systemTasks: ImageSystemTaskService
  worker: ImageTaskWorker
  // existing members unchanged
}
```

在 `createImagePlatform()` 创建 `tasks` 后用同一个 store、codec 和 attachmentStore 创建 `systemTasks` 并返回。

- [ ] **Step 7: 运行聚焦测试**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-system-task-service.test.ts src/main/ai/__tests__/image-task-store.test.ts
pnpm run typecheck
```

Expected: PASS；列表测试的 decrypt call 仍为 0。

- [ ] **Step 8: 提交 Task 3**

```bash
git add src/shared/types/ai.ts src/main/ai/images/task-store.ts src/main/ai/images/system-task-service.ts src/main/ai/images/bootstrap.ts src/main/ai/__tests__/image-system-task-service.test.ts
git commit -m "feat(ai): add system image task detail service"
```

---

### Task 4: 暴露 app-only systemTasks IPC 与 preload API

**Files:**

- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ipc/ai-image-tasks.ts`
- Modify: `src/preload/apis/ai.ts`
- Modify: `src/main/ipc/__tests__/ai-image-tasks.test.ts`
- Modify: `src/preload/apis/__tests__/ai-images-api.test.ts`

**Interfaces:**

- Produces IPC: `ai:images:system-tasks:list|get-detail|list-events|artifact-preview`.
- Produces renderer API: `window.mulby.ai.images.systemTasks`.
- All handlers resolve caller from `event.sender`; no input includes `ownerPluginId`.

- [ ] **Step 1: 写权限与路由 RED 测试**

给 `ai-image-tasks.test.ts` 增加一个表驱动测试：

```ts
for (const channel of [
  'ai:images:system-tasks:list',
  'ai:images:system-tasks:get-detail',
  'ai:images:system-tasks:list-events',
  'ai:images:system-tasks:artifact-preview'
]) {
  caller = { source: 'plugin', pluginId: 'manga' }
  await assert.rejects(
    () => handlers.get(channel)!({ sender: sender() }, {}),
    /system UI/
  )
  caller = { source: 'untrusted' }
  await assert.rejects(
    () => handlers.get(channel)!({ sender: sender() }, {}),
    /system UI/
  )
}

caller = { source: 'app' }
await handlers.get('ai:images:system-tasks:list')!(
  { sender: sender() },
  { group: 'active', query: 'manga' }
)
assert.deepEqual(systemListInputs, [
  { group: 'active', query: 'manga' }
])
```

给 preload 测试断言四个方法精确映射到上述 channel，且 listener 数量仍由现有 `tasks.onEvent` 单例管理。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
```

Expected: FAIL，handlers 与 API 尚不存在。

- [ ] **Step 3: 声明 app-only API**

在 `AiApi['images']` 下增加：

```ts
systemTasks: {
  /** Mulby system UI only; plugin and untrusted callers are rejected. */
  list: (input?: AiImageSystemTaskListInput) => Promise<{
    tasks: AiImageSystemTaskSummary[]
    nextCursor?: string
  }>
  getDetail: (input: { taskId: string }) =>
    Promise<AiImageSystemTaskDetail | null>
  listEvents: (input: {
    taskId: string
    cursor?: string
    limit?: number
  }) => Promise<AiImageSystemTaskEventPage>
  getArtifactPreview: (input: {
    taskId: string
    artifactId: string
  }) => Promise<AiImageArtifactPreview>
}
```

- [ ] **Step 4: 注册严格 caller guard**

在 `ai-image-tasks.ts` 加入并复用：

```ts
function assertImageSystemUiCaller(caller: IpcCallerInfo): void {
  if (caller.source !== 'app') {
    throw new Error(
      '[AI Images] System task data is available only to the system UI'
    )
  }
}
```

每个 system handler 第一条业务语句都调用 guard，再调用 `getPlatform().systemTasks`。不要调用 `resolveImageOwner()`，不要从 request 接受 owner。

- [ ] **Step 5: 路由 preload 方法**

在 `createAiApi()` 的 `images` 中增加 `systemTasks` 对象，直接 invoke 四个固定 channel。不要增加新的事件 listener；实时事件继续使用现有 `images.tasks.subscribe/onEvent`。

- [ ] **Step 6: 运行权限、preload 与 typecheck**

Run:

```bash
node --import tsx --test src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
pnpm run typecheck
```

Expected: PASS；plugin 与 untrusted 对四个接口全部被拒绝。

- [ ] **Step 7: 提交 Task 4**

```bash
git add src/shared/types/ai.ts src/main/ipc/ai-image-tasks.ts src/preload/apis/ai.ts src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
git commit -m "feat(ai): expose app-only image task APIs"
```

---

### Task 5: 实现导出选择、预览与流式 ZIP 核心

**Files:**

- Modify: `package.json`
- Modify: `pnpm-lock.yaml`
- Modify: `src/shared/types/ai.ts`
- Create: `src/main/ai/images/system-task-export.ts`
- Modify: `src/main/ai/images/system-task-service.ts`
- Modify: `src/main/ai/images/bootstrap.ts`
- Create: `src/main/ai/__tests__/image-system-task-export.test.ts`

**Interfaces:**

- Consumes: system task store/service, codec and attachmentStore; export start resolves a fixed `{ records, missingTaskIds }` snapshot.
- Produces: `previewExport(selection)` and `exportArchiveTo(request, destinationPath)` on `ImageSystemTaskService`.
- ZIP archive contains `manifest.json` plus optional `images/<taskId>/<artifactId>.<ext>` entries.

- [ ] **Step 1: 安装固定 ZIP 依赖**

Run:

```bash
pnpm add archiver@^8.0.0
pnpm add -D @types/archiver@^8.0.0
```

Expected: `package.json` 和 `pnpm-lock.yaml` 只增加 Archiver 及其解析依赖。

- [ ] **Step 2: 定义导出契约**

在 `src/shared/types/ai.ts` 增加：

```ts
export type AiImageTaskExportScope =
  | { kind: 'current'; taskId: string }
  | { kind: 'selected'; taskIds: string[] }
  | { kind: 'filtered'; group?: AiImageSystemTaskGroup; query?: string }
  | { kind: 'all' }

export interface AiImageTaskExportContents {
  prompt: boolean
  base64: boolean
  sourceUrls: boolean
  imageBinary: boolean
}

export interface AiImageTaskExportSelection {
  scope: AiImageTaskExportScope
  contents: AiImageTaskExportContents
}

export interface AiImageTaskExportPreview {
  taskCount: number
  artifactCount: number
  sourceUrlCount: number
  unavailableSourceTaskCount: number
  missingTaskIds: string[]
  sensitiveKinds: Array<'prompt' | 'base64' | 'sourceUrls' | 'imageBinary'>
}

export interface AiImageTaskExportRequest
  extends AiImageTaskExportSelection {
  confirmSensitive: boolean
}

export type AiImageTaskExportResult =
  | { cancelled: true }
  | {
      cancelled: false
      fileName: string
      taskCount: number
      artifactCount: number
      bytesWritten: number
    }
```

- [ ] **Step 3: 写四种范围和敏感内容 RED 测试**

在 `image-system-task-export.test.ts` 用临时目录、真实 Archiver 与 `extract-zip` 覆盖：

```ts
it('exports a safe metadata-only manifest by default', async () => {
  const fixture = await createExportFixture()
  const target = join(fixture.tempDir, 'metadata.zip')
  await fixture.systemTasks.exportArchiveTo({
    scope: { kind: 'current', taskId: 'task-a' },
    contents: {
      prompt: false,
      base64: false,
      sourceUrls: false,
      imageBinary: false
    },
    confirmSensitive: false
  }, target)

  const manifest = await fixture.readManifest(target)
  assert.equal(manifest.tasks[0].request.prompt, undefined)
  assert.equal(manifest.tasks[0].sourceUrls, undefined)
  assert.equal(manifest.tasks[0].artifacts[0].base64, undefined)
  assert.doesNotMatch(JSON.stringify(manifest), /api-key|authorization|secret-root/i)
})

it('exports explicitly selected sensitive fields and binary entries', async () => {
  const fixture = await createExportFixture()
  const target = join(fixture.tempDir, 'full.zip')
  await fixture.systemTasks.exportArchiveTo({
    scope: { kind: 'selected', taskIds: ['task-a', 'task-b'] },
    contents: {
      prompt: true,
      base64: true,
      sourceUrls: true,
      imageBinary: true
    },
    confirmSensitive: true
  }, target)

  const entries = await fixture.extract(target)
  const manifest = JSON.parse(await readFile(entries.manifest, 'utf8'))
  assert.equal(manifest.tasks[0].request.prompt, 'draw secret prompt')
  assert.match(manifest.tasks[0].artifacts[0].base64, /^[A-Za-z0-9+/]+=*$/)
  assert.match(manifest.tasks[0].sourceUrls.values[0], /^https:\/\/cdn\.example/)
  assert.ok(entries.names.includes('images/task-a/artifact-a.png'))
})
```

还要分别验证 `filtered` 会导出数据库中全部匹配项而非首屏、`all` 会固定导出开始时的 task ID snapshot、未确认敏感选项会拒绝、历史 URL 写 `historical_source_not_retained`、artifact 缺失只记录该项错误、ZIP 内无 `..` 和绝对路径、目标写入失败后 `.tmp-*` 文件被清理。

- [ ] **Step 4: 运行导出测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-system-task-export.test.ts
```

Expected: FAIL，导出类型与服务尚不存在。

- [ ] **Step 5: 实现选择快照和预览**

在 `system-task-export.ts` 实现 `resolveSelection()`，返回值固定为：

```ts
interface ResolvedImageTaskExportSelection {
  records: ImageTaskRecord[]
  missingTaskIds: string[]
}
```

选择规则必须固定：

```ts
switch (selection.scope.kind) {
  case 'current':
    return resolveExplicitIds([selection.scope.taskId])
  case 'selected':
    return resolveExplicitIds(selection.scope.taskIds.slice(0, 10_000))
  case 'filtered':
    return collectAllPages({
      group: selection.scope.group,
      query: selection.scope.query
    })
  case 'all':
    return collectAllPages({ group: 'all' })
}
```

`resolveExplicitIds()` 保持输入顺序并去重，把不存在的 ID 放进 `missingTaskIds`。`collectAllPages` 每次通过 `store.listSystem({ limit: 100, ...cursor })` 读取，使用最后一条 record 的 `(createdAt, taskId)` 继续，直到少于 100；返回时 records 已固定且 `missingTaskIds=[]`。`previewExport()` 只计数与解密 URL 数量，不读取 artifact bytes，也不返回 Prompt/URL正文。

manifest 的 `events` 必须循环 `store.listEventsPage({ limit: 100, afterRevision })` 读取到末页，不能只导出详情面板当前加载的 100 条；preview/瞬时 Base64 已由持久化层脱敏，不得从事件中还原。

- [ ] **Step 6: 实现流式 archive 与 manifest schema v1**

在 `system-task-export.ts` 创建：

```ts
export interface ImageTaskExportDependencies {
  store: ImageTaskStore
  tasks: ImageTaskService
  codec: ImageSecretCodec
  attachmentStore: AttachmentStoreLike
  resolveSelection(
    selection: AiImageTaskExportSelection
  ): ResolvedImageTaskExportSelection
  now?: () => number
  randomId?: () => string
}

export class ImageTaskExportService {
  preview(selection: AiImageTaskExportSelection): AiImageTaskExportPreview
  exportTo(
    request: AiImageTaskExportRequest,
    destinationPath: string
  ): Promise<{
    taskCount: number
    artifactCount: number
    bytesWritten: number
  }>
}
```

manifest 固定为：

```ts
{
  formatVersion: 1,
  exportedAt: new Date(now()).toISOString(),
  selection: request.scope,
  contents: { metadata: true, ...request.contents },
  tasks: [{
    taskId,
    ownerPluginId,
    providerId,
    profileId,
    profileVersion,
    bindingId,
    adapter,
    state,
    billed,
    request: {
      summary: publicTask.request,
      ...(request.contents.prompt ? { prompt: fullRequest.prompt } : {})
    },
    error: publicTask.error,
    usage: publicTask.usage,
    cancellation: publicTask.cancellation,
    timestamps: { createdAt, updatedAt, completedAt },
    events: sanitizedEvents,
    sourceUrls: request.contents.sourceUrls
      ? { values: decryptedUrls, unavailableReason }
      : undefined,
    artifacts: [{
      artifactId, mimeType, size, width, height, sha256, createdAt,
      archivePath,
      base64,
      errors
    }]
  }]
}
```

用 `import { ZipArchive } from 'archiver'` 和 `new ZipArchive({ zlib: { level: 6 } })` 创建 ZIP。先把选中的二进制逐个 `attachmentStore.read(artifact.attachmentId, realOwner)`，append 后等待 Archiver 对应 `entry` 事件再释放 Buffer，保证任一时刻只持有一个 artifact；随后以 `PassThrough` 写 `manifest.json`，Base64 同样一次只读取一个 artifact。读取失败写入 artifact `errors` 并继续，不把 Error stack 写入 manifest。

扩展名只允许：`image/png → png`、`image/jpeg → jpg`、`image/webp → webp`。entry name 必须由 `/^[A-Za-z0-9._:-]+$/` 校验后的 task/artifact ID生成，不通过校验就记录 `invalid_artifact_identifier` 并跳过。

- [ ] **Step 7: 实现临时文件与原子 rename**

目标必须以 `.zip` 结尾；临时路径为同目录：

```ts
const temporaryPath = join(
  dirname(destinationPath),
  `.${basename(destinationPath)}.tmp-${randomId()}`
)
```

以 `flags: 'wx'` 创建临时文件，监听 output `close` 与 archive `warning/error`，`await archive.finalize()` 后等待 close，再 `rename(temporaryPath, destinationPath)`。任意异常都 `unlink(temporaryPath).catch(() => undefined)`；目标已存在时由原生保存对话框和 rename 语义处理，不在 renderer 接受覆盖 flag。

- [ ] **Step 8: 将 exporter 接到系统服务与平台**

`ImageSystemTaskService` 构造函数创建 exporter，公开：

```ts
previewExport(
  selection: AiImageTaskExportSelection
): AiImageTaskExportPreview

exportArchiveTo(
  request: AiImageTaskExportRequest,
  destinationPath: string
): Promise<{ taskCount: number; artifactCount: number; bytesWritten: number }>
```

`ImagePlatform.systemTasks` 继续是唯一 system export service 实例。

- [ ] **Step 9: 运行导出与回归测试**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-system-task-export.test.ts src/main/ai/__tests__/image-system-task-service.test.ts
pnpm run typecheck
```

Expected: PASS；临时目录中只保留最终 ZIP，没有 `.tmp-*` 残留。

- [ ] **Step 10: 提交 Task 5**

```bash
git add package.json pnpm-lock.yaml src/shared/types/ai.ts src/main/ai/images/system-task-export.ts src/main/ai/images/system-task-service.ts src/main/ai/images/bootstrap.ts src/main/ai/__tests__/image-system-task-export.test.ts
git commit -m "feat(ai): export image task archives"
```

---

### Task 6: 用专用原生保存对话框接通导出 IPC

**Files:**

- Modify: `src/main/ipc/ai-image-tasks.ts`
- Modify: `src/main/ipc/ai.ts`
- Modify: `src/preload/apis/ai.ts`
- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ipc/__tests__/ai-image-tasks.test.ts`
- Modify: `src/preload/apis/__tests__/ai-images-api.test.ts`

**Interfaces:**

- Produces IPC: `ai:images:system-tasks:preview-export` and `ai:images:system-tasks:export-archive`.
- `export-archive` request contains selection/options only; renderer cannot provide `destinationPath`.
- `registerImageTaskHandlers()` receives a tested `showExportSaveDialog(sender, defaultFileName)` dependency.

- [ ] **Step 1: 写保存对话框和权限 RED 测试**

新增测试证明：

```ts
caller = { source: 'plugin', pluginId: 'manga' }
await assert.rejects(
  () => exportArchive({ sender: sender() }, exportRequest),
  /system UI/
)
assert.equal(showDialogCalls, 0)

caller = { source: 'app' }
showDialogResult = null
assert.deepEqual(
  await exportArchive({ sender: sender() }, exportRequest),
  { cancelled: true }
)
assert.equal(exportCalls.length, 0)

showDialogResult = '/chosen/mulby-ai-image-tasks.zip'
const result = await exportArchive({ sender: sender() }, exportRequest)
assert.equal(result.cancelled, false)
assert.deepEqual(exportCalls[0].destinationPath, showDialogResult)
assert.equal('destinationPath' in exportRequest, false)
```

同时断言敏感 contents 为 true 且 `confirmSensitive=false` 时，在打开对话框前拒绝。

- [ ] **Step 2: 运行 IPC 测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
```

Expected: FAIL，新 channel 和保存回调尚不存在。

- [ ] **Step 3: 扩展 handler dependency 并注册接口**

扩展注册参数：

```ts
showExportSaveDialog: (
  sender: IpcSenderLike,
  defaultFileName: string
) => Promise<string | null>
```

默认文件名固定：

```ts
function imageTaskExportFileName(now = new Date()): string {
  const iso = now.toISOString()
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}-${
    iso.slice(11, 19).replace(/:/g, '')
  }`
  return `mulby-ai-image-tasks-${stamp}.zip`
}
```

`preview-export` 和 `export-archive` 都先执行 `assertImageSystemUiCaller`。export handler 先校验敏感确认，再调 save dialog，取消返回 `{ cancelled: true }`；选中目标后调用 `systemTasks.exportArchiveTo()`，结果只返回 `basename(filePath)`、计数与 bytes，不回传绝对路径。

- [ ] **Step 4: 在真实 IPC 注册中注入父窗口对话框**

在 `src/main/ipc/ai.ts` 使用 `dialog`、`app`、`windowFromWebContents` 和 `withIgnoringBlur`：

```ts
showExportSaveDialog: async (sender, defaultFileName) =>
  await withIgnoringBlur(async () => {
    const parent = windowFromWebContents(
      sender as Electron.WebContents
    ) ?? undefined
    const options: Electron.SaveDialogOptions = {
      title: '导出 AI 图片任务记录',
      defaultPath: join(app.getPath('downloads'), defaultFileName),
      buttonLabel: '导出 ZIP',
      filters: [{ name: 'ZIP Archive', extensions: ['zip'] }]
    }
    const result = parent
      ? await dialog.showSaveDialog(parent, options)
      : await dialog.showSaveDialog(options)
    return result.canceled ? null : result.filePath || null
  })
```

- [ ] **Step 5: 增加 preload 方法**

在 `images.systemTasks` 增加：

```ts
previewExport: (selection) =>
  ipcRenderer.invoke('ai:images:system-tasks:preview-export', selection),
exportArchive: (request) =>
  ipcRenderer.invoke('ai:images:system-tasks:export-archive', request)
```

同时在 `AiApi['images']['systemTasks']` 声明：

```ts
previewExport: (
  selection: AiImageTaskExportSelection
) => Promise<AiImageTaskExportPreview>
exportArchive: (
  request: AiImageTaskExportRequest
) => Promise<AiImageTaskExportResult>
```

- [ ] **Step 6: 运行测试并提交**

Run:

```bash
node --import tsx --test src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
pnpm run typecheck
```

Expected: PASS。

```bash
git add src/main/ipc/ai-image-tasks.ts src/main/ipc/ai.ts src/preload/apis/ai.ts src/shared/types/ai.ts src/main/ipc/__tests__/ai-image-tasks.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
git commit -m "feat(ai): add secure image task export IPC"
```

---

### Task 7: 增加独立系统页 route 与 AI 配置中心入口

**Files:**

- Create: `src/shared/system-page-route.ts`
- Modify: `src/main/services/system-page-window-manager.ts`
- Modify: `src/main/ipc/system-page.ts`
- Modify: `src/preload/apis/app-plugin-api.ts`
- Modify: `src/shared/types/electron.d.ts`
- Modify: `src/renderer/App.tsx`
- Modify: `src/renderer/components/AiSettingsView.tsx`
- Modify: `src/renderer/components/ai-settings/AiSettingsHeader.tsx`
- Modify: `src/renderer/components/ai-settings/useAiSettingsViewModel.ts`
- Create: `src/main/services/__tests__/ai-image-task-system-page.test.ts`

**Interfaces:**

- Produces system page ID and renderer ViewMode `ai-image-tasks`.
- Produces `onOpenAiImageTasks` callback from preload app events.
- `AiSettingsView` receives `onOpenImageTasks`; child page back target is always `ai-settings`.

- [ ] **Step 1: 写 route、preload 与入口渲染 RED 行为测试**

新测试导入真实纯路由、preload factory 和 header component，断言可观察行为，不读取源码文本：

```ts
assert.equal(isSystemPageId('ai-image-tasks'), true)
assert.equal(systemPageTitle('ai-image-tasks'), 'AI 图片任务')
assert.deepEqual(systemPageOpenEvents('ai-image-tasks'), [
  'app:openAiImageTasks'
])

const listeners = new Map<string, (...args: unknown[]) => void>()
const api = createAppPluginApi(fakeIpcRenderer(listeners))
let opened = 0
const off = api.app.onOpenAiImageTasks(() => { opened += 1 })
listeners.get('app:openAiImageTasks')?.({})
assert.equal(opened, 1)
off()
assert.equal(listeners.has('app:openAiImageTasks'), false)

const html = renderToStaticMarkup(createElement(AiSettingsHeader, {
  onBack: () => undefined,
  onOpenGlobalDefaultModelModal: () => undefined,
  onOpenDefaultParamsModal: () => undefined,
  onOpenImageTasks: () => undefined
}))
assert.ok(html.indexOf('默认参数') < html.indexOf('图片任务'))
```

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/services/__tests__/ai-image-task-system-page.test.ts
```

Expected: FAIL，新 route 不存在。

- [ ] **Step 3: 建立纯路由定义并扩展完整 route 链路**

在 `src/shared/system-page-route.ts` 定义 `SystemPageId`、`SYSTEM_PAGE_IDS`、`isSystemPageId()`、`systemPageTitle()` 和 `systemPageOpenEvents()`；主进程 manager/IPC 必须消费这些函数或常量，而不是复制新 route 的标题和 event。`ai-image-tasks` 的定义固定为：

```ts
{
  id: 'ai-image-tasks',
  title: 'AI 图片任务',
  openEvents: ['app:openAiImageTasks']
}
```

在四处 page union/allowlist 加 `'ai-image-tasks'`：

- `SystemPageId`
- `SYSTEM_PAGE_IDS`
- `createAppPluginApi().systemPage.open` payload
- `MulbyAPI.systemPage.open` declaration

`SystemPageWindowManager.resolveTitle()` 委托 `systemPageTitle()`，`dispatchRoute()` 按 `systemPageOpenEvents()` 发送 `app:openAiImageTasks`。preload 增加同名 subscribe/unsubscribe 方法并更新 `electron.d.ts`。

- [ ] **Step 4: 扩展 App route 和 lazy view**

在 `App.tsx`：

```ts
const AiImageTasksView = lazy(
  () => import('./components/AiImageTasksView')
)
```

把 `ai-image-tasks` 加到 `ViewMode` 和 `parseSystemWindowBootstrap()`；新增 `openAiImageTasks`，非系统窗口用 `systemPage.open({ page: 'ai-image-tasks' })`，系统窗口 `setViewMode('ai-image-tasks')`。订阅 `window.mulby.app.onOpenAiImageTasks`。render 分支固定：

```tsx
if (viewMode === 'ai-image-tasks') {
  return (
    <LazyViewFrame isDragging={isDragging}>
      <AiImageTasksView onBack={() => setViewMode('ai-settings')} />
    </LazyViewFrame>
  )
}
```

本 Task 先创建最小可编译 `AiImageTasksView`，只使用 `SettingsLikePageShell/Header` 显示标题；Task 8–9 再填充功能。

- [ ] **Step 5: 把入口放在“默认参数”之后**

贯通 `AiSettingsView → useAiSettingsViewModel → AiSettingsHeader` 的 `onOpenImageTasks` prop，并把按钮插在默认参数按钮之后：

```tsx
<button
  type="button"
  className={settingsLikeHeaderGhostButtonClass}
  onClick={onOpenImageTasks}
  title="查看 AI 图片任务实时进度与历史记录"
>
  图片任务
</button>
```

- [ ] **Step 6: 运行 route 测试、typecheck 并提交**

Run:

```bash
node --import tsx --test src/main/services/__tests__/ai-image-task-system-page.test.ts
pnpm run typecheck
```

Expected: PASS。

```bash
git add src/shared/system-page-route.ts src/main/services/system-page-window-manager.ts src/main/ipc/system-page.ts src/preload/apis/app-plugin-api.ts src/shared/types/electron.d.ts src/renderer/App.tsx src/renderer/components/AiImageTasksView.tsx src/renderer/components/AiSettingsView.tsx src/renderer/components/ai-settings/AiSettingsHeader.tsx src/renderer/components/ai-settings/useAiSettingsViewModel.ts src/main/services/__tests__/ai-image-task-system-page.test.ts
git commit -m "feat(ai): add image task system page route"
```

---

### Task 8: 实现实时列表、筛选、分页与详情 view model

**Files:**

- Create: `src/renderer/components/ai-image-tasks/state.ts`
- Create: `src/renderer/components/ai-image-tasks/useAiImageTasksViewModel.ts`
- Create: `src/renderer/__tests__/ai-image-task-center-state.test.ts`
- Modify: `src/renderer/components/AiImageTasksView.tsx`

**Interfaces:**

- Produces pure helpers `mergeImageTaskEvent`、`eventMayChangeImageTaskGroup`、`imageTaskRetryRisk`。
- Produces `useAiImageTasksViewModel()` state/actions for Task 9 components.
- Reuses existing global app subscription `images.tasks.subscribe({})` and `images.tasks.onEvent()`.

- [ ] **Step 1: 写状态纯函数 RED 测试**

```ts
it('merges progress events without losing system metadata', () => {
  const current = systemTaskSummary({ state: 'running', progress: 0.2 })
  const merged = mergeImageTaskEvent(current, {
    eventId: 'e2',
    taskId: current.taskId,
    revision: current.revision + 1,
    type: 'progress',
    state: 'running',
    progress: 0.7,
    timestamp: 2
  })
  assert.equal(merged.progress, 0.7)
  assert.equal(merged.ownerPluginId, current.ownerPluginId)
})

it('classifies filter-changing and high-risk retry events', () => {
  assert.equal(eventMayChangeImageTaskGroup('active', 'completed'), true)
  assert.equal(eventMayChangeImageTaskGroup('all', 'completed'), false)
  assert.equal(imageTaskRetryRisk(systemTaskSummary({
    state: 'unknown', billed: 'unknown'
  })), 'high')
  assert.equal(imageTaskRetryRisk(systemTaskSummary({
    state: 'failed', billed: 'no'
  })), 'normal')
})
```

还要断言 stale revision 被忽略，artifact_ready 会增加/替换 artifact，terminal error 会刷新公开错误。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/renderer/__tests__/ai-image-task-center-state.test.ts
```

Expected: FAIL，pure helpers 尚不存在。

- [ ] **Step 3: 实现固定状态语义**

在 `state.ts` 定义 renderer 常量：

```ts
export const IMAGE_TASK_GROUP_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '进行中' },
  { id: 'completed', label: '已完成' },
  { id: 'failed_or_blocked', label: '失败/受阻' },
  { id: 'billing_risk', label: '计费风险' }
] as const

export const IMAGE_TASK_ACTIVE_STATES = new Set<AiImageTaskState>([
  'queued', 'preparing', 'submitting', 'submitted',
  'running', 'cancelling', 'downloading', 'reconciling'
])

export const IMAGE_TASK_RETRY_STATES = new Set<AiImageTaskState>([
  'failed', 'blocked', 'unknown', 'safe_to_retry'
])
```

`imageTaskRetryRisk()` 在 state 为 `unknown`、error code 为 `submit_ambiguous` 或 billed 为 `unknown` 时返回 `high`。

- [ ] **Step 4: 实现订阅优先的 view model**

`useAiImageTasksViewModel()` 返回：

```ts
{
  list: { tasks, loading, error, group, query, nextCursor, degraded },
  selection: { taskIds, toggle, togglePage, clear },
  detail: { task, events, nextCursor, previews, loading, error },
  exportState: { open, preview, loading, error },
  actions: {
    setGroup, setQuery, refresh, loadMore, selectTask,
    loadMoreEvents, cancelTask, retryTask,
    openExport, closeExport, previewExport, exportArchive
  }
}
```

mount effect 的顺序固定：

```ts
const offEvent = window.mulby.ai.images.tasks.onEvent(onTaskEvent)
let subscriptionId: string | undefined
try {
  const subscription = await window.mulby.ai.images.tasks.subscribe({})
  subscriptionId = subscription.subscriptionId
  await refresh()
} catch {
  setDegraded(true)
  await refresh()
}
```

正常订阅启动 30 秒校准 timer；订阅失败启动 15 秒 fallback timer。window focus 或 document visibility 回到 visible 时 refresh。cleanup 清除两个 timer、`offEvent()`，并按 subscriptionId 调 `unsubscribe`。

搜索输入 debounce 300ms；group/query 变化时清空 cursor 和当前页 selection 后从第一页查询。`loadMore` append 并以 taskId 去重。列表失败保留旧 tasks，只更新 error。

- [ ] **Step 5: 实现详情懒加载与事件刷新**

选择行时并行调用 `getDetail`、`listEvents({ limit: 100 })`，之后逐 artifact 调 `getArtifactPreview`，单张失败只给该 artifact 设置不可用。收到当前详情 task 的 event 时先 merge，再重新拉 detail 与第一页 events；如果 event 的 taskId 不在已加载列表中，或 event 可能改变当前 group，就刷新当前列表，否则只原位 merge 当前行。

- [ ] **Step 6: 运行纯函数测试和 typecheck**

Run:

```bash
node --import tsx --test src/renderer/__tests__/ai-image-task-center-state.test.ts
pnpm run typecheck
```

Expected: PASS。

- [ ] **Step 7: 提交 Task 8**

```bash
git add src/renderer/components/ai-image-tasks/state.ts src/renderer/components/ai-image-tasks/useAiImageTasksViewModel.ts src/renderer/__tests__/ai-image-task-center-state.test.ts src/renderer/components/AiImageTasksView.tsx
git commit -m "feat(ai): add live image task view model"
```

---

### Task 9: 完成任务列表、详情、取消/重试确认与导出 UI

**Files:**

- Modify: `src/renderer/components/AiImageTasksView.tsx`
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskFilters.tsx`
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskList.tsx`
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskDetail.tsx`
- Create: `src/renderer/components/ai-image-tasks/AiImageTaskExportDialog.tsx`
- Create: `src/renderer/components/ai-image-tasks/shared.tsx`
- Modify: `src/renderer/components/ai-image-tasks/useAiImageTasksViewModel.ts`
- Create: `src/renderer/__tests__/ai-image-task-center-ui.test.ts`

**Interfaces:**

- Consumes Task 8 view model and Task 4/6 renderer APIs.
- Produces the complete independent “AI 图片任务” system page.
- Cancel/retry continue through existing `images.tasks.cancel/retry`; export uses app-only `images.systemTasks`.

- [ ] **Step 1: 写组件渲染与 action payload RED 行为测试**

测试通过 `renderToStaticMarkup(createElement(...))` 渲染真实 presentational components，用完整的 literal task/detail props 断言用户可见结果：

```ts
const filterHtml = renderToStaticMarkup(createElement(
  AiImageTaskFilters,
  literalFilterProps
))
assert.match(filterHtml, /失败\/受阻/)

const listHtml = renderToStaticMarkup(createElement(
  AiImageTaskList,
  literalListPropsWithOwnerModelBilledAndProgress
))
assert.match(listHtml, /tech-manga/)
assert.match(listHtml, /gemini-image/)
assert.match(listHtml, /计费未知/)

const detailHtml = renderToStaticMarkup(createElement(
  AiImageTaskDetail,
  literalDetailPropsWithPromptArtifactErrorAndEvents
))
for (const label of ['完整 Prompt', '事件时间线', 'SHA-256']) {
  assert.match(detailHtml, new RegExp(label))
}

const exportHtml = renderToStaticMarkup(createElement(
  AiImageTaskExportDialog,
  literalOpenExportProps
))
for (const label of [
  '当前任务', '当前勾选任务', '当前筛选结果', '全部历史',
  '完整 Prompt', 'Base64', '来源 URL', '图片二进制'
]) {
  assert.match(exportHtml, new RegExp(label))
}
assert.doesNotMatch(
  filterHtml + listHtml + detailHtml + exportHtml,
  /删除历史|批量删除|清理记录/
)
```

另用注入的 fake API 调用真实 `cancelImageTask()`、`retryImageTask()`、`exportImageTasks()` action helpers，断言取消只传 `{ taskId }`、高风险 retry 传 `confirmBillableRisk: true`、export request 没有 `destinationPath`。这些 helper 必须由 view model 的用户 action 实际调用，不能只为测试存在。

- [ ] **Step 2: 运行 UI 测试并确认 RED**

Run:

```bash
node --import tsx --test src/renderer/__tests__/ai-image-task-center-ui.test.ts
```

Expected: FAIL，完整组件尚不存在。

- [ ] **Step 3: 实现页面壳、筛选和列表**

`AiImageTasksView` 使用 `SettingsLikePageShell` 与：

```tsx
<SettingsLikePageHeader
  eyebrow="AI Image Tasks"
  title="AI 图片任务"
  onBack={onBack}
  actions={(
    <>
      <button onClick={actions.refresh}>刷新</button>
      <button onClick={() => actions.openExport('all')}>导出记录</button>
    </>
  )}
/>
```

主体采用 `min-h-0` 双栏：左侧筛选/列表 flex-1，右侧详情宽度 `min(42%, 520px)`；窄窗口改为上下布局。筛选区渲染五个 group 和搜索框。列表每行展示 checkbox、状态徽标、进度条、owner、operation、model、artifact count、billed、创建/更新时间；“加载更多”只在 nextCursor 存在时显示。

空态分别显示“暂无图片任务”和“当前筛选条件下没有任务”。`degraded=true` 显示非阻断“实时连接已降级，正在每 15 秒刷新”；列表 error 保留原数据并显示重试按钮。

- [ ] **Step 4: 实现详情与缩略图**

详情包含：

- task ID、owner、Provider、模型、Profile/version、Binding、adapter/version
- state、progress、billed、创建/更新/完成时间
- operation、输出参数、输入数量
- `<details>` 折叠的完整 Prompt
- artifact WebP 缩略图、MIME、尺寸、字节数、SHA-256
- error code/phase/httpStatus/providerCode/retryable/billed
- 按 revision 的事件时间线和“加载更多事件”

缩略图只使用 `getArtifactPreview().dataUrl`，不得拼 file URL。request/profile 解密失败时保留公开 summary，并显示对应 unavailable reason。

- [ ] **Step 5: 实现取消确认**

只有 `IMAGE_TASK_ACTIVE_STATES` 且非 `cancelling` 显示取消。调用 `window.mulby.dialog.showMessageBox`，detail lifecycle 为 cancellable 时文案说明“将向供应商发送取消请求”；否则说明“仅停止 Mulby 本地跟踪，远端可能继续执行并计费”；state 为 submitting/reconciling 时额外说明“请求可能已经到达供应商”。确认后只调用：

```ts
await window.mulby.ai.images.tasks.cancel({ taskId: task.taskId })
```

失败时不乐观改终态，刷新宿主状态并用 notification 显示脱敏错误。

- [ ] **Step 6: 实现普通与高风险重试确认**

只对 `IMAGE_TASK_RETRY_STATES` 显示重试。所有重试弹窗都明确“可能产生新的图片费用”；`imageTaskRetryRisk(task) === 'high'` 使用 warning 文案，列出 state、billed 和 error code，并在确认后：

```ts
const result = await window.mulby.ai.images.tasks.retry({
  taskId: task.taskId,
  confirmBillableRisk: imageTaskRetryRisk(task) === 'high'
})
```

成功后保留原任务、选中新 `result.task.taskId` 并刷新；服务拒绝时保持当前任务并显示错误。

- [ ] **Step 7: 实现导出范围和内容弹窗**

弹窗四个 scope：current、selected、filtered、all。current 无详情、selected 为空时禁用对应选项。metadata checkbox 始终 checked + disabled；以下四项默认 false：完整 Prompt、Base64、来源 URL、图片二进制。

scope 或 contents 变化后调用 `previewExport`，成功才启用“导出 ZIP”，显示 taskCount、artifactCount、sourceUrlCount、unavailableSourceTaskCount。任一敏感项为 true 时显示：

```text
导出内容可能包含创作 Prompt、可直接还原的图片数据或带临时签名参数的来源 URL。请仅保存到可信位置。
```

点击导出时再次用 message box 确认敏感内容，然后调用：

```ts
await window.mulby.ai.images.systemTasks.exportArchive({
  ...selection,
  confirmSensitive: hasSensitiveContents(selection.contents)
})
```

result.cancelled 时静默返回；成功 notification 显示 fileName、taskCount 和 artifactCount。renderer 不读取图片 binary、不拼 Base64、不传保存路径。

- [ ] **Step 8: 运行 renderer 测试、typecheck 和 lint**

Run:

```bash
node --import tsx --test src/renderer/__tests__/ai-image-task-center-state.test.ts src/renderer/__tests__/ai-image-task-center-ui.test.ts src/renderer/__tests__/ai-image-settings.test.ts
pnpm run typecheck
pnpm exec eslint src/renderer/components/AiImageTasksView.tsx src/renderer/components/ai-image-tasks src/renderer/__tests__/ai-image-task-center-state.test.ts src/renderer/__tests__/ai-image-task-center-ui.test.ts
```

Expected: 全部 PASS，无 React hook dependency warning。

- [ ] **Step 9: 提交 Task 9**

```bash
git add src/renderer/components/AiImageTasksView.tsx src/renderer/components/ai-image-tasks src/renderer/__tests__/ai-image-task-center-ui.test.ts
git commit -m "feat(ai): build image task center UI"
```

---

### Task 10: 文档、完整回归与手动验收

**Files:**

- Modify: `docs/apis/ai.md`

**Interfaces:**

- No new runtime interface; this task proves all prior contracts together.
- Produces a clean, fully verified branch ready for user manual testing.

- [ ] **Step 1: 补充 API 权限文档**

在 `docs/apis/ai.md` 的 `images.tasks` 章节后增加系统边界说明：

```markdown
### images.systemTasks（Mulby 系统界面专用）

`images.systemTasks` 为“AI 图片任务”系统页提供跨插件摘要、详情、事件、缩略图和 ZIP 导出。主进程只接受已登记的 Mulby app renderer；插件窗口、插件 utility process 和未知窗口调用都会被拒绝。插件应继续使用 owner-scoped 的 `images.tasks.*`，不能依赖 `systemTasks`。

系统导出由主进程打开原生保存对话框，调用方不能传目标路径。Prompt、Base64、来源 URL 与图片二进制默认关闭，只有用户显式选择并确认后才写入 ZIP。
```

- [ ] **Step 2: 运行图片任务、IPC、preload 与 renderer 聚焦套件**

Run:

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-task-store.test.ts \
  src/main/ai/__tests__/image-task-lifecycle.test.ts \
  src/main/ai/__tests__/image-system-task-service.test.ts \
  src/main/ai/__tests__/image-system-task-export.test.ts \
  src/main/ipc/__tests__/ai-image-tasks.test.ts \
  src/preload/apis/__tests__/ai-images-api.test.ts \
  src/main/services/__tests__/ai-image-task-system-page.test.ts \
  src/renderer/__tests__/ai-image-task-center-state.test.ts \
  src/renderer/__tests__/ai-image-task-center-ui.test.ts \
  src/renderer/__tests__/ai-image-settings.test.ts
```

Expected: 全部 PASS。

- [ ] **Step 3: 运行发布级验证**

Run:

```bash
pnpm run typecheck
pnpm run lint
pnpm run check:api-docs
pnpm run test:unit
pnpm run build:bundle
git diff --check
```

Expected: 每条命令 exit 0；build 只允许现有明确记录的非阻断 warning，不允许新增 image task center warning。

- [ ] **Step 4: 启动 dev 并执行手动验收矩阵**

Run:

```bash
pnpm dev
```

按以下顺序验收：

1. 系统设置 → AI 配置中心右上角可见“图片任务”，进入独立子页面，返回回到 AI 配置中心。
2. 用技术漫画发起人物或场景生成；页面在不刷新情况下出现 task，并显示 queued/running/downloading/completed 与进度变化。
3. 打开详情，核对 owner 插件、Provider、模型、Profile、Binding、Prompt、事件、artifact 尺寸/SHA 和缩略图。
4. 发起一个长任务，确认取消弹窗能区分远端取消与本地停止风险；确认后状态以宿主返回为准。
5. 选择 failed/blocked/unknown fixture 或真实失败任务；普通重试与高计费风险重试都显示确认，高风险请求传显式确认并生成 retryOf 新任务。
6. 分别预览 current、selected、filtered、all 四种导出范围；确认 filtered 数量可大于当前页。
7. metadata-only ZIP 中无 Prompt/Base64/URL/binary；全选敏感内容后 ZIP 含 `manifest.json` 与 `images/<task>/<artifact>.<ext>`，且旧任务 URL 显示 `historical_source_not_retained`。
8. 取消保存对话框不产生文件；模拟不可写目录时无 `.tmp-*` 残留。
9. 打开普通插件窗口，直接调用 `images.systemTasks.list()`，确认主进程拒绝且插件自己的 `images.tasks.list()` 仍正常。
10. 页面中不存在删除或清理历史记录入口。

- [ ] **Step 5: 检查 diff 与敏感数据防线**

Run:

```bash
git diff --stat
git diff --check
rg -n "Authorization|Cookie|apiKey|output_sources_encrypted|destinationPath" \
  src/main/ai/images/system-task-service.ts \
  src/main/ai/images/system-task-export.ts \
  src/main/ipc/ai-image-tasks.ts \
  src/renderer/components/ai-image-tasks
```

Expected: `apiKey`、Authorization、Cookie 不进入 manifest 构造；`destinationPath` 只存在于主进程服务/handler 内，不存在 renderer；加密来源只在主进程解密。

- [ ] **Step 6: 提交文档与最终校正**

```bash
git add docs/apis/ai.md
git commit -m "docs(ai): document image task center security"
```

若前面的验证失败，先返回对应 Task 修复、重跑该 Task 的聚焦测试并以该 Task 的文件清单提交；不得在最终文档提交中混入未审查的源码改动。提交后工作树应干净。

---

## Completion Checklist

- [ ] AI 配置中心入口、独立 route、标题与返回关系完整。
- [ ] 列表查询由 SQLite 完成，支持五个分组、五字段搜索与稳定游标。
- [ ] app 可跨 owner 查看；plugin、utility、untrusted 对系统接口全部拒绝。
- [ ] 进入页面先订阅后列表，正常 30 秒校准，失败 15 秒降级轮询。
- [ ] 详情按需解密请求/Profile；列表不解密。
- [ ] 详情含协议诊断、完整 Prompt、事件页、错误和安全缩略图。
- [ ] 取消说明远端继续与计费风险；终态/cancelling 不重复取消。
- [ ] 所有重试确认；unknown/ambiguous/billed unknown 显式确认计费风险。
- [ ] schema v3 只新增可空加密 URL 快照；Base64 不重复保存。
- [ ] 导出支持 current/selected/filtered/all 和四个敏感内容开关。
- [ ] ZIP 使用主进程原生保存对话框、同目录临时文件与原子 rename。
- [ ] archive 无凭据、鉴权 header、绝对路径和不安全 entry name。
- [ ] 历史 URL、artifact 缺失和导出失败均按约定降级或清理。
- [ ] 页面没有删除/清理历史功能。
- [ ] typecheck、lint、API docs、unit tests、bundle build、diff check 全部通过。
