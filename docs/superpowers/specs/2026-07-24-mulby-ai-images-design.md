<PRD>

# Mulby AI 图片生成平台产品需求

> 日期：2026-07-24
>
> 状态：设计已确认，等待实施计划
>
> 适用仓库：`mulby`；`mulby-plugins` 仅用于兼容验收
>
> 目标分支：`feat/image-size-format`

## 1. 背景

Mulby 是面向插件的 AI 聚合接入层。当前图片能力已经提供：

- `ai.images.generate()`
- `ai.images.generateStream()`
- `ai.images.edit()`
- `ai.attachments.*`
- `ai.abort(requestId)`

当前实现可以兼容部分 OpenAI、Gemini 和 OpenAI-compatible 服务，也在
`feat/image-size-format` 中增加了图片尺寸格式、编辑传输方式、上传端点以及异步任务网关适配。
但现有实现仍以运行时策略猜测和逐级 fallback 为主，存在以下问题：

1. 不同厂商的生成、编辑、上传、流式和异步任务协议被混在同一条 pipeline 中。
2. 网络错误或轮询失败可能重新执行整个生成请求，带来重复生成和重复计费风险。
3. 通用 HTTP `400` 曾被视为“协议不兼容”，可能错误切换到另一种付费调用方式。
4. 异步任务状态主要存在内存中，插件窗口关闭或 Mulby 重启后不能可靠恢复。
5. 附件文件虽然落盘，但附件元数据只保存在内存中，重启后不能继续解析附件 ID。
6. 中转站协议差异通过运行时尝试发现，缺少可解释、可配置的能力模型。
7. 现有 API 直接返回 Base64，便于旧插件使用，但不适合作为可恢复任务和大图片的长期数据模型。

本设计把图片能力重构为一个独立的、可持久化的图片任务平台，同时保持现有插件 API
向后兼容。

## 2. 产品目标

### 2.1 必须实现

1. 保持现有 `generate`、`generateStream`、`edit` 和 `ai.abort` 行为兼容，
   尤其保证 `mulby-plugins/packages/manga-core` 和 `tech-manga` 继续工作。
2. 提供新的 `images.tasks.*` API，让插件能够创建、查询、订阅、取消和安全重试图片任务。
3. 异步图片任务在插件窗口关闭、Renderer 重载和 Mulby 重启后仍可恢复。
4. 将不同图片协议封装为显式适配器，不再通过付费请求猜测协议。
5. 在真正提交之前完成参数与能力校验，明确指出不支持的操作或参数。
6. 区分提交、轮询、取消和下载阶段；任何可能已经提交的请求都不能自动重新提交。
7. 生成结果保存为 Mulby 管理的本地制品和附件；旧 API 按需转换为 Base64。
8. 支持官方厂商、OpenAI-compatible 中转站以及异步任务型图片服务的声明式配置。
9. 旧图片配置可以无损迁移，并在过渡期支持旧版本 Mulby 回退。
10. 图片能力目录、日志和诊断信息不能泄露密钥、签名 URL、图片内容或完整 prompt。

### 2.2 明确不做

1. 不设计或接入视频模型。
2. 不迁移 `feat/ai-media` 中的视频 API、视频参数、视频适配器、视频任务或视频数据表。
3. 不改变现有文字大模型 API 和执行语义。
4. 不允许插件动态传入请求 URL、鉴权 Header 或自定义可执行适配器代码。
5. 不保证旧 Promise 在 Renderer 或进程销毁后恢复；恢复能力由新的任务 API 提供。
6. 不用真实付费图片生成请求作为自动协议探测。

## 3. 用户故事

### US-1：旧插件无感升级

作为现有插件作者，我可以继续调用 `ai.images.generate()`、`generateStream()` 和
`edit()`，无需立即修改插件代码。

验收：

- 方法签名保持兼容。
- 返回结果继续包含 `images: string[]` 和 `tokens`。
- 流式调用继续发出当前格式的状态、预览和 `__requestId`。
- `ai.abort(requestId)` 仍能作用于对应图片任务。

### US-2：可恢复的图片任务

作为插件作者，我可以提交图片任务并保存 `taskId`；即使插件窗口关闭或 Mulby
重启，也可以重新查询并订阅该任务。

验收：

- 新 API 可以提交、查询、分页列出、订阅和取消任务。
- 有厂商任务 ID 的任务在重启后继续轮询原任务。
- 已开始提交但未获得厂商任务 ID 的任务进入 `unknown`，不会自动重提。
- 已完成任务返回持久化制品引用。

### US-3：安全适配不同厂商和中转站

作为 Mulby 用户，我可以为 Provider 选择图片协议 Profile，并查看该 Provider/模型
支持的图片能力，不依赖 Mulby 静默发送多个测试请求。

验收：

- 设置界面展示协议、操作、输入、尺寸、格式、生命周期和取消能力。
- 中转站可以选择协议模板并进行模型级能力覆盖。
- 运行时只使用解析后唯一确定的适配器。
- 真实图片测试必须由用户主动触发并提示可能计费。

### US-4：调用前获得明确校验结果

作为插件作者，我可以在提交前调用 `images.validateInput()`，判断当前模型是否支持
编辑、mask、参考图片数量、宽高比、分辨率和输出格式。

验收：

- 校验本身不访问付费生成端点。
- 返回稳定的错误码、字段路径和修正建议。
- 实际提交与预校验使用同一份解析后能力数据。

### US-5：可诊断但不泄密

作为用户或维护者，我可以复制一份图片任务诊断信息，定位中转站协议、轮询或下载问题，
同时不暴露密钥和用户图片。

验收：

- 诊断包含任务状态时间线、Profile/适配器版本、脱敏厂商错误和能力来源。
- 不包含 API Key、Authorization、Base64、Multipart、完整 prompt 或带签名查询参数的 URL。

## 4. 产品行为

### 4.1 旧 API

以下公开 API 保持兼容：

```ts
ai.images.generate(input)
ai.images.generateStream(input, onChunk)
ai.images.edit(input)
ai.abort(requestId)
```

它们成为新任务平台的兼容门面：

1. 将旧参数转换成 `AiImageRequest`。
2. 创建持久化任务。
3. 等待该任务进入终态。
4. 将本地图片制品转换为旧 Base64/Data URL 结果。
5. 将结构化错误包装为兼容的 `Error`。

旧 Promise 无法跨进程恢复，但对应任务仍然存在；新插件可以通过任务 API 找回。

### 4.2 新 API

新增：

```ts
ai.images.providers.describe(...)
ai.images.validateInput(...)
ai.images.tasks.submit(...)
ai.images.tasks.get(...)
ai.images.tasks.list(...)
ai.images.tasks.cancel(...)
ai.images.tasks.retry(...)
ai.images.tasks.subscribe(...)
ai.images.tasks.unsubscribe(...)
ai.images.tasks.onEvent(...)
```

Renderer 可以使用事件回调。无常驻 Renderer 的后台插件通过 `get/list` 轮询权威状态。

### 4.3 权限与归属

- 每个任务记录调用插件身份。
- 插件默认只能访问自己创建的任务和附件。
- 系统设置页面和受信任的系统插件可以获得管理视图。
- 插件不能通过请求参数改变 Provider 端点、密钥、鉴权方式或任务归属。

## 5. 成功指标

1. 旧图片 API 和 `tech-manga` 回归用例全部通过。
2. 所有“提交结果不确定”的故障注入用例中，生成端点最多调用一次。
3. 异步任务在主进程重启后能够继续轮询并取得结果。
4. 运行时不再存在跨协议的付费图片探测。
5. Provider 和模型能力可以在提交前查询、解释和校验。
6. 所有图片协议差异只存在于 Profile 和适配器层，业务调用层不判断具体厂商。

## 6. 范围假设

1. Mulby 主进程是图片任务的唯一执行者；Renderer 不直接调用厂商 API。
2. 已配置的 Provider 凭据仍由现有设置和安全存储体系管理。
3. 厂商异步任务若提供任务 ID 或状态 URL，Mulby 可以在凭据仍有效时恢复轮询。
4. 若提交是否成功无法确认且厂商不支持幂等键或查询恢复，宁可要求用户确认风险，也不自动重提。
5. 文字大模型继续使用现有 Provider 和模型配置；本设计只扩展其中的图片专属配置。

</PRD>

<TECH_DESIGN>

# Mulby AI 图片生成平台技术设计

## 1. 设计决策摘要

采用“图片专属平台”方案：

```mermaid
flowchart LR
    Legacy["旧 API 兼容门面"] --> Normalizer["请求规范化与能力校验"]
    Tasks["新 images.tasks API"] --> Normalizer
    Normalizer --> Resolver["Provider / Profile 解析"]
    Resolver --> Adapter["唯一协议适配器"]
    Adapter --> TaskService["持久化任务服务"]
    TaskService --> Provider["厂商或中转站"]
    TaskService --> Artifacts["制品与附件存储"]
    TaskService --> Events["事件中心"]
```

核心决策：

1. 新建 `src/main/ai/images/`，承载图片请求、Profile、适配器、任务、事件和制品逻辑。
2. 适配器只负责“规划请求、解析响应”，HTTP 执行、状态机、重试和持久化由任务服务负责。
3. 每个任务在提交前固定 Provider、Profile 和适配器版本；目录更新不能改变运行中的任务。
4. 同一任务提交后不得切换协议或重新执行生成；轮询和下载重试不等于重新生成。
5. AI SDK 可以作为某个显式适配器的内部实现，但不能作为失败后的隐藏 fallback。
6. 从 `feat/ai-media` 只提取通用思想：持久化任务、提交哨兵、unknown、费用风险、
   事件、制品和签名目录；不复用视频 API 或视频模型抽象。

## 2. 方案比较

### 方案 1：继续扩展当前 fallback pipeline

优点是代码改动少；缺点是协议、重试和业务继续耦合，无法从结构上消除重复计费风险，
也难以可靠恢复异步任务。否决。

### 方案 2：整体裁剪并迁移 `feat/ai-media`

可以快速获得任务框架，但会把面向视频的参数和抽象带入当前范围，增加图片 API
复杂度和长期维护成本。否决。

### 方案 3：图片专属平台，提取通用任务安全能力

既保留经过验证的持久化与费用安全原则，又让图片能力模型保持清晰，并能渐进替换现有
实现。采用本方案。

## 3. 模块边界

建议新增：

```text
src/main/ai/images/
├── request-normalizer.ts
├── provider-profile.ts
├── profile-registry.ts
├── profile-catalog.ts
├── capability-validator.ts
├── adapter.ts
├── adapters/
│   ├── openai-images.ts
│   ├── azure-openai-images.ts
│   ├── gemini-images.ts
│   ├── openai-compatible-images.ts
│   ├── async-job-images.ts
│   └── multipart-images.ts
├── task-service.ts
├── task-store.ts
├── task-worker.ts
├── event-hub.ts
├── artifact-store.ts
├── errors.ts
└── redaction.ts
```

主要现有改动点：

- `src/shared/types/ai.ts`：新增公开请求、能力、任务、事件和错误类型，保留旧类型。
- `src/preload/apis/ai.ts`：增加新 IPC 门面；旧方法切到任务兼容层。
- `src/main/ai/service.ts`：保留公开服务入口，委托给新的图片服务。
- `src/main/ai/attachments.ts`：附件元数据持久化，远程引用缓存重新设计。
- AI IPC/controller 注册处：增加 providers、validate 和 tasks handlers。
- AI 设置类型与设置 UI：增加 Profile 和图片能力覆盖。
- `docs/apis/ai.md`：同时记录旧 API 和推荐的新任务 API。

迁移期可以保留现有 `image-pipeline.ts`、`image-orchestration.ts` 和策略存储，但一个任务
只能在“新平台”或“旧平台”中选择其一，禁止新适配器提交失败后再落入旧 pipeline。

## 4. 公共数据模型

### 4.1 请求

```ts
export type AiImageOperation = 'generate' | 'edit' | 'inpaint' | 'variation'
export type AiImageInputRole = 'source' | 'reference' | 'mask'

export interface AiImageRequest {
  operation: AiImageOperation
  model: string
  prompt: string
  clientTag?: string
  inputs?: Array<{
    attachmentId: string
    role: AiImageInputRole
  }>
  output?: {
    aspectRatio?: string
    exactSize?: { width: number; height: number }
    resolution?: 'auto' | '512' | '1K' | '2K' | '4K'
    quality?: string
    format?: 'png' | 'jpeg' | 'webp'
    background?: 'auto' | 'opaque' | 'transparent'
    count?: number
  }
  providerOptions?: Record<string, unknown>
}
```

规范化规则：

- `generate` 不需要输入图片。
- `edit` 至少需要一个 `source`，可包含 `reference`。
- 带 `mask` 的旧 `edit()` 规范化为 `inpaint`。
- `inpaint` 必须有且只有一个主 `source`，并有一个 `mask`。
- `variation` 至少需要一个 `source`。
- `exactSize`、`aspectRatio`、`resolution` 同时出现时由 Profile 声明是否允许组合；
  默认互斥，避免静默丢弃用户参数。
- `providerOptions` 只允许当前适配器 Profile 声明的字段；不能控制传输层。

### 4.2 能力

```ts
export interface AiImageCapabilities {
  operations: AiImageOperation[]
  input: {
    maxSourceImages: number
    maxReferenceImages: number
    supportsMask: boolean
    acceptedMimeTypes: string[]
    maxBytesPerImage?: number
  }
  output: {
    sizeMode: 'exact' | 'ratio' | 'resolution' | 'omit'
    exactSizes?: Array<{ width: number; height: number }>
    aspectRatios?: string[]
    resolutions?: Array<'auto' | '512' | '1K' | '2K' | '4K'>
    formats?: Array<'png' | 'jpeg' | 'webp'>
    qualities?: string[]
    backgrounds?: Array<'auto' | 'opaque' | 'transparent'>
    maxCount: number
  }
  lifecycle: {
    mode: 'sync' | 'stream' | 'async'
    nativePreview: boolean
    cancellable: boolean
  }
  providerOptions?: Record<string, AiImageProviderOptionSchema>
}
```

`images.providers.describe()` 返回最终解析后的 Profile、能力、字段来源、警告和是否需要
用户确认。`images.validateInput()` 使用相同解析结果，不重复实现规则。

### 4.3 任务

```ts
export type AiImageTaskState =
  | 'queued'
  | 'preparing'
  | 'submitting'
  | 'submitted'
  | 'running'
  | 'cancelling'
  | 'downloading'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked'
  | 'unknown'

export interface AiImageTask {
  taskId: string
  clientTag?: string
  request: AiImageRequestSummary
  state: AiImageTaskState
  revision: number
  progress?: number
  artifacts: AiImageArtifact[]
  error?: AiImageTaskError
  usage?: AiImageUsage
  billed: 'yes' | 'no' | 'unknown'
  retryOf?: string
  cancellation?: {
    scope: 'provider' | 'local'
    remoteMayContinue: boolean
    requestedAt: string
  }
  createdAt: string
  updatedAt: string
  completedAt?: string
}
```

公开任务快照只返回脱敏请求摘要，不回传 Provider 凭据、内部 URL 和完整传输请求。
`completed`、`failed`、`cancelled` 是终态；`blocked` 和 `unknown` 不是自动执行状态，
但可以在配置修复、恢复同一厂商 handle 或用户显式确认费用风险后继续处理。

### 4.4 制品

```ts
export interface AiImageArtifact {
  artifactId: string
  attachmentId: string
  mimeType: string
  size: number
  width?: number
  height?: number
  sha256: string
  createdAt: string
}
```

原始结果 URL 默认不暴露给插件。若任务恢复期间必须保存签名 URL，它属于内部加密字段；
下载成功后清除。

### 4.5 错误

```ts
export interface AiImageTaskError {
  code:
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
    | 'submit_ambiguous'
    | 'provider_task_not_found'
    | 'poll_failed'
    | 'download_failed'
    | 'cancelled'
    | 'timeout'
    | 'internal_error'
  phase: 'validate' | 'prepare' | 'submit' | 'poll' | 'cancel' | 'download'
  message: string
  retryable: boolean
  billed: 'yes' | 'no' | 'unknown'
  providerCode?: string
  httpStatus?: number
  details?: Record<string, unknown>
}
```

错误解析优先级：

```text
适配器明确规则
→ Profile 状态码与错误码规则
→ HTTP 通用分类
→ unknown/internal_error
```

通用 `400` 是请求失败，不是协议不兼容；`401/403` 不得污染能力数据；`429/5xx`
是否可重试必须结合当前阶段判断。

## 5. 公共 API

### 5.1 Provider 和校验

```ts
images.providers.describe(input: {
  providerId?: string
  model?: string
}): Promise<AiImageProviderDescription>

images.validateInput(
  request: AiImageRequest
): Promise<{
  valid: boolean
  normalized?: AiImageRequest
  errors: AiImageValidationIssue[]
  warnings: AiImageValidationIssue[]
  provider?: AiImageProviderDescription
}>
```

`validateInput` 不调用生成、编辑或上传端点。模型列表或只读元数据检查属于设置流程，
不属于每次校验。

### 5.2 任务

```ts
images.tasks.submit(
  request: AiImageRequest
): Promise<AiImageTask>

images.tasks.get(input: {
  taskId: string
}): Promise<AiImageTask | null>

images.tasks.list(input?: {
  states?: AiImageTaskState[]
  clientTag?: string
  limit?: number
  cursor?: string
}): Promise<{
  tasks: AiImageTask[]
  nextCursor?: string
}>

images.tasks.cancel(input: {
  taskId: string
}): Promise<AiImageTask>

images.tasks.retry(input: {
  taskId: string
  confirmBillableRisk?: boolean
}): Promise<{
  task: AiImageTask
  createdNewTask: boolean
}>

images.tasks.subscribe(input: {
  taskId?: string
  clientTag?: string
  sinceRevision?: number
}): Promise<{
  subscriptionId: string
  snapshots: AiImageTask[]
}>

images.tasks.unsubscribe(input: {
  subscriptionId: string
}): Promise<void>

images.tasks.onEvent(
  listener: (event: AiImageTaskEvent) => void
): () => void
```

`retry` 是阶段感知的：

- 若已有厂商任务 ID，且失败点仅为轮询或下载，则恢复同一个远端任务，不重新提交，
  `createdNewTask=false`。
- 若提交前明确失败且 `billed='no'`，创建替代任务，`createdNewTask=true`。
- 若无厂商任务 ID 且 `billed='yes'|'unknown'`，必须
  `confirmBillableRisk=true`，并创建新的任务 ID；原任务保持不变。

### 5.3 事件

```ts
export interface AiImageTaskEvent {
  eventId: string
  taskId: string
  revision: number
  type:
    | 'state_changed'
    | 'progress'
    | 'preview'
    | 'artifact_ready'
    | 'warning'
    | 'terminal'
  state: AiImageTaskState
  progress?: number
  preview?: AiImagePreview
  artifact?: AiImageArtifact
  error?: AiImageTaskError
  timestamp: number
}
```

事件保证至少一次投递，不保证恰好一次。调用方以 `taskId + revision` 去重；revision
有缺口时调用 `tasks.get()` 获取权威快照。订阅后先返回当前快照，再发送新事件。

数据库保存状态变化、警告、制品和终态事件；高频进度只合并保存最新值。

## 6. 旧 API 映射

### 6.1 `generate`

```text
prompt/model/size/aspectRatio/count
→ operation=generate
→ output.exactSize 或 output.aspectRatio
→ submit
→ 等待终态
→ artifact 转 Base64
```

### 6.2 `generateStream`

1. 创建任务并把 `taskId` 映射为现有 `requestId`。
2. 立即通过合成 chunk 发送 `{ __requestId: taskId }`。
3. `state_changed/progress` 转换成旧 `status` chunk。
4. 只有厂商原生提供预览时才转换成旧 `preview` chunk。
5. 完成后把本地制品转换为 Base64 并 resolve Promise。
6. Renderer 销毁后移除回调，但主进程任务继续。

### 6.3 `edit`

- `imageAttachmentId` → `source`
- `referenceAttachmentIds` → `reference`
- `maskAttachmentId` → `mask`，并将操作规范化为 `inpaint`
- `size/aspectRatio` → `output`
- `requestId` → `taskId`/取消别名

旧接口返回的 `tokens` 继续保持 `AiTokenBreakdown`。新任务的 `usage` 可以区分厂商返回
用量和 Mulby 估算值，但本设计不把图片张数或费用强行伪装成文本 token。

## 7. Provider Profile 与适配器

### 7.1 Profile

```ts
interface AiImageProviderProfile {
  id: string
  version: string
  adapter: string
  capabilities: AiImageCapabilities
  endpoints: {
    generate?: EndpointTemplate
    edit?: EndpointTemplate
    upload?: EndpointTemplate
    poll?: EndpointTemplate
    cancel?: EndpointTemplate
  }
  requestMapping: DeclarativeRequestMapping
  responseExtraction: DeclarativeResponseExtraction
  statusMapping?: Record<string, AiImageTaskState>
  errorRules?: AiImageErrorRule[]
}
```

Profile 是声明式数据，不包含可执行 JavaScript。任务创建时保存解析后的 Profile
版本和必要快照，避免远程目录更新改变正在执行的任务。

解析优先级：

```text
模型级图片配置
→ Provider 实例图片配置
→ 内置/签名目录 Profile
→ 旧字段迁移结果
```

### 7.2 适配器接口

```ts
interface AiImageAdapter {
  validate(context: AdapterContext, request: AiImageRequest): ValidationResult
  prepareInputs(context: AdapterContext, request: AiImageRequest): InputPlan
  buildSubmit(context: AdapterContext, request: AiImageRequest): HttpRequestPlan
  parseSubmit(context: AdapterContext, response: HttpResponse): SubmitResult
  buildPoll?(context: AdapterContext, handle: ProviderTaskHandle): HttpRequestPlan
  parsePoll?(context: AdapterContext, response: HttpResponse): PollResult
  buildCancel?(context: AdapterContext, handle: ProviderTaskHandle): HttpRequestPlan
  parseStreamEvent?(context: AdapterContext, event: unknown): AdapterStreamEvent
}
```

适配器不直接实现跨阶段重试，也不自行落库。`HttpRequestPlan` 只能引用 Profile
声明的端点，鉴权由受信任的 Provider runtime 注入。

首批适配器家族：

- `openai-images`
- `azure-openai-images`
- `gemini-images`
- `openai-compatible-images`
- `async-job-images`
- `multipart-images`

为未来供应商保留 `invoke-json-images` 等扩展点，但首期不加入未被现有代码或已选
Profile 使用的抽象。

OpenAI-compatible 不是“自动尝试所有 OpenAI 变体”的含义，而是用户或目录选定的
一个具体 Profile。

### 7.3 异步任务地址

解析异步提交结果时：

1. 优先使用响应中明确返回的 `status_url`、`result_url`、`cancel_url`。
2. 仅当 Profile 明确声明路径模板时，才由任务 ID 构造地址。
3. 不再同时猜测 `/async-result/{id}` 和 `/images/generations/{id}`。
4. 提取路径、状态值、成功/失败字段和错误规则全部由 Profile/适配器定义。

## 8. 任务状态机与费用安全

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> preparing
    preparing --> submitting
    submitting --> submitted
    submitting --> completed: "同步结果"
    submitted --> running
    running --> downloading
    downloading --> completed

    queued --> failed
    preparing --> failed
    submitted --> failed
    running --> failed
    downloading --> failed

    submitting --> unknown: "可能已提交但没有 handle"
    submitted --> unknown: "无法确认远端任务"
    running --> unknown: "无法确认远端任务"

    submitted --> cancelling
    running --> cancelling
    cancelling --> cancelled
    cancelling --> completed: "取消与完成竞态"

    queued --> blocked
    preparing --> blocked
```

### 8.1 提交流程

1. 解析 Provider/Profile，规范化并校验请求。
2. 持久化 `queued` 任务。
3. 读取、转换或上传输入，进入 `preparing`。
4. 在实际 POST 前持久化 `submit_started_at` 和 `submitting`。
5. 发送一次提交请求。
6. 同步结果进入 `downloading`；异步结果立即保存厂商任务 handle 后进入
   `submitted/running`。
7. 下载、校验并原子写入制品，然后进入 `completed`。

### 8.2 重启恢复

| 持久化状态 | 恢复动作 |
|---|---|
| 无 `submit_started_at` | 可以安全继续准备或提交 |
| 有 `submit_started_at`、无厂商 handle | 进入 `unknown`，禁止自动提交 |
| 有厂商 handle | 使用固定 Profile 版本恢复轮询 |
| `downloading` | 只重新下载和校验结果 |
| 制品已写入、终态未写入 | 依据制品哈希恢复为 `completed` |
| 终态 | 不自动执行 |

即使崩溃发生在“写入提交哨兵后、实际发送前”，任务也会保守进入 `unknown`。这是为了
换取绝不重复计费的确定性。

### 8.3 阶段化重试

- 提交前的本地准备失败可以自动重试。
- 明确证明请求未发出的连接错误可以自动重试。
- 请求已经写入 socket 但响应丢失时，标记 `submit_ambiguous/unknown`。
- 轮询 `GET` 失败只按 `Retry-After` 和退避重试同一任务。
- 下载失败只重新下载。
- `429/5xx` 不再触发整个图片 pipeline 重跑。
- 对同一任务禁止“stream → sync → async → SDK”的提交后 fallback。

暂时性轮询错误保持 `submitted/running` 并产生 warning；只有超过 Profile 定义的
可确认窗口且无法判断远端任务是否存在时才进入 `unknown`。若仍有 handle，
`tasks.retry()` 只能恢复轮询，不能重新提交。

### 8.4 取消

- 厂商支持取消时，调用取消端点并进入 `cancelling`，等待远端终态。
- 厂商不支持取消时，停止当前本地等待并进入 `cancelled`，同时记录
  `cancellation.scope='local'`、`remoteMayContinue=true`，保留远端任务信息和费用提示。
- 取消与完成竞态以厂商最终状态为准。
- 取消不删除输入附件或已经生成的制品。

## 9. 持久化设计

使用 Mulby 主数据库的版本化 migration 新增表，不与 scheduler 的通用任务语义混用。

### 9.1 `ai_image_tasks`

主要字段：

```text
task_id TEXT PRIMARY KEY
owner_plugin_id TEXT NOT NULL
client_tag TEXT
operation TEXT NOT NULL
model TEXT NOT NULL
provider_id TEXT NOT NULL
profile_id TEXT NOT NULL
profile_version TEXT NOT NULL
adapter_id TEXT NOT NULL
adapter_version TEXT NOT NULL
request_encrypted BLOB
request_summary_json TEXT NOT NULL
state TEXT NOT NULL
revision INTEGER NOT NULL
progress REAL
submit_started_at INTEGER
provider_task_id_encrypted BLOB
status_url_encrypted BLOB
result_url_encrypted BLOB
cancel_url_encrypted BLOB
next_poll_at INTEGER
poll_attempt INTEGER NOT NULL
billed TEXT NOT NULL
retry_of TEXT
error_json TEXT
usage_json TEXT
created_at INTEGER NOT NULL
updated_at INTEGER NOT NULL
completed_at INTEGER
```

prompt、签名 URL 和厂商 handle 等恢复所需敏感字段使用 Electron `safeStorage`
加密。安全存储不可用时不退化成明文；需要解密才能继续的任务进入 `blocked` 并给出
可操作错误。

### 9.2 `ai_image_task_events`

保存每个任务的 revision、类型、脱敏 payload 和时间戳。状态变化和终态不可合并；
进度事件只保留最新快照。

### 9.3 `ai_image_artifacts`

保存任务 ID、本地相对路径、MIME、字节数、宽高、SHA-256 和创建时间。文件先写临时
路径，校验后原子移动到制品目录，最后提交数据库事务。

### 9.4 `ai_attachments`

把当前 `AttachmentStore.records` 中的信息持久化：

```text
attachment_id
owner_plugin_id
relative_path
mime_type
size
filename
purpose
sha256
width
height
created_at
expires_at
```

只保存 app data 下的受控相对路径，解析后必须验证仍位于附件根目录。

### 9.5 `ai_image_remote_inputs`

远端上传引用缓存键至少包含：

```text
provider instance
+ profile id/version
+ upload endpoint identity
+ credential generation
+ attachment sha256
+ purpose
```

并保存远端 file ID/URI、创建时间和过期时间。切换 Provider、密钥或端点后不得复用旧
引用。过期时间未知时按 Profile 的保守 TTL 处理，不使用永久缓存。

### 9.6 清理

- 输入附件和生成制品遵循统一附件生命周期，不因任务终态立即删除。
- 删除附件前检查是否仍被非终态任务或其他制品引用。
- 已下载成功后清除不再需要的签名结果 URL。
- 终态任务事件可以按设置的保留周期压缩；任务摘要和制品引用保留到用户清理。
- 第一阶段不做“启动时无条件删除旧附件”之类不可恢复迁移。

## 10. 配置与能力目录

### 10.1 新配置

```ts
interface AiImageProviderConfig {
  profileId: string
  profileVersion?: string
  endpointOverrides?: {
    generate?: string
    edit?: string
    upload?: string
    poll?: string
    cancel?: string
  }
  capabilityOverrides?: Partial<AiImageCapabilities>
}

interface AiImageModelConfig {
  profileId?: string
  capabilityOverrides?: Partial<AiImageCapabilities>
}

interface AiProviderConfig {
  // 现有字段保持不变
  images?: AiImageProviderConfig
}

interface AiModel {
  // 现有字段保持不变
  images?: AiImageModelConfig
}
```

Provider 实例持有默认图片 Profile，模型可以进行能力覆盖。插件只能选择已配置
Provider/模型，不能注入 Profile 或端点。

### 10.2 设置 UI

现有“图片引擎预设”升级为“图片协议”：

- OpenAI Images
- Azure OpenAI Images
- Gemini Images
- OpenAI 兼容图片接口
- 异步任务图片接口
- Multipart 图片接口
- 自定义声明式协议

界面显示：

- 支持的操作和输入图片限制。
- mask 和参考图能力。
- 尺寸模式、允许尺寸/比例/分辨率。
- 输出格式、质量、背景和最大数量。
- 同步、流式、异步、预览和取消能力。
- 实际端点与配置来源。

能力字段标记来源：厂商/内置目录、Provider 配置或模型覆盖。

### 10.3 中转站

1. 用户配置 Base URL 和密钥。
2. 选择中转站声明兼容的协议。
3. Mulby 只做 URL、凭据结构、模型列表等非计费检查。
4. 用户按模型调整能力并保存。
5. 执行时使用唯一确定的适配器。

“发送真实图片测试”是显式操作，必须展示可能计费提示。测试结果可以帮助用户更新
配置，但不能使运行时静默尝试其他协议。

### 10.4 旧配置迁移

| 旧字段 | 新配置 |
|---|---|
| `imageSizeFormat: pixels` | `sizeMode=exact` 覆盖 |
| `imageSizeFormat: ratio` | `sizeMode=ratio` 覆盖 |
| `imageSizeFormat: omit` | `sizeMode=omit` 覆盖 |
| `imageEditTransport: multipart` | Multipart 编辑输入 |
| `imageEditTransport: uploads` | 上传后引用输入 |
| `imageUploadsURL` | 显式上传端点 |

迁移采用惰性双写：

- 读取旧配置时生成等价新配置。
- 用户保存后同时维护过渡期所需旧字段。
- 暂不删除旧字段。
- 旧策略缓存只可作为正向 Profile 迁移提示，不再直接控制运行时。
- 旧缓存中的“不支持”记录全部丢弃。
- 无法明确识别的自定义网关迁移到单一 `legacy-openai-compatible`，标记
  `requiresConfirmation`，不执行多协议探测。

### 10.5 目录更新

能力目录分为：

1. 随 Mulby 发布的内置目录。
2. Mulby 签名的远程声明式目录。
3. 用户本地覆盖。

远程条目只允许端点模板、字段映射、JSON 提取路径、状态映射、能力矩阵、错误规则和
版本约束，禁止代码。更新必须验签并满足 `minMulbyVersion/maxMulbyVersion`；
校验失败时保留上一个有效版本。

首期覆盖现有 Provider 类型；后续通过目录逐步加入 Stability、DashScope、Ark、
SiliconFlow 等已验证 Profile，而不是在业务代码中增加厂商判断。

## 11. 网络与安全

1. Provider 请求只能访问用户配置的 Provider origin 或 Profile 明确允许的 origin。
2. 结果 URL 只接受 `http/https`，校验每次重定向。
3. 默认拒绝结果 URL 指向 loopback、link-local、私网和文件协议；用户明确配置的本地
   Provider 可以通过受控设置放行对应 origin。
4. 插件不能覆盖 URL、HTTP 方法、鉴权头、轮询地址或本地文件路径。
5. `providerOptions` 按 Profile schema 严格白名单校验。
6. 日志不记录 API Key、Authorization、Cookie、Base64、Multipart、完整 prompt 或
   签名查询参数。
7. 公共任务对象只暴露插件有权读取的附件和制品。
8. Profile/适配器版本、Provider 实例和调用插件身份都进入审计时间线。

## 12. 可观测性

每个任务记录：

- Mulby task ID 和脱敏厂商任务 ID。
- Provider、Profile、适配器及版本。
- 状态转换、阶段耗时和进度。
- HTTP 状态和厂商错误码。
- 重试发生在提交前、轮询还是下载。
- `billed` 判断及其来源。
- 最终制品数量、类型、尺寸和字节数。

设置 UI 提供“复制诊断信息”，输出脱敏任务时间线、能力解析来源、Profile 版本和错误。

## 13. 测试设计

### 13.1 单元测试

- 旧参数到 `AiImageRequest` 的映射。
- `size/aspectRatio/resolution` 转换和冲突。
- generate/edit/inpaint/variation 输入约束。
- 图片数量、MIME、字节数、mask 和参考图限制。
- `providerOptions` 白名单。
- 模型、Provider、目录和旧配置优先级。
- 各适配器请求格式、响应提取、状态映射、错误映射和取消。
- Profile schema、签名、版本范围和回滚。

适配器测试使用固定 fixture，不访问真实厂商。

### 13.2 故障注入

| 中断位置 | 预期 |
|---|---|
| 创建任务后、提交前 | 安全继续提交 |
| 输入上传过程中 | 继续或重做幂等上传 |
| 写 `submit_started_at` 后、发请求前 | `unknown`，不自动提交 |
| 请求已发送、响应丢失 | `unknown`，不自动提交 |
| 已保存厂商任务 ID | 恢复轮询同一任务 |
| 轮询返回 429/5xx | 只重试轮询 |
| 下载失败 | 只重新下载 |
| 制品写入后、终态写入前 | 用哈希恢复 `completed` |
| 取消与完成同时发生 | 按远端最终状态收敛 |

所有提交不确定用例都要用生成端点调用计数断言“最多一次”。

### 13.3 兼容回归

- `ai.images.generate()` 返回旧结构和 Base64/Data URL。
- `generateStream()` 保持 Promise、chunk 和 abort 行为。
- 无原生预览的服务仍返回最终图片。
- `edit()` 支持主图、多个参考图、尺寸、比例、mask 和 `requestId`。
- 旧 Provider 配置无需修改即可调用。
- `tech-manga` 无参考图生成、带参考图编辑、流式状态和错误处理通过。
- 插件关闭和 Mulby 重启后，新任务 API 可以找回任务。

### 13.4 安全测试

- 插件不能读取其他插件任务。
- 插件不能覆盖端点或鉴权。
- 日志和诊断不泄露敏感字段。
- 下载器阻止 SSRF、危险重定向和路径逃逸。
- 切换 Provider、密钥、端点后不复用远程附件。
- 目录签名失败或损坏时安全回滚。

### 13.5 可选真实契约测试

真实测试默认关闭，要求显式环境变量和费用确认。每个协议家族选择一个代表性服务；
只用于验证 Profile 与官方协议仍一致，不进入普通 CI。

## 14. 分阶段实施

### 阶段 1：基础设施

- 新建图片模块和公开类型。
- 实现规范化、Profile、适配器接口和能力校验。
- 实现任务、事件、制品和附件持久化。
- 增加 `providers.*`、`validateInput` 和 `tasks.*` IPC。
- 首先实现现有 OpenAI、Gemini 和 OpenAI-compatible Profile。
- 对尚未迁移的 Provider 保留旧执行链，但任务创建前即决定新/旧执行器。

### 阶段 2：兼容切换

- 将旧 `generate`、`generateStream` 和 `edit` 接到任务兼容层。
- 完成旧配置惰性迁移。
- 消除重复提交、通用 `400` 降级、轮询 URL 猜测和错误上传缓存。
- 完成 `tech-manga` 回归。
- 确认迁移的 Provider 不再进入旧图片执行链。

### 阶段 3：异步服务和目录

- 增加通用异步任务和上传式编辑 Profile。
- 增加签名图片能力目录和版本回滚。
- 在设置 UI 开放能力查看、模型覆盖和显式付费测试。
- 增加经过验证的厂商/中转站声明式 Profile。
- 删除旧策略探测和持久化策略缓存。

### 阶段 4：收尾

- 更新 `docs/apis/ai.md`、preload 类型和插件开发说明。
- 删除不再使用的旧图片 pipeline。
- 保留旧公开图片 API。
- 新任务 API 稳定后，再单独评估让 `manga-core` 使用任务恢复；不作为本次基础架构
  落地的前置条件。

所有阶段禁止加入视频 operation、视频参数、视频适配器和视频表。

## 15. 系统验收标准

1. 使用现有 `tech-manga` 配置完成一次无参考图生成。
2. 使用现有 `tech-manga` 配置完成一次多参考图编辑。
3. 流式生成能够收到 request ID、状态和最终图片；原生支持时收到预览。
4. 关闭插件窗口后任务继续，重新打开后通过任务 API 看到当前状态。
5. 在异步任务提交后重启 Mulby，重启后继续轮询同一厂商任务并下载结果。
6. 模拟提交响应丢失，任务进入 `unknown`，生成端点只调用一次。
7. 模拟轮询和下载的 429/5xx，确认没有新生成请求。
8. 自定义中转站选择一个明确 Profile 后只发送该协议请求。
9. 不支持的参数在提交前被 `validateInput` 和 `submit` 一致拒绝。
10. 诊断输出不含密钥、签名 URL、Base64、Multipart 或完整 prompt。
11. 旧配置升级后继续工作，并能被旧版本读取所需兼容字段。
12. 代码和数据库中不存在本方案新增的视频模型或视频任务抽象。

## 16. 风险与缓解

### 16.1 厂商协议变化快

缓解：版本化声明式 Profile、签名目录、契约 fixture、可回滚更新；任务固定 Profile
版本。

### 16.2 安全优先会产生保守的 `unknown`

在极端崩溃窗口中，即使请求实际未发出也可能进入 `unknown`。这是防重复计费的必要
取舍。UI 必须解释风险，并允许用户显式确认后创建新任务。

### 16.3 Base64 兼容造成内存峰值

新 API 使用附件/制品引用；只有旧 API 在返回时转换 Base64。实现阶段应限制旧 API
可转换的单图和总结果大小，并给出明确错误或升级建议，而不是让主进程 OOM。

### 16.4 附件持久化改变生命周期

需通过引用检查和版本化 migration 避免误删。首期采用保守保留策略，清理功能独立测试。

### 16.5 自定义中转站无法完全声明

首期声明式 Profile 覆盖常见 JSON、Multipart、SSE 和异步轮询协议。确实需要代码的
新协议必须作为经过审查的内置适配器发布，不能由插件注入。

### 16.6 目录更新供应链风险

远程目录必须验签、限制 schema 和 Mulby 版本范围，不执行代码，并保留最后一个有效
版本。用户本地覆盖始终优先。

## 17. 实施前必须保持的架构不变量

1. 可能已经提交的请求不自动重提。
2. 同一任务提交后不跨适配器 fallback。
3. 运行中任务绑定不可变的 Profile/适配器版本。
4. Profile 只声明协议，适配器不拥有重试状态机。
5. 任务数据库是权威状态，Renderer 事件不是权威状态。
6. 插件不能通过 `providerOptions` 控制网络传输层。
7. 本地制品先校验和原子落盘，再标记任务完成。
8. 旧 API 是兼容门面，不是另一套图片执行逻辑。
9. 图片模块不依赖视频 API、视频参数或视频模型抽象。

</TECH_DESIGN>

```json
<RESULT>
{
  "success": true,
  "summary": "采用图片专属的 Profile/适配器与持久化任务平台，保留现有 Mulby 图片 API，通过阶段化重试、提交哨兵和本地制品解决多厂商兼容、重复计费与重启恢复问题；明确排除视频能力。",
  "lessons": [
    {
      "category": "pattern",
      "content": "聚合型付费 API 应在提交前固定协议，并把提交、轮询和下载拆成不同的可恢复阶段。"
    },
    {
      "category": "compatibility",
      "content": "旧 Promise API 可以作为持久化任务的等待门面，但跨进程恢复必须通过显式 taskId API。"
    },
    {
      "category": "safety",
      "content": "请求是否已提交不明确时进入 unknown，比自动 fallback 或重提更符合费用安全。"
    }
  ]
}
</RESULT>
```

<CONFIDENCE>
{
  "score": 91,
  "dimensions": {
    "architecture_soundness": 93,
    "prd_completeness": 92,
    "tech_feasibility": 88
  },
  "reasoning": "设计以当前图片 API、pipeline、附件存储和 feat/ai-media 的通用任务安全能力为依据，兼容范围、状态机、数据模型、错误语义和验收条件均已逐节确认。可行性略低于其他维度，因为自定义中转站协议与 Electron safeStorage 在不同平台上的恢复行为仍需在实施阶段用 fixture 和故障注入验证。",
  "concerns": [
    "声明式 Profile schema 需要在实施计划中拆成最小可用子集，避免第一阶段过度通用化。",
    "旧 API 的 Base64 结果大小上限需要结合现有插件图片尺寸和内存测试确定具体默认值。",
    "签名远程能力目录应在核心任务安全完成后再启用，避免扩大第一阶段交付面。"
  ]
}
</CONFIDENCE>
