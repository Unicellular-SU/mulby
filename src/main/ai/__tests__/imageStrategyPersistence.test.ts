import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createPersistedImageStrategyCapabilities } from '../service/image-strategy-persistence'
import {
  IMAGE_STRATEGY_CACHE_TTL_MS,
  getImageStrategyOrder,
  markImageStrategyUnsupported,
  type ImageStrategyCapabilityState
} from '../service/image-helpers'

function createInMemoryStore(initial?: Record<string, ImageStrategyCapabilityState>) {
  const store: { value: Record<string, ImageStrategyCapabilityState> | undefined } = { value: initial }
  const writes: Array<Record<string, ImageStrategyCapabilityState>> = []
  return {
    writes,
    deps: {
      read: () => store.value,
      write: (record: Record<string, ImageStrategyCapabilityState>) => {
        writes.push(record)
        store.value = record
      },
      debounceMs: 0
    }
  }
}

describe('image strategy capabilities persistence', () => {
  it('persists mutations and reads them back on next creation', () => {
    const store = createInMemoryStore()
    const first = createPersistedImageStrategyCapabilities(store.deps)

    markImageStrategyUnsupported(first, 'openai-compatible|https://gateway.example.com/v1|gpt-image-1', 'sdk-direct')
    assert.equal(store.writes.length, 1, 'debounceMs=0 must write through synchronously')

    // 模拟重启：用同一份落盘数据重建缓存，任务制学习结果仍在
    const second = createPersistedImageStrategyCapabilities(store.deps)
    assert.deepEqual(
      getImageStrategyOrder(second, 'openai-compatible|https://gateway.example.com/v1|gpt-image-1'),
      ['stream-sse', 'sync-json', 'async-job']
    )
  })

  it('drops entries older than the cache TTL when reading back', () => {
    const now = Date.now()
    const store = createInMemoryStore({
      fresh: { directSupported: false, updatedAt: now },
      stale: { directSupported: false, updatedAt: now - IMAGE_STRATEGY_CACHE_TTL_MS - 1 }
    })
    const capabilities = createPersistedImageStrategyCapabilities(store.deps)

    assert.deepEqual(getImageStrategyOrder(capabilities, 'fresh'), [
      'stream-sse',
      'sync-json',
      'async-job'
    ])
    // 过期条目视为不存在：完整策略顺序（含 sdk-direct）
    assert.deepEqual(getImageStrategyOrder(capabilities, 'stale'), [
      'stream-sse',
      'sync-json',
      'async-job',
      'sdk-direct'
    ])
  })

  it('extends the in-memory TTL to the persisted cache TTL (7 days)', () => {
    const capabilities = new Map<string, ImageStrategyCapabilityState>()
    const state = { directSupported: false, updatedAt: Date.now() - 6 * 24 * 60 * 60 * 1000 }
    capabilities.set('k', state)
    assert.deepEqual(getImageStrategyOrder(capabilities, 'k'), [
      'stream-sse',
      'sync-json',
      'async-job'
    ])
  })

  it('self-heals a fully-poisoned entry by clearing it and returning the full strategy set', () => {
    const capabilities = new Map<string, ImageStrategyCapabilityState>()
    capabilities.set('poisoned', {
      streamSupported: false,
      syncSupported: false,
      asyncSupported: false,
      directSupported: false,
      updatedAt: Date.now()
    })

    assert.deepEqual(getImageStrategyOrder(capabilities, 'poisoned'), [
      'stream-sse',
      'sync-json',
      'async-job',
      'sdk-direct'
    ])
    assert.equal(capabilities.has('poisoned'), false, 'poisoned entry must be deleted on heal')
  })

  it('drops fully-negated poisoned entries when reading back from the store', () => {
    const now = Date.now()
    const store = createInMemoryStore({
      poisoned: {
        streamSupported: false,
        syncSupported: false,
        asyncSupported: false,
        directSupported: false,
        updatedAt: now
      },
      valid: { directSupported: false, updatedAt: now }
    })
    const capabilities = createPersistedImageStrategyCapabilities(store.deps)

    assert.equal(capabilities.has('poisoned'), false)
    assert.deepEqual(getImageStrategyOrder(capabilities, 'valid'), [
      'stream-sse',
      'sync-json',
      'async-job'
    ])
  })
})
