import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { extractImageResponsePayload } from '../service/utils'
import { generateImageWithProgress, pollAsyncImageTask } from '../service/image-pipeline'
import {
  getImageStrategyCacheKey,
  getImageStrategyOrder,
  markImageStrategyUnsupported,
  type ImageStrategyCapabilityState
} from '../service/image-helpers'

describe('extractImageResponsePayload task-based gateway payloads', () => {
  it('extracts taskId and status from a task creation payload', () => {
    assert.deepEqual(
      extractImageResponsePayload({ id: 'tsk_123', status: 'pending' }),
      { images: [], taskId: 'tsk_123', taskStatus: 'pending' }
    )
  })

  it('extracts image urls from result.data of a completed payload', () => {
    const url = 'https://cdn.example.com/a.png'
    const extracted = extractImageResponsePayload({
      status: 'completed',
      result: { type: 'image', data: [{ url }] }
    })
    assert.deepEqual(extracted.images, [url])
    assert.equal(extracted.taskId, undefined)
  })

  it('handles object-form result.data and b64_json items', () => {
    const extracted = extractImageResponsePayload({
      status: 'completed',
      result: { type: 'image', data: { b64_json: 'aW1n' } }
    })
    assert.deepEqual(extracted.images, ['aW1n'])
  })

  it('dedupes images repeated across output / result / result.data', () => {
    const url = 'https://cdn.example.com/dup.png'
    const extracted = extractImageResponsePayload({
      output: [{ url }],
      result: { url, data: [{ url }] }
    })
    assert.deepEqual(extracted.images, [url])
  })
})

describe('pollAsyncImageTask endpoint fallback', () => {
  const transport = {
    baseURL: 'https://gateway.example.com/v1',
    headers: { Authorization: 'Bearer test-key' }
  }

  function mockFetchRoutes(handler: (url: string) => Response) {
    const originalFetch = globalThis.fetch
    const seenUrls: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      seenUrls.push(url)
      return handler(url)
    }) as typeof fetch
    return {
      seenUrls,
      restore: () => {
        globalThis.fetch = originalFetch
      }
    }
  }

  it('falls back to the same-collection REST endpoint when /async-result 404s', async () => {
    const imageUrl = 'https://cdn.example.com/img.png'
    const mock = mockFetchRoutes((url) => {
      if (url.endsWith('/async-result/tsk_1')) {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' })
      }
      if (url.endsWith('/images/generations/tsk_1')) {
        return new Response(JSON.stringify({
          status: 'completed',
          result: { type: 'image', data: [{ url: imageUrl }] }
        }), { status: 200 })
      }
      if (url === imageUrl) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      const result = await pollAsyncImageTask({ taskId: 'tsk_1', taskStatus: 'pending', transport })
      assert.deepEqual(result.images, [Buffer.from([1, 2, 3]).toString('base64')])
      // 首选端点只试一次（不双发），随后记住并使用备选端点
      assert.equal(mock.seenUrls.filter((url) => url.includes('/async-result/')).length, 1)
      assert.equal(mock.seenUrls.filter((url) => url.includes('/images/generations/tsk_1')).length, 1)
      assert.ok(mock.seenUrls[0].endsWith('/async-result/tsk_1'))
    } finally {
      mock.restore()
    }
  })

  it('keeps polling /async-result when it succeeds directly', async () => {
    const mock = mockFetchRoutes((url) => {
      if (url.endsWith('/async-result/tsk_2')) {
        return new Response(JSON.stringify({
          status: 'completed',
          data: [{ b64_json: 'aW1n' }]
        }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      const result = await pollAsyncImageTask({ taskId: 'tsk_2', taskStatus: 'pending', transport })
      assert.deepEqual(result.images, ['aW1n'])
      assert.equal(mock.seenUrls.length, 1)
    } finally {
      mock.restore()
    }
  })

  it('does not switch endpoints on non-transient request failures', async () => {
    const mock = mockFetchRoutes((url) => {
      if (url.endsWith('/async-result/tsk_3')) {
        return new Response('bad request', { status: 400, statusText: 'Bad Request' })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      await assert.rejects(
        pollAsyncImageTask({ taskId: 'tsk_3', taskStatus: 'pending', transport, intervalMs: 1, timeoutMs: 1000 }),
        /HTTP 400/
      )
      assert.equal(mock.seenUrls.length, 1)
    } finally {
      mock.restore()
    }
  })

  it('treats 500 as transient and keeps polling instead of failing the round', async () => {
    let hits = 0
    const mock = mockFetchRoutes((url) => {
      if (url.endsWith('/async-result/tsk_4')) {
        hits += 1
        if (hits === 1) return new Response('boom', { status: 500, statusText: 'Internal Server Error' })
        return new Response(JSON.stringify({ status: 'completed', data: [{ b64_json: 'aW1n' }] }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      const result = await pollAsyncImageTask({ taskId: 'tsk_4', taskStatus: 'pending', transport, intervalMs: 1 })
      assert.deepEqual(result.images, ['aW1n'])
      assert.equal(hits, 2)
    } finally {
      mock.restore()
    }
  })
})

describe('task-based gateway strategy learning', () => {
  it('getImageStrategyOrder drops sdk-direct only after it is marked unsupported', () => {
    const capabilities = new Map<string, ImageStrategyCapabilityState>()
    assert.deepEqual(getImageStrategyOrder(capabilities, 'k'), [
      'stream-sse',
      'sync-json',
      'async-job',
      'sdk-direct'
    ])

    markImageStrategyUnsupported(capabilities, 'k', 'sdk-direct')
    assert.deepEqual(getImageStrategyOrder(capabilities, 'k'), [
      'stream-sse',
      'sync-json',
      'async-job'
    ])

    markImageStrategyUnsupported(capabilities, 'k', 'stream-sse')
    assert.deepEqual(getImageStrategyOrder(capabilities, 'k'), [
      'sync-json',
      'async-job'
    ])
  })

  const providerConfig = {
    id: 'gw',
    enabled: true,
    apiKey: 'test-key',
    baseURL: 'https://gateway.example.com/v1'
  }

  interface SeenRequest {
    url: string
    method: string
    body: unknown
  }

  function mockGateway(handler: (req: SeenRequest) => Response) {
    const originalFetch = globalThis.fetch
    const seen: SeenRequest[] = []
    globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
      const req: SeenRequest = { url: String(input), method: init?.method || 'GET', body: init?.body }
      seen.push(req)
      return handler(req)
    }) as typeof fetch
    return {
      seen,
      streamProbeCount: () =>
        seen.filter((req) => {
          if (req.method !== 'POST' || typeof req.body !== 'string') return false
          try {
            return (JSON.parse(req.body) as { stream?: unknown }).stream === true
          } catch {
            return false
          }
        }).length,
      restore: () => {
        globalThis.fetch = originalFetch
      }
    }
  }

  function createProgressInput(capabilities: Map<string, ImageStrategyCapabilityState>) {
    return {
      imageStrategyCapabilities: capabilities,
      resolveCompatBaseURL: (explicit?: string) => explicit || 'https://gateway.example.com/v1',
      modelKey: { modelId: 'gpt-image-1' },
      prompt: 'draw a page',
      size: '2:3',
      n: 1,
      providerType: 'openai-compatible',
      providerConfig
    }
  }

  const cacheKey = getImageStrategyCacheKey({
    providerType: 'openai-compatible',
    providerConfig,
    modelId: 'gpt-image-1'
  })

  it('recovers the task returned to the SSE probe by polling it, and marks stream-sse / sdk-direct unsupported', async () => {
    const capabilities = new Map<string, ImageStrategyCapabilityState>()
    const mock = mockGateway((req) => {
      if (req.method === 'POST' && req.url.endsWith('/images/generations')) {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) as { stream?: unknown } : {}
        // SSE 探测直返任务 JSON（200 但非 SSE 流）；非 stream 的二次 POST 返回另一颗任务
        return new Response(JSON.stringify({
          id: body.stream === true ? 'tsk_sse' : 'tsk_1',
          status: 'pending'
        }), { status: 200 })
      }
      if (req.url.endsWith('/async-result/tsk_sse') || req.url.endsWith('/async-result/tsk_1')) {
        return new Response(JSON.stringify({ status: 'completed', data: [{ b64_json: 'aW1n' }] }), { status: 200 })
      }
      if (req.url.endsWith('/async/images/generations')) {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' })
      }
      throw new Error(`unexpected fetch: ${req.url}`)
    })
    try {
      // 第一次调用：stream 探测识别任务 JSON → 标记 + 直接轮询消费该任务出图（不发生第二次 POST）
      const first = await generateImageWithProgress(createProgressInput(capabilities))
      assert.deepEqual(first.images, ['aW1n'])
      const generationPosts = mock.seen.filter((req) => req.method === 'POST' && req.url.endsWith('/images/generations'))
      assert.equal(generationPosts.length, 1, 'the probe task must be consumed by polling, not by a second POST')
      assert.ok(mock.seen.some((req) => req.url.endsWith('/async-result/tsk_sse')))

      const state = capabilities.get(cacheKey)
      assert.equal(state?.streamSupported, false)
      assert.equal(state?.directSupported, false)
      assert.equal(state?.syncSupported, true)
      // 后续排序不再包含 stream-sse / sdk-direct（同步 schema 与 SSE 对任务制网关永不成立）
      const order = getImageStrategyOrder(capabilities, cacheKey)
      assert.ok(!order.includes('stream-sse'))
      assert.ok(!order.includes('sdk-direct'))
      assert.ok(order.includes('sync-json'))

      // 第二次调用（模拟并发/后续资产）：不再发 stream 探测 POST
      const probesBefore = mock.streamProbeCount()
      const second = await generateImageWithProgress(createProgressInput(capabilities))
      assert.deepEqual(second.images, ['aW1n'])
      assert.equal(mock.streamProbeCount(), probesBefore)
      assert.equal(probesBefore, 1)
    } finally {
      mock.restore()
    }
  })

  it('marks sdk-direct unsupported when sync-json detects a task after a plain stream failure', async () => {
    const capabilities = new Map<string, ImageStrategyCapabilityState>()
    const mock = mockGateway((req) => {
      if (req.method === 'POST' && req.url.endsWith('/images/generations')) {
        const body = typeof req.body === 'string' ? JSON.parse(req.body) as { stream?: unknown } : {}
        if (body.stream === true) {
          return new Response('stream unsupported', { status: 400, statusText: 'Bad Request' })
        }
        return new Response(JSON.stringify({ id: 'tsk_2', status: 'pending' }), { status: 200 })
      }
      if (req.url.endsWith('/async-result/tsk_2')) {
        return new Response(JSON.stringify({ status: 'completed', data: [{ b64_json: 'aW1n' }] }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${req.url}`)
    })
    try {
      const result = await generateImageWithProgress(createProgressInput(capabilities))
      assert.deepEqual(result.images, ['aW1n'])

      const state = capabilities.get(cacheKey)
      assert.equal(state?.streamSupported, false)
      assert.equal(state?.directSupported, false)
      assert.deepEqual(getImageStrategyOrder(capabilities, cacheKey), ['async-job', 'sync-json'])
    } finally {
      mock.restore()
    }
  })
})

describe('strategy marking gate (account/transient errors never poison the cache)', () => {
  const providerConfig = {
    id: 'gw',
    enabled: true,
    apiKey: 'test-key',
    baseURL: 'https://gateway.example.com/v1'
  }
  const cacheKey = getImageStrategyCacheKey({
    providerType: 'openai-compatible',
    providerConfig,
    modelId: 'gpt-image-1'
  })

  function mockFetch(handler: (url: string, init?: { method?: string }) => Response) {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init?: { method?: string }) => handler(String(input), init)) as typeof fetch
    return {
      restore: () => {
        globalThis.fetch = originalFetch
      }
    }
  }

  it('does not mark any strategy unsupported on 403 quota errors', async () => {
    const capabilities = new Map<string, ImageStrategyCapabilityState>()
    const mock = mockFetch(() => new Response('{"error":"quota_not_enough"}', { status: 403, statusText: 'Forbidden' }))
    try {
      // 全策略失败（403 + sdk-direct 模型不可用），整体 reject——但一个都不许标记
      await assert.rejects(
        generateImageWithProgress({
          imageStrategyCapabilities: capabilities,
          resolveCompatBaseURL: (explicit?: string) => explicit || 'https://gateway.example.com/v1',
          modelKey: { modelId: 'gpt-image-1' },
          prompt: 'draw',
          size: '2:3',
          n: 1,
          providerType: 'openai-compatible',
          providerConfig
        })
      )

      // 403 是账户/配额问题，不是协议事实：一个都不许标记
      const state = capabilities.get(cacheKey)
      assert.equal(state?.streamSupported, undefined)
      assert.equal(state?.syncSupported, undefined)
      assert.equal(state?.asyncSupported, undefined)
      assert.equal(state?.directSupported, undefined)
      assert.deepEqual(getImageStrategyOrder(capabilities, cacheKey), [
        'stream-sse',
        'sync-json',
        'async-job',
        'sdk-direct'
      ])
    } finally {
      mock.restore()
    }
  })

  it('still marks the strategy on 404 protocol-compatibility failures', async () => {
    const capabilities = new Map<string, ImageStrategyCapabilityState>()
    const mock = mockFetch((url, init) => {
      if (init?.method === 'POST' && url.endsWith('/async/images/generations')) {
        return new Response(JSON.stringify({ id: 'tsk_1', status: 'pending' }), { status: 200 })
      }
      if (init?.method === 'POST' && url.endsWith('/images/generations')) {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' })
      }
      if (url.endsWith('/async-result/tsk_1')) {
        return new Response(JSON.stringify({ status: 'completed', data: [{ b64_json: 'aW1n' }] }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      const result = await generateImageWithProgress({
        imageStrategyCapabilities: capabilities,
        resolveCompatBaseURL: (explicit?: string) => explicit || 'https://gateway.example.com/v1',
        modelKey: { modelId: 'gpt-image-1' },
        prompt: 'draw',
        size: '2:3',
        n: 1,
        providerType: 'openai-compatible',
        providerConfig
      })
      assert.deepEqual(result.images, ['aW1n'])
      assert.equal(capabilities.get(cacheKey)?.streamSupported, false)
      assert.equal(capabilities.get(cacheKey)?.syncSupported, false)
    } finally {
      mock.restore()
    }
  })
})

describe('pollAsyncImageTask transient resilience', () => {
  const transport = {
    baseURL: 'https://gateway.example.com/v1',
    headers: { Authorization: 'Bearer test-key' }
  }

  function mockFetch(handler: (url: string) => Response) {
    const originalFetch = globalThis.fetch
    const seen: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      seen.push(url)
      return handler(url)
    }) as typeof fetch
    return {
      seen,
      restore: () => {
        globalThis.fetch = originalFetch
      }
    }
  }

  it('keeps polling through 403/500 transient errors until the task completes', async () => {
    let hits = 0
    const mock = mockFetch((url) => {
      if (url.endsWith('/async-result/tsk_t')) {
        hits += 1
        if (hits === 1) return new Response('{"error":"quota_not_enough"}', { status: 403, statusText: 'Forbidden' })
        if (hits === 2) return new Response('boom', { status: 500, statusText: 'Internal Server Error' })
        return new Response(JSON.stringify({ status: 'completed', data: [{ b64_json: 'aW1n' }] }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      const result = await pollAsyncImageTask({
        taskId: 'tsk_t',
        taskStatus: 'pending',
        transport,
        intervalMs: 1
      })
      assert.deepEqual(result.images, ['aW1n'])
      assert.equal(hits, 3)
    } finally {
      mock.restore()
    }
  })

  it('still times out when transient errors never recover', async () => {
    const mock = mockFetch((url) => {
      if (url.endsWith('/async-result/tsk_x')) {
        return new Response('{"error":"quota_not_enough"}', { status: 403, statusText: 'Forbidden' })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      await assert.rejects(
        pollAsyncImageTask({ taskId: 'tsk_x', taskStatus: 'pending', transport, intervalMs: 1, timeoutMs: 30 }),
        /timeout/
      )
      assert.ok(mock.seen.length >= 2)
    } finally {
      mock.restore()
    }
  })

  it('still stops immediately on abort instead of continuing through transient errors', async () => {
    const controller = new AbortController()
    const mock = mockFetch((url) => {
      if (url.endsWith('/async-result/tsk_a')) {
        controller.abort()
        return new Response('{"error":"quota_not_enough"}', { status: 403, statusText: 'Forbidden' })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      // abort 后不再按瞬时错误续轮：只发过一次 GET，promise 以失败收尾
      await assert.rejects(
        pollAsyncImageTask({ taskId: 'tsk_a', taskStatus: 'pending', transport, abortSignal: controller.signal, intervalMs: 1 })
      )
      assert.equal(mock.seen.length, 1)
    } finally {
      mock.restore()
    }
  })
})
