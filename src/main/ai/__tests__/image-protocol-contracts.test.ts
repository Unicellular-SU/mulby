import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type {
  AiImageRequest,
  AiModel,
  AiSettings
} from '../../../shared/types/ai'
import bundledBindings from '../../../shared/ai/data/image-protocol-bindings.json'
import { AttachmentStore } from '../attachments'
import { createDeclarativeHttpImagesAdapter } from '../images/adapters/declarative-http-images'
import { createImagePlatform } from '../images/bootstrap'
import type { AiImageProviderProfile } from '../images/provider-profile'
import {
  getBuiltinImageProfile,
  resolveImageProfile
} from '../images/profile-registry'

const codec = {
  isAvailable: () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString()
}

const provider = {
  id: 'toapi',
  type: 'new-api',
  enabled: true,
  apiKey: 'host-secret',
  baseURL: 'https://toapis.com/v1'
}

function generationRequest(): AiImageRequest {
  return {
    operation: 'generate',
    model: 'toapi:nano_banana_2',
    prompt: 'draw a character',
    output: {
      aspectRatio: '3:4',
      resolution: '2K',
      count: 1
    }
  }
}

describe('generic image protocol contracts', () => {
  it('ships the reusable protocol family profiles', () => {
    for (const profileId of [
      'sync-openai-images-v1',
      'async-json-image-task-v1',
      'async-upload-reference-image-task-v1',
      'multipart-image-edit-v1',
      'gemini-native-images-v1'
    ]) {
      assert.equal(getBuiltinImageProfile(profileId).id, profileId)
    }
  })

  it('runs the ToAPIs-shaped async contract with one paid submission', () => {
    const model = {
      id: 'toapi:nano_banana_2',
      label: 'nano_banana_2',
      description: '',
      providerRef: 'toapi'
    } as AiModel
    const resolved = resolveImageProfile({ provider, model })
    assert.equal(
      resolved.profile.id,
      'async-upload-reference-image-task-v1'
    )
    assert.equal(
      resolved.diagnostic?.matchedBindingId,
      'toapis-gemini-image-async-v1'
    )

    const adapter = createDeclarativeHttpImagesAdapter()
    let paidSubmissions = 0
    const plan = adapter.buildSubmit({
      taskId: 'task-1',
      request: { ...generationRequest(), model: 'nano_banana_2' },
      profile: resolved.profile,
      provider,
      inputs: []
    })
    paidSubmissions += 1
    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://toapis.com/v1/images/generations')
    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'nano_banana_2',
      prompt: 'draw a character',
      size: '3:4',
      n: 1,
      metadata: { resolution: '2K' },
      client_business_id: 'task-1'
    })

    const submitted = adapter.parseSubmit(
      {
        status: 200,
        headers: new Headers(),
        body: { id: 'remote-1', status: 'queued' }
      },
      resolved.profile,
      { provider }
    )
    assert.equal(submitted.kind, 'async')
    assert.equal(
      submitted.kind === 'async' ? submitted.handle.statusUrl : undefined,
      'https://toapis.com/v1/images/generations/remote-1'
    )
    assert.equal(paidSubmissions, 1)

    assert.ok(adapter.parsePoll)
    const polled = adapter.parsePoll(
      {
        status: 200,
        headers: new Headers(),
        body: {
          id: 'remote-1',
          status: 'completed',
          result: {
            data: [{ url: 'https://cdn.example/character.png' }]
          }
        }
      },
      resolved.profile,
      submitted.kind === 'async'
        ? submitted.handle
        : { providerTaskId: '', statusUrl: '' }
    )
    assert.deepEqual(polled, {
      kind: 'completed',
      outputs: [{ url: 'https://cdn.example/character.png' }]
    })
    assert.equal(
      bundledBindings.some(
        (binding) => binding.id === 'toapis-gemini-image-async-v1'
      ),
      true
    )
  })

  it('uploads an edit reference once and reuses the scoped remote cache', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-protocol-contract-'))
    const db = new DatabaseSync(':memory:')
    const localProvider = {
      id: 'local-contract',
      type: 'new-api',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: 'http://127.0.0.1:4567/v1',
      images: {
        profileId: 'async-upload-reference-image-task-v1',
        allowInsecureLocalhost: true
      }
    }
    const settings = {
      providers: [localProvider],
      models: []
    } as AiSettings
    const attachments = new AttachmentStore({
      db,
      rootDir: join(root, 'attachments'),
      secretCodec: codec
    })
    const attachment = await attachments.upload(
      {
        buffer: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/png'
      },
      { ownerPluginId: 'plugin-a' }
    )
    let uploadCalls = 0
    let submitCalls = 0
    const submittedBodies: unknown[] = []
    const platform = createImagePlatform({
      db,
      attachmentStore: attachments,
      getSettings: () => settings,
      resolveProviderRuntime: () => ({
        providerType: 'new-api',
        providerConfig: localProvider
      }),
      secretCodec: codec,
      artifactRoot: () => join(root, 'artifacts'),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/uploads/images')) {
          uploadCalls += 1
          const form = init.body as FormData
          assert.equal(form.getAll('file').length, 1)
          assert.equal(form.get('purpose'), 'generation')
          return new Response(
            JSON.stringify({
              data: {
                id: 'file-1',
                url: 'http://127.0.0.1:4567/files/source.png'
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        submitCalls += 1
        submittedBodies.push(JSON.parse(String(init.body)))
        return new Response(
          JSON.stringify({ id: `remote-${submitCalls}`, status: 'queued' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
    })
    const request: AiImageRequest = {
      operation: 'edit',
      model: 'local-contract:nano_banana_2',
      prompt: 'keep the character',
      inputs: [{ attachmentId: attachment.attachmentId, role: 'source' }],
      output: { aspectRatio: '3:4', resolution: '2K', count: 1 }
    }

    const first = await platform.tasks.submit(request, {
      ownerPluginId: 'plugin-a'
    })
    const second = await platform.tasks.submit(request, {
      ownerPluginId: 'plugin-a'
    })

    assert.equal(first.state, 'submitted')
    assert.equal(second.state, 'submitted')
    assert.equal(uploadCalls, 1)
    assert.equal(submitCalls, 2)
    for (const body of submittedBodies) {
      assert.deepEqual(
        (body as { image_urls: string[] }).image_urls,
        ['http://127.0.0.1:4567/files/source.png']
      )
    }
  })

  it('maps a second async brand shape through the same declarative adapter', () => {
    const adapter = createDeclarativeHttpImagesAdapter()
    const profile = {
      ...getBuiltinImageProfile('async-json-image-task-v1'),
      id: 'pixel-relay-contract-fixture',
      endpoints: {
        generate: '/render',
        poll: '/jobs/{providerTaskId}'
      },
      request: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'model', target: 'model', transport: 'json' },
          { source: 'prompt', target: 'prompt', transport: 'json' },
          {
            source: 'task.id',
            target: 'metadata.request_id',
            transport: 'json'
          }
        ]
      },
      response: {
        lifecycle: 'async',
        taskIdPath: 'task.id',
        statusPath: 'task.phase',
        outputsPaths: ['output.images']
      },
      statusMapping: {
        queued: 'submitted',
        working: 'running',
        done: 'downloading',
        failed: 'failed'
      }
    } as unknown as AiImageProviderProfile
    const otherProvider = {
      id: 'pixel-relay',
      enabled: true,
      baseURL: 'https://relay.example/api'
    }
    const plan = adapter.buildSubmit({
      taskId: 'stable-2',
      request: {
        operation: 'generate',
        model: 'canvas-v2',
        prompt: 'draw a prop'
      },
      profile,
      provider: otherProvider,
      inputs: []
    })
    assert.equal(plan.kind, 'http')
    if (plan.kind !== 'http') throw new Error('Expected an HTTP plan')
    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'canvas-v2',
      prompt: 'draw a prop',
      metadata: { request_id: 'stable-2' }
    })
    const submitted = adapter.parseSubmit(
      {
        status: 202,
        headers: new Headers(),
        body: { task: { id: 'job-2', phase: 'queued' } }
      },
      profile,
      { provider: otherProvider }
    )
    assert.equal(submitted.kind, 'async')
    assert.equal(
      submitted.kind === 'async' ? submitted.handle.statusUrl : undefined,
      'https://relay.example/api/jobs/job-2'
    )
    const result = adapter.parsePoll?.(
      {
        status: 200,
        headers: new Headers(),
        body: {
          task: { id: 'job-2', phase: 'done' },
          output: {
            images: [{ image_url: 'https://cdn.example/prop.png' }]
          }
        }
      },
      profile,
      submitted.kind === 'async'
        ? submitted.handle
        : { providerTaskId: '', statusUrl: '' }
    )
    assert.deepEqual(result, {
      kind: 'completed',
      outputs: [{ url: 'https://cdn.example/prop.png' }]
    })
  })
})
