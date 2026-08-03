import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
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
import { validateImageRequest } from '../images/capability-validator'
import type {
  AiImageProviderProfile,
  AiImageRequestMapping,
  AiImageRequestMappingV2
} from '../images/provider-profile'
import {
  getBuiltinImageProfile,
  replaceImageProtocolCatalog,
  resolveImageProfile
} from '../images/profile-registry'

const codec = {
  isAvailable: () => true,
  encrypt: (value: string) => Buffer.from(value),
  decrypt: (value: Buffer) => value.toString()
}

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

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

function gptImage2Request(
  operation: 'generate' | 'edit' = 'generate'
): AiImageRequest {
  return {
    operation,
    model: 'toapi:gpt-image-2',
    prompt:
      operation === 'generate'
        ? 'draw a character'
        : 'keep the character consistent',
    output: {
      aspectRatio: '3:2',
      resolution: '1K',
      count: 1
    }
  }
}

function isDeclarativeImageRequestMapping(
  request: AiImageRequestMapping | AiImageRequestMappingV2
): request is AiImageRequestMappingV2 {
  return (
    'encoding' in request &&
    (request.encoding === 'json' || request.encoding === 'multipart') &&
    Array.isArray(request.fieldMappings)
  )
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

  it('binds ToAPIs gpt-image-2 to async tasks with top-level resolution', () => {
    const model = {
      id: 'toapi:gpt-image-2',
      label: 'gpt-image-2',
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
      'toapis-gpt-image-2-async-v1'
    )
    assert.equal(resolved.capabilities.input.maxSourceImages, 1)
    assert.equal(resolved.capabilities.input.maxReferenceImages, 5)
    const requestMapping = resolved.profile.request
    assert.ok(isDeclarativeImageRequestMapping(requestMapping))
    assert.equal(
      requestMapping.referenceImages?.maxCount,
      6
    )
    assert.equal(resolved.profile.response.errorCodePath, 'error.code')
    assert.equal(resolved.profile.response.errorMessagePath, 'error.message')

    const adapter = createDeclarativeHttpImagesAdapter()
    const plan = adapter.buildSubmit({
      taskId: 'task-gpt-image-2',
      request: {
        ...gptImage2Request(),
        model: 'gpt-image-2'
      },
      profile: resolved.profile,
      provider,
      inputs: []
    })

    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://toapis.com/v1/images/generations')
    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'gpt-image-2',
      prompt: 'draw a character',
      size: '3:2',
      n: 1,
      resolution: '1K',
      client_business_id: 'task-gpt-image-2'
    })
  })

  it('limits ToAPIs gpt-image-2 to one source plus five references before submission', () => {
    const model = {
      id: 'toapi:gpt-image-2',
      label: 'gpt-image-2',
      description: '',
      providerRef: 'toapi'
    } as AiModel
    const resolved = resolveImageProfile({ provider, model })
    const source = { attachmentId: 'source', role: 'source' as const }
    const references = Array.from({ length: 6 }, (_, index) => ({
      attachmentId: `reference-${index + 1}`,
      role: 'reference' as const
    }))
    const request = {
      ...gptImage2Request('edit'),
      inputs: [source, ...references]
    }

    const invalid = validateImageRequest(request, resolved.capabilities)
    assert.equal(invalid.valid, false)
    assert.equal(invalid.errors[0]?.code, 'unsupported_parameter')
    assert.match(invalid.errors[0]?.message || '', /At most 5 reference images/)

    const valid = validateImageRequest(
      { ...request, inputs: [source, ...references.slice(0, 5)] },
      resolved.capabilities
    )
    assert.equal(valid.valid, true)

    const adapter = createDeclarativeHttpImagesAdapter()
    assert.throws(
      () =>
        adapter.buildSubmit({
          taskId: 'task-gpt-image-2-too-many-inputs',
          request: { ...request, model: 'gpt-image-2' },
          profile: resolved.profile,
          provider,
          inputs: [source, ...references].map((input) => ({
            ...input,
            mimeType: 'image/png',
            providerUrl: `https://cdn.example/${input.attachmentId}.png`
          }))
        }),
      /Declarative reference images exceed maxCount: 6/
    )
  })

  it('maps ToAPIs gpt-image-2 references without changing the async endpoint', () => {
    const model = {
      id: 'toapi:gpt-image-2',
      label: 'gpt-image-2',
      description: '',
      providerRef: 'toapi'
    } as AiModel
    const resolved = resolveImageProfile({ provider, model })
    const adapter = createDeclarativeHttpImagesAdapter()
    const plan = adapter.buildSubmit({
      taskId: 'task-gpt-image-2-edit',
      request: {
        ...gptImage2Request('edit'),
        model: 'gpt-image-2'
      },
      profile: resolved.profile,
      provider,
      inputs: [
        {
          attachmentId: 'reference-1',
          role: 'reference',
          mimeType: 'image/png',
          providerUrl: 'https://cdn.example/reference.png'
        }
      ]
    })

    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://toapis.com/v1/images/generations')
    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'gpt-image-2',
      prompt: 'keep the character consistent',
      size: '3:2',
      n: 1,
      resolution: '1K',
      image_urls: ['https://cdn.example/reference.png'],
      client_business_id: 'task-gpt-image-2-edit'
    })
  })

  it('does not apply the ToAPIs gpt-image-2 binding outside its exact scope', () => {
    const vip = resolveImageProfile({
      provider,
      model: {
        id: 'toapi:gpt-image-2-vip',
        label: 'gpt-image-2-vip',
        description: '',
        providerRef: 'toapi'
      } as AiModel
    })
    const namespaced = resolveImageProfile({
      provider,
      model: {
        id: 'toapi:openai/gpt-image-2',
        label: 'openai/gpt-image-2',
        description: '',
        providerRef: 'toapi'
      } as AiModel
    })
    const dated = resolveImageProfile({
      provider,
      model: {
        id: 'toapi:gpt-image-2-20260803',
        label: 'gpt-image-2-20260803',
        description: '',
        providerRef: 'toapi'
      } as AiModel
    })
    const otherOrigin = resolveImageProfile({
      provider: {
        ...provider,
        id: 'other-gateway',
        baseURL: 'https://images.example/v1'
      },
      model: {
        id: 'other-gateway:gpt-image-2',
        label: 'gpt-image-2',
        description: '',
        providerRef: 'other-gateway'
      } as AiModel
    })

    assert.notEqual(
      vip.diagnostic?.matchedBindingId,
      'toapis-gpt-image-2-async-v1'
    )
    assert.notEqual(
      namespaced.diagnostic?.matchedBindingId,
      'toapis-gpt-image-2-async-v1'
    )
    assert.notEqual(
      dated.diagnostic?.matchedBindingId,
      'toapis-gpt-image-2-async-v1'
    )
    assert.notEqual(
      otherOrigin.diagnostic?.matchedBindingId,
      'toapis-gpt-image-2-async-v1'
    )
  })

  it('completes automatic async generate and edit with one paid submission each', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mulby-async-e2e-contract-'))
    const db = new DatabaseSync(':memory:')
    let uploadCalls = 0
    let paidSubmissions = 0
    const submittedBodies: Array<Record<string, unknown>> = []
    let origin = ''
    const server = createServer(async (request, response) => {
      const url = new URL(request.url || '/', origin)
      const sendJson = (body: unknown) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      if (
        request.method === 'POST' &&
        url.pathname === '/v1/uploads/images'
      ) {
        for await (const chunk of request) {
          // Consume the multipart body before returning the uploaded URL.
          void chunk
        }
        uploadCalls += 1
        sendJson({
          data: {
            id: 'uploaded-source',
            url: `${origin}/v1/files/source.png`
          }
        })
        return
      }
      if (
        request.method === 'POST' &&
        url.pathname === '/v1/images/generations'
      ) {
        const chunks: Buffer[] = []
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk))
        }
        paidSubmissions += 1
        submittedBodies.push(
          JSON.parse(Buffer.concat(chunks).toString()) as Record<
            string,
            unknown
          >
        )
        sendJson({
          id: `remote-${paidSubmissions}`,
          status: 'queued'
        })
        return
      }
      if (
        request.method === 'GET' &&
        url.pathname.startsWith('/v1/images/generations/remote-')
      ) {
        const taskId = url.pathname.endsWith('remote-1')
          ? 'remote-1'
          : 'remote-2'
        sendJson({
          id: taskId,
          status: 'completed',
          result: {
            data: [{ url: `${origin}/v1/files/${taskId}.png` }]
          }
        })
        return
      }
      if (
        request.method === 'GET' &&
        url.pathname.startsWith('/v1/files/remote-')
      ) {
        response.writeHead(200, { 'content-type': 'image/png' })
        response.end(Buffer.from(ONE_PIXEL_PNG, 'base64'))
        return
      }
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Local image contract server did not bind')
    }
    origin = `http://127.0.0.1:${address.port}`
    const localProvider = {
      id: 'local-async-e2e',
      type: 'new-api',
      enabled: true,
      apiKey: 'host-secret',
      baseURL: `${origin}/v1`
    }
    const settings = {
      providers: [localProvider],
      models: [
        {
          id: 'local-async-e2e:nano_banana_2',
          label: 'nano_banana_2',
          description: '',
          providerRef: 'local-async-e2e'
        }
      ]
    } as AiSettings
    replaceImageProtocolCatalog({
      version: 'local-e2e',
      profiles: [],
      bindings: [
        {
          id: 'local-async-e2e-binding',
          profileId: 'async-upload-reference-image-task-v1',
          profileVersion: '1',
          match: {
            origins: [origin],
            basePathPrefixes: ['/v1'],
            providerModelIds: ['nano_banana_2']
          }
        }
      ]
    })
    try {
      const attachments = new AttachmentStore({
        db,
        rootDir: join(root, 'attachments'),
        secretCodec: codec
      })
      const source = await attachments.upload(
        {
          buffer: Uint8Array.from(
            Buffer.from(ONE_PIXEL_PNG, 'base64')
          ).buffer,
          mimeType: 'image/png'
        },
        { ownerPluginId: 'plugin-a' }
      )
      const platform = createImagePlatform({
        db,
        attachmentStore: attachments,
        getSettings: () => settings,
        resolveProviderRuntime: () => ({
          providerType: 'new-api',
          providerConfig: localProvider
        }),
        secretCodec: codec,
        resultFetchImpl: (url, init) => fetch(url, init),
        artifactRoot: () => join(root, 'artifacts')
      })

      const generated = await platform.tasks.submit(
        {
          ...generationRequest(),
          model: 'local-async-e2e:nano_banana_2'
        },
        { ownerPluginId: 'plugin-a' }
      )
      await platform.worker.runUntilIdle()
      const generatedResult = platform.tasks.get(generated.taskId)

      const edited = await platform.tasks.submit(
        {
          operation: 'edit',
          model: 'local-async-e2e:nano_banana_2',
          prompt: 'keep the character consistent',
          inputs: [
            { attachmentId: source.attachmentId, role: 'source' }
          ],
          output: {
            aspectRatio: '3:4',
            resolution: '2K',
            count: 1
          }
        },
        { ownerPluginId: 'plugin-a' }
      )
      await platform.worker.runUntilIdle()
      const editedResult = platform.tasks.get(edited.taskId)

      assert.equal(paidSubmissions, 2)
      assert.equal(uploadCalls, 1)
      assert.equal(
        generatedResult?.state,
        'completed',
        JSON.stringify(generatedResult?.error)
      )
      assert.equal(generatedResult?.artifacts.length, 1)
      assert.equal(
        editedResult?.state,
        'completed',
        JSON.stringify(editedResult?.error)
      )
      assert.equal(editedResult?.artifacts.length, 1)
      assert.equal('image_urls' in submittedBodies[0], false)
      assert.deepEqual(submittedBodies[1].image_urls, [
        `${origin}/v1/files/source.png`
      ])
    } finally {
      replaceImageProtocolCatalog({
        version: 'test-reset',
        profiles: [],
        bindings: []
      })
      await new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error ? reject(error) : resolve()
        )
      })
    }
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
