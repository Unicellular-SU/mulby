# AI 图片网络 Fake-IP 兼容 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让用户仅配置图片供应商地址、Key、模型和协议，即可使用 Fake-IP、HTTP、本机和局域网图片服务，同时阻止供应商返回的非同主机跨域 URL 访问用户内网。

**Architecture:** 把 `providerOrigin` 从“仅允许显式开启的 localhost 例外”提升为用户配置的信任锚点：同主机 URL 可使用 HTTP、私网和 IP 字面量；非同主机 URL 继续执行严格 SSRF 校验，但允许 HTTPS 域名解析到 Mihomo/Clash 的 `198.18.0.0/15` Fake-IP。保留解析后固定连接、TLS SNI、`Host`、逐跳重定向校验和跨域凭证隔离。

**Tech Stack:** TypeScript、Node.js `http`/`https`/`dns`、Electron 主进程、Node test runner、SQLite 测试夹具。

## Global Constraints

- 不新增代理、Clash、Fake-IP、HTTP 或局域网配置项。
- 不为 HTTP、本机、局域网或 IP 地址供应商显示警告或确认。
- 不改变供应商协议档案或图片适配器的选择逻辑。
- 供应商 API Key 只发送到配置或能力档案声明的控制源，绝不发送到图片下载 URL。
- 每个跨域图片 URL 和每次重定向都必须重新校验并固定连接到本次通过校验的地址。
- 非同主机跨域结果仍禁止 HTTP、URL 凭证、回环和真实私网地址。

---

### Task 1: 配置供应商主机信任与 Fake-IP 地址分类

**Files:**
- Modify: `src/main/ai/__tests__/image-url-guard.test.ts`
- Modify: `src/main/ai/__tests__/image-bootstrap.test.ts`
- Modify: `src/main/ai/__tests__/image-artifact-store.test.ts`
- Modify: `src/main/ai/images/url-guard.ts`

**Interfaces:**
- Consumes: `ImageUrlGuardOptions.providerOrigin?: string`
- Produces: `validateImageUrl(value, options)` 对同供应商主机和跨域 Fake-IP 的分级结果；`fetchImageUrl` 继续固定使用返回的 `addresses[0]`。

- [ ] **Step 1: 写配置供应商主机的失败测试**

在 `image-url-guard.test.ts` 中用字面量输入断言：

```ts
await assert.doesNotReject(() =>
  assertImageUrlAllowed('http://192.168.1.20:9000/image.png', {
    providerOrigin: 'http://192.168.1.20:8000/v1'
  })
)
await assert.doesNotReject(() =>
  assertImageUrlAllowed('http://127.0.0.1:4567/image.png', {
    providerOrigin: 'http://127.0.0.1:4567/v1'
  })
)
```

在 `image-bootstrap.test.ts` 的本地供应商提交用例中移除 `allowInsecureLocalhost: true`，保持成功提交和认证头断言不变。

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
```

Expected: FAIL，当前实现仍要求 `allowInsecureLocalhost`，并报告 private network。

- [ ] **Step 3: 写跨域 Fake-IP 与私网边界失败测试**

在 `image-url-guard.test.ts` 增加：

```ts
const connected: string[] = []
await fetchImageUrl?.(
  'https://cdn.example/final.png',
  { method: 'GET' },
  {
    providerOrigin: 'https://provider.example/v1',
    lookup: async () => [{ address: '198.18.0.29', family: 4 }],
    request: async ({ address }) => {
      connected.push(address)
      return new Response('ok')
    }
  }
)
assert.deepEqual(connected, ['198.18.0.29'])
```

同时断言以下地址仍拒绝：

```ts
await assert.rejects(
  () => assertImageUrlAllowed('https://198.18.0.29/final.png', {
    providerOrigin: 'https://provider.example/v1'
  }),
  /private network/
)
await assert.rejects(
  () => assertImageUrlAllowed('https://cdn.example/final.png', {
    providerOrigin: 'https://provider.example/v1',
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.8', family: 4 }
    ]
  }),
  /private network/
)
```

在 `image-artifact-store.test.ts` 增加两个使用真实 URL guard 的重定向用例：

```ts
const responses = [
  new Response(null, {
    status: 302,
    headers: { location: 'https://cdn.example/final.png' }
  }),
  new Response(PNG_1X1, {
    status: 200,
    headers: { 'content-type': 'image/png' }
  })
]
const result = await downloadImageArtifact({
  taskId: 'task-1',
  ownerPluginId: 'plugin-a',
  url: 'http://127.0.0.1:9000/start',
  attachmentStore: attachments,
  taskStore: tasks,
  tempDir: join(root, 'temp'),
  guardOptions: {
    providerOrigin: 'http://127.0.0.1:8000/v1',
    lookup: async (host) =>
      host === 'cdn.example'
        ? [{ address: '198.18.0.29', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }]
  },
  fetchImpl: async () => responses.shift() as Response,
  randomId: () => 'artifact-fake-ip'
})
assert.equal(result.mimeType, 'image/png')
assert.equal(result.size, PNG_1X1.length)
```

另一个用例让第一跳返回跨域私网 URL，并证明第二跳在网络请求前被拒绝：

```ts
let fetchCalls = 0
await assert.rejects(
  () =>
    downloadImageArtifact({
      taskId: 'task-1',
      ownerPluginId: 'plugin-a',
      url: 'https://provider.example/start',
      attachmentStore: attachments,
      taskStore: tasks,
      tempDir: join(root, 'temp'),
      guardOptions: {
        providerOrigin: 'https://provider.example/v1',
        lookup: async (host) =>
          host === 'internal.example'
            ? [{ address: '10.0.0.8', family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }]
      },
      fetchImpl: async () => {
        fetchCalls += 1
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://internal.example/final.png'
          }
        })
      }
    }),
  /private network/
)
assert.equal(fetchCalls, 1)
```

- [ ] **Step 4: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-artifact-store.test.ts
```

Expected: FAIL，配置供应商的本地 HTTP 地址和跨域 Fake-IP 被当前规则拒绝。

- [ ] **Step 5: 实现最小分级策略**

在 `url-guard.ts` 增加：

```ts
function isProxySyntheticAddress(address: string): boolean {
  const normalized = normalizeHostname(address)
  if (isIP(normalized) !== 4) return false
  const [a, b] = ipv4Octets(normalized)
  return a === 198 && (b === 18 || b === 19)
}

function isTrustedProviderHost(
  url: URL,
  options: ImageUrlGuardOptions
): boolean {
  if (!options.providerOrigin) return false
  try {
    return (
      normalizeHostname(url.hostname) ===
      normalizeHostname(new URL(options.providerOrigin).hostname)
    )
  } catch {
    return false
  }
}
```

在 `validateImageUrl` 中：

- URL 凭证仍无条件拒绝。
- 同供应商主机跳过协议和私网限制。
- 非同供应商主机只有 DNS 域名解析出的 `198.18.0.0/15` 可从保留地址判断中豁免。
- Fake-IP 字面量仍按保留地址拒绝。
- 任一真实私网解析结果仍导致整个 URL 拒绝。

- [ ] **Step 6: 运行聚焦测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-bootstrap.test.ts src/main/ai/__tests__/image-artifact-store.test.ts
```

Expected: PASS。

- [ ] **Step 7: 提交地址策略**

```bash
git add src/main/ai/images/url-guard.ts src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-bootstrap.test.ts src/main/ai/__tests__/image-artifact-store.test.ts
git commit -m "fix(ai-images): trust configured provider hosts"
```

### Task 2: 按任务阶段分类 URL 策略错误

**Files:**
- Modify: `src/shared/types/ai.ts`
- Modify: `src/main/ai/images/catalog-service.ts`
- Modify: `src/main/ai/images/errors.ts`
- Modify: `src/main/ai/images/url-guard.ts`
- Modify: `src/main/ai/__tests__/image-task-submit.test.ts`
- Modify: `src/main/ai/__tests__/image-download-url-failures.test.ts`

**Interfaces:**
- Produces: `permanentImageUrlPolicyError(message): ImageUrlPolicyError`
- Produces: 新公共错误码 `network_policy`
- Consumes: `classifyImageError(error, { phase })`

- [ ] **Step 1: 写提交阶段错误分类失败测试**

在 `image-task-submit.test.ts` 中让 `onSubmit` 抛出策略标记：

```ts
harness.onSubmit = () => {
  throw Object.assign(new Error('blocked URL'), {
    imageUrlPolicyViolation: true,
    imageErrorRetryable: false,
    dispatched: false
  })
}
```

断言最终任务：

```ts
assert.equal(task.state, 'failed')
assert.equal(task.error?.code, 'network_policy')
assert.equal(task.error?.phase, 'submit')
assert.equal(task.error?.retryable, false)
assert.equal(task.billed, 'no')
```

- [ ] **Step 2: 运行测试并确认 RED**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-submit.test.ts
```

Expected: FAIL，当前实现会分类为 `submit_ambiguous` 和 `billed: unknown`。

- [ ] **Step 3: 增加中立的 URL 策略错误与阶段映射**

在公共类型和 catalog 校验集合增加：

```ts
| 'network_policy'
```

在 `errors.ts` 增加：

```ts
export function permanentImageUrlPolicyError(message: string): Error {
  return Object.assign(new Error(message), {
    imageUrlPolicyViolation: true,
    imageErrorRetryable: false,
    dispatched: false
  })
}
```

`classifyImageError` 在通用 `imageErrorCode` 之前处理该标记：

```ts
if (value.imageUrlPolicyViolation === true) {
  const code =
    input.phase === 'download'
      ? 'download_failed'
      : input.phase === 'prepare'
        ? 'input_upload_failed'
        : input.phase === 'poll'
          ? 'poll_failed'
          : 'network_policy'
  return {
    code,
    phase: input.phase,
    message: stableMessage(code),
    retryable: false,
    billed:
      input.phase === 'validate' ||
      input.phase === 'prepare' ||
      input.phase === 'submit'
        ? 'no'
        : 'unknown'
  }
}
```

新增 `network_policy` 稳定消息：

```ts
'Image network address was rejected by the security policy'
```

把 `url-guard.ts` 的 URL 解析、凭证、协议、私网策略异常改为 `permanentImageUrlPolicyError`。图片 MIME、内容、大小和重定向结构错误继续使用 `permanentImageDownloadError`。

- [ ] **Step 4: 运行提交测试并确认 GREEN**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-task-submit.test.ts
```

Expected: PASS。

- [ ] **Step 5: 运行下载错误测试并修正阶段断言**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-download-url-failures.test.ts
```

Expected: URL 策略错误仍在 `download` 阶段映射为不可重试的 `download_failed`；DNS 临时错误仍可重试。

- [ ] **Step 6: 提交错误语义修复**

```bash
git add src/shared/types/ai.ts src/main/ai/images/catalog-service.ts src/main/ai/images/errors.ts src/main/ai/images/url-guard.ts src/main/ai/__tests__/image-task-submit.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts
git commit -m "fix(ai-images): classify network policy failures"
```

### Task 3: 全量验证与当前代理环境验收

**Files:**
- No file changes; this task verifies the completed implementation.

**Interfaces:**
- Verifies all public and internal contracts introduced by Tasks 1–2.

- [ ] **Step 1: 运行图片平台相关测试**

Run:

```bash
node --import tsx --test src/main/ai/__tests__/image-url-guard.test.ts src/main/ai/__tests__/image-artifact-store.test.ts src/main/ai/__tests__/image-download-url-failures.test.ts src/main/ai/__tests__/image-task-submit.test.ts src/main/ai/__tests__/image-bootstrap.test.ts
```

Expected: PASS。

- [ ] **Step 2: 运行全部单元测试**

Run:

```bash
pnpm run test:unit
```

Expected: 全部测试通过，无失败。

- [ ] **Step 3: 运行类型检查、API 文档检查和 bundle**

Run:

```bash
pnpm run typecheck
pnpm run check:api-docs
pnpm run build:bundle
```

Expected: 三个命令均退出码 0。

- [ ] **Step 4: 用真实 Fake-IP 做无费用网络验收**

使用 `pnpm exec tsx` 调用 `fetchImageUrl`，对配置域名执行不带 Key 的 `GET /v1/models`。断言解析地址在当前代理环境中可连接并收到 HTTP `401`，证明请求到达供应商而未触发图片生成费用。

- [ ] **Step 5: 检查工作树和提交范围**

Run:

```bash
git status --short
git log -6 --oneline
git diff 7e5fb70..HEAD --check
```

Expected: 工作树干净；提交只包含计划、测试和本设计所需实现。
