# Mulby models.dev 与声明式图片协议目录设计

**日期：** 2026-07-30

**状态：** 已经用户确认

**适用分支：** `feat/ai-images-platform`

**范围：** 文字模型与图片模型；不包含视频、音频生成

<PRD>

# 产品需求

## 1. 背景

Mulby 是聚合多个 AI 厂商、兼容网关和用户自建服务的通用智能体应用。普通用户期望只配置
Provider 的 Base URL、API Key 和模型，即可使用文字与图片能力。

当前图片平台已经具备 Profile、同步/异步任务状态机、轮询、附件上传、结果下载、持久化和
签名 Profile 目录，但存在两个主要缺口：

1. Mulby 对 models.dev 的利用只保留上下文窗口、最大输出 token，以及 reasoning、
   tool call、图片输入三个能力位；没有保留图片输出、完整模态、Provider API、SDK 家族、
   价格、状态等信息。
2. 当前声明式图片 Profile 无法完整描述异步任务供应商的请求字段映射、轮询地址模板、
   嵌套结果路径、上传引用、幂等键和提交丢响应恢复。

ToAPIs 暴露了这一通用缺口：其图片生成接口返回异步任务 ID，随后通过同一路径加任务 ID
轮询，并从嵌套的 `result.data[].url` 取得结果。将其配置为同步 OpenAI 兼容协议会在任务
已经创建并计费后错误地寻找同步图片结果。

本设计不增加 ToAPIs 专用执行代码，而是增强通用目录、Profile 和任务恢复能力，使同类
供应商只需新增签名数据绑定即可复用。

## 2. 目标

### 2.1 普通用户体验

普通用户只需要填写：

- Provider 名称；
- Base URL；
- API Key；
- 模型。

Mulby 自动完成：

- 非计费模型发现；
- models.dev 标准模型身份和能力匹配；
- 签名图片协议 Profile 匹配；
- 同步或异步生命周期选择；
- 参考图上传与请求字段映射；
- 任务轮询、结果下载和持久化；
- 支持时的幂等提交或业务 ID 恢复。

### 2.2 通用性

- 执行路径不得包含 `if provider === "toapis"` 一类供应商分支。
- 供应商差异由通用 Profile 和 binding 的声明式数据表达。
- 同一个异步 Profile 必须能够通过不同 binding 适配至少两个模拟供应商。
- 新供应商可通过签名目录更新支持，不要求 Mulby 发版。

### 2.3 费用安全

- 禁止使用真实图片生成进行协议探测。
- 提交请求默认只发送一次。
- 轮询、恢复和下载重试不得重新提交生成请求。
- 只有强幂等保证或权威确认任务不存在时，才允许安全重提。
- 无恢复能力的歧义提交保持 `unknown`，禁止自动重提。

## 3. 非目标

首期不包含：

- 视频生成；
- 音频生成；
- 计费式协议探测；
- Profile 内执行 JavaScript 或任意表达式；
- 将 API Key 转发到 Profile 未声明的其他 Origin；
- 自动抓取供应商文档并生成可执行 Profile；
- 用 models.dev 的 token 单价推断图片单张价格；
- 通用用户插件执行任意 Provider 适配代码。

## 4. 用户故事

### US-1：零协议配置

作为普通用户，我只填写 Base URL、API Key 和模型，Mulby 自动识别文字与图片能力以及调用
协议。

**验收条件：**

- 配置页默认不要求填写生成、上传、轮询或结果字段路径。
- 成功匹配后显示标准模型身份、能力、图片协议和各自来源。
- 无法识别时才显示通用高级 Profile 选项。

### US-2：异步图片任务

作为插件开发者，我通过 `mulby.ai.images` 提交图片任务，无需了解供应商的任务 ID、轮询
或结果结构。

**验收条件：**

- 异步提交响应中的任务 ID 在轮询前持久化。
- 应用重启后继续轮询固定 Profile 版本的原任务。
- 完成后从 Profile 声明的嵌套路径提取一个或多个图片结果。

### US-3：上传引用式编辑

作为插件开发者，我提交本地参考图，Mulby 根据 Profile 自动上传并将远端 URL 写入目标
请求字段。

**验收条件：**

- 上传结果按附件哈希、Provider 和凭据版本缓存。
- 相同附件在同一凭据版本下不会重复上传。
- Profile 可以将远端 URL 数组写入 JSON 嵌套路径。

### US-4：防止重复扣费

作为用户，当提交响应丢失时，我希望 Mulby 尽量找回已经创建的任务，而不是自动再次扣费。

**验收条件：**

- 支持强幂等键的供应商使用固定 Mulby 任务 ID。
- 支持业务 ID 查询的供应商进入 `reconciling` 并查询原任务。
- 不支持幂等或恢复查询时进入 `unknown`。
- 普通超时或通用 404 不足以证明任务未提交。

### US-5：目录离线与回退

作为用户，即使 models.dev 或 Mulby 远程目录不可用，我仍可使用本地已知配置。

**验收条件：**

- models.dev 使用打包快照、本地缓存和后台刷新。
- Mulby 签名目录验签或兼容性检查失败时保留最后一个验证通过的版本。
- 运行中的任务使用创建时固定的 Profile 快照，不受目录更新影响。

## 5. 成功指标

- 受支持 Provider 的普通配置流程不出现图片端点和 JSON 路径字段。
- ToAPIs 风格异步模拟接口只收到一次生成提交并最终在 Mulby 回显图片。
- 协议响应不匹配不再被笼统显示为网络提交歧义。
- models.dev 中 `modalities.output` 包含 `image` 的模型可被识别为图片输出模型。
- models.dev 不可用、签名目录损坏和应用重启场景均通过自动化测试。

</PRD>

<TECH_DESIGN>

# 技术设计

## 1. 总览

采用双层目录：

```text
models.dev
  └─ 模型身份、能力、模态、Provider 入口、限制与价格

Mulby 签名图片协议目录
  ├─ protocolProfiles：可复用调用协议
  └─ bindings：Provider/模型到协议的声明式绑定
```

最终解析链路：

```text
用户 Provider 配置
→ 非计费 GET /models 观测
→ models.dev 身份与能力解析
→ Mulby 签名 binding 匹配
→ 通用图片 Profile 实例化
→ 用户显式覆盖合并
→ ResolvedImageExecution
→ 固定快照并执行任务
```

职责边界：

- models.dev 回答“这是什么模型、在哪些 Provider 提供、基础能力是什么”。
- Mulby 图片协议目录回答“通过当前 Provider 应该怎样发送和追踪图片请求”。
- `AiImageAdapter` 解释通用 Profile，不识别供应商品牌。
- `ImageTaskService` 管理跨阶段状态、持久化、重试和费用安全。

## 2. models.dev 目录 v2

### 2.1 数据源

使用：

- `https://models.dev/api.json`：Provider 实际模型、API、SDK、价格和 Provider 覆盖；
- `https://models.dev/models.json`：Provider 无关的标准模型元数据；
- 可选 `catalog.json` 只用于同步工具的交叉校验，不作为运行时必需请求。

继续采用：

1. 打包快照；
2. 用户目录本地缓存；
3. 24 小时过期的非阻塞后台刷新；
4. 网络失败时保留已有数据。

### 2.2 规范化结构

```ts
interface ModelsDevProviderDescriptor {
  id: string
  name: string
  npm?: string
  api?: string
  doc?: string
  env?: string[]
}

interface ModelsDevModelDescriptor {
  providerId: string
  providerModelId: string
  canonicalModelId?: string
  name: string
  description?: string
  family?: string
  modalities: {
    input: Array<'text' | 'image' | 'audio' | 'video' | 'pdf'>
    output: Array<'text' | 'image' | 'audio' | 'video' | 'pdf'>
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
```

运行时快照不打包 weights 和 benchmarks；这些字段不参与模型选择或协议执行，保留在
models.dev 上游即可。现有上下文窗口和能力查询函数改为读取 v2 目录，保留兼容 API。

### 2.3 身份解析

Mulby 模型 ID 为 `providerRef:providerModelId`。解析时保留：

- 用户 Provider 实例 ID；
- 供应商真实模型 ID；
- models.dev Provider ID（若匹配）；
- 标准模型 ID（若匹配）；
- family 和别名集合。

别名来源：

1. models.dev Provider 记录；
2. models.dev 标准模型；
3. Mulby 签名 binding 明确声明的 aliases/canonicalModelId；
4. 用户显式模型覆盖。

不得仅凭模糊名称相似度改变图片协议。名称归一化只用于候选发现，最终协议必须由确定性
binding 或用户选择确认。

## 3. 签名图片协议目录 v2

### 3.1 目录结构

扩展现有签名目录：

```ts
interface ImageProtocolCatalogV2 {
  version: string
  minMulbyVersion: string
  maxMulbyVersion?: string
  profiles: AiImageProviderProfileV2[]
  bindings: AiImageProtocolBinding[]
}
```

沿用现有公钥验签、应用版本范围校验、原子缓存和 last-known-good 回退。目录只能引用 Mulby
内置的通用适配器，不能声明或执行代码。

### 3.2 Binding

```ts
interface AiImageProtocolBinding {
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

Origin 匹配只允许：

- 完整 Origin；
- `*.example.com` 形式的标签边界子域模式；
- 可选 Base URL 路径前缀。

不允许任意正则表达式。

### 3.3 匹配优先级

从高到低：

1. 用户模型级显式覆盖；
2. 用户 Provider 级显式覆盖；
3. 签名目录精确 Origin + 精确 Provider 模型 ID；
4. 签名目录精确 Origin + canonical model/family；
5. 签名目录 models.dev Provider ID + 精确模型；
6. 签名目录 Provider 类型/SDK family + 精确模型；
7. 已验证的内置官方 Provider 默认 Profile；
8. 无结果时保守回退并要求选择通用 Profile。

同一层出现多个结果时：

- 条件更多且更具体的 binding 优先；
- 仍相同时视为目录冲突，不静默选择；
- 诊断结果记录候选、胜出规则和每项能力来源。

`@ai-sdk/openai-compatible` 只能参与候选匹配，不能单独证明图片生命周期为同步或异步。

## 4. 通用图片 Profile v2

### 4.1 Profile 结构

```ts
interface AiImageProviderProfileV2 {
  id: string
  version: string
  adapter: 'declarative-http-images' | 'gemini-images'
  capabilities: AiImageCapabilities
  endpoints: {
    generate?: string
    edit?: string
    variation?: string
    upload?: string
    poll?: string
    recover?: string
    cancel?: string
  }
  request: AiImageRequestMappingV2
  response: AiImageResponseExtractionV2
  submissionSafety?: AiImageSubmissionSafety
  statusMapping?: Record<string, AiImageTaskState>
  errorRules?: AiImageErrorRule[]
  allowedControlOrigins?: string[]
}
```

首批通用 Profile：

- `sync-openai-images-v1`
- `async-json-image-task-v1`
- `async-upload-reference-image-task-v1`
- `multipart-image-edit-v1`
- `gemini-native-images-v1`

名称表达协议族，不表达供应商品牌。

### 4.2 请求映射

```ts
type AiImageMappingSource =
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

interface AiImageFieldMapping {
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

interface AiImageRequestMappingV2 {
  encoding: 'json' | 'multipart'
  responseMode: 'json' | 'sse'
  fieldMappings: AiImageFieldMapping[]
  referenceImages?: {
    mode: 'inline-multipart' | 'uploaded-urls'
    target: string
    maxCount?: number
  }
}
```

`target` 使用受限点路径，例如 `metadata.resolution`；禁止原型属性、数组任意索引和任意
表达式。Catalog 校验器拒绝未知 source、transform、transport 和路径。

映射器支持：

- 原值复制；
- 字符串、数字和布尔转换；
- 数组复制；
- 空值省略；
- `widthxheight`；
-标准宽高比字符串；
- 固定 JSON 标量。

不支持任意函数、条件表达式或脚本。新转换必须随 Mulby 代码发版并接受测试与审查。

### 4.3 响应提取

```ts
interface AiImageResponseExtractionV2 {
  lifecycle: 'sync' | 'stream' | 'async'
  taskIdPath?: string
  statusPath?: string
  progressPath?: string
  statusUrlPath?: string
  resultUrlPath?: string
  cancelUrlPath?: string
  outputsPaths: string[]
  errorCodePath?: string
  errorMessagePath?: string
}
```

点路径可以指向标量、对象或数组。输出提取统一支持：

- URL 字符串；
- `{ url }` / `{ image_url }`；
- `{ b64_json }` / `{ base64 }`；
- data URL；
- 候选路径下的嵌套 `data/output/result/images`。

异步 Profile 必须满足下列之一：

- 响应包含 `statusUrlPath`；或
- Profile 声明包含 `{providerTaskId}` 的 `poll` 模板。

Catalog 激活前验证这一不变量。

## 5. 执行数据流

### 5.1 Provider 保存

1. 保存 Base URL 和 API Key。
2. 使用供应商支持时的 `GET /models` 获取实际模型 ID；这是非计费请求。
3. 将实际模型与 models.dev v2 目录匹配。
4. 根据 Origin、模型身份和模态匹配签名 binding。
5. 生成解析诊断；不发起图片生成。

### 5.2 图片任务

1. 解析并固定 Profile、binding、能力来源和凭据版本。
2. 本地验证操作、输入数量、MIME、大小和输出参数。
3. 读取参考图；需要上传时复用或创建远端附件。
4. 使用受限映射器构造请求。
5. 写入提交哨兵。
6. 发送一次提交请求。
7. 同步结果直接进入下载；异步结果先持久化 handle 再进入轮询。
8. 轮询仅查询已存在任务。
9. 下载、校验、原子保存附件与制品。

### 5.3 上传缓存

远端上传缓存键至少包含：

- 本地附件 SHA-256；
- Provider 实例 ID；
- Provider Origin；
- Profile ID 和版本；
- 凭据 generation。

凭据更换后不得复用旧凭据创建的远端私有引用。

## 6. 幂等、恢复与费用安全

### 6.1 提交安全声明

```ts
type AiImageSubmissionSafety =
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
  | {
      mode: 'none'
    }
```

幂等 header 仅允许目录校验器白名单中的非鉴权 header；禁止覆盖
`Authorization`、`Proxy-Authorization`、`Cookie` 和 `Host`。

### 6.2 状态机扩展

新增：

- `reconciling`：提交结果未知，但存在恢复查询能力；
- `safe_to_retry`：有机器可验证的安全重提依据。

主要流转：

```text
submitting → submitted/running
submitting → completed
submitting → reconciling
submitting → unknown

reconciling → submitted/running
reconciling → completed
reconciling → safe_to_retry
reconciling → unknown
```

### 6.3 歧义提交算法

强幂等：

1. 初次请求和重试使用同一 Mulby 任务 ID；
2. 仅对 Profile 明确声明的强幂等接口启用提交重试；
3. 重试次数和退避由固定平台策略控制。

业务 ID 查询：

1. 初次提交写入稳定 Mulby 任务 ID；
2. 响应丢失后进入 `reconciling`；
3. 在一致性窗口内按退避查询恢复接口；
4. 查到任务后持久化 handle 并继续；
5. 只有 `authoritativeNotFound=true` 且一致性窗口结束后，才能进入
   `safe_to_retry`；
6. 默认不自动触发新的计费提交，由显式重试动作创建新尝试。

无保证：

- 进入 `unknown`；
- 标记 `billed='unknown'`；
- 禁止自动重提。

### 6.4 协议响应错误

新增错误码：

- `protocol_response_mismatch`
- `reconcile_failed`

收到 HTTP 成功响应但无法按 Profile 提取预期 handle 或结果时，使用
`protocol_response_mismatch`，同时保存脱敏结构摘要：

- HTTP 状态；
- 顶层字段名；
- 预期生命周期；
- 缺失的声明路径；
- Profile 和 binding ID。

不得记录 API Key、完整 Prompt、Base64 内容或带签名查询参数的结果 URL。

## 7. 网络与目录安全

- 用户配置的 Provider Origin 是可信请求目标，兼容 Fake-IP、局域网、自建 HTTP 服务。
- 相对端点基于用户 Base URL 解析。
- 非 GET 账单请求不自动跨重定向重放。
- API Key 不转发到不同 Origin。
- Profile 使用其他控制 Origin 时必须由签名目录显式声明。
- 下载 URL 继续使用现有下载安全与配置 Provider 信任逻辑。
- 目录不能声明自定义鉴权值或读取本地环境。
- 目录验签、Schema 或 Mulby 版本检查失败时不激活。

## 8. 配置界面

默认展示：

- Provider 名称；
- Provider 类型；
- Base URL；
- API Key；
- 模型。

识别结果展示：

- 标准模型名称和 ID；
- 输入/输出模态；
- 图片操作能力；
- 生命周期；
- Profile ID 和版本；
- 能力来源；
- 匹配状态。

高级设置仅在下列情况出现：

- 自动匹配失败；
- 用户主动展开；
- 目录冲突；
- 旧配置仍显式保留，用户需要调整时主动展开。

高级设置只提供通用协议选择，不要求普通用户输入 JSON 路径。开发诊断界面可以只读展示
完整解析结果。

## 9. 旧配置迁移

### 9.1 原则

- 不覆盖仍可工作的显式配置。
- 运行中和历史任务继续使用固定 Profile 快照。
- 迁移过程不得提交图片任务。
- 迁移失败保留原配置。

### 9.2 迁移流程

1. 将旧图片字段解析为当前 legacy Profile。
2. 根据 Base URL、模型 ID 和 models.dev 数据计算签名 binding。
3. 仅对精确、高置信 binding 生成迁移结果。
4. 已知错误 legacy 组合可由版本化迁移规则切换至通用 Profile。
5. 兼容期对用户主动选择的新 Profile 双写 legacy 派生字段，显式 Profile 始终优先。
6. 自动 binding 只参与运行时解析，不写回用户配置；切回自动识别时清理 legacy 双写字段。

## 10. 可观测性

新增结构化诊断：

```ts
interface ImageProtocolResolutionDiagnostic {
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

日志只输出脱敏摘要。系统 UI 可以查看完整的非敏感诊断，插件只能获取执行所需的能力与
任务状态。

## 11. 测试策略

### 11.1 models.dev

- v2 同步器保留 Provider、模态、能力、限制、成本和状态字段。
- `modalities.output=["image"]` 映射为图片输出能力。
- Provider 前缀、路径模型 ID、大小写和日期后缀匹配。
- 打包快照、本地缓存和后台刷新优先级。
- 损坏缓存与网络失败回退。
- 现有 context/tool/reasoning/vision 查询兼容。

### 11.2 Catalog 和 binding

- 签名、版本范围和 Schema 校验。
- 精确 Origin/模型优先于 family。
- 通配子域按标签边界匹配。
- 多 binding 冲突拒绝静默选择。
- 未知字段、脚本形态、非法路径和受保护 header 被拒绝。
- last-known-good 原子回退。

### 11.3 映射器

- JSON 顶层和嵌套目标。
- multipart 字段。
- 宽高比、精确尺寸、数字和布尔转换。
- 上传 URL 数组。
- 空值省略。
- 非法 source、transform 和目标路径失败。

### 11.4 生命周期

- 同步 JSON 结果。
- 异步 task ID + poll 模板。
- 响应 status URL。
- `queued`、`in_progress`、`completed`、`failed` 映射。
- `result.data[].url` 和其他嵌套输出。
- 重启恢复固定 Profile 快照。

### 11.5 费用安全

- 强幂等请求复用相同任务 ID。
- lookup 恢复找到原任务且提交计数保持 1。
- 一致性窗口内 404 不进入安全重提。
- 权威不存在进入 `safe_to_retry`。
- 无恢复能力进入 `unknown`。
- 轮询和下载重试不增加提交计数。
- 成功 HTTP 响应结构不匹配产生 `protocol_response_mismatch`。

### 11.6 端到端契约

至少使用两个不同品牌的本地模拟 Provider：

1. 异步 JSON + 上传引用 + 嵌套结果；
2. 异步 JSON + 直接参考 URL + 不同字段名。

二者引用同一通用适配器和 Profile 基线，只通过 binding/覆盖数据产生不同请求。

另覆盖：

- OpenAI 同步生成；
- multipart 图片编辑；
- Fake-IP 地址；
- 局域网/localhost HTTP；
- 跨 Origin 控制地址；
- models.dev 和签名目录同时离线。

## 12. 实施边界与依赖

需要修改的子系统：

- models.dev 同步脚本、快照格式和运行时缓存；
- 公共模型能力类型与推断；
- 图片 Profile、Catalog 和 binding Schema；
- 通用 HTTP 图片适配器与声明式映射器；
- 图片任务状态机、任务表 migration 和恢复流程；
- Provider 配置解析和系统 UI；
- 诊断、测试 fixture 和端到端契约测试。

不要求修改插件 API 的基本调用形态；`mulby.ai.images.generate/edit` 保持兼容。

## 13. 风险

### 13.1 models.dev 数据不等于供应商协议

缓解：models.dev 只提供身份和能力，图片协议必须由签名 binding 或用户显式选择确定。

### 13.2 声明式映射语言膨胀

缓解：首期只实现白名单 source、target 和转换；遇到不能表达的协议时先评审通用转换，
不加入供应商脚本。

### 13.3 错误 binding 导致计费请求格式错误

缓解：目录签名、Schema 校验、版本固定、非计费配置诊断、本地能力验证和逐版本回退。

### 13.4 供应商恢复查询最终一致

缓解：Profile 必须声明一致性窗口；默认 404 不代表任务不存在。

### 13.5 目录更新改变行为

缓解：运行任务固定 Profile 和 binding 快照；新版本仅影响新任务。

## 14. 系统级验收

发布前必须证明：

1. 用户只配置 Base URL、Key 和模型即可完成已收录异步图片供应商的文生图与图生图。
2. ToAPIs 兼容 fixture 只提交一次、能轮询并回显图片。
3. 第二个不同字段布局的供应商复用同一通用执行代码。
4. 提交响应丢失后能通过业务 ID 找回原任务。
5. 无恢复能力时不会产生第二次计费请求。
6. models.dev 离线和签名目录损坏时应用仍可使用最后可用数据。
7. 现有 OpenAI、Gemini 和 legacy 调用保持回归测试通过。
8. 视频相关类型、配置和执行路径不被引入图片平台。

## 15. 实施修订（2026-08-01）

- 首个 ToAPIs binding 使用精确 Origin、`/v1` 路径前缀和供应商模型 ID 匹配，没有加入 `requiresOutputModalities`。当前打包 models.dev 快照不能对 `nano_banana_2` 做确定身份解析，而 `gemini-3.1-flash-image-preview` 别名存在多 Provider 歧义；强制模态条件会让已验证的精确 binding 无法命中。模型模态仍显示在诊断中，但不是这条 binding 的必要条件。
- 自动匹配结果只用于运行时解析和只读设置摘要，不写回 `images.profileId`。只有用户在高级设置主动选择 Profile 时才形成显式覆盖。
- 用户配置的 Provider host（含 HTTP、localhost、局域网和 Fake-IP）直接作为可信调用目标，不显示额外安全提示；API Key 仍只在受信控制 Origin 内发送，响应返回的跨 Origin 控制 URL 必须命中签名 Profile 的 `allowedControlOrigins`。
- 配置页不再把真实模型调用作为保存或识别步骤。模型发现和 `images.providers.describe` 均不生成图片；真实图片生成仅由用户实际业务操作触发。

</TECH_DESIGN>

```json
<RESULT>
{
  "success": true,
  "summary": "以 models.dev 提供模型身份与能力，以 Mulby 签名目录提供通用图片协议和绑定；通过受限声明式映射、异步任务持久化及幂等/业务 ID 恢复，实现用户只配置 Base URL、Key 和模型且不引入供应商专用执行代码。",
  "lessons": [
    {
      "category": "architecture",
      "content": "模型能力目录与供应商调用协议必须分层，OpenAI-compatible SDK 家族不足以推导图片任务生命周期。"
    },
    {
      "category": "billing-safety",
      "content": "提交重试必须建立在强幂等或权威不存在证明上，轮询与下载重试不得回到计费提交阶段。"
    },
    {
      "category": "extensibility",
      "content": "供应商差异应优先表示为签名 binding 和有限字段映射，无法通用表达时再扩展受审查的白名单转换。"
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
    "prd_completeness": 91,
    "tech_feasibility": 89
  },
  "reasoning": "设计建立在现有 Profile、签名目录、任务状态机、附件上传和 models.dev 缓存实现之上；新增边界集中在目录 v2、声明式映射、binding 与提交恢复，且均可独立测试。",
  "concerns": [
    "实现计划需要控制 models.dev v2 打包体积，并用基准验证应用启动和内存影响。",
    "safe_to_retry 的数据库 migration 与旧任务恢复必须保证向后兼容。",
    "远程签名目录的实际发布与密钥管理流程需要在上线阶段单独验证。"
  ]
}
</CONFIDENCE>
