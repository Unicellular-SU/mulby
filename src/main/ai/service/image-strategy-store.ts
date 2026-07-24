import db from '../../db'
import log from 'electron-log'
import type { ImageStrategyCapabilityState } from './image-helpers'

/**
 * 策略能力缓存的落盘位置：store 表（storage.db），namespace 'app'，
 * 单键存整个 Map 的 JSON（Record<cacheKey, ImageStrategyCapabilityState>）。
 * cacheKey 含 provider 类型 / baseURL / 模型 id，均为本地配置信息，无凭据。
 */
const STORE_NAMESPACE = 'app'
const STORE_KEY = 'ai.image-strategy-capabilities.v1'

const getStmt = db.prepare('SELECT value FROM store WHERE plugin_id = ? AND key = ?')
const setStmt = db.prepare(`
  INSERT INTO store (plugin_id, key, value, updated_at, version)
  VALUES (?, ?, ?, ?, 1)
  ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, version = version + 1
`)

export function readImageStrategyCapabilitiesFromStore(): Record<string, ImageStrategyCapabilityState> | undefined {
  try {
    const row = getStmt.get(STORE_NAMESPACE, STORE_KEY) as { value: string } | undefined
    if (!row?.value) return undefined
    const parsed: unknown = JSON.parse(row.value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as Record<string, ImageStrategyCapabilityState>
  } catch (error) {
    log.warn('[AI] image:strategy:store:read:failed', {
      message: error instanceof Error ? error.message : String(error)
    })
    return undefined
  }
}

export function writeImageStrategyCapabilitiesToStore(record: Record<string, ImageStrategyCapabilityState>): void {
  try {
    setStmt.run(STORE_NAMESPACE, STORE_KEY, JSON.stringify(record), Date.now())
  } catch (error) {
    log.warn('[AI] image:strategy:store:write:failed', {
      message: error instanceof Error ? error.message : String(error)
    })
  }
}
