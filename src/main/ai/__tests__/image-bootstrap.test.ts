import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { AiSettings } from '../../../shared/types/ai'
import { AttachmentStore } from '../attachments'
import { createImagePlatform } from '../images/bootstrap'
import { LegacyImageFacade } from '../images/legacy-facade'

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const codec = {
  isAvailable: () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString()
}

describe('image platform bootstrap', () => {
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
    assert.equal(task.state, 'completed')
    assert.equal(task.artifacts.length, 1)
    assert.ok(
      attachmentStore.get(task.artifacts[0].attachmentId, {
        ownerPluginId: 'plugin-a'
      })
    )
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
})
