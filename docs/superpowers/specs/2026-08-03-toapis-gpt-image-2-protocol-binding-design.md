# ToAPIs GPT-Image-2 声明式协议适配设计

日期：2026-08-03
状态：已批准

## 背景

Mulby 已具备声明式图片 Profile、Binding、异步任务轮询、参考图上传和结果下载恢复能力。当前 ToAPIs 的 Gemini 图片模型通过 `toapis-gemini-image-async-v1` Binding 命中 `async-upload-reference-image-task-v1`，但 `gpt-image-2` 不在该 Binding 的模型范围内，因此回退到 `openai-compatible-images` 同步协议。

实际任务记录证明 `toapi:gpt-image-2` 已正确解析到供应商实例和模型名，但同步回退会发送像素尺寸并期待同步图片结果；ToAPIs 的 GPT-Image-2 接口实际使用比例尺寸、顶层 `resolution`、异步任务 ID、轮询结果和上传后的参考图 URL。这个差异必须在协议目录层表达，不能放进插件，也不能在 TypeScript 执行链中增加供应商品牌分支。

## 目标

- 用户只配置正确的 Base URL、API Key 和模型即可使用，不需要手工选择图片 Profile。
- `https://toapis.com/v1` 下的 `gpt-image-2` 自动使用异步上传参考图任务协议。
- 文生图和技术漫画参考图生成/编辑都使用同一套宿主管理任务。
- 请求使用比例 `size`，并把分辨率写到顶层 `resolution`。
- 提交返回任务 ID 后由宿主轮询；结果 URL继续沿用现有开放下载恢复能力。
- 每个业务图片任务最多执行一次初始计费提交；不恢复插件外层重试。

## 非目标

- 不覆盖 `gpt-image-2-vip`、`gpt-image-1.5-official` 或其他名称相近但未验证的模型。
- 不为 ToAPIs 添加专用 Adapter、专用 IPC、专用设置项或 TypeScript 条件分支。
- 不改变现有 ToAPIs Gemini Binding，也不修改它的 `metadata.resolution` 映射。
- 不调用真实供应商执行自动化测试。

## 方案选择

采用“现有通用 Profile + 声明式 Binding 请求覆盖”。

不新增近似重复的 Profile。现有 `async-upload-reference-image-task-v1` 已经提供所需的上传、异步提交、轮询、结果提取和业务 ID 恢复能力；新 Binding 仅通过现有 `requestOverrides` 替换字段映射，把 `output.resolution` 从 `metadata.resolution` 改为顶层 `resolution`。

不采用仅按模型名推断的启发式方案，因为其他官方服务、中转站或自建服务可能使用相同模型名但不同协议。

## 自动匹配

新增内置 Binding 数据，匹配条件为：

- Origin：`https://toapis.com`
- Base Path 前缀：`/v1`
- `exactProviderModelIds`：`gpt-image-2`

匹配不依赖用户定义的 Provider 实例 ID。用户可以把实例命名为 `toapi`、`images` 或其他名称；解析器使用配置地址、路径和去掉 Mulby 前缀后的模型名进行确定性匹配。`exactProviderModelIds` 仅将原始 Provider Model ID 做 trim/lowercase 后完整比较；不使用路径末段、日期后缀候选或 aliases，因此 `openai/gpt-image-2` 和 `gpt-image-2-20260803` 不命中。

其他 Origin 上的 `gpt-image-2` 不会自动命中这条 Binding。它们继续使用自身 Binding、用户显式 Profile 或现有安全回退。

## 请求映射

Binding 继承 `async-upload-reference-image-task-v1` 的端点、响应和安全契约，并将提交字段声明为：

| Mulby 请求字段 | 供应商字段 |
| --- | --- |
| `model` | `model` |
| `prompt` | `prompt` |
| `output.aspectRatio` | `size` |
| `output.resolution` | `resolution` |
| `output.count` | `n` |
| 上传后的参考图 URL | `image_urls` |
| 宿主任务关联 ID | `client_business_id` |

参考图仍先使用 `POST /uploads/images` 上传，随后通过 `POST /images/generations` 提交文生图或图生图。提交成功后从 `id` 读取任务 ID，并使用 `GET /images/generations/{providerTaskId}` 轮询；完成图片从 `result.data` 提取。

## 错误与恢复

- 提交前配置或校验错误继续按现有安全重试规则处理。
- 提交是否到达供应商不明确时，沿用 `client_business_id` 查询恢复契约，不自动创建第二个计费任务。
- 已取得结果 URL但下载失败时，在原任务内继续结果下载恢复，不重新生成图片。
- 供应商 HTTP 状态、稳定错误码、阶段和计费不确定性继续由宿主结构化错误保存；插件只展示宿主结果。
- 不记录 API Key、完整 Prompt、Base64 或带签名查询参数的结果 URL。

## 测试设计

所有测试使用本地数据或 Mock HTTP Server，不调用真实 ToAPIs：

1. Profile 解析测试：正确 Origin、`/v1` 和 `gpt-image-2` 命中新 Binding。
2. 负向解析测试：不同 Origin、不同模型名、`gpt-image-2-vip`、`openai/gpt-image-2` 和 `gpt-image-2-20260803` 不命中。
3. 请求契约测试：文生图请求体包含比例 `size` 和顶层 `resolution`，不包含 `metadata.resolution`。
4. 异步生命周期测试：一次提交得到任务 ID，轮询完成后下载并保存一个结果。
5. 参考图测试：图片只上传一次，编辑请求携带 `image_urls`，提交端点仍为 `/images/generations`。
6. 防重复测试：同一个宿主任务不会因为异步返回或下载恢复而重复计费提交。
7. 回归测试：现有 ToAPIs Gemini Binding 仍输出 `metadata.resolution`。

## 验收标准

- `toapi:gpt-image-2` 自动解析为 `async-upload-reference-image-task-v1`，诊断中显示新 Binding ID。
- 生成请求使用 `model: "gpt-image-2"`、比例 `size` 和顶层 `resolution`。
- 技术漫画人物、道具、场景和漫画参考图流程均由宿主异步任务管理。
- 单个任务只产生一次初始供应商提交。
- 现有图片协议测试、宿主单元测试和技术漫画图片行为测试全部通过。
