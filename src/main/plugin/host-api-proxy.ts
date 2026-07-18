/**
 * Host API 递归命名空间代理与嵌套路径解析
 *
 * 供 host-worker（UtilityProcess 内）与 host-manager（主进程）共用，
 * 让任意深度的 API 命名空间（如 `ai.images.generate`）在隔离进程可达。
 * 独立成模块（不依赖 electron / worker 顶层副作用）以便单元测试。
 *
 * 既有限制（本模块不解决，仅如实说明）：worker 侧参数经 cloneForMessage
 * （structuredClone → JSON 兜底）序列化，回调函数会被剥为 null——因此可达的是
 * "数据进、数据出"的 Promise 型 API（`ai.images.generate/edit`、`ai.attachments.*`、
 * `ai.tokens.estimate` 等）；`ai.images.generateStream` 的 onChunk 与返回值上的
 * `AiPromiseLike.abort` 依然穿不过 postMessage 边界（返回值是回投的普通数据）。
 * 中止语义请用两级路径 `ai.abort(requestId)` 显式闭环。
 */

/** 把 `api` 路径与参数转发出去的调用器（worker 侧为 callMainApi） */
export type ApiInvoke = (api: string, args: unknown[]) => unknown

/** 递归命名空间代理：既可作为函数调用（叶子方法），也可继续展开子命名空间 */
export interface NamespaceProxy {
  (...args: unknown[]): unknown
  [key: string]: NamespaceProxy
}

/**
 * 创建递归命名空间代理。
 *
 * 双态：既可作为函数调用（叶子方法 → 经 invoke 转发主进程），
 * 也可继续取属性展开子命名空间（`ai` → `ai.images` → `ai.images.generate`）。
 */
export function createNamespaceProxy(path: string, invoke: ApiInvoke): NamespaceProxy {
  const invokeLeaf = (...args: unknown[]): unknown => invoke(path, args)
  return new Proxy(invokeLeaf, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      // 防 thenable 误判：代理被 await / Promise.resolve 探测时不得伪装成 Promise
      if (prop === 'then' || prop === 'catch' || prop === 'finally') return undefined
      return createNamespaceProxy(`${path}.${prop}`, invoke)
    },
    apply(_target, _thisArg, args: unknown[]) {
      return invoke(path, args)
    }
  }) as unknown as NamespaceProxy
}

/**
 * 按路径段嵌套解析 API 方法（替代固定两段 `api.split('.')` 解构）。
 *
 * 两级路径的解析结果与旧两段解构完全一致（错误类别与消息不变）；
 * 单段路径（顶层命名空间被当函数误调）落入 "Unknown API method" 拒绝。
 * 返回的方法不绑定 this（createPluginAPI 全为闭包），与既有调用方式一致。
 */
export function resolveNestedApiMethod(
  pluginApi: Record<string, unknown>,
  api: string
): (...args: unknown[]) => unknown {
  const segments = api.split('.')
  let target: unknown = pluginApi
  for (let i = 0; i < segments.length - 1; i += 1) {
    target = target && typeof target === 'object'
      ? (target as Record<string, unknown>)[segments[i]]
      : undefined
    if (!target || typeof target !== 'object') {
      throw new Error(`Unknown API namespace: ${segments.slice(0, i + 1).join('.')}`)
    }
  }
  const apiMethod = (target as Record<string, unknown>)[segments[segments.length - 1]]
  if (typeof apiMethod !== 'function') {
    throw new Error(`Unknown API method: ${api}`)
  }
  return apiMethod as (...args: unknown[]) => unknown
}
