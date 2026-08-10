# Mulby AI 图片任务中心设计

## 1. 背景

当前分支已经把通过 `mulby.ai.images` 发起的生成与编辑请求统一交给宿主的持久化图片任务平台处理。宿主负责提交、轮询、下载、恢复、取消、重试、计费风险判断和插件 owner 隔离，但系统设置中没有用户可见的统一任务入口。

技术漫画等插件只能展示各自工作流内的当前进度。用户无法从 Mulby 宿主统一查看跨插件的实时状态、历史记录、错误详情和计费风险，也无法导出任务证据。

现有任务存储和事件中心已经把 `__app__` 作为特权 owner：系统 UI 可以全局列出、读取、订阅、取消和重试所有插件的图片任务；普通插件仍然只能访问自己的任务。因此本功能不放宽插件权限，而是在现有特权边界上增加专用系统页面、丰富的系统任务 DTO 和安全导出能力。

## 2. 目标

1. 在“系统设置 → AI 配置中心”右上角增加“图片任务”入口。
2. 提供独立的“AI 图片任务”全屏子页面。
3. 跨插件展示实时任务进度和持久化历史。
4. 展示任务请求、协议、事件时间线、产物、错误和计费判断。
5. 支持取消活动任务。
6. 支持用户确认后重试失败或受阻任务，保留计费风险保护。
7. 支持按用户选择的任务范围和内容生成 ZIP 导出包。
8. 保持插件 owner 隔离，不允许插件使用系统级查询或导出能力。

## 3. 非目标

- 不合并现有“任务调度器”和图片任务系统。
- 不提供删除或批量清理历史记录。
- 不改变图片任务的提交、轮询、恢复和计费安全语义。
- 不增加自动重试或自动重新提交。
- 不迁移或展示视频任务。
- 不为普通插件开放跨 owner 查询、敏感详情或导出接口。

## 4. 导航与页面结构

### 4.1 入口

`AiSettingsHeader` 的右上角操作区新增“图片任务”按钮，位置在“默认参数”之后、工具与扩展管理入口之前。按钮进入新的 `ai-image-tasks` 视图。

`AiSettingsView` 新增 `onOpenImageTasks` 回调，`App` 增加对应 `ViewMode`。图片任务页面的返回按钮回到 `ai-settings`，不返回系统设置首页。

### 4.2 页面布局

页面使用现有 `SettingsLikePageShell` 和 `SettingsLikePageHeader`，保持与 MCP、工具和 Skills 子页面一致。

页面由以下区域组成：

1. 顶部：返回、标题、手动刷新、“导出记录”。
2. 筛选区：状态分组、搜索框。
3. 任务列表：支持多选、游标分页和实时更新。
4. 右侧详情面板：保留列表上下文，展示单个任务详情。
5. 导出弹窗：选择范围、内容并确认敏感数据导出。

首版不增加仪表盘统计卡片，避免重复表达筛选结果。

## 5. 列表与筛选

### 5.1 状态分组

- 全部
- 进行中：`queued`、`preparing`、`submitting`、`submitted`、`running`、`cancelling`、`downloading`、`reconciling`
- 已完成：`completed`
- 失败/受阻：`failed`、`blocked`、`cancelled`
- 计费风险：`unknown`、`safe_to_retry`，以及 `billed=unknown` 的任务

### 5.2 搜索

搜索匹配以下字段：

- 任务 ID
- owner 插件 ID
- 模型 ID
- Provider ID
- `clientTag`

搜索和状态筛选由主进程查询数据库完成，不能只过滤当前已加载页面。查询按 `created_at DESC, task_id DESC` 排序并使用现有游标分页，默认每页 20 条，最大 100 条。

### 5.3 列表字段

每条任务展示：

- 复选框
- 状态徽标和进度
- owner 插件 ID
- 生成或编辑操作
- 模型
- 产物数量
- `billed` 判断
- 创建时间和更新时间

任务列表只返回摘要，不解密完整请求，也不包含 Prompt、Base64、来源 URL、凭据或 Authorization 信息。

## 6. 实时更新

页面进入时先以 `__app__` 订阅全局图片任务事件，再读取系统任务摘要列表，避免订阅建立与首屏查询之间丢失状态变化。订阅返回的公开快照只用于 revision 校准；插件来源和协议字段始终以系统摘要查询为准。

收到事件后：

1. 如果任务位于当前页面且仍满足筛选条件，原位更新状态、进度、产物和错误摘要。
2. 如果事件可能使任务进入或离开当前筛选分组，重新拉取当前页。
3. 如果详情面板正在展示该任务，刷新详情和事件时间线。

页面重新获得焦点时刷新一次。事件通道不可用时，每 15 秒轮询一次作为兜底；正常订阅下每 30 秒执行一次低频校准。离开页面时取消订阅和定时器。

## 7. 任务详情

系统详情接口只接受来自 app renderer 的调用。详情 DTO 包含：

- 公开任务字段
- `ownerPluginId`
- `providerId`
- `profileId`、`profileVersion`
- `bindingId`
- adapter ID 与版本
- 脱敏后的协议解析诊断
- 完整 `AiImageRequest`
- 分页事件时间线
- 产物元数据
- 可导出内容的可用性

完整请求使用任务创建时保存的 `requestEncrypted` 解密。用户打开详情时才请求该数据；列表加载不解密请求。Prompt 在详情面板中默认折叠，用户点击后显示。

事件时间线按 revision 和创建时间排序，每次读取 100 条并支持继续加载。preview 事件继续遵循现有持久化脱敏规则，不从历史事件恢复 Base64。

详情面板展示：

- 任务、插件、Provider、模型、Profile 和 Binding
- 当前状态、进度和计费判断
- 创建、更新、完成时间
- 请求操作、输出参数、输入附件数量和完整 Prompt
- 产物缩略图、本地 MIME、尺寸、大小和 SHA-256
- 错误 code、phase、HTTP 状态、provider code、retryable 和 billed
- 状态与事件时间线

## 8. 取消与重试

### 8.1 取消

活动任务可以取消。`cancelling` 和终态不重复显示取消按钮。

取消前必须显示确认弹窗。弹窗根据任务与 Profile 能力说明取消范围：

- 可远端取消：说明将请求供应商取消。
- 只能本地取消：明确提示远端任务可能继续执行和计费。
- 提交阶段不确定：明确提示请求可能已经到达供应商。

系统 UI 只提交 `taskId`；主进程从数据库解析真实 owner，再以 `__app__` 特权路径调用任务服务。渲染进程不能传入或伪造 owner。

### 8.2 重试

首版为 `failed`、`blocked`、`unknown` 和 `safe_to_retry` 提供重试入口；最终是否允许由任务服务校验。

所有重试都需要确认可能产生新的图片费用。对于 `unknown`、`submit_ambiguous` 或 `billed=unknown`，弹窗使用高风险样式并要求用户显式确认，随后传入 `confirmBillableRisk=true`。系统不得自动重新提交。

重试成功后保留原任务，创建带 `retryOf` 的替代任务，并立即出现在列表中。

## 9. 系统级 API 与权限

保留现有 `images.tasks` owner-scoped API。新增 app-only 的系统任务接口，概念结构如下：

```ts
interface AiImageSystemTasksApi {
  list(input?: AiImageSystemTaskListInput): Promise<{
    tasks: AiImageSystemTaskSummary[]
    nextCursor?: string
  }>
  getDetail(input: {
    taskId: string
  }): Promise<AiImageSystemTaskDetail | null>
  listEvents(input: {
    taskId: string
    cursor?: string
    limit?: number
  }): Promise<AiImageTaskEventPage>
  previewExport(input: AiImageTaskExportSelection): Promise<AiImageTaskExportPreview>
  exportArchive(input: AiImageTaskExportRequest): Promise<AiImageTaskExportResult>
}
```

主进程 handler 必须先验证 caller source 为 `app`。插件窗口、utility process 和未登记窗口调用时直接拒绝。取消和重试继续复用现有 `images.tasks.cancel/retry`，这些方法对 `__app__` 已经具备全局权限。

系统摘要和详情使用独立类型，不能给普通插件的 `AiImageTask` 增加 owner 或敏感字段。

## 10. 数据存储变化

### 10.1 已有数据

- 完整请求已经保存在加密的 `request_encrypted` 中，可用于 Prompt 导出。
- 状态事件保存在 `ai_image_task_events`。
- 图片产物保存在 `ai_image_artifacts` 和宿主 artifact 目录。
- Provider task ID、控制 URL 和待下载结果使用现有加密字段保存。

### 10.2 来源 URL 快照

现有任务完成下载后会清除 `result_url_encrypted`，因此旧任务的来源 URL 无法恢复。数据库升级增加 `output_sources_encrypted`，仅加密保存供应商最终输出中的 URL 列表：

- 不保存 Authorization header。
- 不保存上传 URL、轮询 URL或取消 URL到该字段。
- Provider 返回 Base64 时不复制到数据库；导出时从本地产物生成 Base64。
- 成功写入 artifact 后仍保留加密 URL 快照，供用户显式导出。
- 对升级前已完成任务，URL 可用性标记为 `historical_source_not_retained`。

数据库 schema 版本从 v2 升到 v3。迁移只增加可空字段，不重写旧任务，也不尝试猜测已清理 URL。

## 11. ZIP 导出

### 11.1 范围

导出弹窗支持：

- 当前任务
- 当前勾选任务
- 当前筛选结果
- 全部历史

“当前筛选结果”使用主进程重新执行筛选查询，不只导出当前页。导出开始时固定任务 ID 快照；之后到达的新事件或新任务不改变本次 ZIP。

### 11.2 内容选项

- 任务元数据：始终包含最小 manifest 结构，默认开启。
- 完整 Prompt：默认关闭。
- Base64 与来源 URL：默认关闭。
- 图片二进制：默认关闭。

导出前调用 preview 接口显示任务数、可用产物数、可能包含的敏感字段和历史不可用项。Prompt、Base64、来源 URL 或图片文件任一被选择时，弹窗显示敏感数据提示。

### 11.3 文件结构

```text
mulby-ai-image-tasks-YYYYMMDD-HHmmss.zip
├── manifest.json
└── images/
    └── <taskId>/
        └── <artifactId>.<extension>
```

`manifest.json` 包含格式版本、导出时间、选择范围、内容选项和任务数组。按选项附加 Prompt、从 artifact 生成的 Base64、加密快照解密得到的来源 URL和图片相对路径。

无法提供历史来源 URL 时写入：

```json
{
  "sourceUrls": [],
  "unavailableReason": "historical_source_not_retained"
}
```

### 11.4 写入与安全

ZIP 由主进程流式生成。主进程打开原生保存对话框，渲染进程不能指定任意目标路径。写入同目录临时文件，成功后原子 rename；取消或失败时删除临时文件。

所有 ZIP entry 使用任务 ID、artifact ID 和 MIME 映射生成，不能使用 Provider 返回的文件名或 URL path，防止 Zip Slip。导出器不得包含：

- API Key
- Authorization、Cookie 或自定义鉴权 header
- 加密 Profile 快照
- 凭据 generation 的秘密内容
- 本地绝对 artifact 路径

用户显式选择后，Prompt、Base64、来源 URL和图片二进制允许进入 ZIP。来源 URL 可能包含短期签名参数，弹窗必须明确提示。

为避免把大型 artifact 全部读入内存，ZIP 库必须支持 Node stream；图片以文件流写入，Base64 以分块编码写入 manifest 的临时数据流或受控单任务缓冲，不在 renderer 中拼接。

## 12. 错误处理

- 列表失败：保留上一次成功数据，显示可重试错误，不清空页面。
- 实时订阅失败：切换到 15 秒轮询并显示“实时连接已降级”。
- 详情解密失败：继续显示公开摘要，敏感详情标记不可用。
- 取消或重试失败：不乐观修改终态，刷新宿主真实状态并显示错误。
- 导出预览失败：禁止开始导出。
- 导出中个别历史 URL不可用：记录 unavailableReason，不让整个导出失败。
- artifact 文件缺失或校验失败：在 manifest 中记录该 artifact 的错误；其余任务继续导出。
- ZIP 创建或 rename 失败：删除临时文件并返回稳定错误。

所有页面和导出错误不得显示 API Key、Authorization、Base64 内容或完整签名 URL。

## 13. 测试设计

### 13.1 存储与服务

- `__app__` 可跨 owner 查询，插件仍被 owner 过滤。
- 搜索、状态分组、游标分页和排序正确。
- 系统详情包含 owner、协议、完整请求和事件页。
- v2 → v3 迁移保留旧任务。
- 新任务加密保存 URL 快照，Base64 不重复保存。
- 历史任务正确报告 `historical_source_not_retained`。

### 13.2 IPC 权限

- app renderer 可以调用系统 list/detail/export preview。
- 插件、utility process 和未登记窗口被拒绝。
- caller 不能传 owner 冒充其他插件。
- `__app__` 取消和重试仍调用任务服务的计费风险校验。

### 13.3 ZIP 导出

- 当前任务、勾选任务、筛选结果和全部历史四种范围。
- 每个内容选项及组合产生正确 manifest。
- Prompt 只在勾选时出现。
- Base64 可由 artifact 重建。
- URL 只从加密来源快照读取。
- 二进制 entry 路径安全且内容正确。
- 绝不包含 API Key、Authorization 或绝对路径。
- 缺失 artifact、历史 URL 不可用和写入失败均按约定处理。
- 失败后临时文件被清理。

### 13.4 渲染层

- AI 配置中心右上角显示“图片任务”入口。
- 子页面导航和返回正确。
- 实时事件更新当前行和详情。
- 状态筛选、搜索、分页和多选正确。
- 取消、普通重试和高风险重试弹窗正确。
- 导出范围与内容选项、敏感提示和结果反馈正确。

### 13.5 回归验证

- 完整图片任务测试套件。
- IPC 和 preload API 测试。
- renderer 测试。
- `pnpm run typecheck`
- `pnpm run lint`
- `pnpm run test:unit`
- `pnpm run build:bundle`
- `git diff --check`

## 14. 验收标准

1. 用户可从 AI 配置中心右上角进入独立图片任务页面。
2. 页面可查看所有插件的实时图片任务与历史，不泄露给普通插件。
3. 任务状态、进度、插件、模型、计费判断和时间正确更新。
4. 详情可查看完整 Prompt、协议诊断、事件、错误和本地产物。
5. 活动任务可在确认后取消，并明确远端可能继续计费的情况。
6. 失败或受阻任务可在确认后重试；高风险任务必须显式确认计费风险。
7. 用户可选择导出范围和内容，获得结构正确的 ZIP。
8. 敏感内容默认不导出，只有用户主动勾选后进入 ZIP。
9. 旧任务缺失来源 URL 时明确报告不可用，不伪造数据。
10. 页面不提供删除历史记录，图片提交和恢复语义不发生回归。
