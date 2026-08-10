import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  AiImageRequest,
  AiProviderConfig
} from '../../../shared/types/ai'
import type { PreparedImageInput } from '../images/adapter'
import { createDeclarativeHttpImagesAdapter } from '../images/adapters/declarative-http-images'
import { createOpenAiImagesAdapter } from '../images/adapters/openai-images'
import { getBuiltinImageProfile } from '../images/profile-registry'
import type { AiImageProviderProfile } from '../images/provider-profile'
import { extractDeclarativeRecover } from '../images/declarative-response'

describe('OpenAI images adapter', () => {
  it('builds one JSON generation plan with no transport fallback', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = getBuiltinImageProfile('openai-images')
    const plan = adapter.buildSubmit({
      request: {
        operation: 'generate',
        model: 'gpt-image-1',
        prompt: 'page',
        output: {
          exactSize: { width: 1024, height: 1536 },
          count: 1
        }
      },
      profile,
      provider: {
        id: 'openai',
        type: 'openai',
        enabled: true,
        baseURL: 'https://api.openai.com/v1'
      },
      inputs: []
    })
    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://api.openai.com/v1/images/generations')
    assert.equal(plan.method, 'POST')
    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'gpt-image-1',
      prompt: 'page',
      n: 1,
      size: '1024x1536'
    })
  })

  it('uses only an explicitly returned status URL for async submission', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = getBuiltinImageProfile('async-job-images')
    const parsed = adapter.parseSubmit(
      {
        status: 200,
        headers: new Headers(),
        body: {
          id: 'task-1',
          status: 'queued',
          status_url: 'https://gateway.example/tasks/task-1'
        }
      },
      profile
    )
    assert.equal(parsed.kind, 'async')
    assert.equal(
      parsed.handle?.statusUrl,
      'https://gateway.example/tasks/task-1'
    )
  })

  it('passes through poll progress for the builtin async profile', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = getBuiltinImageProfile('async-job-images')
    assert.ok(adapter.parsePoll)
    const parsed = adapter.parsePoll(
      {
        status: 200,
        headers: new Headers(),
        body: { id: 'task-1', status: 'running', progress: 0.4 }
      },
      profile,
      {
        providerTaskId: 'task-1',
        statusUrl: 'https://gateway.example/tasks/task-1'
      }
    )
    assert.equal(parsed.kind, 'pending')
    assert.equal(parsed.kind === 'pending' ? parsed.state : undefined, 'running')
    assert.equal(parsed.kind === 'pending' ? parsed.progress : undefined, 0.4)
  })

  it('routes explicit upload-reference edits to the configured generation endpoint', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = getBuiltinImageProfile('legacy-openai-compatible')
    profile.request.editTransport = 'uploads'
    const plan = adapter.buildSubmit({
      request: {
        operation: 'edit',
        model: 'image-model',
        prompt: 'keep the character',
        inputs: [{ attachmentId: 'source', role: 'source' }]
      },
      profile,
      provider: {
        id: 'gateway',
        enabled: true,
        baseURL: 'https://gateway.example/v1'
      },
      inputs: [
        {
          attachmentId: 'source',
          role: 'source',
          providerUrl: 'https://cdn.example/source.png'
        }
      ]
    })
    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://gateway.example/v1/images/generations')
    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'image-model',
      prompt: 'keep the character',
      n: 1,
      image_urls: ['https://cdn.example/source.png']
    })
  })

  it('uses the explicit variation endpoint for variation requests', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = getBuiltinImageProfile('openai-images')
    const plan = adapter.buildSubmit({
      request: {
        operation: 'variation',
        model: 'image-model',
        prompt: 'another composition',
        inputs: [{ attachmentId: 'source', role: 'source' }]
      },
      profile,
      provider: {
        id: 'openai',
        enabled: true,
        baseURL: 'https://api.openai.com/v1'
      },
      inputs: [
        {
          attachmentId: 'source',
          role: 'source',
          data: new Uint8Array([1]).buffer,
          mimeType: 'image/png'
        }
      ]
    })
    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://api.openai.com/v1/images/variations')
  })

  it('does not invent an async poll URL when profile and response omit one', () => {
    const adapter = createOpenAiImagesAdapter()
    const profile = {
      ...getBuiltinImageProfile('async-job-images'),
      endpoints: {},
      response: {
        lifecycle: 'async' as const,
        taskIdPath: 'id',
        statusPath: 'status'
      }
    }
    assert.throws(
      () =>
        adapter.parseSubmit(
          {
            status: 200,
            headers: new Headers(),
            body: { id: 'task-1', status: 'queued' }
          },
          profile
        ),
      (error: unknown) => {
        const value = error as { imageErrorCode?: unknown }
        assert.equal(value.imageErrorCode, 'protocol_response_mismatch')
        return true
      }
    )
  })
})

function gatewayProvider(): AiProviderConfig {
  return {
    id: 'gateway',
    enabled: true,
    baseURL: 'https://gateway.example/v1'
  }
}

function generationRequest(): AiImageRequest {
  return {
    operation: 'generate',
    model: 'nano-banana-2',
    prompt: 'a page',
    output: { aspectRatio: '3:4', count: 1 }
  }
}

function editRequest(): AiImageRequest {
  return {
    operation: 'edit',
    model: 'nano-banana-2',
    prompt: 'keep the character',
    output: { aspectRatio: '3:4', count: 1 },
    inputs: [{ attachmentId: 'reference-1', role: 'reference' }]
  }
}

function preparedUrl(url: string): PreparedImageInput {
  return { attachmentId: 'reference-1', role: 'reference', providerUrl: url }
}

// Catalog v2 profiles carry the declarative mapping in `request`; the type
// still declares the v1 shape until the registry wiring lands (Tasks 9/10).
function asyncUploadReferenceProfile(): AiImageProviderProfile {
  return {
    ...getBuiltinImageProfile('async-job-images'),
    id: 'async-upload-reference-image-task-v1',
    adapter: 'declarative-http-images',
    endpoints: {
      generate: '/images/generations',
      edit: '/images/generations',
      upload: '/uploads/images',
      poll: '/images/generations/{providerTaskId}'
    },
    request: {
      encoding: 'json',
      responseMode: 'json',
      fieldMappings: [
        { source: 'model', target: 'model', transport: 'json' },
        { source: 'prompt', target: 'prompt', transport: 'json' },
        {
          source: 'output.aspectRatio',
          target: 'size',
          transport: 'json',
          transform: 'aspect-ratio',
          omitIfEmpty: true
        },
        {
          source: 'output.count',
          target: 'n',
          transport: 'json',
          transform: 'number',
          omitIfEmpty: true
        }
      ],
      referenceImages: {
        mode: 'uploaded-urls',
        target: 'image_urls'
      },
      upload: {
        encoding: 'multipart',
        fileField: 'file',
        response: {
          fileIdPath: 'data.id',
          urlPath: 'data.url'
        }
      }
    } as unknown as AiImageProviderProfile['request']
  }
}

function lookupProfile(
  overrides: Partial<{
    consistencyWindowMs: number
    authoritativeNotFound: boolean
  }> = {}
): AiImageProviderProfile {
  const profile = asyncUploadReferenceProfile()
  return {
    ...profile,
    submissionSafety: {
      mode: 'lookup',
      requestTarget: 'business_id',
      recoverEndpoint:
        '/images/generations/by-business-id/{recoveryId}',
      recoverIdSource: 'task.id',
      consistencyWindowMs: overrides.consistencyWindowMs ?? 30_000,
      authoritativeNotFound:
        overrides.authoritativeNotFound ?? false
    }
  }
}

describe('declarative HTTP images adapter', () => {
  it('builds recovery from the same stable correlation id', () => {
    const adapter = createDeclarativeHttpImagesAdapter()
    const plan = adapter.buildRecover?.({
      taskId: 'task-1',
      correlationId: 'task-1',
      profile: lookupProfile(),
      provider: gatewayProvider()
    })
    assert.equal(
      plan?.url,
      'https://gateway.example/v1/images/generations/by-business-id/task-1'
    )
    assert.equal(plan?.method, 'GET')
  })

  it('does not treat an early recovery 404 as safe to retry', () => {
    const profile = lookupProfile({ consistencyWindowMs: 30_000 })
    const result = extractDeclarativeRecover({
      status: 404,
      body: { error: { code: 'not_found' } },
      profile,
      elapsedMs: 5_000,
      context: {
        taskId: 'task-1',
        correlationId: 'task-1',
        profile,
        provider: gatewayProvider()
      }
    })
    assert.deepEqual(result, {
      kind: 'pending',
      retryAfterMs: 1_000
    })
  })

  it('returns authoritative absence only after the consistency window', () => {
    const profile = lookupProfile({
      consistencyWindowMs: 30_000,
      authoritativeNotFound: true
    })
    const result = extractDeclarativeRecover({
      status: 404,
      body: { error: { code: 'not_found' } },
      profile,
      elapsedMs: 30_001,
      context: {
        taskId: 'task-1',
        correlationId: 'task-1',
        profile,
        provider: gatewayProvider()
      }
    })
    assert.deepEqual(result, { kind: 'not_found_authoritative' })
  })

  it('uses one declarative adapter for async generation and upload-reference edit', () => {
    const adapter = createDeclarativeHttpImagesAdapter()
    const generated = adapter.buildSubmit({
      taskId: 'task-1',
      request: generationRequest(),
      profile: asyncUploadReferenceProfile(),
      provider: gatewayProvider(),
      inputs: []
    })
    const edited = adapter.buildSubmit({
      taskId: 'task-2',
      request: editRequest(),
      profile: asyncUploadReferenceProfile(),
      provider: gatewayProvider(),
      inputs: [
        preparedUrl('https://cdn.example/reference.png')
      ]
    })
    assert.equal(generated.kind, 'http')
    assert.equal(edited.kind, 'http')
    assert.equal(generated.url, edited.url)
    assert.equal(
      JSON.parse(String(edited.body)).image_urls[0],
      'https://cdn.example/reference.png'
    )
  })

  it('resolves a relative poll endpoint against the provider base URL', () => {
    const adapter = createDeclarativeHttpImagesAdapter()
    const parsed = adapter.parseSubmit(
      {
        status: 200,
        headers: new Headers(),
        body: { id: 'task-1', status: 'queued' }
      },
      asyncUploadReferenceProfile(),
      { provider: gatewayProvider() }
    )
    assert.equal(parsed.kind, 'async')
    assert.equal(
      parsed.kind === 'async' ? parsed.handle.statusUrl : undefined,
      'https://gateway.example/v1/images/generations/task-1'
    )
  })
})
