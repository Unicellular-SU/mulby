import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  executeImageWithRetry,
  generateImageWithDecodeFallback,
  sizeToAspectRatio
} from '../service/image-pipeline'
import { executeEditImageOrchestration } from '../service/image-orchestration'
import type { ProviderMethodAdapter } from '../providerMethodAdapters'

function isAbortError(error: unknown): boolean {
  return Boolean(error) && (error as { name?: string }).name === 'AbortError'
}

function retryableError(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 502 })
}

describe('sizeToAspectRatio', () => {
  it('reduces WxH sizes to simplest ratios', () => {
    assert.equal(sizeToAspectRatio('1024x1536'), '2:3')
    assert.equal(sizeToAspectRatio('1536x1024'), '3:2')
    assert.equal(sizeToAspectRatio('1024x1024'), '1:1')
    assert.equal(sizeToAspectRatio('1920x1080'), '16:9')
  })

  it('returns undefined for invalid input', () => {
    assert.equal(sizeToAspectRatio(undefined), undefined)
    assert.equal(sizeToAspectRatio(''), undefined)
    assert.equal(sizeToAspectRatio('1024'), undefined)
    assert.equal(sizeToAspectRatio('1024x'), undefined)
    assert.equal(sizeToAspectRatio('x1024'), undefined)
    assert.equal(sizeToAspectRatio('0x1024'), undefined)
    assert.equal(sizeToAspectRatio('portrait'), undefined)
  })
})

describe('executeImageWithRetry abort awareness', () => {
  it('throws AbortError before the first attempt when signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    let calls = 0
    await assert.rejects(
      executeImageWithRetry(
        'editImage',
        async () => {
          calls += 1
          return 'unreachable'
        },
        {},
        controller.signal
      ),
      isAbortError
    )
    assert.equal(calls, 0)
  })

  it('does not retry a retryable failure that happens after abort', async () => {
    const controller = new AbortController()
    let calls = 0
    await assert.rejects(
      executeImageWithRetry(
        'editImage',
        async () => {
          calls += 1
          controller.abort()
          throw retryableError('upstream failed')
        },
        {},
        controller.signal
      ),
      /upstream failed/
    )
    assert.equal(calls, 1)
  })

  it('stops in the retry backoff window when aborted', async () => {
    const controller = new AbortController()
    let calls = 0
    const timer = setTimeout(() => controller.abort(), 100)
    try {
      await assert.rejects(
        executeImageWithRetry(
          'editImage',
          async () => {
            calls += 1
            throw retryableError('temporary upstream error')
          },
          {},
          controller.signal
        ),
        isAbortError
      )
    } finally {
      clearTimeout(timer)
    }
    assert.equal(calls, 1)
  })

  it('keeps legacy retry behavior when no signal is provided', async () => {
    let calls = 0
    const result = await executeImageWithRetry(
      'editImage',
      async () => {
        calls += 1
        if (calls === 1) {
          throw retryableError('flaky once')
        }
        return 'ok'
      },
      {}
    )
    assert.equal(result, 'ok')
    assert.equal(calls, 2)
  })
})

describe('executeEditImageOrchestration passthrough', () => {
  const fakeAdapter = {
    type: 'fake',
    call: async () => {
      throw new Error('unused')
    },
    stream: async () => {
      throw new Error('unused')
    },
    generateImages: async (args: { executeSdkGenerate: () => Promise<never> }) => await args.executeSdkGenerate(),
    editImage: async (args: {
      executeSdkEdit: () => Promise<{ images: string[]; tokens: { inputTokens: number; outputTokens: number } }>
    }) => await args.executeSdkEdit(),
    fetchModels: async () => ({ models: [] })
  } as unknown as ProviderMethodAdapter

  it('threads abortSignal and size/aspectRatio down to retry helper and decode fallback', async () => {
    const controller = new AbortController()
    const seen: { retrySignal?: AbortSignal; fallbackInput?: Record<string, unknown> } = {}

    const result = await executeEditImageOrchestration({
      model: 'google:gemini-image',
      prompt: 'edit it',
      imageAttachmentId: 'main-att',
      referenceAttachmentIds: ['ref-att'],
      size: '1024x1536',
      aspectRatio: '2:3',
      providerType: 'google',
      methodAdapter: fakeAdapter,
      abortSignal: controller.signal,
      resolveImageModel: () => ({ model: 'gemini-image', modelKey: { id: 'gemini-image' } }),
      readAttachment: async (attachmentId: string) => ({ attachmentId }),
      executeImageWithRetry: async (stage, execute, _context, abortSignal) => {
        assert.equal(stage, 'editImage')
        seen.retrySignal = abortSignal
        return await execute()
      },
      generateImageWithDecodeFallback: async (input) => {
        seen.fallbackInput = input as unknown as Record<string, unknown>
        return { images: ['aW1n'] }
      },
      estimateTokens: async () => ({ inputTokens: 1, outputTokens: 2 })
    })

    assert.deepEqual(result.images, ['aW1n'])
    assert.equal(seen.retrySignal, controller.signal)
    assert.equal(seen.fallbackInput?.size, '1024x1536')
    assert.equal(seen.fallbackInput?.aspectRatio, '2:3')
    assert.equal(seen.fallbackInput?.abortSignal, controller.signal)
    const prompt = seen.fallbackInput?.prompt as { text: string; images: unknown[] }
    assert.equal(prompt.text, 'edit it')
    assert.deepEqual(prompt.images, [{ attachmentId: 'main-att' }, { attachmentId: 'ref-att' }])
  })

  it('keeps legacy behavior when the optional fields are omitted', async () => {
    const seen: { fallbackInput?: Record<string, unknown> } = {}
    const result = await executeEditImageOrchestration({
      model: 'google:gemini-image',
      prompt: 'edit it',
      imageAttachmentId: 'main-att',
      providerType: 'google',
      methodAdapter: fakeAdapter,
      resolveImageModel: () => ({ model: 'gemini-image', modelKey: {} }),
      readAttachment: async (attachmentId: string) => ({ attachmentId }),
      executeImageWithRetry: async (_stage, execute, _context, abortSignal) => {
        assert.equal(abortSignal, undefined)
        return await execute()
      },
      generateImageWithDecodeFallback: async (input) => {
        seen.fallbackInput = input as unknown as Record<string, unknown>
        return { images: ['aW1n'] }
      },
      estimateTokens: async () => ({ inputTokens: 0, outputTokens: 0 })
    })

    assert.deepEqual(result.images, ['aW1n'])
    assert.equal(seen.fallbackInput?.size, undefined)
    assert.equal(seen.fallbackInput?.aspectRatio, undefined)
    assert.equal(seen.fallbackInput?.abortSignal, undefined)
  })

  it('threads maskAttachmentId down to prompt.mask', async () => {
    const seen: { fallbackInput?: Record<string, unknown> } = {}
    const result = await executeEditImageOrchestration({
      model: 'openai:gpt-image-1',
      prompt: 'inpaint the hole',
      imageAttachmentId: 'main-att',
      maskAttachmentId: 'mask-att',
      providerType: 'openai',
      methodAdapter: fakeAdapter,
      resolveImageModel: () => ({ model: 'gpt-image-1', modelKey: {} }),
      readAttachment: async (attachmentId: string) => ({ attachmentId }),
      executeImageWithRetry: async (_stage, execute, context) => {
        assert.equal(context.hasMask, true)
        return await execute()
      },
      generateImageWithDecodeFallback: async (input) => {
        seen.fallbackInput = input as unknown as Record<string, unknown>
        return { images: ['aW1n'] }
      },
      estimateTokens: async () => ({ inputTokens: 0, outputTokens: 0 })
    })

    assert.deepEqual(result.images, ['aW1n'])
    const prompt = seen.fallbackInput?.prompt as { text: string; images: unknown[]; mask?: unknown }
    assert.deepEqual(prompt.mask, { attachmentId: 'mask-att' })
    assert.deepEqual(prompt.images, [{ attachmentId: 'main-att' }])
  })

  it('degrades to no mask when the mask attachment cannot be read', async () => {
    const seen: { fallbackInput?: Record<string, unknown> } = {}
    const result = await executeEditImageOrchestration({
      model: 'openai:gpt-image-1',
      prompt: 'inpaint the hole',
      imageAttachmentId: 'main-att',
      maskAttachmentId: 'missing-mask',
      providerType: 'openai',
      methodAdapter: fakeAdapter,
      resolveImageModel: () => ({ model: 'gpt-image-1', modelKey: {} }),
      readAttachment: async (attachmentId: string) => {
        if (attachmentId === 'missing-mask') throw new Error('not found')
        return { attachmentId }
      },
      executeImageWithRetry: async (_stage, execute, context) => {
        assert.equal(context.hasMask, false)
        return await execute()
      },
      generateImageWithDecodeFallback: async (input) => {
        seen.fallbackInput = input as unknown as Record<string, unknown>
        return { images: ['aW1n'] }
      },
      estimateTokens: async () => ({ inputTokens: 0, outputTokens: 0 })
    })

    assert.deepEqual(result.images, ['aW1n'])
    const prompt = seen.fallbackInput?.prompt as { mask?: unknown }
    assert.equal(prompt.mask, undefined)
  })
})

describe('generateImageWithDecodeFallback size -> aspectRatio mapping', () => {
  it('derives aspectRatio from size for the direct doGenerate path', async () => {
    let seenOptions: Record<string, unknown> | undefined
    const modelKey = {
      doGenerate: async (options: Record<string, unknown>) => {
        seenOptions = options
        return { images: [new Uint8Array([1, 2, 3])] }
      }
    }

    const result = await generateImageWithDecodeFallback({
      modelKey,
      prompt: { text: 'a portrait page', images: [] },
      size: '1024x1536'
    })

    assert.equal(result.images.length, 1)
    assert.equal(seenOptions?.size, '1024x1536')
    assert.equal(seenOptions?.aspectRatio, '2:3')
  })

  it('prefers explicit aspectRatio over the derived one', async () => {
    let seenOptions: Record<string, unknown> | undefined
    const modelKey = {
      doGenerate: async (options: Record<string, unknown>) => {
        seenOptions = options
        return { images: [new Uint8Array([1])] }
      }
    }

    await generateImageWithDecodeFallback({
      modelKey,
      prompt: 'a wide banner',
      size: '1024x1536',
      aspectRatio: '16:9'
    })

    assert.equal(seenOptions?.aspectRatio, '16:9')
  })

  it('keeps aspectRatio undefined when neither size nor aspectRatio is provided', async () => {
    let seenOptions: Record<string, unknown> | undefined
    const modelKey = {
      doGenerate: async (options: Record<string, unknown>) => {
        seenOptions = options
        return { images: [new Uint8Array([1])] }
      }
    }

    await generateImageWithDecodeFallback({
      modelKey,
      prompt: 'free-form'
    })

    assert.equal(seenOptions?.aspectRatio, undefined)
  })
})
