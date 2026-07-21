import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyImageSizeFormat, resolveImageSizeFormat } from '../service/image-pipeline'
import {
  executeEditImageOrchestration,
  executeGenerateImagesOrchestration
} from '../service/image-orchestration'
import type { ProviderMethodAdapter } from '../providerMethodAdapters'

describe('applyImageSizeFormat', () => {
  it('pixels passes size and aspectRatio through unchanged', () => {
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1536', format: 'pixels' }),
      { size: '1024x1536', aspectRatio: undefined }
    )
    assert.deepEqual(
      applyImageSizeFormat({ size: '2:3', aspectRatio: '2:3', format: 'pixels' }),
      { size: '2:3', aspectRatio: '2:3' }
    )
    assert.deepEqual(
      applyImageSizeFormat({ format: 'pixels' }),
      { size: undefined, aspectRatio: undefined }
    )
  })

  it('ratio reduces WxH sizes to simplest ratios', () => {
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1536', format: 'ratio' }),
      { size: '2:3', aspectRatio: '2:3' }
    )
    assert.deepEqual(
      applyImageSizeFormat({ size: '1536x1024', format: 'ratio' }),
      { size: '3:2', aspectRatio: '3:2' }
    )
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1024', format: 'ratio' }),
      { size: '1:1', aspectRatio: '1:1' }
    )
  })

  it('ratio backfills aspectRatio from the reduced size only when caller did not pass one', () => {
    // 像素 size + 无 aspectRatio：size 与 aspectRatio 都是归约后的比例（Gemini doGenerate 仍能拿到比例）
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1536', format: 'ratio' }),
      { size: '2:3', aspectRatio: '2:3' }
    )
    // 调用方已传 aspectRatio：保留调用方的值
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1536', aspectRatio: '16:9', format: 'ratio' }),
      { size: '2:3', aspectRatio: '16:9' }
    )
  })

  it('ratio passes through sizes that are not WxH and keeps aspectRatio', () => {
    assert.deepEqual(
      applyImageSizeFormat({ size: '2:3', format: 'ratio' }),
      { size: '2:3', aspectRatio: undefined }
    )
    assert.deepEqual(
      applyImageSizeFormat({ size: 'portrait', format: 'ratio' }),
      { size: 'portrait', aspectRatio: undefined }
    )
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1536', aspectRatio: '16:9', format: 'ratio' }),
      { size: '2:3', aspectRatio: '16:9' }
    )
    assert.deepEqual(
      applyImageSizeFormat({ aspectRatio: '4:3', format: 'ratio' }),
      { size: undefined, aspectRatio: '4:3' }
    )
  })

  it('omit drops size but keeps aspectRatio', () => {
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1536', aspectRatio: '2:3', format: 'omit' }),
      { size: undefined, aspectRatio: '2:3' }
    )
    assert.deepEqual(
      applyImageSizeFormat({ size: '1024x1536', format: 'omit' }),
      { size: undefined, aspectRatio: undefined }
    )
    assert.deepEqual(
      applyImageSizeFormat({ format: 'omit' }),
      { size: undefined, aspectRatio: undefined }
    )
  })
})

describe('resolveImageSizeFormat', () => {
  it('prefers model-level over provider-level and dialect derivation', () => {
    assert.equal(
      resolveImageSizeFormat({ modelFormat: 'omit', providerFormat: 'pixels', routedProviderType: 'gemini' }),
      'omit'
    )
    assert.equal(
      resolveImageSizeFormat({ modelFormat: 'pixels', providerFormat: 'ratio' }),
      'pixels'
    )
  })

  it('prefers provider-level over dialect derivation', () => {
    assert.equal(
      resolveImageSizeFormat({ providerFormat: 'ratio', routedProviderType: 'openai-compatible' }),
      'ratio'
    )
    assert.equal(
      resolveImageSizeFormat({ providerFormat: 'pixels', routedProviderType: 'gemini' }),
      'pixels'
    )
  })

  it('derives ratio for gemini-routed providers when nothing is configured', () => {
    assert.equal(resolveImageSizeFormat({ routedProviderType: 'gemini' }), 'ratio')
  })

  it('defaults to pixels for other dialects or when unknown', () => {
    assert.equal(resolveImageSizeFormat({ routedProviderType: 'openai' }), 'pixels')
    assert.equal(resolveImageSizeFormat({ routedProviderType: 'openai-compatible' }), 'pixels')
    assert.equal(resolveImageSizeFormat({}), 'pixels')
  })
})

describe('orchestration image size format integration', () => {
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

  function createEditHarness(seen: { fallbackInput?: Record<string, unknown> }) {
    return {
      resolveImageModel: () => ({ model: 'image-model', modelKey: {} }),
      readAttachment: async (attachmentId: string) => ({ attachmentId }),
      executeImageWithRetry: async <T>(_stage: string, execute: () => Promise<T>): Promise<T> => await execute(),
      generateImageWithDecodeFallback: async (input: Record<string, unknown>) => {
        seen.fallbackInput = input
        return { images: ['aW1n'] }
      },
      estimateTokens: async () => ({ inputTokens: 0, outputTokens: 0 })
    }
  }

  it('edit orchestration converts size to ratio when model-level format is ratio', async () => {
    const seen: { fallbackInput?: Record<string, unknown> } = {}
    await executeEditImageOrchestration({
      model: 'openai-compatible:gpt-image-1',
      prompt: 'edit it',
      imageAttachmentId: 'main-att',
      size: '1024x1536',
      modelImageSizeFormat: 'ratio',
      providerType: 'openai-compatible',
      methodAdapter: fakeAdapter,
      ...createEditHarness(seen)
    })

    assert.equal(seen.fallbackInput?.size, '2:3')
    assert.equal(seen.fallbackInput?.aspectRatio, '2:3')
  })

  it('edit orchestration keeps the default path byte-identical when nothing is configured', async () => {
    const seen: { fallbackInput?: Record<string, unknown> } = {}
    await executeEditImageOrchestration({
      model: 'openai:gpt-image-1',
      prompt: 'edit it',
      imageAttachmentId: 'main-att',
      size: '1024x1536',
      aspectRatio: '2:3',
      providerType: 'openai',
      providerConfig: { id: 'openai', enabled: true },
      methodAdapter: fakeAdapter,
      ...createEditHarness(seen)
    })

    assert.equal(seen.fallbackInput?.size, '1024x1536')
    assert.equal(seen.fallbackInput?.aspectRatio, '2:3')
  })

  it('edit orchestration drops size when format resolves to omit', async () => {
    const seen: { fallbackInput?: Record<string, unknown> } = {}
    await executeEditImageOrchestration({
      model: 'openai:gpt-image-1',
      prompt: 'edit it',
      imageAttachmentId: 'main-att',
      size: '1024x1536',
      aspectRatio: '2:3',
      providerType: 'openai',
      providerConfig: { id: 'openai', enabled: true, imageSizeFormat: 'omit' },
      methodAdapter: fakeAdapter,
      ...createEditHarness(seen)
    })

    assert.equal(seen.fallbackInput?.size, undefined)
    assert.equal(seen.fallbackInput?.aspectRatio, '2:3')
  })

  function createGenerateHarness(seen: { progressInput?: Record<string, unknown> }) {
    return {
      resolveImageModel: () => ({ model: 'image-model', modelKey: {} }),
      executeImageWithRetry: async <T>(_stage: string, execute: () => Promise<T>): Promise<T> => await execute(),
      generateImageWithProgress: async (input: Record<string, unknown>) => {
        seen.progressInput = input
        return { images: ['aW1n'] }
      },
      estimateTokens: async () => ({ inputTokens: 0, outputTokens: 0 })
    }
  }

  it('generate orchestration uses provider-level format when model-level is unset', async () => {
    const seen: { progressInput?: Record<string, unknown> } = {}
    await executeGenerateImagesOrchestration({
      model: 'new-api:gpt-image-1',
      prompt: 'a portrait page',
      size: '1024x1536',
      count: 1,
      providerType: 'openai-compatible',
      providerConfig: { id: 'new-api', enabled: true, imageSizeFormat: 'ratio' },
      methodAdapter: fakeAdapter,
      ...createGenerateHarness(seen)
    })

    assert.equal(seen.progressInput?.size, '2:3')
  })

  it('generate orchestration lets model-level override provider-level', async () => {
    const seen: { progressInput?: Record<string, unknown> } = {}
    await executeGenerateImagesOrchestration({
      model: 'new-api:gpt-image-1',
      prompt: 'a portrait page',
      size: '1024x1536',
      count: 1,
      modelImageSizeFormat: 'pixels',
      providerType: 'openai-compatible',
      providerConfig: { id: 'new-api', enabled: true, imageSizeFormat: 'ratio' },
      methodAdapter: fakeAdapter,
      ...createGenerateHarness(seen)
    })

    assert.equal(seen.progressInput?.size, '1024x1536')
  })

  it('generate orchestration derives ratio for gemini-routed providers by default', async () => {
    const seen: { progressInput?: Record<string, unknown> } = {}
    await executeGenerateImagesOrchestration({
      model: 'gemini:gemini-image',
      prompt: 'a portrait page',
      size: '1024x1536',
      count: 1,
      providerType: 'gemini',
      methodAdapter: fakeAdapter,
      ...createGenerateHarness(seen)
    })

    assert.equal(seen.progressInput?.size, '2:3')
    assert.equal(seen.progressInput?.aspectRatio, '2:3')
  })
})
