import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { extractImageResponsePayload } from '../service/utils'
import { pollAsyncImageTask } from '../service/image-pipeline'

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

  it('does not switch endpoints on non-404 request failures', async () => {
    const mock = mockFetchRoutes((url) => {
      if (url.endsWith('/async-result/tsk_3')) {
        return new Response('boom', { status: 500, statusText: 'Internal Server Error' })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    try {
      await assert.rejects(
        pollAsyncImageTask({ taskId: 'tsk_3', taskStatus: 'pending', transport }),
        /HTTP 500/
      )
      assert.equal(mock.seenUrls.length, 1)
    } finally {
      mock.restore()
    }
  })
})
