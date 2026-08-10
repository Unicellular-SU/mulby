import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AiImageRequest, AiSettings } from '../../../shared/types/ai'
import { AttachmentStore } from '../attachments'
import { createImagePlatform } from '../images/bootstrap'
import { LegacyImageFacade } from '../images/legacy-facade'
import type {
  AiImageProtocolBinding,
  AiImageProviderProfile
} from '../images/provider-profile'
import {
  getBuiltinImageProfile,
  replaceImageCatalogProfiles,
  replaceImageProtocolCatalog
} from '../images/profile-registry'

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const codec = {
  isAvailable: () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString()
}

const generationRequest = (): AiImageRequest => ({
  operation: 'generate',
  model: 'gateway:nano-banana-2',
  prompt: 'draw a panel',
  output: { exactSize: { width: 1024, height: 1024 }, count: 1 }
})

describe('image platform bootstrap', () => {
  it('disables SDK retries for Gemini image submission', async () => {
    const provider = {
      id: 'gemini',
      type: 'gemini',
      enabled: true,
      apiKey: 'host-secret',
      images: { profileId: 'gemini-images' }
    }
    const settings = {
      providers: [provider],
      models: []
    } as AiSettings
    let providerCalls = 0
    let receivedMaxRetries: number | undefined
    let receivedAbortSignal: AbortSignal | undefined
    const platform = createImagePlatform({
      db: new DatabaseSync(':memory:'),
      attachmentStore: {} as never,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'gemini',
        providerConfig: provider
      }),
      secretCodec: codec,
      artifactRoot: () => '/tmp/mulby-image-sdk-retry-test',
      generateImageImpl: async (input) => {
        providerCalls += 1
        receivedMaxRetries = input.maxRetries
        receivedAbortSignal = (input as { abortSignal?: AbortSignal })
          .abortSignal
        throw new Error('ambiguous upstream timeout')
      }
    })

    const task = await platform.tasks.submit(
      {
        operation: 'generate',
        model: 'gemini:gemini-2.5-flash-image',
        prompt: 'draw',
        output: { aspectRatio: '3:2', count: 1 }
      },
      { ownerPluginId: 'plugin-a' }
    )

    assert.equal(providerCalls, 1)
    assert.equal(receivedMaxRetries, 0)
    assert.ok(receivedAbortSignal)
    assert.equal(task.state, 'unknown')
    assert.equal(task.billed, 'unknown')
  })

  it('aborts a provider HTTP submission when its deadline expires', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-http-timeout-'))
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'timeout-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'openai-compatible-images',
        allowInsecureLocalhost: true
      }
    }
    const settings = { providers: [provider], models: [] } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    let observedSignal: AbortSignal | undefined
    const platform = createImagePlatform({
      db,
      attachmentStore,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'openai-compatible',
        providerConfig: provider
      }),
      secretCodec: codec,
      artifactRoot: () => join(root, 'artifacts'),
      providerRequestTimeoutMs: 5,
      fetchImpl: async (_url: string, init: RequestInit) => {
        observedSignal = init.signal || undefined
        return await new Promise<Response>((resolve, reject) => {
          const fallback = setTimeout(() => {
            resolve(Response.json({
              data: [{ b64_json: ONE_PIXEL_PNG }]
            }))
          }, 50)
          init.signal?.addEventListener('abort', () => {
            clearTimeout(fallback)
            reject(init.signal?.reason)
          }, { once: true })
        })
      }
    } as never)

    const task = await platform.tasks.submit(
      {
        operation: 'generate',
        model: 'timeout-gateway:image-model',
        prompt: 'draw'
      },
      { ownerPluginId: 'plugin-a' }
    )

    assert.equal(observedSignal?.aborted, true)
    assert.equal(task.state, 'unknown')
    assert.equal(task.error?.code, 'submit_ambiguous')
  })

  it('rejects a provider JSON response above the configured byte limit', async () => {
    const provider = {
      id: 'bounded-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'openai-compatible-images',
        allowInsecureLocalhost: true
      }
    }
    const settings = { providers: [provider], models: [] } as AiSettings
    const platform = createImagePlatform({
      db: new DatabaseSync(':memory:'),
      attachmentStore: {} as never,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'openai-compatible',
        providerConfig: provider
      }),
      secretCodec: codec,
      artifactRoot: () => '/tmp/mulby-image-response-limit-test',
      providerMaxResponseBytes: 32,
      fetchImpl: async () => Response.json({
        data: [{ b64_json: ONE_PIXEL_PNG }]
      })
    } as never)

    const task = await platform.tasks.submit(
      {
        operation: 'generate',
        model: 'bounded-gateway:image-model',
        prompt: 'draw'
      },
      { ownerPluginId: 'plugin-a' }
    )

    assert.equal(task.state, 'failed')
    assert.equal(task.error?.code, 'protocol_response_mismatch')
  })

  it('resolves provider and model profiles without probing the provider', async () => {
    const settings = {
      providers: [
        {
          id: 'gateway',
          type: 'openai-compatible',
          enabled: true,
          apiKey: 'secret',
          baseURL: 'https://gateway.example/v1',
          images: { profileId: 'openai-compatible-images' }
        }
      ],
      models: [
        {
          id: 'gateway:image-model',
          label: 'image-model',
          description: '',
          providerRef: 'gateway',
          images: { profileId: 'async-job-images' }
        }
      ]
    } as AiSettings
    let networkCalls = 0
    const platform = createImagePlatform({
      db: new DatabaseSync(':memory:'),
      attachmentStore: {} as never,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'openai-compatible',
        providerConfig: settings.providers[0]
      }),
      secretCodec: codec,
      artifactRoot: () => '/tmp/mulby-image-bootstrap-test',
      fetchImpl: async () => {
        networkCalls += 1
        throw new Error('unexpected network request')
      }
    })

    const description = await platform.describe({
      model: 'gateway:image-model'
    })
    assert.equal(description.providerId, 'gateway')
    assert.equal(description.profile.id, 'async-job-images')
    assert.equal(description.capabilities.lifecycle.mode, 'async')
    assert.equal(networkCalls, 0)
  })

  it('submits one closed HTTP plan with host credentials and persists the result', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-bootstrap-')
    )
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'local-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'openai-compatible-images'
      }
    }
    const settings = {
      providers: [provider],
      models: []
    } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    const calls: Array<{ url: string; init: RequestInit }> = []
    const platform = createImagePlatform({
      db,
      attachmentStore,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'openai-compatible',
        providerConfig: provider
      }),
      secretCodec: codec,
      artifactRoot: () => join(root, 'artifacts'),
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return new Response(
          JSON.stringify({
            data: [
              {
                b64_json: ONE_PIXEL_PNG
              }
            ]
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          }
        )
      }
    })

    const task = await platform.tasks.submit(
      {
        operation: 'generate',
        model: 'local-gateway:image-model',
        prompt: 'draw',
        output: {
          exactSize: { width: 1024, height: 1024 },
          count: 1
        }
      },
      { ownerPluginId: 'plugin-a' }
    )

    assert.equal(calls.length, 1)
    assert.equal(
      calls[0].url,
      'http://127.0.0.1:4567/v1/images/generations'
    )
    assert.equal(
      new Headers(calls[0].init.headers).get('authorization'),
      'Bearer host-secret'
    )
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      model: 'image-model',
      prompt: 'draw',
      n: 1,
      size: '1024x1024'
    })
    assert.equal(task.state, 'completed')
    assert.equal(task.artifacts.length, 1)
    assert.ok(
      attachmentStore.get(task.artifacts[0].attachmentId, {
        ownerPluginId: 'plugin-a'
      })
    )
  })

  it('trusts a declaratively configured private control endpoint', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-private-control-')
    )
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'private-control-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'https://gateway.example/v1',
      images: { profileId: 'private-control-profile' }
    }
    const settings = {
      providers: [provider],
      models: []
    } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    const profile = {
      ...getBuiltinImageProfile('openai-compatible-images'),
      id: 'private-control-profile',
      endpoints: {
        generate:
          'http://192.168.1.20:8080/images/generations',
        edit: '/images/edits'
      }
    }
    const calls: string[] = []
    replaceImageCatalogProfiles([profile])
    try {
      const platform = createImagePlatform({
        db,
        attachmentStore,
        getSettings: () => settings,
        resolveProviderRuntime: () => ({
          providerType: 'openai-compatible',
          providerConfig: provider
        }),
        secretCodec: codec,
        artifactRoot: () => join(root, 'artifacts'),
        fetchImpl: async (url) => {
          calls.push(url)
          return new Response(
            JSON.stringify({
              data: [{ b64_json: ONE_PIXEL_PNG }]
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            }
          )
        }
      })

      const task = await platform.tasks.submit(
        {
          operation: 'generate',
          model: 'private-control-gateway:image-model',
          prompt: 'draw',
          output: {
            exactSize: { width: 1024, height: 1024 },
            count: 1
          }
        },
        { ownerPluginId: 'plugin-a' }
      )

      assert.deepEqual(calls, [
        'http://192.168.1.20:8080/images/generations'
      ])
      assert.equal(task.state, 'completed')
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('routes a legacy generate call through one production task submission', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-legacy-bootstrap-')
    )
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'local-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'openai-compatible-images',
        allowInsecureLocalhost: true
      }
    }
    const settings = {
      providers: [provider],
      models: []
    } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    let networkCalls = 0
    const platform = createImagePlatform({
      db,
      attachmentStore,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'openai-compatible',
        providerConfig: provider
      }),
      secretCodec: codec,
      artifactRoot: () => join(root, 'artifacts'),
      fetchImpl: async () => {
        networkCalls += 1
        return new Response(
          JSON.stringify({
            data: [{ b64_json: ONE_PIXEL_PNG }]
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          }
        )
      }
    })
    const facade = new LegacyImageFacade({
      tasks: platform.tasks,
      attachments: attachmentStore,
      worker: platform.worker
    })

    const result = await facade.generate({
      model: 'local-gateway:image-model',
      prompt: 'draw',
      size: '1024x1024',
      count: 1
    })

    assert.equal(networkCalls, 1)
    assert.deepEqual(result.images, [ONE_PIXEL_PNG])
    assert.deepEqual(result.tokens, {
      inputTokens: 0,
      outputTokens: 0
    })
  })

  it('uses the legacy exact size when an edit also supplies an aspect ratio', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-legacy-edit-size-')
    )
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'local-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'openai-compatible-images'
      }
    }
    const settings = {
      providers: [provider],
      models: []
    } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    const calls: Array<{
      url: string
      body: BodyInit | null | undefined
    }> = []
    const platform = createImagePlatform({
      db,
      attachmentStore,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'openai-compatible',
        providerConfig: provider
      }),
      secretCodec: codec,
      artifactRoot: () => join(root, 'artifacts'),
      fetchImpl: async (url, init) => {
        calls.push({ url, body: init.body })
        return new Response(
          JSON.stringify({
            data: [{ b64_json: ONE_PIXEL_PNG }]
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          }
        )
      }
    })
    const facade = new LegacyImageFacade({
      tasks: platform.tasks,
      attachments: attachmentStore,
      worker: platform.worker
    })
    const source = await attachmentStore.upload(
      {
        buffer: Buffer.from(ONE_PIXEL_PNG, 'base64').buffer,
        mimeType: 'image/png'
      },
      { ownerPluginId: '__app__' }
    )

    const result = await facade.edit({
      model: 'local-gateway:image-model',
      prompt: 'ink the panel',
      imageAttachmentId: source.attachmentId,
      size: '1024x1536',
      aspectRatio: '2:3'
    })

    assert.equal(calls.length, 1)
    assert.equal(
      calls[0].url,
      'http://127.0.0.1:4567/v1/images/edits'
    )
    assert.ok(calls[0].body instanceof FormData)
    assert.equal(calls[0].body.get('model'), 'image-model')
    assert.equal(calls[0].body.get('size'), '1024x1536')
    assert.deepEqual(result.images, [ONE_PIXEL_PNG])
  })

  it('maps legacy manga sizes to Gemini ratios for generate and edit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-image-gemini-legacy-'))
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'gemini',
      type: 'gemini',
      enabled: true,
      apiKey: 'host-secret',
      images: { profileId: 'gemini-images' }
    }
    const settings = { providers: [provider], models: [] } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    const calls: Array<{
      size?: string
      aspectRatio?: string
      prompt: unknown
    }> = []
    const platform = createImagePlatform({
      db,
      attachmentStore,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'gemini',
        providerConfig: provider
      }),
      secretCodec: codec,
      artifactRoot: () => join(root, 'artifacts'),
      generateImageImpl: async (input) => {
        calls.push(input)
        return { images: [ONE_PIXEL_PNG] }
      }
    })
    const facade = new LegacyImageFacade({
      tasks: platform.tasks,
      attachments: attachmentStore,
      worker: platform.worker
    })
    const source = await attachmentStore.upload(
      {
        buffer: Buffer.from(ONE_PIXEL_PNG, 'base64').buffer,
        mimeType: 'image/png'
      },
      { ownerPluginId: '__app__' }
    )

    await facade.generate({
      model: 'gemini:gemini-2.5-flash-image',
      prompt: 'manga panel',
      size: '1536x1024'
    })
    await facade.edit({
      model: 'gemini:gemini-2.5-flash-image',
      prompt: 'ink the panel',
      imageAttachmentId: source.attachmentId,
      size: '1024x1024'
    })

    assert.deepEqual(
      calls.map(({ size, aspectRatio }) => ({ size, aspectRatio })),
      [
        { size: undefined, aspectRatio: '3:2' },
        { size: undefined, aspectRatio: '1:1' }
      ]
    )
    assert.equal(
      typeof (calls[1].prompt as { images?: unknown[] }).images?.[0],
      'object'
    )
  })

  it('restores a task from its pinned profile snapshot after the catalog version changes', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-pinned-profile-')
    )
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'local-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'catalog-async',
        allowInsecureLocalhost: true
      }
    }
    const settings = {
      providers: [provider],
      models: []
    } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    const versionOne = {
      ...getBuiltinImageProfile('async-job-images'),
      id: 'catalog-async',
      version: '1'
    }
    const versionTwo = {
      ...getBuiltinImageProfile('async-job-images'),
      id: 'catalog-async',
      version: '2'
    }
    let submitCalls = 0
    let pollCalls = 0
    replaceImageCatalogProfiles([versionOne])
    try {
      const platform = createImagePlatform({
        db,
        attachmentStore,
        getSettings: () => settings,
        resolveProviderRuntime: () => ({
          providerType: 'openai-compatible',
          providerConfig: provider
        }),
        secretCodec: codec,
        artifactRoot: () => join(root, 'artifacts'),
        fetchImpl: async (_url, init) => {
          if (init.method === 'POST') {
            submitCalls += 1
            return new Response(
              JSON.stringify({
                id: 'provider-task-1',
                status: 'queued',
                status_url:
                  'http://127.0.0.1:4567/v1/tasks/provider-task-1'
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
              }
            )
          }
          pollCalls += 1
          return new Response(
            JSON.stringify({
              id: 'provider-task-1',
              status: 'completed',
              data: [{ b64_json: ONE_PIXEL_PNG }]
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            }
          )
        }
      })
      const task = await platform.tasks.submit(
        {
          operation: 'generate',
          model: 'local-gateway:image-model',
          prompt: 'draw',
          output: {
            exactSize: { width: 1024, height: 1024 },
            count: 1
          }
        },
        { ownerPluginId: 'plugin-a' }
      )
      assert.equal(task.state, 'submitted')

      replaceImageCatalogProfiles([versionTwo])
      await platform.worker.runUntilIdle()

      assert.equal(submitCalls, 1)
      assert.equal(pollCalls, 1)
      assert.equal(
        platform.tasks.get(task.taskId, {
          ownerPluginId: 'plugin-a'
        })?.state,
        'completed'
      )
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('resolves the declarative HTTP adapter and submits through its declared mapping', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-declarative-adapter-')
    )
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'declarative-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'declarative-async-profile',
        allowInsecureLocalhost: true
      }
    }
    const settings = {
      providers: [provider],
      models: []
    } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    // Catalog v2 shape: the declarative request mapping lives in `request`.
    const profile = {
      ...getBuiltinImageProfile('async-job-images'),
      id: 'declarative-async-profile',
      adapter: 'declarative-http-images',
      endpoints: {
        generate: '/images/generations',
        edit: '/images/generations',
        poll: '/images/generations/{providerTaskId}'
      },
      request: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'model', target: 'model', transport: 'json' },
          { source: 'prompt', target: 'prompt', transport: 'json' },
          {
            source: 'output.count',
            target: 'n',
            transport: 'json',
            transform: 'number',
            omitIfEmpty: true
          },
          {
            source: 'task.id',
            target: 'client_business_id',
            transport: 'json'
          }
        ]
      } as unknown as AiImageProviderProfile['request']
    }
    const calls: Array<{ url: string; init: RequestInit }> = []
    replaceImageCatalogProfiles([profile])
    try {
      const platform = createImagePlatform({
        db,
        attachmentStore,
        getSettings: () => settings,
        resolveProviderRuntime: () => ({
          providerType: 'openai-compatible',
          providerConfig: provider
        }),
        secretCodec: codec,
        artifactRoot: () => join(root, 'artifacts'),
        fetchImpl: async (url, init) => {
          calls.push({ url, init })
          if (init.method === 'POST') {
            return new Response(
              JSON.stringify({
                id: 'provider-task-1',
                status: 'queued',
                status_url:
                  'http://127.0.0.1:4567/v1/images/generations/provider-task-1'
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
              }
            )
          }
          return new Response(
            JSON.stringify({
              id: 'provider-task-1',
              status: 'completed',
              data: [{ b64_json: ONE_PIXEL_PNG }]
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            }
          )
        }
      })

      const task = await platform.tasks.submit(
        {
          operation: 'generate',
          model: 'declarative-gateway:image-model',
          prompt: 'draw',
          output: {
            exactSize: { width: 1024, height: 1024 },
            count: 1
          }
        },
        { ownerPluginId: 'plugin-a' }
      )

      assert.equal(task.state, 'submitted')
      assert.equal(calls.length, 1)
      assert.equal(
        calls[0].url,
        'http://127.0.0.1:4567/v1/images/generations'
      )
      assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
        model: 'image-model',
        prompt: 'draw',
        n: 1,
        client_business_id: task.taskId
      })

      await platform.worker.runUntilIdle()

      assert.equal(calls.length, 2)
      assert.equal(
        calls[1].url,
        'http://127.0.0.1:4567/v1/images/generations/provider-task-1'
      )
      assert.equal(calls[1].init.method, 'GET')
      assert.equal(
        platform.tasks.get(task.taskId, {
          ownerPluginId: 'plugin-a'
        })?.state,
        'completed'
      )
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('uploads references for a declarative uploaded-urls edit before submitting', async () => {
    const root = await mkdtemp(
      join(tmpdir(), 'mulby-image-declarative-upload-')
    )
    const db = new DatabaseSync(':memory:')
    const provider = {
      id: 'declarative-upload-gateway',
      type: 'openai-compatible',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'declarative-upload-profile',
        allowInsecureLocalhost: true
      }
    }
    const settings = { providers: [provider], models: [] } as AiSettings
    const attachmentStore = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    const attachment = await attachmentStore.upload(
      {
        buffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/png'
      },
      { ownerPluginId: 'plugin-a' }
    )
    const profile = {
      ...getBuiltinImageProfile('openai-compatible-images'),
      id: 'declarative-upload-profile',
      adapter: 'declarative-http-images',
      endpoints: {
        generate: '/images/generations',
        edit: '/images/generations',
        upload: '/uploads/images'
      },
      request: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'model', target: 'model', transport: 'json' },
          { source: 'prompt', target: 'prompt', transport: 'json' }
        ],
        referenceImages: {
          mode: 'uploaded-urls',
          target: 'image_urls'
        },
        upload: {
          encoding: 'multipart',
          fileField: 'asset',
          response: {
            fileIdPath: 'data.id',
            urlPath: 'data.url'
          }
        }
      } as unknown as AiImageProviderProfile['request']
    }
    const calls: Array<{ url: string; init: RequestInit }> = []
    replaceImageCatalogProfiles([profile])
    try {
      const platform = createImagePlatform({
        db,
        attachmentStore,
        getSettings: () => settings,
        resolveProviderRuntime: () => ({
          providerType: 'openai-compatible',
          providerConfig: provider
        }),
        secretCodec: codec,
        artifactRoot: () => join(root, 'artifacts'),
        fetchImpl: async (url, init) => {
          calls.push({ url, init })
          if (url.endsWith('/uploads/images')) {
            return new Response(
              JSON.stringify({
                data: {
                  id: 'upload-1',
                  url: 'http://127.0.0.1:4567/files/source.png'
                }
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          return new Response(
            JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
      })

      const task = await platform.tasks.submit(
        {
          operation: 'edit',
          model: 'declarative-upload-gateway:image-model',
          prompt: 'keep the character',
          inputs: [{ attachmentId: attachment.attachmentId, role: 'source' }]
        },
        { ownerPluginId: 'plugin-a' }
      )

      assert.equal(task.state, 'completed')
      assert.equal(calls.length, 2)
      assert.equal(calls[0]?.url.endsWith('/uploads/images'), true)
      const uploadForm = calls[0]?.init.body as FormData
      assert.equal(uploadForm.getAll('asset').length, 1)
      assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), {
        model: 'image-model',
        prompt: 'keep the character',
        image_urls: ['http://127.0.0.1:4567/files/source.png']
      })
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('resolves the same binding for describe and submit without a paid probe', async () => {
    // 验签目录快照（原子激活 profiles + bindings）：new-api 网关的异步图片协议。
    const gatewayAsyncImageProfile = {
      ...getBuiltinImageProfile('async-job-images'),
      id: 'gateway-async-image-profile',
      adapter: 'declarative-http-images',
      endpoints: {
        generate: '/images/generations',
        edit: '/images/generations',
        poll: '/tasks/{providerTaskId}'
      },
      request: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'model', target: 'model', transport: 'json' },
          { source: 'prompt', target: 'prompt', transport: 'json' },
          {
            source: 'output.count',
            target: 'n',
            transport: 'json',
            transform: 'number',
            omitIfEmpty: true
          }
        ]
      } as unknown as AiImageProviderProfile['request']
    }
    const gatewayAsyncImageBinding: AiImageProtocolBinding = {
      id: 'gateway-async-image',
      profileId: 'gateway-async-image-profile',
      profileVersion: '1',
      match: {
        origins: ['http://127.0.0.1:4567'],
        providerTypes: ['new-api'],
        providerModelIds: ['nano-banana-2']
      }
    }
    replaceImageProtocolCatalog({
      version: 'test-catalog',
      profiles: [gatewayAsyncImageProfile],
      bindings: [gatewayAsyncImageBinding]
    })
    try {
      const provider = {
        id: 'gateway',
        type: 'new-api',
        enabled: true,
        apiKey: 'host-secret',
        baseURL: 'http://127.0.0.1:4567/v1'
      }
      const settings = {
        providers: [provider],
        models: [
          {
            id: 'gateway:nano-banana-2',
            label: 'nano-banana-2',
            description: '',
            providerRef: 'gateway',
            modalities: {
              input: ['text', 'image'],
              output: ['image']
            }
          }
        ]
      } as AiSettings
      let fetchCalls = 0
      const platform = createImagePlatform({
        db: new DatabaseSync(':memory:'),
        attachmentStore: {} as never,
        getSettings: () => settings,
        resolveProviderRuntime: () => ({
          providerType: 'new-api',
          providerConfig: provider
        }),
        secretCodec: codec,
        artifactRoot: () => '/tmp/mulby-image-binding-test',
        fetchImpl: async (_url, init) => {
          fetchCalls += 1
          assert.equal(init?.method, 'POST')
          return new Response(
            JSON.stringify({
              id: 'provider-task-1',
              status: 'queued'
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' }
            }
          )
        }
      })

      const description = await platform.describe({
        providerId: 'gateway',
        model: 'gateway:nano-banana-2'
      })
      assert.equal(fetchCalls, 0)
      assert.equal(description.resolution?.matchedBindingId, 'gateway-async-image')

      const task = await platform.tasks.submit(generationRequest(), {
        ownerPluginId: 'plugin-a'
      })
      assert.equal(fetchCalls, 1)
      assert.equal(task.state, 'submitted')
      const record = platform.store.get(task.taskId)
      assert.equal(record?.bindingId, 'gateway-async-image')
      assert.equal(record?.correlationId, task.taskId)
      assert.equal(record?.submitAttempt, 0)
      assert.equal(
        JSON.parse(record?.resolutionDiagnosticJson || '{}')
          .matchedBindingId,
        'gateway-async-image'
      )
    } finally {
      replaceImageProtocolCatalog({ version: '', profiles: [], bindings: [] })
    }
  })
})
