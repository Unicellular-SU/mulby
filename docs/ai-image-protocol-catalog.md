# Mulby 图片协议目录贡献与诊断指南

本文面向维护 Mulby 图片聚合能力的开发者。普通用户不需要阅读本文：对于已经收录的服务，设置页只需填写 Base URL、API Key，并获取或选择模型；Mulby 会用本地目录自动识别图片协议。自动识别只读取本地数据，不发送图片生成请求。

## 1. 两层目录的职责

Mulby 使用两个互不替代的数据源：

| 数据源 | 回答的问题 | 不能决定的事项 |
| --- | --- | --- |
| models.dev v2 | 模型身份、Provider、输入/输出模态、能力、限制、成本、状态和日期 | 图片接口是同步还是异步、编辑怎样传图、如何轮询、能否安全重提 |
| Mulby 图片协议目录 | 请求字段、端点、同步/异步生命周期、响应路径、上传引用、提交恢复及 binding | 模型的通用能力事实和价格 |

`modalities.output` 包含 `image` 只表示图片输出候选，不能单独选择 Profile。图片协议必须来自确定性 binding、内置官方协议，或用户主动设置的通用 Profile。

运行时解析顺序是：

1. 保留用户显式 `model.images.profileId` 或 `provider.images.profileId`；
2. 若只有旧图片字段，映射到 `legacy-openai-compatible`；
3. 若没有显式图片配置，根据 Provider Origin、模型 ID 和确定的 models.dev 身份匹配 binding；
4. 固定 Profile、adapter、binding、凭据 generation 和脱敏诊断到任务；
5. 后续目录更新不改变已经创建的任务。

## 2. 何时只增加 binding

如果已有通用 Profile 能准确表达供应商协议，只增加 binding，不修改执行器。当前可复用的协议族包括：

- `sync-openai-images-v1`：同步 JSON 生成；
- `async-json-image-task-v1`：异步 JSON 生成；
- `async-upload-reference-image-task-v1`：先上传参考图，再异步生成或编辑；
- `multipart-image-edit-v1`：同步 multipart 编辑；
- `gemini-native-images-v1`：Gemini 原生图片 SDK。

一个无代码 binding 示例：

```json
{
  "id": "example-gateway-image-v1",
  "profileId": "async-upload-reference-image-task-v1",
  "profileVersion": "1",
  "match": {
    "origins": ["https://image.example.com"],
    "basePathPrefixes": ["/v1"],
    "providerModelIds": ["example-image-model"]
  },
  "canonicalModelId": "example/example-image-model"
}
```

匹配条件必须能从配置或目录事实中确定。优先使用精确 Origin、路径段边界和供应商实际模型 ID。模型别名不唯一或 models.dev 身份为 `ambiguous` 时，不得通过猜测产生 Profile。

内置 binding 位于 `src/shared/ai/data/image-protocol-bindings.json`。远程更新必须作为签名目录的 `bindings` 发布；不要在 adapter、任务服务或 Provider 解析代码中增加品牌条件分支。

## 3. 何时增加通用 Profile

只有现有协议族不能表达请求或响应时，才增加 Profile。新增能力必须能够服务至少两个字段布局不同的模拟供应商。无法通用表达时，先扩展受审查的白名单转换，再写 Profile；禁止在目录中放 JavaScript、正则脚本、模板表达式或自定义鉴权逻辑。

### 3.1 同步 JSON

同步 Profile 至少声明生成端点、JSON 字段和输出路径：

```json
{
  "endpoints": { "generate": "/images/generations" },
  "request": {
    "encoding": "json",
    "responseMode": "json",
    "fieldMappings": [
      { "source": "model", "target": "model", "transport": "json" },
      { "source": "prompt", "target": "prompt", "transport": "json" }
    ]
  },
  "response": {
    "lifecycle": "sync",
    "outputsPaths": ["data"]
  },
  "submissionSafety": { "mode": "none" }
}
```

### 3.2 异步 JSON

异步 Profile 必须声明任务 ID、状态路径，以及 `statusUrlPath` 或带 `{providerTaskId}` 的轮询端点：

```json
{
  "endpoints": {
    "generate": "/render",
    "poll": "/jobs/{providerTaskId}"
  },
  "response": {
    "lifecycle": "async",
    "taskIdPath": "task.id",
    "statusPath": "task.phase",
    "outputsPaths": ["result.data"]
  },
  "statusMapping": {
    "queued": "submitted",
    "working": "running",
    "done": "downloading",
    "failed": "failed"
  }
}
```

`outputsPaths` 可提取 `url`、`image_url`、`b64_json` 或 `base64` 形态的图片项。HTTP 2xx 中缺少声明的任务或图片结构会产生 `protocol_response_mismatch`，不会被误报为可自动重提的网络失败。

### 3.3 上传引用式编辑

上传引用需要同时声明 upload endpoint、multipart 上传映射、上传响应路径，以及 `uploaded-urls` 引用目标：

```json
{
  "endpoints": {
    "edit": "/images/generations",
    "upload": "/uploads/images"
  },
  "request": {
    "encoding": "json",
    "responseMode": "json",
    "fieldMappings": [
      {
        "source": "preparedInputs.urls",
        "target": "image_urls",
        "transport": "json",
        "transform": "array",
        "omitIfEmpty": true
      }
    ],
    "referenceImages": {
      "mode": "uploaded-urls",
      "target": "image_urls"
    },
    "upload": {
      "encoding": "multipart",
      "fileField": "file",
      "response": {
        "fileIdPath": "data.id",
        "urlPath": "data.url"
      }
    }
  }
}
```

远端引用缓存按附件内容、Provider、Profile 和凭据 generation 隔离；更换 Key 后不会复用旧凭据上传的引用。

## 4. 字段映射白名单

`fieldMappings` 必须恰好包含 `source` 或 `constant` 之一。

允许的 source：

- `model`、`prompt`、`task.id`、`request.clientTag`；
- `output.count`、`output.exactSize`、`output.aspectRatio`、`output.resolution`；
- `output.format`、`output.quality`、`output.background`；
- `preparedInputs.urls`。

允许的 transform：

- `identity`、`string`、`number`、`boolean`、`array`；
- `size-wxh`、`aspect-ratio`。

transport 只能是 `json` 或 `multipart`。target 和所有响应路径必须是安全点路径，每段以字母开头，仅含字母、数字、`_`、`-`；`__proto__`、`prototype`、`constructor` 被拒绝。`omitIfEmpty` 只省略 `undefined`、`null`、空字符串和空数组，必须保留 `false` 与 `0`。

幂等 header 只允许：`Idempotency-Key`、`X-Idempotency-Key`、`X-Request-Id`、`X-Correlation-Id`。目录不能覆盖 `Authorization`、Cookie 或 hop-by-hop header。

## 5. 提交恢复证据

| mode | 允许使用的证据 | 丢失提交响应后的行为 |
| --- | --- | --- |
| `idempotency` | 官方明确保证同一 header/JSON 幂等键重复请求不会创建第二个计费任务；测试证明重试复用同一 Mulby task ID | 有界重试；同一任务最多三次提交尝试 |
| `lookup` | 请求携带稳定业务 ID；存在无需生成图片的 GET 查询；文档明确查询到任务与权威不存在的语义 | 进入 `reconciling`，只查询原任务，不自动重新提交 |
| `none` | 缺少上述任一可验证保证 | 进入 `unknown`，`billed=unknown`，禁止自动重新提交 |

业务 ID 字段本身不等于恢复能力。若只能提交而不能按该 ID 查询，必须使用 `none`。

lookup 的 `404` 在 `consistencyWindowMs` 内只表示供应商索引可能尚未一致，任务必须保持 `reconciling`。只有窗口结束、`authoritativeNotFound=true` 且查询契约明确保证“不存在”时，才进入 `safe_to_retry`；Mulby 仍不会自动重提，用户的显式 retry 才会创建替代任务。

## 6. 签名、版本和回滚

签名目录 envelope 是：

```json
{
  "payload": "<完整目录 JSON 字符串>",
  "signature": "<Ed25519 Base64 签名>"
}
```

payload 同时版本化 `protocolProfiles` 和 `bindings`，并声明 `version`、`minMulbyVersion`，可选 `maxMulbyVersion`。发布顺序是：

1. 用本地 fixture 运行 Profile schema、binding 和契约测试；
2. 对完整 payload 签名；
3. 写临时缓存并原子 rename；
4. 原子激活 Profiles 与 bindings；
5. 新目录只影响新任务，旧任务继续使用创建时的加密快照。

验签失败、Schema 不合法、应用版本不兼容或写缓存失败时，不激活新目录，继续使用 last-known-good。回滚通过重新发布一个版本号更高、内容恢复到已验证 Profile/binding 的签名 payload 完成，不要直接改写运行中任务。

生产目录不得包含 API Key、用户 Base URL、用户 Prompt、Base64、签名图片 URL 或其他用户配置。公钥通过构建注入或 `MULBY_IMAGE_PROFILE_CATALOG_PUBLIC_KEY_PEM` 提供；私钥不得进入仓库或应用包。

## 7. 网络边界

- 用户填写的 Provider host 是可信目标，支持 HTTPS、HTTP、localhost、局域网地址和代理 Fake-IP，不要求额外安全确认；
- 相对端点基于 Base URL；非 GET 计费请求不跟随重定向重放；
- Provider 凭据不会转发到响应临时给出的其他 Origin；
- 额外控制 Origin 必须存在于已签名 Profile 的 `allowedControlOrigins`；
- 结果下载继续逐跳校验 URL，跨 Origin 私网跳转会被拒绝。

## 8. 本地契约测试

真实供应商测试可能计费，不能作为自动测试，也不能用于协议探测。发布前使用本地 mock：

```bash
node --import tsx --test \
  src/main/ai/__tests__/image-protocol-contracts.test.ts \
  src/main/ai/__tests__/image-final-review-regressions.test.ts \
  src/main/ai/__tests__/image-catalog-runtime.test.ts \
  src/main/ai/__tests__/image-architecture-invariants.test.ts
```

一个协议族至少要测试：请求 URL/方法/字段、提交计数、任务 ID 持久化、状态映射、嵌套结果、artifact、上传缓存、响应丢失恢复、重启恢复、错误脱敏和跨 Origin 规则。第二个模拟供应商必须使用不同字段名但复用同一 adapter。

完整图片回归：

```bash
node --import tsx --test \
  src/main/ai/__tests__/models-dev-catalog.test.ts \
  src/main/ai/__tests__/image-*.test.ts \
  src/main/ipc/__tests__/ai-image-tasks.test.ts \
  src/preload/apis/__tests__/ai-images-api.test.ts \
  src/renderer/__tests__/ai-image-settings.test.ts
pnpm run check:models-dev
pnpm run typecheck
pnpm run lint
pnpm run test:unit
pnpm run build:bundle
git diff --check
```

## 9. 诊断顺序

设置页的只读摘要来自 `images.providers.describe`，不会生成图片。重点查看：

- `matchedBindingId`、`profileId`、`profileVersion`；
- `configuredOrigin` 与 `providerModelId`；
- `candidates[].reason`；
- `unresolvedReasons`，常见值是 `no_matching_binding`、`binding_conflict`、`profile_version_unavailable`。

若未匹配，依次确认 Base URL 的 Origin 和 `/v1` 路径、供应商实际模型 ID、models.dev 身份是否歧义，以及 binding 引用的 Profile 版本是否存在。不要通过发一张图片来“探测”。

任务问题按阶段看：

- `submitting` 后断线：查看 `submissionSafety` 与 `reconciling/unknown`；
- 一直轮询：核对 `statusPath` 和 `statusMapping`；
- 完成但无图片：核对 `outputsPaths` 及实际 `url/image_url/b64_json/base64` 项；
- 有 URL 但不回显：查看 `download_failed` 和 URL guard；
- HTTP 2xx 结构错误：查看 `protocol_response_mismatch`，不要增加协议 fallback 重提。

日志和 fixture 中不得出现真实 Key、完整 Prompt、Base64 或带签名查询参数的 URL。
