import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AiProviderConfig, AiSettings } from '../../../shared/types/ai'
import { AttachmentStore } from '../attachments'
import { createImagePlatform } from '../images/bootstrap'
import { LegacyImageFacade } from '../images/legacy-facade'
import {
  getBuiltinImageProfile,
  replaceImageCatalogProfiles
} from '../images/profile-registry'

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const codec = {
  isAvailable: () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString()
}

async function makePlatform(input: {
  provider: AiProviderConfig
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>
  catalogService?: { load(): Promise<unknown> }
  providerMaxSseFrames?: number
}) {
  const root = await mkdtemp(join(tmpdir(), 'mulby-image-final-review-'))
  const db = new DatabaseSync(':memory:')
  const settings = {
    providers: [input.provider],
    models: []
  } as AiSettings
  const attachments = new AttachmentStore({
    db,
    rootDir: join(root, 'attachments'),
    secretCodec: codec
  })
  const options = {
    db,
    attachmentStore: attachments,
    getSettings: () => settings,
    resolveProviderRuntime: () => ({
      providerType: 'openai-compatible',
      providerConfig: input.provider
    }),
    secretCodec: codec,
    artifactRoot: () => join(root, 'artifacts'),
    fetchImpl: input.fetchImpl,
    catalogService: input.catalogService,
    providerMaxSseFrames: input.providerMaxSseFrames
  }
  return {
    platform: createImagePlatform(options as never),
    attachments,
    db
  }
}

function localProvider(
  id: string,
  profileId: string,
  apiKey = 'host-secret'
): AiProviderConfig {
  return {
    id,
    type: 'openai-compatible',
    enabled: true,
    apiKey,
    baseURL: 'http://127.0.0.1:4567/v1',
    images: {
      profileId,
      allowInsecureLocalhost: true
    }
  }
}

describe('image final-review production regressions', () => {
  it('never sends provider credentials to a response-supplied cross-origin task URL', async () => {
    const calls: Array<{ url: string; authorization: string | null }> = []
    const provider = localProvider('origin-lock-provider', 'async-job-images')
    const { platform } = await makePlatform({
      provider,
      fetchImpl: async (url, init) => {
        calls.push({
          url,
          authorization: new Headers(init.headers).get('authorization')
        })
        if (init.method === 'POST') {
          return Response.json({
            id: 'provider-task-1',
            status_url: 'https://8.8.8.8/private-status',
            cancel_url: 'https://8.8.8.8/private-cancel'
          })
        }
        return Response.json({
          status: 'completed',
          data: [{ b64_json: ONE_PIXEL_PNG }]
        })
      }
    })
    const task = await platform.tasks.submit(
      {
        operation: 'generate',
        model: 'origin-lock-provider:image-model',
        prompt: 'draw'
      },
      { ownerPluginId: 'plugin-a' }
    )
    await platform.worker.runUntilIdle()

    assert.equal(
      calls.some((call) => call.url.startsWith('https://8.8.8.8')),
      false
    )
    assert.equal(
      calls.some(
        (call) =>
          call.url.startsWith('https://8.8.8.8') &&
          call.authorization === 'Bearer host-secret'
      ),
      false
    )
    assert.equal(platform.tasks.get(task.taskId)?.state, 'blocked')
  })

  it('does not let a cross-origin upload endpoint authorize a returned status URL', async () => {
    const profile = {
      ...getBuiltinImageProfile('async-job-images'),
      id: 'split-upload-control-origins',
      endpoints: {
        ...getBuiltinImageProfile('async-job-images').endpoints,
        upload: 'https://8.8.8.8/v1/files'
      }
    }
    replaceImageCatalogProfiles([profile])
    try {
      const calls: Array<{
        url: string
        authorization: string | null
      }> = []
      const provider = localProvider(
        'split-origin-provider',
        'split-upload-control-origins'
      )
      const { platform } = await makePlatform({
        provider,
        fetchImpl: async (url, init) => {
          calls.push({
            url,
            authorization: new Headers(init.headers).get(
              'authorization'
            )
          })
          if (init.method === 'POST') {
            return Response.json({
              id: 'provider-task-1',
              status_url: 'https://8.8.8.8/v1/tasks/provider-task-1'
            })
          }
          return Response.json({ status: 'running' })
        }
      })
      const task = await platform.tasks.submit(
        {
          operation: 'generate',
          model: 'split-origin-provider:image-model',
          prompt: 'draw'
        },
        { ownerPluginId: 'plugin-a' }
      )

      await platform.tasks.processPendingTask(task.taskId)

      assert.equal(
        calls.some((call) => call.url.includes('/v1/tasks/')),
        false
      )
      assert.equal(
        calls.some(
          (call) =>
            call.url.includes('/v1/tasks/') &&
            call.authorization === 'Bearer host-secret'
        ),
        false
      )
      assert.equal(platform.tasks.get(task.taskId)?.state, 'blocked')
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('allows a response control URL only when the activated profile declares its origin', async () => {
    const profile = {
      ...getBuiltinImageProfile('async-job-images'),
      id: 'signed-control-origin-profile',
      allowedControlOrigins: ['http://192.168.1.20:8080']
    }
    replaceImageCatalogProfiles([profile])
    try {
      const calls: string[] = []
      const provider = localProvider(
        'signed-control-origin-provider',
        'signed-control-origin-profile'
      )
      const { platform } = await makePlatform({
        provider,
        fetchImpl: async (url, init) => {
          calls.push(url)
          if (init.method === 'POST') {
            return Response.json({
              id: 'provider-task-allowed',
              status_url:
                'http://192.168.1.20:8080/tasks/provider-task-allowed'
            })
          }
          return Response.json({
            status: 'completed',
            data: [{ b64_json: ONE_PIXEL_PNG }]
          })
        }
      })
      const task = await platform.tasks.submit(
        {
          operation: 'generate',
          model: 'signed-control-origin-provider:image-model',
          prompt: 'draw'
        },
        { ownerPluginId: 'plugin-a' }
      )
      await platform.worker.runUntilIdle()

      assert.equal(platform.tasks.get(task.taskId)?.state, 'completed')
      assert.equal(
        calls.includes(
          'http://192.168.1.20:8080/tasks/provider-task-allowed'
        ),
        true
      )
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('uses the task-pinned credential generation for submit and poll', async () => {
    const authorizations: string[] = []
    const provider = localProvider(
      'credential-pin-provider',
      'async-job-images',
      'key-a,key-b'
    )
    const { platform } = await makePlatform({
      provider,
      fetchImpl: async (_url, init) => {
        authorizations.push(
          new Headers(init.headers).get('authorization') || ''
        )
        if (init.method === 'POST') {
          return Response.json({
            id: 'provider-task-1',
            status_url:
              'http://127.0.0.1:4567/v1/tasks/provider-task-1'
          })
        }
        return Response.json({
          status: 'completed',
          data: [{ b64_json: ONE_PIXEL_PNG }]
        })
      }
    })
    await platform.tasks.submit(
      {
        operation: 'generate',
        model: 'credential-pin-provider:image-model',
        prompt: 'draw'
      },
      { ownerPluginId: 'plugin-a' }
    )
    await platform.worker.runUntilIdle()
    assert.deepEqual(authorizations, ['Bearer key-a', 'Bearer key-a'])
  })

  it('blocks recovery when the task-pinned credential generation was removed', async () => {
    let pollCalls = 0
    const provider = localProvider(
      'credential-missing-provider',
      'async-job-images',
      'old-key,new-key'
    )
    const { platform } = await makePlatform({
      provider,
      fetchImpl: async (_url, init) => {
        if (init.method === 'POST') {
          return Response.json({
            id: 'provider-task-1',
            status_url:
              'http://127.0.0.1:4567/v1/tasks/provider-task-1'
          })
        }
        pollCalls += 1
        return Response.json({ status: 'running' })
      }
    })
    const task = await platform.tasks.submit(
      {
        operation: 'generate',
        model: 'credential-missing-provider:image-model',
        prompt: 'draw'
      },
      { ownerPluginId: 'plugin-a' }
    )
    provider.apiKey = 'new-key'
    await platform.worker.runUntilIdle()
    assert.equal(pollCalls, 0)
    assert.equal(platform.tasks.get(task.taskId)?.state, 'blocked')
  })

  it('does not guess a rotated single key for a legacy unpinned task', async () => {
    let providerCalls = 0
    const provider = localProvider(
      'legacy-credential-provider',
      'openai-compatible-images',
      'rotated-key'
    )
    const { platform, db } = await makePlatform({
      provider,
      fetchImpl: async () => {
        providerCalls += 1
        return Response.json({
          data: [{ b64_json: ONE_PIXEL_PNG }]
        })
      }
    })
    const task = await platform.tasks.create(
      {
        operation: 'generate',
        model: 'legacy-credential-provider:image-model',
        prompt: 'draw'
      },
      { ownerPluginId: 'plugin-a' }
    )
    db.prepare(
      `UPDATE ai_image_tasks
       SET credential_generation = 'legacy-unpinned'
       WHERE task_id = ?`
    ).run(task.taskId)

    await platform.tasks.restore()

    assert.equal(providerCalls, 0)
    assert.equal(platform.tasks.get(task.taskId)?.state, 'blocked')
  })

  it('preserves adapter HTTP status and applies a declarative safe provider error rule', async () => {
    const profile = {
      ...getBuiltinImageProfile('openai-compatible-images'),
      id: 'error-rule-profile',
      errorRules: [
        {
          status: 400,
          providerCode: 'content_policy_violation',
          code: 'content_policy' as const,
          retryable: false
        }
      ]
    }
    replaceImageCatalogProfiles([profile])
    try {
      const provider = localProvider(
        'adapter-error-provider',
        'error-rule-profile'
      )
      const { platform } = await makePlatform({
        provider,
        fetchImpl: async () =>
          Response.json(
            {
              error: {
                code: 'content_policy_violation',
                message: 'unsafe prompt details'
              }
            },
            { status: 400 }
          )
      })
      const task = await platform.tasks.submit(
        {
          operation: 'generate',
          model: 'adapter-error-provider:image-model',
          prompt: 'draw'
        },
        { ownerPluginId: 'plugin-a' }
      )
      assert.equal(task.state, 'failed')
      assert.equal(task.error?.code, 'content_policy')
      assert.equal(task.error?.httpStatus, 400)
      assert.equal(
        task.error?.providerCode,
        'content_policy_violation'
      )
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('emits SSE preview chunks before the provider closes the stream', async () => {
    const profile = {
      ...getBuiltinImageProfile('openai-compatible-images'),
      id: 'incremental-sse-profile',
      capabilities: {
        ...getBuiltinImageProfile('openai-compatible-images').capabilities,
        lifecycle: {
          mode: 'stream' as const,
          nativePreview: true,
          cancellable: false
        }
      },
      request: {
        ...getBuiltinImageProfile('openai-compatible-images').request,
        responseMode: 'sse' as const
      }
    }
    replaceImageCatalogProfiles([profile])
    try {
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined
      const provider = localProvider(
        'incremental-sse-provider',
        'incremental-sse-profile'
      )
      const { platform, attachments } = await makePlatform({
        provider,
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(value) {
                controller = value
              }
            }),
            {
              headers: { 'content-type': 'text/event-stream' }
            }
          )
      })
      const facade = new LegacyImageFacade({
        tasks: platform.tasks,
        attachments,
        worker: platform.worker
      })
      const chunks: unknown[] = []
      const pending = facade.generateStream(
        {
          prompt: 'draw',
          model: 'incremental-sse-provider:image-model'
        },
        (chunk) => chunks.push(chunk),
        'stream-request'
      )
      while (!controller) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      controller.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({
            type: 'preview',
            data: [{ b64_json: ONE_PIXEL_PNG }]
          })}\n\n`
        )
      )
      await new Promise<void>((resolve) => setImmediate(resolve))
      const emittedBeforeClose = chunks.some(
        (chunk) => (chunk as { type?: string }).type === 'preview'
      )
      controller.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({
            type: 'completed',
            data: [{ b64_json: ONE_PIXEL_PNG }]
          })}\n\ndata: [DONE]\n\n`
        )
      )
      controller.close()
      await pending
      assert.equal(emittedBeforeClose, true)
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('rejects an SSE response above the configured frame limit', async () => {
    const profile = {
      ...getBuiltinImageProfile('openai-compatible-images'),
      id: 'bounded-sse-profile',
      capabilities: {
        ...getBuiltinImageProfile('openai-compatible-images').capabilities,
        lifecycle: {
          mode: 'stream' as const,
          nativePreview: true,
          cancellable: false
        }
      },
      request: {
        ...getBuiltinImageProfile('openai-compatible-images').request,
        responseMode: 'sse' as const
      }
    }
    replaceImageCatalogProfiles([profile])
    try {
      const frames = [
        { type: 'progress', progress: 0.1 },
        { type: 'progress', progress: 0.2 },
        {
          type: 'completed',
          data: [{ b64_json: ONE_PIXEL_PNG }]
        }
      ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
      const provider = localProvider(
        'bounded-sse-provider',
        'bounded-sse-profile'
      )
      const { platform } = await makePlatform({
        provider,
        providerMaxSseFrames: 2,
        fetchImpl: async () => new Response(frames, {
          headers: { 'content-type': 'text/event-stream' }
        })
      })

      const task = await platform.tasks.submit(
        {
          operation: 'generate',
          model: 'bounded-sse-provider:image-model',
          prompt: 'draw'
        },
        { ownerPluginId: 'plugin-a' }
      )

      assert.equal(task.state, 'failed')
      assert.equal(task.error?.code, 'protocol_response_mismatch')
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('loads an injected signed catalog cache before task recovery starts', async () => {
    const order: string[] = []
    const provider = localProvider(
      'catalog-start-provider',
      'openai-compatible-images'
    )
    const { platform } = await makePlatform({
      provider,
      fetchImpl: async () => {
        throw new Error('unexpected request')
      },
      catalogService: {
        async load() {
          order.push('catalog')
        }
      }
    })
    const start = (platform as unknown as { start?: () => Promise<void> }).start
    assert.equal(typeof start, 'function')
    const restore = platform.tasks.restore.bind(platform.tasks)
    platform.tasks.restore = async () => {
      order.push('restore')
      await restore()
    }
    await start?.call(platform)
    assert.deepEqual(order, ['catalog', 'restore'])
    platform.worker.stop()
  })
})
