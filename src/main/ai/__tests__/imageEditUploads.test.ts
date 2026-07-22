import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  generateImageEditViaUploads,
  resolveImageEditTransport
} from '../service/image-pipeline'
import { executeEditImageOrchestration } from '../service/image-orchestration'
import type { ProviderMethodAdapter } from '../providerMethodAdapters'

describe('resolveImageEditTransport', () => {
  it('prefers model-level over provider-level', () => {
    assert.equal(
      resolveImageEditTransport({ modelTransport: 'uploads', providerTransport: 'multipart' }),
      'uploads'
    )
    assert.equal(
      resolveImageEditTransport({ modelTransport: 'multipart', providerTransport: 'uploads' }),
      'multipart'
    )
  })

  it('falls back to provider-level when model-level is unset', () => {
    assert.equal(resolveImageEditTransport({ providerTransport: 'uploads' }), 'uploads')
  })

  it('defaults to multipart when nothing is configured', () => {
    assert.equal(resolveImageEditTransport({}), 'multipart')
  })
})

describe('generateImageEditViaUploads', () => {
  const providerConfig = {
    id: 'gw',
    enabled: true,
    apiKey: 'test-key',
    baseURL: 'https://gateway.example.com/v1'
  }

  interface SeenRequest {
    url: string
    method: string
    headers: Record<string, string>
    body: unknown
  }

  function mockFetchRoutes(handler: (req: SeenRequest) => Response) {
    const originalFetch = globalThis.fetch
    const seen: SeenRequest[] = []
    globalThis.fetch = (async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
      const req: SeenRequest = {
        url: String(input),
        method: init?.method || 'GET',
        headers: init?.headers || {},
        body: init?.body
      }
      seen.push(req)
      return handler(req)
    }) as typeof fetch
    return {
      seen,
      restore: () => {
        globalThis.fetch = originalFetch
      }
    }
  }

  function createUploadsInput(uploadUrlCache: Map<string, string>) {
    return {
      modelKey: { modelId: 'gpt-image-1' },
      prompt: 'draw a page',
      imageAttachments: [
        { attachmentId: 'main-att', data: Buffer.from([1, 2, 3, 4]) },
        { attachmentId: 'ref-att', data: Buffer.from([5, 6, 7, 8]) }
      ],
      size: '2:3',
      providerType: 'openai-compatible',
      providerConfig,
      uploadUrlCache,
      resolveCompatBaseURL: (explicit?: string) => explicit || 'https://gateway.example.com/v1'
    }
  }

  function routeTaskBasedGateway(req: SeenRequest): Response {
    if (req.url.endsWith('/uploads/images')) {
      const index = req.body instanceof FormData && req.body.get('file') ? 1 : 0
      assert.equal(index, 1, 'upload request must carry a file field')
      uploadCounter += 1
      return new Response(JSON.stringify({
        success: true,
        data: { url: `https://cdn.example.com/up-${uploadCounter}.png` }
      }), { status: 200 })
    }
    if (req.url.endsWith('/images/generations')) {
      return new Response(JSON.stringify({ id: 'tsk_9', status: 'pending' }), { status: 200 })
    }
    if (req.url.endsWith('/async-result/tsk_9')) {
      return new Response(JSON.stringify({
        status: 'completed',
        data: [{ b64_json: 'aW1n' }]
      }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${req.url}`)
  }

  let uploadCounter = 0

  it('uploads references, posts image_urls JSON with numeric n, and polls the task', async () => {
    uploadCounter = 0
    const mock = mockFetchRoutes(routeTaskBasedGateway)
    try {
      const result = await generateImageEditViaUploads(createUploadsInput(new Map()))

      assert.deepEqual(result.images, ['aW1n'])

      // 上传请求形态：/uploads/images、POST、multipart FormData（file 字段）、不沿用 JSON Content-Type
      const uploads = mock.seen.filter((req) => req.url.endsWith('/uploads/images'))
      assert.equal(uploads.length, 2)
      for (const req of uploads) {
        assert.equal(req.url, 'https://gateway.example.com/v1/uploads/images')
        assert.equal(req.method, 'POST')
        assert.ok(req.body instanceof FormData)
        const file = (req.body as FormData).get('file')
        assert.ok(file instanceof Blob)
        assert.equal(req.headers['Content-Type'], undefined)
        assert.equal(req.headers.Authorization, 'Bearer test-key')
      }

      // generations body：image_urls 两张、n 是真 number、size 透传
      const generations = mock.seen.filter((req) => req.url.endsWith('/images/generations') && req.method === 'POST')
      assert.equal(generations.length, 1)
      const body = JSON.parse(String(generations[0].body)) as Record<string, unknown>
      assert.equal(body.model, 'gpt-image-1')
      assert.equal(body.prompt, 'draw a page')
      assert.deepEqual(body.image_urls, [
        'https://cdn.example.com/up-1.png',
        'https://cdn.example.com/up-2.png'
      ])
      assert.equal(typeof body.n, 'number')
      assert.equal(body.n, 1)
      assert.equal(body.size, '2:3')
    } finally {
      mock.restore()
    }
  })

  it('reuses the session upload URL cache instead of re-uploading the same attachment', async () => {
    uploadCounter = 0
    const mock = mockFetchRoutes(routeTaskBasedGateway)
    const cache = new Map<string, string>()
    try {
      await generateImageEditViaUploads(createUploadsInput(cache))
      await generateImageEditViaUploads(createUploadsInput(cache))

      const uploads = mock.seen.filter((req) => req.url.endsWith('/uploads/images'))
      assert.equal(uploads.length, 2, 'second call must not re-upload cached attachments')
      const generations = mock.seen.filter((req) => req.url.endsWith('/images/generations') && req.method === 'POST')
      assert.equal(generations.length, 2)
    } finally {
      mock.restore()
    }
  })

  it('throws instead of silently falling back when the gateway is not upload-compatible', async () => {
    await assert.rejects(
      generateImageEditViaUploads({
        ...createUploadsInput(new Map()),
        providerType: 'gemini'
      }),
      /compatible gateway transport/
    )
  })

  it('posts uploads to the custom imageUploadsURL verbatim when configured', async () => {
    const mock = mockFetchRoutes((req) => {
      if (req.url === 'https://imgbed.example.com/api/upload') {
        return new Response(JSON.stringify({
          success: true,
          data: { url: 'https://imgbed.example.com/f/1.png' }
        }), { status: 200 })
      }
      if (req.url.endsWith('/images/generations')) {
        return new Response(JSON.stringify({ id: 'tsk_c', status: 'pending' }), { status: 200 })
      }
      if (req.url.endsWith('/async-result/tsk_c')) {
        return new Response(JSON.stringify({ status: 'completed', data: [{ b64_json: 'aW1n' }] }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${req.url}`)
    })
    try {
      const result = await generateImageEditViaUploads({
        ...createUploadsInput(new Map()),
        providerConfig: { ...providerConfig, imageUploadsURL: 'https://imgbed.example.com/api/upload' }
      })

      assert.deepEqual(result.images, ['aW1n'])
      // 自定义地址原样命中（不再拼路径），认证仍用供应商凭据
      const uploads = mock.seen.filter((req) => req.url === 'https://imgbed.example.com/api/upload')
      assert.equal(uploads.length, 2)
      assert.equal(uploads[0].headers.Authorization, 'Bearer test-key')
      // 生成调用不受影响，仍走供应商 baseURL
      const generations = mock.seen.filter((req) => req.url.endsWith('/images/generations') && req.method === 'POST')
      assert.equal(generations.length, 1)
      assert.ok(generations[0].url.startsWith('https://gateway.example.com/v1'))
    } finally {
      mock.restore()
    }
  })

  it('treats a blank imageUploadsURL as unset and derives the default endpoint', async () => {
    const mock = mockFetchRoutes(routeTaskBasedGateway)
    try {
      await generateImageEditViaUploads({
        ...createUploadsInput(new Map()),
        providerConfig: { ...providerConfig, imageUploadsURL: '   ' }
      })

      const uploads = mock.seen.filter((req) => req.url.endsWith('/uploads/images'))
      assert.equal(uploads.length, 2)
      assert.equal(uploads[0].url, 'https://gateway.example.com/v1/uploads/images')
    } finally {
      mock.restore()
    }
  })
})

describe('executeEditImageOrchestration transport branch', () => {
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

  function createHarness(seen: {
    fallbackInput?: Record<string, unknown>
    uploadsInput?: Record<string, unknown>
  }) {
    return {
      resolveImageModel: () => ({ model: 'image-model', modelKey: { modelId: 'gpt-image-1' } }),
      readAttachment: async (attachmentId: string) => ({ attachmentId }),
      executeImageWithRetry: async <T>(_stage: string, execute: () => Promise<T>): Promise<T> => await execute(),
      generateImageWithDecodeFallback: async (input: Record<string, unknown>) => {
        seen.fallbackInput = input
        return { images: ['bXVsdGlwYXJ0'] }
      },
      generateImageEditViaUploads: async (input: Record<string, unknown>) => {
        seen.uploadsInput = input
        return { images: ['dXBsb2Fkcw=='] }
      },
      estimateTokens: async () => ({ inputTokens: 0, outputTokens: 0 })
    }
  }

  it('keeps the multipart default path byte-identical when transport is not configured', async () => {
    const seen: { fallbackInput?: Record<string, unknown>; uploadsInput?: Record<string, unknown> } = {}
    const result = await executeEditImageOrchestration({
      model: 'openai:gpt-image-1',
      prompt: 'edit it',
      imageAttachmentId: 'main-att',
      referenceAttachmentIds: ['ref-att'],
      size: '1024x1536',
      aspectRatio: '2:3',
      providerType: 'openai',
      providerConfig: { id: 'openai', enabled: true },
      methodAdapter: fakeAdapter,
      ...createHarness(seen)
    })

    assert.deepEqual(result.images, ['bXVsdGlwYXJ0'])
    assert.equal(seen.uploadsInput, undefined)
    assert.equal(seen.fallbackInput?.size, '1024x1536')
    assert.equal(seen.fallbackInput?.aspectRatio, '2:3')
    const prompt = seen.fallbackInput?.prompt as { images: unknown[]; mask?: unknown }
    assert.deepEqual(prompt.images, [{ attachmentId: 'main-att' }, { attachmentId: 'ref-att' }])
    assert.equal(prompt.mask, undefined)
  })

  it('routes to the uploads link with main + reference attachments when transport is uploads', async () => {
    const seen: { fallbackInput?: Record<string, unknown>; uploadsInput?: Record<string, unknown> } = {}
    const result = await executeEditImageOrchestration({
      model: 'new-api:gpt-image-1',
      prompt: 'edit it',
      imageAttachmentId: 'main-att',
      referenceAttachmentIds: ['ref-att'],
      size: '2:3',
      modelImageEditTransport: 'uploads',
      providerType: 'openai-compatible',
      providerConfig: { id: 'gw', enabled: true },
      methodAdapter: fakeAdapter,
      ...createHarness(seen)
    })

    assert.deepEqual(result.images, ['dXBsb2Fkcw=='])
    assert.equal(seen.fallbackInput, undefined)
    assert.equal(seen.uploadsInput?.size, '2:3')
    assert.deepEqual(seen.uploadsInput?.imageAttachments, [
      { attachmentId: 'main-att', data: { attachmentId: 'main-att' } },
      { attachmentId: 'ref-att', data: { attachmentId: 'ref-att' } }
    ])
  })

  it('falls back to multipart when a mask is present even if uploads is configured', async () => {
    const seen: { fallbackInput?: Record<string, unknown>; uploadsInput?: Record<string, unknown> } = {}
    const result = await executeEditImageOrchestration({
      model: 'new-api:gpt-image-1',
      prompt: 'inpaint',
      imageAttachmentId: 'main-att',
      maskAttachmentId: 'mask-att',
      modelImageEditTransport: 'uploads',
      providerType: 'openai-compatible',
      providerConfig: { id: 'gw', enabled: true, imageEditTransport: 'uploads' },
      methodAdapter: fakeAdapter,
      ...createHarness(seen)
    })

    assert.deepEqual(result.images, ['bXVsdGlwYXJ0'])
    assert.equal(seen.uploadsInput, undefined)
    const prompt = seen.fallbackInput?.prompt as { mask?: unknown }
    assert.deepEqual(prompt.mask, { attachmentId: 'mask-att' })
  })
})
