import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createOpenAiImagesAdapter } from '../images/adapters/openai-images'
import { getBuiltinImageProfile } from '../images/profile-registry'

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
      /status URL or poll endpoint template/
    )
  })
})
