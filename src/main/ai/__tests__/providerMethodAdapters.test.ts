import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { getProviderMethodAdapter } from '../providerMethodAdapters'

const require = createRequire(import.meta.url)
const electronModulePath = require.resolve('electron')
const originalElectronExport = require.cache[electronModulePath]?.exports
const userDataPath = mkdtempSync(join(tmpdir(), 'mulby-ai-provider-method-adapters-'))

// fetch-models → config 需要 electron app.getPath；与 streamUsage.test.ts 相同的 mock 方式
;(require.cache as Record<string, NodeJS.Module | undefined>)[electronModulePath] = {
  id: electronModulePath,
  filename: electronModulePath,
  loaded: true,
  exports: {
    app: {
      getPath: () => userDataPath
    }
  },
  children: [],
  paths: [],
  parent: null,
  path: '',
  require,
  isPreloading: false
} as unknown as NodeJS.Module

process.on('exit', () => {
  if (originalElectronExport !== undefined && require.cache[electronModulePath]) {
    require.cache[electronModulePath]!.exports = originalElectronExport
  }
  rmSync(userDataPath, { recursive: true, force: true })
})

function assistantMessage(content: string) {
  return { role: 'assistant' as const, content }
}

describe('providerMethodAdapters', () => {
  it('call: anthropic + multimodal routes to anthropic call method', async () => {
    const adapter = getProviderMethodAdapter('anthropic')
    const calls: string[] = []
    const result = await adapter.call({
      hasTools: false,
      hasMultimodalContent: true,
      shouldUseCompatToolLoop: false,
      executeAnthropicCall: async () => {
        calls.push('anthropic')
        return assistantMessage('anthropic')
      },
      executeCompatToolLoopCall: async () => {
        calls.push('compat-tool-loop')
        return assistantMessage('compat-tool-loop')
      },
      executeSdkCall: async () => {
        calls.push('sdk')
        return assistantMessage('sdk')
      }
    })
    assert.equal(result.content, 'anthropic')
    assert.deepEqual(calls, ['anthropic'])
  })

  it('call: openai-compatible + tools + compat loop routes to compat tool loop', async () => {
    const adapter = getProviderMethodAdapter('deepseek')
    const calls: string[] = []
    const result = await adapter.call({
      hasTools: true,
      hasMultimodalContent: false,
      shouldUseCompatToolLoop: true,
      executeAnthropicCall: async () => {
        calls.push('anthropic')
        return assistantMessage('anthropic')
      },
      executeCompatToolLoopCall: async () => {
        calls.push('compat-tool-loop')
        return assistantMessage('compat-tool-loop')
      },
      executeSdkCall: async () => {
        calls.push('sdk')
        return assistantMessage('sdk')
      }
    })
    assert.equal(result.content, 'compat-tool-loop')
    assert.deepEqual(calls, ['compat-tool-loop'])
  })

  it('stream: openai-compatible + no tools routes to compat chat stream', async () => {
    const adapter = getProviderMethodAdapter('openai-compatible')
    const calls: string[] = []
    const result = await adapter.stream({
      hasTools: false,
      hasMultimodalContent: false,
      shouldUseCompatToolLoop: false,
      executeAnthropicStream: async () => {
        calls.push('anthropic-stream')
        return assistantMessage('anthropic-stream')
      },
      executeCompatChatStream: async () => {
        calls.push('compat-chat-stream')
        return assistantMessage('compat-chat-stream')
      },
      executeCompatToolLoopStream: async () => {
        calls.push('compat-tool-loop-stream')
        return assistantMessage('compat-tool-loop-stream')
      },
      executeSdkStream: async () => {
        calls.push('sdk-stream')
        return assistantMessage('sdk-stream')
      }
    })
    assert.equal(result.content, 'compat-chat-stream')
    assert.deepEqual(calls, ['compat-chat-stream'])
  })

  it('stream: openai-response + no tools keeps sdk stream route', async () => {
    const adapter = getProviderMethodAdapter('openai-response')
    const calls: string[] = []
    const result = await adapter.stream({
      hasTools: false,
      hasMultimodalContent: false,
      shouldUseCompatToolLoop: false,
      executeAnthropicStream: async () => {
        calls.push('anthropic-stream')
        return assistantMessage('anthropic-stream')
      },
      executeCompatChatStream: async () => {
        calls.push('compat-chat-stream')
        return assistantMessage('compat-chat-stream')
      },
      executeCompatToolLoopStream: async () => {
        calls.push('compat-tool-loop-stream')
        return assistantMessage('compat-tool-loop-stream')
      },
      executeSdkStream: async () => {
        calls.push('sdk-stream')
        return assistantMessage('sdk-stream')
      }
    })
    assert.equal(result.content, 'sdk-stream')
    assert.deepEqual(calls, ['sdk-stream'])
  })

  it('stream: openai-compatible + tools without compat loop keeps compat tool-loop route for openrouter', async () => {
    const adapter = getProviderMethodAdapter('openrouter')
    const calls: string[] = []
    const result = await adapter.stream({
      hasTools: true,
      hasMultimodalContent: false,
      shouldUseCompatToolLoop: false,
      executeAnthropicStream: async () => {
        calls.push('anthropic-stream')
        return assistantMessage('anthropic-stream')
      },
      executeCompatChatStream: async () => {
        calls.push('compat-chat-stream')
        return assistantMessage('compat-chat-stream')
      },
      executeCompatToolLoopStream: async () => {
        calls.push('compat-tool-loop-stream')
        return assistantMessage('compat-tool-loop-stream')
      },
      executeSdkStream: async () => {
        calls.push('sdk-stream')
        return assistantMessage('sdk-stream')
      }
    })
    assert.equal(result.content, 'compat-tool-loop-stream')
    assert.deepEqual(calls, ['compat-tool-loop-stream'])
  })

  it('stream: openai + tools without compat loop keeps sdk stream route', async () => {
    const adapter = getProviderMethodAdapter('openai')
    const calls: string[] = []
    const result = await adapter.stream({
      hasTools: true,
      hasMultimodalContent: false,
      shouldUseCompatToolLoop: false,
      executeAnthropicStream: async () => {
        calls.push('anthropic-stream')
        return assistantMessage('anthropic-stream')
      },
      executeCompatChatStream: async () => {
        calls.push('compat-chat-stream')
        return assistantMessage('compat-chat-stream')
      },
      executeCompatToolLoopStream: async () => {
        calls.push('compat-tool-loop-stream')
        return assistantMessage('compat-tool-loop-stream')
      },
      executeSdkStream: async () => {
        calls.push('sdk-stream')
        return assistantMessage('sdk-stream')
      }
    })
    assert.equal(result.content, 'sdk-stream')
    assert.deepEqual(calls, ['sdk-stream'])
  })

  it('fetchModels: unsupported provider type returns guarded message', async () => {
    const adapter = getProviderMethodAdapter('google')
    let called = false
    const result = await adapter.fetchModels({
      executeModelDiscovery: async () => {
        called = true
        return { models: [] }
      }
    })
    assert.equal(called, false)
    assert.equal(result.models.length, 0)
    assert.match(result.message || '', /暂不支持自动拉取模型/)
  })

  it('fetchModels: openai-compatible provider passes endpoint to fetch executor', async () => {
    const adapter = getProviderMethodAdapter('openai-compatible')
    let endpoint = ''
    let parserResultLength = 0
    const result = await adapter.fetchModels({
      executeModelDiscovery: async ({ endpoint: inputEndpoint, parseModelIds }) => {
        endpoint = inputEndpoint
        parserResultLength = parseModelIds({ data: [{ id: 'model-from-parser' }] }).length
        return { models: [{ id: 'demo:model-a', label: 'model-a', description: '', providerRef: 'demo' }] }
      }
    })
    assert.equal(endpoint, '/models')
    assert.equal(parserResultLength, 1)
    assert.equal(result.models.length, 1)
    assert.equal(result.models[0]?.id, 'demo:model-a')
  })

  it('fetchModels: provider-specific multi-endpoint fallback uses next endpoint on empty result', async () => {
    const adapter = getProviderMethodAdapter('openrouter')
    const calledEndpoints: string[] = []
    const result = await adapter.fetchModels({
      executeModelDiscovery: async ({ endpoint }) => {
        calledEndpoints.push(endpoint)
        if (endpoint === '/models') return { models: [] }
        if (endpoint === '/api/v1/models') {
          return { models: [{ id: 'or:model-b', label: 'model-b', description: '', providerRef: 'or' }] }
        }
        return { models: [] }
      }
    })
    assert.deepEqual(calledEndpoints, ['/models', '/api/v1/models'])
    assert.equal(result.models.length, 1)
    assert.equal(result.models[0]?.id, 'or:model-b')
  })

  it('fetchModels: /models discovery attaches models.dev identity only, never an image profile', async (t) => {
    const { executeFetchModels } = await import('../service/fetch-models')
    const originalFetch = globalThis.fetch
    t.after(() => {
      globalThis.fetch = originalFetch
    })
    // 'stablediffusionxl' 在打包 models.dev 快照里是唯一别名，命中
    // poe/stabilityai/stablediffusionxl（input: text+image，output: image）
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'stablediffusionxl' }] }), {
        status: 200,
        statusText: 'OK'
      })) as typeof fetch

    const result = await executeFetchModels(
      { providerId: 'demo', apiKey: 'test-key' },
      {
        resolveProviderById: () => ({
          id: 'demo',
          type: 'openai-compatible',
          enabled: true,
          apiKey: 'test-key',
          baseURL: 'https://example.test/v1'
        }),
        resolveCompatBaseURL: () => 'https://example.test/v1'
      }
    )

    assert.equal(result.models.length, 1)
    assert.equal(result.models[0]?.catalogIdentity?.match, 'unique-alias')
    assert.deepEqual(result.models[0]?.modalities, {
      input: ['text', 'image'],
      output: ['image']
    })
    assert.equal(result.models[0]?.images?.profileId, undefined)
  })
})
