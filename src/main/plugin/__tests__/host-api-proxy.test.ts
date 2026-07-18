import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createNamespaceProxy, resolveNestedApiMethod } from '../host-api-proxy'

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8')
}

interface RecordedCall {
  api: string
  args: unknown[]
}

function createRecorder(): { calls: RecordedCall[]; invoke: (api: string, args: unknown[]) => unknown } {
  const calls: RecordedCall[] = []
  return {
    calls,
    invoke: (api, args) => {
      calls.push({ api, args })
      return `result:${api}`
    }
  }
}

describe('host worker recursive namespace proxy', () => {
  it('forwards three-level nested calls with the full dotted path', () => {
    const { calls, invoke } = createRecorder()
    const ai = createNamespaceProxy('ai', invoke)

    const input = { prompt: 'a cat', model: 'openai:gpt-image-1' }
    const result = ai.images.generate(input)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].api, 'ai.images.generate')
    assert.deepEqual(calls[0].args, [input])
    assert.equal(result, 'result:ai.images.generate')
  })

  it('keeps two-level calls unchanged (backward compatibility)', () => {
    const { calls, invoke } = createRecorder()

    createNamespaceProxy('ai', invoke).abort('req-1')
    createNamespaceProxy('clipboard', invoke).readText()

    assert.deepEqual(calls, [
      { api: 'ai.abort', args: ['req-1'] },
      { api: 'clipboard.readText', args: [] }
    ])
  })

  it('supports arbitrary depth', () => {
    const { calls, invoke } = createRecorder()

    createNamespaceProxy('a', invoke).b.c.d(1, 2)

    assert.deepEqual(calls, [{ api: 'a.b.c.d', args: [1, 2] }])
  })

  it('forwards a top-level namespace misuse call as a single-segment api', () => {
    const { calls, invoke } = createRecorder()
    const storage = createNamespaceProxy('storage', invoke)

    storage()

    assert.deepEqual(calls, [{ api: 'storage', args: [] }])
  })

  it('does not masquerade as a thenable when awaited', async () => {
    const { calls, invoke } = createRecorder()
    const proxy = createNamespaceProxy('storage', invoke)

    assert.equal(proxy.then, undefined)
    assert.equal(proxy.catch, undefined)
    assert.equal(proxy.finally, undefined)

    // await / Promise.resolve 探测不得触发转发，也不得挂起
    const resolved: unknown = await Promise.resolve(proxy as unknown)
    assert.equal(typeof resolved, 'function')
    assert.equal(calls.length, 0)
  })

  it('returns undefined for symbol properties', () => {
    const { invoke } = createRecorder()
    const proxy = createNamespaceProxy('storage', invoke) as unknown as Record<symbol, unknown>

    assert.equal(proxy[Symbol.iterator], undefined)
    assert.equal(proxy[Symbol.toPrimitive], undefined)
  })
})

describe('host manager nested api path resolution', () => {
  function createFakeApi() {
    const calls: RecordedCall[] = []
    const fakeApi: Record<string, unknown> = {
      clipboard: {
        readText: (...args: unknown[]) => {
          calls.push({ api: 'clipboard.readText', args })
          return 'clip-text'
        }
      },
      ai: {
        abort: (requestId: string) => `aborted:${requestId}`,
        images: {
          generate: (input: unknown) => {
            calls.push({ api: 'ai.images.generate', args: [input] })
            return { images: ['img'], tokens: { inputTokens: 1, outputTokens: 2 } }
          }
        }
      },
      storage: {}
    }
    return { calls, fakeApi }
  }

  it('resolves two-level paths exactly like the previous two-segment destructuring', () => {
    const { calls, fakeApi } = createFakeApi()

    const method = resolveNestedApiMethod(fakeApi, 'clipboard.readText')
    assert.equal(method('a'), 'clip-text')
    assert.deepEqual(calls, [{ api: 'clipboard.readText', args: ['a'] }])
    assert.equal(resolveNestedApiMethod(fakeApi, 'ai.abort')('req-9'), 'aborted:req-9')
  })

  it('resolves three-level paths', () => {
    const { calls, fakeApi } = createFakeApi()

    const method = resolveNestedApiMethod(fakeApi, 'ai.images.generate')
    const result = method({ prompt: 'x' }) as { images: string[] }

    assert.deepEqual(result.images, ['img'])
    assert.deepEqual(calls, [{ api: 'ai.images.generate', args: [{ prompt: 'x' }] }])
  })

  it('rejects a single-segment path as an unknown method', () => {
    const { fakeApi } = createFakeApi()

    assert.throws(() => resolveNestedApiMethod(fakeApi, 'storage'), /^Error: Unknown API method: storage$/)
  })

  it('rejects unknown namespaces with the offending path prefix', () => {
    const { fakeApi } = createFakeApi()

    assert.throws(() => resolveNestedApiMethod(fakeApi, 'nosuch.method'), /^Error: Unknown API namespace: nosuch$/)
    assert.throws(() => resolveNestedApiMethod(fakeApi, 'ai.nope.deep'), /^Error: Unknown API namespace: ai\.nope$/)
  })

  it('rejects an intermediate namespace used as a method', () => {
    const { fakeApi } = createFakeApi()

    assert.throws(() => resolveNestedApiMethod(fakeApi, 'ai.images'), /^Error: Unknown API method: ai\.images$/)
  })
})

describe('nested api wiring in host-worker / host-manager', () => {
  it('uses the recursive proxy for generic namespaces and keeps special cases local', () => {
    const workerSource = readSource('src/main/plugin/host-worker.ts')

    assert.match(workerSource, /createNamespaceProxy\(prop, callMainApi\)/, 'generic namespaces should use the recursive proxy')
    assert.match(workerSource, /prop === 'tools'/, 'tools special case should stay in the worker')
    assert.match(workerSource, /prop === 'features'/, 'features special case should stay in the worker')
    assert.match(workerSource, /prop === 'messaging'/, 'messaging special case should stay in the worker')
  })

  it('resolves apiCall paths segment by segment in the main process', () => {
    const managerSource = readSource('src/main/plugin/host-manager.ts')

    assert.match(managerSource, /resolveNestedApiMethod\(/, 'handleApiCall should resolve nested api paths')
    assert.doesNotMatch(
      managerSource,
      /const \[namespace, method\] = api\.split\('\.'\)/,
      'handleApiCall should no longer destructure exactly two segments'
    )
  })
})
