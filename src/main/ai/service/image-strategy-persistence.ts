import { IMAGE_STRATEGY_CACHE_TTL_MS, type ImageStrategyCapabilityState } from './image-helpers'

export interface ImageStrategyPersistenceDeps {
  /** 启动时读回全量缓存；无数据或数据损坏时返回 undefined */
  read: () => Record<string, ImageStrategyCapabilityState> | undefined
  /** 防抖后落盘全量缓存（键含 provider/baseURL 信息，仅存本地） */
  write: (record: Record<string, ImageStrategyCapabilityState>) => void
  /** 写入防抖毫秒数；<= 0 时同步写（测试与关键标记路径用） */
  debounceMs?: number
  now?: () => number
}

/**
 * 创建带持久化的策略能力缓存：启动时从 store 读回（丢弃已过期条目），
 * 之后每次 set/delete 触发防抖落盘。任务制这类结构性事实跨重启保留，
 * 避免任务制网关上 stream-sse 周期性重新探测（每次探测 POST 都计费）。
 */
export function createPersistedImageStrategyCapabilities(
  deps: ImageStrategyPersistenceDeps
): Map<string, ImageStrategyCapabilityState> {
  const now = deps.now ?? Date.now
  const debounceMs = deps.debounceMs ?? 500

  class PersistedImageStrategyCapabilities extends Map<string, ImageStrategyCapabilityState> {
    override set(key: string, value: ImageStrategyCapabilityState): this {
      const result = super.set(key, value)
      scheduleSave()
      return result
    }
    override delete(key: string): boolean {
      const changed = super.delete(key)
      if (changed) scheduleSave()
      return changed
    }
    override clear(): void {
      super.clear()
      scheduleSave()
    }
  }

  const map = new PersistedImageStrategyCapabilities()

  let timer: ReturnType<typeof setTimeout> | undefined
  const writeNow = () => {
    deps.write(Object.fromEntries(map))
  }
  const scheduleSave = () => {
    if (debounceMs <= 0) {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      writeNow()
      return
    }
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      writeNow()
    }, debounceMs)
  }

  // 读回并丢弃已过期条目与"四项全不支持"的历史中毒条目（全标记不可能是合法状态，
  // 多为配额/鉴权类错误被误标的残留）；用原型 set 绕开 override，不为读回数据触发落盘
  const persisted = deps.read()
  if (persisted && typeof persisted === 'object') {
    for (const [key, state] of Object.entries(persisted)) {
      if (!state || typeof state !== 'object') continue
      if (now() - Number(state.updatedAt || 0) > IMAGE_STRATEGY_CACHE_TTL_MS) continue
      if (
        state.streamSupported === false &&
        state.syncSupported === false &&
        state.asyncSupported === false &&
        state.directSupported === false
      ) continue
      Map.prototype.set.call(map, key, state)
    }
  }

  return map
}
