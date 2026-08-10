# AI 图片开放式结果下载与防重复提交 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Mulby 在无需供应商专用配置的前提下下载任意可访问的 HTTP(S) 图片结果，并保证已经可能提交或计费的图片任务只恢复原任务、绝不自动创建第二次生成请求。

**Architecture:** 宿主把供应商控制请求与图片结果下载拆成两套网络路径：提交、上传、轮询和取消继续走现有协议与 URL 守卫，远程图片结果改由 Electron 网络栈驱动的开放式 `ImageResultFetcher` 下载。图片任务服务持久化下载次数与刷新事件，动态计算恢复动作；兼容 API 通过结构化错误把恢复语义传给插件，技术漫画移除图片调用外层的自动重提。

**Tech Stack:** Electron `net.fetch`、TypeScript、Node.js test runner、SQLite、Sharp、React 19、Tailwind CSS、pnpm、Vite/esbuild

## Global Constraints

- 宿主仓库工作树：`/Users/zhuanz/workspace/other/mulby-all/mulby/.worktrees/ai-images-platform`，分支 `feat/ai-images-platform`。
- 插件仓库：`/Users/zhuanz/workspace/other/mulby-all/mulby-plugins`，分支 `refactor/manga-core`。
- 两个仓库分别提交；不得把一个仓库的路径加入另一个仓库的提交。
- 不增加 ToAPIs、Vibe 或其他供应商 ID、域名、模型 ID 的硬编码分支。
- 不修改文字大模型的重试、结构化输出降级或流式协议。
- 内联 Base64 结果不经过网络下载器；提交、上传、轮询和取消继续使用现有控制面网络限制。
- 结果下载允许任意标准 HTTP/HTTPS 地址，包括跨域、HTTP、localhost、局域网、IP、IPv4/IPv6 Fake-IP 和签名 URL。
- 结果下载不得携带供应商 API Key、Cookie、自定义认证头、提交请求正文或 referrer。
- 每个宿主图片任务最多向供应商实际发送一次可能计费的生成/编辑请求；崩溃恢复、轮询失败和下载失败都不得隐式重提。
- 只有 `confirm_regenerate` 经用户确认后才能创建带 `retryOf` 的新任务。
- 每一任务遵循 RED → GREEN → commit；不要跨任务积累未提交代码。

## Dependency Map

```text
Task 1 shared contract + schema
  ├─> Task 2 open result fetcher
  │     └─> Task 3 artifact persistence
  ├─> Task 4 submit-at-most-once state machine
  └─> Task 5 download/poll recovery
          └─> Task 6 recovery action API
                  ├─> Task 7 structured compatibility errors
                  └─> Task 8 task-center UX

Task 7 ─> Task 9 manga caller single-submit
Task 7 ─> Task 10 plugin type sync
Tasks 1–10 ─> Task 11 docs + full verification
```

---

### Task 1: 共享恢复契约与下载计数持久化

**Files:**
- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ai/images/task-store.ts`
- Modify: `src/main/ai/images/redaction.ts`
- Modify: `src/main/ai/__tests__/image-task-store.test.ts`
- Modify: `src/main/ai/__tests__/image-redaction.test.ts`

**Interfaces:**
- Produces: `AiImageRecoveryAction`
- Produces: `AiImageOperationErrorPayload`
- Produces: `AiImageTask.downloadAttempt` and `AiImageTask.recoveryAction`
- Produces: `AiImageTaskEvent['type']` value `output_refreshed`
- Produces: `ImageTaskStore.incrementDownloadAttempt()` and `ImageTaskStore.hasEventType()`

- [ ] **Step 1: 写入失败的数据库迁移和事件测试**

在 `image-task-store.test.ts` 增加旧表迁移场景：先创建不含 `download_attempt` 的 `ai_image_tasks`，再构造 `ImageTaskStore`，断言列被补齐且旧记录读取为 `0`。同时断言递增使用 compare-and-set，事件查询不会暴露 payload：

```ts
assert.equal(store.get('legacy-task')?.downloadAttempt, 0)
assert.equal(store.incrementDownloadAttempt('legacy-task', 0), true)
assert.equal(store.incrementDownloadAttempt('legacy-task', 0), false)
assert.equal(store.get('legacy-task')?.downloadAttempt, 1)

store.publishEvent('legacy-task', { type: 'output_refreshed' })
assert.equal(store.hasEventType('legacy-task', 'output_refreshed'), true)
```

在 `image-redaction.test.ts` 增加诊断断言，允许导出数字计数，但不允许输出加密 URL：

```ts
assert.equal(diagnostic.task.downloadAttempt, 2)
assert.equal(JSON.stringify(diagnostic).includes('signed.example'), false)
```

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-redaction.test.ts
```

Expected: 因 `download_attempt`、`output_refreshed` 和新 store 方法尚不存在而失败。

- [ ] **Step 3: 增加共享公共类型**

在 `src/shared/types/ai.ts` 增加并接入以下精确契约：

```ts
export type AiImageRecoveryAction =
  | 'retry_pre_dispatch'
  | 'resume_poll'
  | 'resume_download'
  | 'confirm_regenerate'
  | 'none'

export interface AiImageOperationErrorPayload {
  message: string
  code: AiImageTaskErrorCode
  phase: AiImageTaskError['phase']
  taskId: string
  retryable: boolean
  billed: 'yes' | 'no' | 'unknown'
  recoveryAction: AiImageRecoveryAction
}
```

给 `AiImageTask` 增加：

```ts
downloadAttempt: number
recoveryAction: AiImageRecoveryAction
```

把事件联合类型改为：

```ts
type:
  | 'state_changed'
  | 'progress'
  | 'preview'
  | 'artifact_ready'
  | 'warning'
  | 'output_refreshed'
  | 'terminal'
```

- [ ] **Step 4: 增加 SQLite 列、映射和原子方法**

在建表 SQL 中加入：

```sql
download_attempt INTEGER NOT NULL DEFAULT 0,
```

构造函数迁移加入：

```ts
if (!columns.includes('download_attempt')) {
  this.db.exec(
    'ALTER TABLE ai_image_tasks ADD COLUMN download_attempt INTEGER NOT NULL DEFAULT 0'
  )
}
```

同步更新 `ImageTaskRecord`、`taskFromRow()` 和诊断映射，并实现：

```ts
incrementDownloadAttempt(
  taskId: string,
  expectedAttempt: number
): boolean {
  const result = this.db
    .prepare(
      `UPDATE ai_image_tasks
       SET download_attempt = download_attempt + 1, updated_at = ?
       WHERE task_id = ?
         AND state = 'downloading'
         AND download_attempt = ?`
    )
    .run(this.now(), taskId, expectedAttempt)
  return Number(result.changes || 0) === 1
}

hasEventType(taskId: string, type: AiImageTaskEvent['type']): boolean {
  return Boolean(
    this.db
      .prepare(
        `SELECT event_id FROM ai_image_task_events
         WHERE task_id = ? AND type = ? LIMIT 1`
      )
      .get(taskId, type)
  )
}
```

把 `publishEvent()` 的输入类型扩展为：

```ts
type: 'progress' | 'preview' | 'warning' | 'output_refreshed'
```

- [ ] **Step 5: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-redaction.test.ts
pnpm typecheck
```

Expected: 全部通过。

- [ ] **Step 6: 提交共享契约与迁移**

```bash
git add src/shared/types/ai.ts src/main/ai/images/task-store.ts src/main/ai/images/redaction.ts src/main/ai/__tests__/image-task-store.test.ts src/main/ai/__tests__/image-redaction.test.ts
git commit -m "feat(ai): persist image download recovery state"
```

### Task 2: 开放式图片结果网络客户端

**Files:**
- Create: `src/main/ai/images/result-fetcher.ts`
- Create: `src/main/ai/__tests__/image-result-fetcher.test.ts`
- Modify: `src/main/ai/images/bootstrap.ts`
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/index.ts`

**Interfaces:**
- Produces: `ImageResultFetcher`
- Produces: `createImageResultFetcher(fetchImpl, options)`
- Consumes in production: Electron `net.fetch`
- Keeps separate: existing `CreateImagePlatformOptions.fetchImpl` for provider control requests

- [ ] **Step 1: 写入失败的开放地址、重定向和凭证隔离测试**

覆盖以下输入：

```ts
const accepted = [
  'http://127.0.0.1:9000/image.png',
  'http://192.168.1.20/image.png',
  'http://198.18.0.49/image.png',
  'http://[fdfe:dcba:9876::30]/image.png',
  'https://files.example/image.png?X-Signature=secret'
]
```

对每个地址调用 fetcher 并断言没有 DNS/私网拒绝。记录 `fetchImpl` 收到的 `RequestInit`，断言：

```ts
assert.equal(call.init.method, 'GET')
assert.equal(call.init.redirect, 'manual')
assert.equal(call.init.credentials, 'omit')
assert.equal(call.init.cache, 'no-store')
assert.deepEqual(call.init.headers, {})
assert.equal(call.url.includes('X-Signature=secret'), true)
```

再测试跨域重定向可成功、第五跳可成功、第六跳抛出永久下载错误、`ftp:` 被拒绝、超时和外部 AbortSignal 均中止。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-result-fetcher.test.ts
```

Expected: 新模块不存在，测试失败。

- [ ] **Step 3: 实现结果 fetcher**

使用以下公共签名：

```ts
export interface ImageResultFetchInput {
  url: string
  signal?: AbortSignal
}

export type ImageResultFetcher = (
  input: ImageResultFetchInput
) => Promise<Response>

export function createImageResultFetcher(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  options: { timeoutMs?: number; maxRedirects?: number } = {}
): ImageResultFetcher
```

实现中只校验协议，不解析 DNS 或地址范围：

```ts
function imageResultUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw permanentImageDownloadError('Image result URL is invalid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw permanentImageDownloadError(
      'Image result URL must use HTTP or HTTPS'
    )
  }
  return url
}
```

每一跳使用完整 URL 和空请求头：

```ts
const response = await fetchImpl(current.toString(), {
  method: 'GET',
  redirect: 'manual',
  credentials: 'omit',
  cache: 'no-store',
  headers: {},
  signal
})
```

默认 `timeoutMs=120_000`、`maxRedirects=5`。使用 `AbortSignal.any()` 合并调用方 signal 与超时 signal；在 `finally` 清理 timeout，重定向前取消旧响应 body。

- [ ] **Step 4: 通过独立依赖注入接入生产网络栈**

在 `CreateImagePlatformOptions` 增加：

```ts
resultFetchImpl?: FetchLike
```

在 `ImageTaskServiceDependencies` 增加可选 `resultFetcher?: ImageResultFetcher`。在 `createImagePlatform()` 中构造一次 fetcher 并传给任务服务；不得回退到 provider 控制面的 `fetchImpl`。在 `src/main/index.ts` 导入 Electron `net`，显式注入：

```ts
resultFetchImpl: (url, init) => net.fetch(url, init)
```

- [ ] **Step 5: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-result-fetcher.test.ts
pnpm typecheck
```

Expected: 开放地址、重定向、凭证隔离、超时和取消测试全部通过。

- [ ] **Step 6: 提交开放结果 fetcher**

```bash
git add src/main/ai/images/result-fetcher.ts src/main/ai/__tests__/image-result-fetcher.test.ts src/main/ai/images/bootstrap.ts src/main/ai/images/task-service.ts src/main/index.ts
git commit -m "feat(ai): add open image result fetcher"
```

### Task 3: 制品仓库改走开放下载并以真实字节判定格式

**Files:**
- Modify: `src/main/ai/images/artifact-store.ts`
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/__tests__/image-artifact-store.test.ts`
- Modify: `src/main/ai/__tests__/image-download-url-failures.test.ts`

**Interfaces:**
- Consumes: `ImageResultFetcher`
- Removes from result path: `assertImageUrlAllowed`, `fetchImageUrl`, `ImageUrlGuardOptions`
- Preserves: 50MB content-length and streamed-byte limits, Sharp PNG/JPEG/WebP validation, temp-file cleanup

- [ ] **Step 1: 写入失败的真实内容优先测试**

增加远程结果场景：

```ts
for (const declaredMimeType of [
  undefined,
  'application/octet-stream',
  'text/plain',
  'image/jpeg'
]) {
  const artifact = await downloadImageArtifact({
    taskId: task.taskId,
    ownerPluginId: 'plugin-a',
    url: 'http://198.18.0.49/result?signature=secret',
    tempDir,
    attachmentStore,
    taskStore,
    resultFetcher: async () => new Response(validPng, {
      headers: declaredMimeType
        ? { 'content-type': declaredMimeType }
        : {}
    })
  })
  assert.equal(artifact.mimeType, 'image/png')
}
```

保留并扩充以下断言：损坏内容失败、SVG/GIF 失败、声明 51MB 失败、流式超过 50MB 失败、中止后临时目录无 `.download` 文件。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-artifact-store.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts
```

Expected: 通用/错误 MIME 和 Fake-IP 结果仍被拒绝。

- [ ] **Step 3: 替换下载依赖并删除结果 URL 守卫**

把下载输入改为：

```ts
export interface DownloadImageArtifactInput
  extends ImageArtifactDependencies {
  url: string
  tempDir: string
  signal?: AbortSignal
  maxBytes?: number
  resultFetcher: ImageResultFetcher
}
```

删除 `fetchWithRedirects()` 及 `url-guard` 导入，改为：

```ts
const response = await input.resultFetcher({
  url: input.url,
  signal: input.signal
})
```

任务服务的 URL 分支必须要求 Task 2 注入的 fetcher，并传入制品仓库：

```ts
if (!this.deps.resultFetcher) {
  throw new Error('Image result fetcher is not configured')
}
return await downloadImageArtifact({
  taskId: input.taskId,
  ownerPluginId: input.ownerPluginId,
  url: input.output.url,
  tempDir: this.deps.artifactTempDir,
  attachmentStore: this.deps.attachmentStore,
  taskStore: this.deps.store,
  resultFetcher: this.deps.resultFetcher
})
```

- [ ] **Step 4: 让响应 MIME 只作提示**

`inspectImage()` 只相信 Sharp 识别的格式：

```ts
async function inspectImage(
  input: string | Buffer
): Promise<{ mimeType: string; width?: number; height?: number }> {
  let metadata: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>
  try {
    metadata = await sharp(input).metadata()
  } catch {
    throw permanentImageDownloadError(
      'Image artifact content is not a valid supported image'
    )
  }
  const mimeType = mimeTypeForFormat(metadata.format)
  if (!mimeType || !ALLOWED_MIME_TYPES.has(mimeType)) {
    throw permanentImageDownloadError(
      'Image artifact must be PNG, JPEG, or WebP'
    )
  }
  return { mimeType, width: metadata.width, height: metadata.height }
}
```

删除下载前对 `Content-Type` 的拒绝；`Content-Length`、流式字节计数和 `finally` 清理保持不变。内联 Base64 也用实际内容确定最终 MIME。

- [ ] **Step 5: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-artifact-store.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts
pnpm typecheck
```

Expected: 全部通过。

- [ ] **Step 6: 提交制品下载改造**

```bash
git add src/main/ai/images/artifact-store.ts src/main/ai/images/task-service.ts src/main/ai/__tests__/image-artifact-store.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts
git commit -m "fix(ai): accept reachable remote image results"
```

### Task 4: 将生成提交状态机收紧为最多一次实际 POST

**Files:**
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/__tests__/image-task-lifecycle.test.ts`
- Modify: `src/main/ai/__tests__/helpers/image-task-harness.ts`

**Interfaces:**
- Removes: automatic idempotency-mode resubmission
- Preserves: lookup-mode recovery by stable business ID
- Defers to Task 6: explicit retry of failures before `markSubmitStarted()`

- [ ] **Step 1: 把现有强幂等重提测试改为“不得重提”**

将 `retries an ambiguous strong-idempotency submit` 和 bounded-retry 测试替换为：

```ts
it('never resubmits an ambiguous idempotency-mode request', async () => {
  const harness = createImageTaskHarness({
    submissionSafety: 'idempotency'
  })
  harness.failSubmitAfterDispatch()

  const task = await harness.service.submit(harness.request, {
    ownerPluginId: 'plugin-a'
  })
  const restarted = harness.restart()
  await restarted.service.restore()
  await restarted.worker.runUntilIdle()

  assert.equal(harness.submitCalls, 1)
  assert.equal(restarted.submitCalls, 0)
  assert.equal(restarted.store.get(task.taskId)?.state, 'unknown')
  assert.equal(restarted.store.get(task.taskId)?.billed, 'unknown')
})
```

再保留 lookup 恢复测试，断言 `recoverCalls=1`、`submitCalls=1`。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts
```

Expected: idempotency 模式仍会调用第二次 `executeSubmit`，新断言失败。

- [ ] **Step 3: 删除提交循环和崩溃后的幂等重提**

删除：

```ts
const MAX_IDEMPOTENT_SUBMIT_ATTEMPTS = 2
```

删除 `executeSubmission()` 中 `while (!result)`、`incrementSubmitAttempt()` 和 `idempotentSubmitDelay()` 的重提分支。提交调用只保留一次：

```ts
let result: AdapterSubmitResult
try {
  result = await this.deps.executeSubmit(plan, {
    taskId,
    request,
    execution
  })
} catch (error) {
  const classified = classifyImageError(error, { phase: 'submit' })
  if (
    classified.code === 'submit_ambiguous' &&
    safety.mode === 'lookup'
  ) {
    const now = this.now()
    this.deps.store.transition(taskId, ['submitting'], {
      state: 'reconciling',
      billed: 'unknown',
      reconcileStartedAt: now,
      nextPollAt: now,
      errorJson: JSON.stringify(classified),
      completedAt: null
    })
    return
  }
  this.deps.store.transition(taskId, ['submitting'], {
    state: classified.code === 'submit_ambiguous' ? 'unknown' : 'failed',
    billed: classified.billed,
    errorJson: JSON.stringify(classified),
    completedAt:
      classified.code === 'submit_ambiguous' ? null : this.now()
  })
  return
}
```

`restore()` 对任何 `submitStartedAt` 存在但没有 handle 的任务：lookup 模式进入 `reconciling`；其他模式进入 `unknown`。不得调用 `runSubmission()`。

- [ ] **Step 4: 运行生命周期回归并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts
pnpm typecheck
```

Expected: lookup 恢复仍通过，idempotency/none 均只提交一次。

- [ ] **Step 5: 提交单次提交状态机**

```bash
git add src/main/ai/images/task-service.ts src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/helpers/image-task-harness.ts
git commit -m "fix(ai): prevent automatic image resubmission"
```

### Task 5: 原任务下载退避、过期 URL 刷新和取消

**Files:**
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/__tests__/helpers/image-task-harness.ts`
- Modify: `src/main/ai/__tests__/image-task-lifecycle.test.ts`
- Modify: `src/main/ai/__tests__/image-download-url-failures.test.ts`

**Interfaces:**
- Consumes: `downloadAttempt`, `ImageResultFetcher`
- Produces: maximum three automatic download passes
- Produces: one persisted `output_refreshed` event for async 401/403/404
- Produces: per-task active download AbortController

- [ ] **Step 1: 扩充 harness 并写失败的生命周期测试**

让 harness 记录：

```ts
persistOutputCalls: number
persistedOutputUrls: string[]
persistOutputErrors: Error[]
```

加入四个测试：

1. 第一次下载抛网络错误、第二次成功，`submitCalls === 1`、同一 `taskId` 完成、`downloadAttempt === 2`。
2. 三次瞬时错误后 `failed/billed=yes`，`submitCalls === 1`，`resultUrlEncrypted` 仍存在。
3. 首次下载抛 `{ statusCode: 403 }`，异步原 handle 只重新 poll 一次并返回新 URL，事件中恰有一个 `output_refreshed`，`submitCalls === 1`。
4. 下载中调用 `cancel()` 会 abort 当前 signal、任务保持 `cancelled`、临时文件清理。

核心断言：

```ts
assert.equal(harness.submitCalls, 1)
assert.equal(harness.store.get(task.taskId)?.downloadAttempt, 2)
assert.equal(
  harness.store
    .listEvents(task.taskId)
    .filter((event) => event.type === 'output_refreshed').length,
  1
)
```

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts
```

Expected: 下载次数不持久化、重试无上限、过期 URL 不刷新、下载取消没有 signal。

- [ ] **Step 3: 把结果 fetcher 和取消 signal 贯通到任务服务**

使用 Task 2 已注入的 `resultFetcher`。给 `persistOutput` 输入增加：

```ts
signal?: AbortSignal
```

任务服务维护：

```ts
private readonly activeDownloads = new Map<string, AbortController>()
```

进入含 URL 的下载批次时创建 controller，传给 `downloadImageArtifact()`；`finally` 删除。`cancel()` 在本地取消 `downloading` 任务前调用：

```ts
this.activeDownloads.get(taskId)?.abort()
```

- [ ] **Step 4: 实现三次自动下载上限**

在实际处理 URL 输出前对当前任务做 compare-and-set：

```ts
const downloadAttempt = record.downloadAttempt + 1
if (
  outputs.some((output) => Boolean(output.url)) &&
  !this.deps.store.incrementDownloadAttempt(
    record.taskId,
    record.downloadAttempt
  )
) {
  return
}
```

失败时只在本次尝试小于 3 且错误可重试时自动调度原任务：

```ts
if (
  classified.retryable &&
  pendingOutputsEncrypted &&
  downloadAttempt < 3
) {
  this.deps.store.transition(record.taskId, ['downloading'], {
    state: 'downloading',
    billed: 'yes',
    nextPollAt: this.now() + this.pollDelay(downloadAttempt),
    errorJson: JSON.stringify({ ...classified, billed: 'yes' })
  })
} else {
  this.deps.store.transition(record.taskId, ['downloading'], {
    state: 'failed',
    billed: 'yes',
    nextPollAt: null,
    errorJson: JSON.stringify({ ...classified, billed: 'yes' }),
    completedAt: this.now()
  })
}
```

内联 Base64 不递增。用户稍后手动恢复会把 `failed` 转回 `downloading`，允许再执行一次，但失败后不会重新开启一组自动三连重试。

- [ ] **Step 5: 实现一次性原任务输出刷新**

增加精确判定：

```ts
function shouldRefreshExpiredOutput(error: AiImageTaskError): boolean {
  return (
    error.phase === 'download' &&
    (error.httpStatus === 401 ||
      error.httpStatus === 403 ||
      error.httpStatus === 404)
  )
}
```

仅当任务仍有 `providerTaskIdEncrypted/statusUrlEncrypted` 且不存在 `output_refreshed` 事件时：先发布 `output_refreshed`，再把同一任务转为 `submitted` 并立即 poll。修改 `readHandle()`：如果 `resultUrlEncrypted` 解密后是 `image_outputs` envelope，不把它当作 provider handle 的 `resultUrl`。

新 poll 返回 outputs 后，继续使用现有 `completeOutputs()`：它必须先把新 outputs 加密写入 `resultUrlEncrypted`，再开始下载。

- [ ] **Step 6: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts
pnpm typecheck
```

Expected: 四类恢复测试通过，所有断言中 `submitCalls` 保持 1。

- [ ] **Step 7: 提交原任务恢复能力**

```bash
git add src/main/ai/images/task-service.ts src/main/ai/__tests__/helpers/image-task-harness.ts src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts
git commit -m "feat(ai): resume original image result tasks"
```

### Task 6: 动态恢复动作和 retry API 语义

**Files:**
- Modify: `src/main/ai/images/task-service.ts`
- Modify: `src/main/ai/__tests__/image-task-lifecycle.test.ts`
- Modify: `src/main/ai/__tests__/image-protocol-contracts.test.ts`

**Interfaces:**
- Produces: `AiImageTask.recoveryAction`
- Changes: `tasks.retry()` dispatches by recovery action
- Guarantees: only `confirm_regenerate` creates a new task

- [ ] **Step 1: 写入恢复动作矩阵测试**

构造并断言以下公开任务：

```ts
assert.equal(preDispatch.recoveryAction, 'retry_pre_dispatch')
assert.equal(withHandle.recoveryAction, 'resume_poll')
assert.equal(withOutputEnvelope.recoveryAction, 'resume_download')
assert.equal(unrecoverable.recoveryAction, 'confirm_regenerate')
assert.equal(completed.recoveryAction, 'none')
```

对 `retry()` 断言：前三种复用原 `taskId` 且 `createdNewTask=false`；`confirm_regenerate` 未确认时拒绝，确认后创建 `retryOf=oldTaskId` 的新任务；`none` 拒绝。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-protocol-contracts.test.ts
```

Expected: 公共任务缺少 `recoveryAction`，现有 retry 仍按 state/billed 粗粒度处理。

- [ ] **Step 3: 实现恢复动作计算**

在任务服务内增加纯函数，优先级必须是输出 URL 高于 provider handle：

```ts
private recoveryAction(record: ImageTaskRecord): AiImageRecoveryAction {
  if (!SETTLED_STATES.has(record.state)) return 'none'
  if (
    record.resultUrlEncrypted &&
    (record.state === 'failed' ||
      record.state === 'blocked' ||
      record.state === 'unknown' ||
      record.state === 'cancelled')
  ) {
    return 'resume_download'
  }
  if (
    record.providerTaskIdEncrypted &&
    record.statusUrlEncrypted &&
    (record.state === 'failed' ||
      record.state === 'blocked' ||
      record.state === 'unknown' ||
      record.state === 'cancelled')
  ) {
    return 'resume_poll'
  }
  if (
    record.submitStartedAt === undefined &&
    record.billed === 'no' &&
    (record.state === 'failed' || record.state === 'blocked')
  ) {
    return 'retry_pre_dispatch'
  }
  if (
    record.state === 'failed' ||
    record.state === 'blocked' ||
    record.state === 'unknown' ||
    record.state === 'safe_to_retry' ||
    record.state === 'cancelled'
  ) {
    return 'confirm_regenerate'
  }
  return 'none'
}
```

`toPublicTask()` 暴露：

```ts
downloadAttempt: record.downloadAttempt,
recoveryAction: this.recoveryAction(record),
```

- [ ] **Step 4: 按动作重写 retry()**

行为表：

```ts
switch (this.recoveryAction(record)) {
  case 'retry_pre_dispatch':
    // 原 task: failed/blocked -> queued -> runSubmission
    break
  case 'resume_poll':
    // 原 task -> submitted, nextPollAt=now
    break
  case 'resume_download':
    // 原 task -> downloading, nextPollAt=now
    break
  case 'confirm_regenerate':
    // require confirmBillableRisk, create({ retryOf })
    break
  case 'none':
    throw new Error('Image task has no available recovery action')
}
```

`retry_pre_dispatch` 只允许 `submitStartedAt` 为空，并清除旧 `errorJson/completedAt`；不得重置 `downloadAttempt`。`confirm_regenerate` 新任务自然从 0 开始。

- [ ] **Step 5: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-protocol-contracts.test.ts
pnpm typecheck
```

Expected: 恢复动作矩阵和 retry 行为全部通过。

- [ ] **Step 6: 提交恢复动作 API**

```bash
git add src/main/ai/images/task-service.ts src/main/ai/__tests__/image-task-lifecycle.test.ts src/main/ai/__tests__/image-protocol-contracts.test.ts
git commit -m "feat(ai): expose image task recovery actions"
```

### Task 7: 同步、流式和编辑接口统一结构化错误

**Files:**
- Create: `src/main/ai/images/operation-error.ts`
- Create: `src/main/ai/__tests__/image-operation-error.test.ts`
- Modify: `src/main/ai/images/legacy-facade.ts`
- Modify: `src/main/ipc/ai.ts`
- Modify: `src/preload/apis/ai.ts`
- Modify: `src/preload/apis/__tests__/ai-images-api.test.ts`
- Modify: `src/main/ai/__tests__/image-legacy-facade.test.ts`

**Interfaces:**
- Produces: `serializeImageOperationError(error)`
- Produces: `{ ok: true, value } | { ok: false, error }` invoke envelope
- Stream error event accepts structured payload; preload remains compatible with old string

- [ ] **Step 1: 写入失败的错误保真测试**

覆盖 generate、generateStream、edit 和旧字符串 stream error。结构化错误断言：

```ts
await assert.rejects(operation, (error: unknown) => {
  const value = error as Error & AiImageOperationErrorPayload
  assert.equal(value.message, 'Generated image download failed')
  assert.equal(value.code, 'download_failed')
  assert.equal(value.phase, 'download')
  assert.equal(value.taskId, 'task-1')
  assert.equal(value.retryable, true)
  assert.equal(value.billed, 'yes')
  assert.equal(value.recoveryAction, 'resume_download')
  assert.deepEqual(Object.keys(value).sort(), [
    'billed',
    'code',
    'phase',
    'recoveryAction',
    'retryable',
    'taskId'
  ])
  return true
})
```

旧字符串仍应得到 `new Error('legacy failure')`。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-operation-error.test.ts src/main/ai/__tests__/image-legacy-facade.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
```

Expected: 流式只传 message，invoke 错误自定义字段被 Electron 丢弃。

- [ ] **Step 3: 让 LegacyImageFacade 产生完整错误对象**

`imageTaskError()` 附加：

```ts
return Object.assign(
  new Error(task.error?.message || `Image task ${task.state}`),
  {
    code: task.error?.code || 'internal_error',
    phase: task.error?.phase || 'download',
    taskId: task.taskId,
    retryable: task.error?.retryable || false,
    billed: task.error?.billed ?? task.billed,
    recoveryAction: task.recoveryAction
  }
)
```

同步补齐 `legacyResultTooLarge` 和“completed but no artifacts”的 `phase/recoveryAction`。

- [ ] **Step 4: 实现稳定错误序列化和 invoke envelope**

`operation-error.ts` 导出：

```ts
export function serializeImageOperationError(
  error: unknown
): AiImageOperationErrorPayload {
  const value = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : {}
  return {
    message: error instanceof Error ? error.message : String(error),
    code: isImageErrorCode(value.code)
      ? value.code
      : 'internal_error',
    phase: isImageErrorPhase(value.phase)
      ? value.phase
      : 'submit',
    taskId: typeof value.taskId === 'string' ? value.taskId : '',
    retryable: value.retryable === true,
    billed:
      value.billed === 'yes' ||
      value.billed === 'no' ||
      value.billed === 'unknown'
        ? value.billed
        : 'unknown',
    recoveryAction: isImageRecoveryAction(value.recoveryAction)
      ? value.recoveryAction
      : 'none'
  }
}
```

主进程 generate/edit 不再 throw 复杂 Error 跨 IPC，而是返回：

```ts
type ImageInvokeResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: AiImageOperationErrorPayload }
```

流式 `ai:images:error` 发送 `serializeImageOperationError(err)`。

- [ ] **Step 5: preload 兼容新旧主进程**

增加：

```ts
function imageOperationError(
  payload: AiImageOperationErrorPayload | string
): Error {
  if (typeof payload === 'string') return new Error(payload)
  const { message, ...details } = payload
  return Object.assign(new Error(message), details)
}
```

generate/edit unwrap 新 envelope，同时接受旧主进程直接返回的成功值。stream `onError` 参数改为 `string | AiImageOperationErrorPayload`。

- [ ] **Step 6: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-operation-error.test.ts src/main/ai/__tests__/image-legacy-facade.test.ts src/preload/apis/__tests__/ai-images-api.test.ts
pnpm typecheck
```

Expected: 三个接口都保留完整字段，旧字符串兼容测试通过。

- [ ] **Step 7: 提交结构化错误契约**

```bash
git add src/main/ai/images/operation-error.ts src/main/ai/__tests__/image-operation-error.test.ts src/main/ai/images/legacy-facade.ts src/main/ipc/ai.ts src/preload/apis/ai.ts src/preload/apis/__tests__/ai-images-api.test.ts src/main/ai/__tests__/image-legacy-facade.test.ts
git commit -m "feat(ai): preserve image recovery errors across ipc"
```

### Task 8: 任务中心展示精确恢复动作

**Files:**
- Modify: `src/renderer/components/ai-image-tasks/state.ts`
- Modify: `src/renderer/components/ai-image-tasks/AiImageTaskDetail.tsx`
- Modify: `src/renderer/components/AiImageTasksView.tsx`
- Modify: `src/renderer/__tests__/ai-image-task-center-state.test.ts`
- Modify: `src/renderer/__tests__/ai-image-task-center-ui.test.ts`

**Interfaces:**
- Consumes: `AiImageTask.recoveryAction`, `downloadAttempt`
- Produces labels: `继续提交`, `继续查询`, `重新下载`, `重新生成`
- Confirms only: `confirm_regenerate`

- [ ] **Step 1: 写入失败的动作文案和确认测试**

添加纯函数断言：

```ts
assert.equal(imageTaskRecoveryLabel('retry_pre_dispatch'), '继续提交')
assert.equal(imageTaskRecoveryLabel('resume_poll'), '继续查询')
assert.equal(imageTaskRecoveryLabel('resume_download'), '重新下载')
assert.equal(imageTaskRecoveryLabel('confirm_regenerate'), '重新生成')
assert.equal(imageTaskRecoveryLabel('none'), null)
```

UI 静态渲染断言 `resume_download` 只显示“重新下载”且详情包含“下载尝试 3”；交互测试断言前三种动作不弹确认框，`confirm_regenerate` 弹出“重新生成可能产生新的图片费用”，并只在确认后传 `confirmBillableRisk: true`。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/renderer/__tests__/ai-image-task-center-state.test.ts src/renderer/__tests__/ai-image-task-center-ui.test.ts
```

Expected: 当前任务中心只按 state 显示“重试任务”，所有重试都会确认。

- [ ] **Step 3: 用 recoveryAction 替换粗粒度 retry state**

在 `state.ts` 增加：

```ts
export function imageTaskRecoveryLabel(
  action: AiImageRecoveryAction
): string | null {
  const labels: Record<AiImageRecoveryAction, string | null> = {
    retry_pre_dispatch: '继续提交',
    resume_poll: '继续查询',
    resume_download: '重新下载',
    confirm_regenerate: '重新生成',
    none: null
  }
  return labels[action]
}
```

删除 `IMAGE_TASK_RETRY_STATES` 和 `imageTaskRetryRisk()` 的 UI 决策职责。详情按钮存在条件改为 `recoveryAction !== 'none'`，按钮文案来自上述函数；执行状态区加入：

```tsx
<DetailRow label="下载尝试">{task.downloadAttempt}</DetailRow>
<DetailRow label="恢复动作">
  {imageTaskRecoveryLabel(task.recoveryAction) || '无'}
</DetailRow>
```

- [ ] **Step 4: 只为重新生成请求确认**

`handleRetry()` 分支：

```ts
const confirmRegenerate = task.recoveryAction === 'confirm_regenerate'
if (confirmRegenerate) {
  const { response } = await window.mulby.dialog.showMessageBox({
    type: 'warning',
    title: '确认重新生成',
    message: '重新生成会创建新的供应商图片任务，可能产生新的图片费用。',
    detail: `State: ${task.state}\nBilled: ${task.billed}\nError code: ${task.error?.code || '—'}`,
    buttons: ['取消', '确认重新生成'],
    defaultId: 0,
    cancelId: 0
  })
  if (response !== 1) return
}
const result = await actions.retryTask(
  task.taskId,
  confirmRegenerate
)
```

恢复成功消息区分“已继续查询原任务”“已重新下载原任务”“已创建重新生成任务”。

- [ ] **Step 5: 运行测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/renderer/__tests__/ai-image-task-center-state.test.ts src/renderer/__tests__/ai-image-task-center-ui.test.ts
pnpm typecheck
```

Expected: 状态和 UI 测试全部通过。

- [ ] **Step 6: 提交任务中心恢复 UX**

```bash
git add src/renderer/components/ai-image-tasks/state.ts src/renderer/components/ai-image-tasks/AiImageTaskDetail.tsx src/renderer/components/AiImageTasksView.tsx src/renderer/__tests__/ai-image-task-center-state.test.ts src/renderer/__tests__/ai-image-task-center-ui.test.ts
git commit -m "feat(ai): show precise image recovery actions"
```

### Task 9: 技术漫画图片调用移除外层自动重提

**Repository:** `/Users/zhuanz/workspace/other/mulby-all/mulby-plugins`

**Files:**
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`
- Modify: `packages/manga-core/src/components/CharacterGenerator.tsx`
- Modify: `packages/manga-core/src/hooks/useImageQueue.ts`
- Modify: `packages/manga-core/src/services/asyncPool.ts`
- Modify: `packages/manga-core/src/services/mulbyAiService.ts`
- Create: `packages/manga-core/src/__tests__/image-submit-once.test.tsx`

**Interfaces:**
- Preserves: `startOrAdoptFlight()` singleflight adoption
- Preserves: `asyncPool()` concurrency control and abort epoch
- Removes from image callers: `withRetryOnce()`
- Leaves available in manga-kit: generic `withRetryOnce` export for unrelated consumers

- [ ] **Step 1: 写入失败的真实调用行为测试**

给 workspace 根增加 `tsx`、`react-test-renderer` 和对应类型依赖，并增加 `test:manga-image-once` 脚本：

```json
{
  "test:manga-image-once": "node --import tsx --test packages/manga-core/src/__tests__/image-submit-once.test.tsx"
}
```

测试使用 `react-test-renderer` 挂载真实 `CharacterGenerator` 和一个调用真实 `useImageQueue` 的最小 Harness；在 `window.mulby.ai` 这个真实宿主边界提供完整 fake（包括模型列表、附件和图片 API）。每个 fake 调用都抛出带 `billed=yes/recoveryAction=resume_download` 的错误，等待组件/hook settle 后断言：

```ts
assert.equal(characterCalls, 1)
assert.equal(propCalls, 1)
assert.equal(sceneCalls, 1)
assert.equal(panelCalls, 1)
```

漫画页传入参考图，覆盖真实 `images.edit` 路径。再挂载两个使用同一资产 key 的 `CharacterGenerator`，让 fake 返回同一个可控 Promise，断言 singleflight 领养仍只调用一次；resolve 后两个组件均完成各自更新回调。测试断言用户可观察的 API 调用次数和状态更新，不读取或匹配源码文本。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
pnpm test:manga-image-once
```

Expected: fake 图片 API 在首次失败后被调用两次，四条单次调用断言失败；singleflight 基线测试保持通过。

- [ ] **Step 3: 人物、道具和场景只调用宿主一次**

导入改为：

```ts
import { asyncPool } from '../services/asyncPool'
```

三个调用都保留 singleflight，但删除 retry wrapper，例如人物：

```ts
const imageData = await startOrAdoptFlight(
  flightKey,
  () => generateCharacterReference(
    char.name,
    char.description,
    style,
    onUsageCallback,
    makeProgressHandler(key)
  )
)
```

道具调用替换为：

```ts
const imageData = await startOrAdoptFlight(
  flightKey,
  () => generatePropReference(
    prop.name,
    prop.description,
    style,
    mainCharacterName,
    storyMode,
    onUsageCallback,
    makeProgressHandler(key)
  )
)
```

场景调用替换为：

```ts
const imageData = await startOrAdoptFlight(
  flightKey,
  () => generateSceneReference(
    scene.name,
    scene.description,
    style,
    mainCharacterName,
    storyMode,
    onUsageCallback,
    makeProgressHandler(key)
  )
)
```

更新注释为“失败由宿主任务中心恢复，不在插件侧新建请求”。

- [ ] **Step 4: 漫画页面生成只调用宿主一次**

`useImageQueue.ts` 调用改为：

```ts
const base64Image = await generatePanelImage(
  page.image_prompt,
  ratio,
  references,
  (stat) => trackUsage(`Draw Page ${page.page_number}`, stat),
  onProgress
)
```

`services/asyncPool.ts` 不再包装/导出 `withRetryOnce`；`mulbyAiService.ts` 中只更新与图片 retry 相关的注释，不改 AbortError 和 epoch 行为。

- [ ] **Step 5: 运行测试和两个漫画插件构建**

Run:

```bash
pnpm test:manga-image-once
pnpm --filter tech-manga build
pnpm --filter horror-manga build
```

Expected: 源码契约通过，两个共享 manga-core 的插件构建成功。

- [ ] **Step 6: 提交插件单次调用改造**

```bash
git add package.json pnpm-lock.yaml packages/manga-core/src/components/CharacterGenerator.tsx packages/manga-core/src/hooks/useImageQueue.ts packages/manga-core/src/services/asyncPool.ts packages/manga-core/src/services/mulbyAiService.ts packages/manga-core/src/__tests__/image-submit-once.test.tsx
git commit -m "fix(manga): let host recover image tasks"
```

### Task 10: 同步插件公开类型中的图片错误契约

**Repository:** `/Users/zhuanz/workspace/other/mulby-all/mulby-plugins`

**Files:**
- Modify: `packages/mulby-types/mulby.d.ts`
- Refresh: `packages/mulby-types/host-shared/`
- Modify: `packages/mulby-types/sync-manifest.json`

**Interfaces:**
- Produces for plugins: `AiImageRecoveryAction`
- Produces for plugins: `AiImageOperationErrorPayload`
- Keeps `window.mulby.ai.images` Promise success signatures unchanged

- [ ] **Step 1: 在公开声明中加入结构化错误类型**

在 `mulby.d.ts` 的图片类型附近加入：

```ts
type AiImageRecoveryAction =
  | 'retry_pre_dispatch'
  | 'resume_poll'
  | 'resume_download'
  | 'confirm_regenerate'
  | 'none'

type AiImageTaskErrorCode =
  | 'invalid_request'
  | 'unsupported_operation'
  | 'unsupported_parameter'
  | 'auth_failed'
  | 'permission_denied'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'content_policy'
  | 'input_upload_failed'
  | 'provider_rejected'
  | 'provider_unavailable'
  | 'network_policy'
  | 'submit_ambiguous'
  | 'provider_task_not_found'
  | 'poll_failed'
  | 'download_failed'
  | 'protocol_response_mismatch'
  | 'reconcile_failed'
  | 'legacy_result_too_large'
  | 'cancelled'
  | 'timeout'
  | 'internal_error'

interface AiImageOperationErrorPayload {
  message: string
  code: AiImageTaskErrorCode
  phase: 'validate' | 'prepare' | 'submit' | 'poll' | 'cancel' | 'download'
  taskId: string
  retryable: boolean
  billed: 'yes' | 'no' | 'unknown'
  recoveryAction: AiImageRecoveryAction
}
```

不要把 rejected error 写进 Promise 成功泛型，不改变现有插件调用签名。

- [ ] **Step 2: 从当前宿主 worktree 刷新类型快照**

Run:

```bash
MULBY_REPO=/Users/zhuanz/workspace/other/mulby-all/mulby/.worktrees/ai-images-platform node scripts/sync-mulby-types.mjs
```

Expected: `host-shared/ai.ts` 包含宿主新契约，manifest 的 host commit、文件哈希和 baseline 哈希被刷新。检查 diff，确认没有生成文件落到插件源码目录。

- [ ] **Step 3: 运行类型漂移检查与漫画构建**

Run:

```bash
MULBY_REPO=/Users/zhuanz/workspace/other/mulby-all/mulby/.worktrees/ai-images-platform node scripts/sync-mulby-types.mjs --check
pnpm --filter tech-manga build
pnpm --filter horror-manga build
```

Expected: 漂移检查通过，两个插件构建成功。

- [ ] **Step 4: 提交插件类型同步**

```bash
git add packages/mulby-types/mulby.d.ts packages/mulby-types/host-shared packages/mulby-types/sync-manifest.json
git commit -m "types(ai): expose image recovery errors"
```

### Task 11: API 文档、完整回归和真实验收准备

**Repository:** `/Users/zhuanz/workspace/other/mulby-all/mulby/.worktrees/ai-images-platform`

**Files:**
- Modify: `docs/apis/ai.md`

**Interfaces documented:**
- Open HTTP(S) result download versus guarded provider control requests
- `AiImageOperationErrorPayload`
- `recoveryAction` meanings
- One-submit rule and explicit regenerate confirmation

- [ ] **Step 1: 更新 AI API 文档**

文档必须明确：

```text
图片生成/编辑请求由宿主图片任务系统管理。供应商返回的远程 HTTP(S)
图片结果使用系统网络栈下载，不要求结果域名白名单；下载时不会转发供应商
Authorization、Cookie 或自定义认证头。

一次宿主任务最多提交一次可能计费的生成请求。resume_poll、
resume_download 和 retry_pre_dispatch 复用原 taskId；只有
confirm_regenerate 在用户确认后创建带 retryOf 的新任务。
```

列出结构化错误七个字段，并说明旧插件继续可读 `Error.message`。

- [ ] **Step 2: 校验 API 文档覆盖面**

Run:

```bash
pnpm check:api-docs
```

Expected: API 表面检查通过；`docs/apis/ai.md` 仍覆盖 preload 对外暴露的全部图片方法。

- [ ] **Step 3: 运行宿主定向与完整验证**

Run:

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-result-fetcher.test.ts \
  src/main/ai/__tests__/image-artifact-store.test.ts \
  src/main/ai/__tests__/image-download-url-failures.test.ts \
  src/main/ai/__tests__/image-task-store.test.ts \
  src/main/ai/__tests__/image-task-lifecycle.test.ts \
  src/main/ai/__tests__/image-legacy-facade.test.ts \
  src/main/ai/__tests__/image-operation-error.test.ts \
  src/preload/apis/__tests__/ai-images-api.test.ts \
  src/renderer/__tests__/ai-image-task-center-state.test.ts \
  src/renderer/__tests__/ai-image-task-center-ui.test.ts
pnpm typecheck
pnpm lint
pnpm test:unit
pnpm check:api-docs
pnpm build:bundle
```

Expected: 全部 exit 0；lint 只允许仓库基线已有 warning，不允许新增 error/warning。

- [ ] **Step 4: 再次验证插件仓库**

Run from `/Users/zhuanz/workspace/other/mulby-all/mulby-plugins`:

```bash
pnpm test:manga-image-once
MULBY_REPO=/Users/zhuanz/workspace/other/mulby-all/mulby/.worktrees/ai-images-platform node scripts/sync-mulby-types.mjs --check
pnpm --filter tech-manga build
pnpm --filter horror-manga build
```

Expected: 全部通过。

- [ ] **Step 5: 提交 API 文档**

```bash
git add docs/apis/ai.md
git commit -m "docs(ai): document image result recovery"
```

- [ ] **Step 6: 执行真实手工验收并记录结果**

在宿主 worktree 运行 `pnpm dev`，按以下顺序测试，不在仓库写入 Key：

1. ToAPIs 异步模型生成人物：供应商控制台只有一个生成任务，Mulby 最终回显制品。
2. ToAPIs 生成人物、道具、场景和漫画编辑：每个用户动作各一个上游任务。
3. 下载阶段断网后恢复：原 `taskId` 继续下载，供应商控制台没有新增生成 POST。
4. 模拟签名 URL 失效：任务时间线只有一个 `output_refreshed`，随后继续原上游任务。
5. Vibe `gpt-image-2` 同步内联结果：仍直接完成，不增加 `downloadAttempt`。
6. 任务中心“继续查询/重新下载”不弹计费确认；“重新生成”弹确认，确认后才出现带 `retryOf` 的新任务。

把验收结果写入本次开发交接说明或 PR 描述，不提交供应商 Key、完整 Prompt、签名 URL、Base64 或控制台隐私数据。
