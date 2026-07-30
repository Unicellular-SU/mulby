import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { classifyAiImageError } from '../../../shared/ai/imageDiagnostics'
import {
  extractDeclarativePoll,
  extractDeclarativeSubmit,
  extractDeclarativeUpload
} from '../images/declarative-response'
import { classifyImageError } from '../images/errors'
import type {
  AiImageProviderProfile,
  AiImageResponseExtraction
} from '../images/provider-profile'

function asyncProfile(
  response: Partial<AiImageResponseExtraction>
): AiImageProviderProfile {
  return {
    id: 'declarative-async-test',
    version: '1',
    adapter: 'declarative-http-images',
    capabilities: {
      operations: ['generate'],
      input: {
        maxSourceImages: 1,
        maxReferenceImages: 4,
        supportsMask: false,
        acceptedMimeTypes: ['image/png']
      },
      output: { sizeMode: 'exact', maxCount: 4 },
      lifecycle: { mode: 'async', nativePreview: false, cancellable: true }
    },
    endpoints: {
      generate: 'images/generations',
      poll: 'images/generations/{providerTaskId}'
    },
    request: {
      sizeMode: 'exact',
      editTransport: 'uploads',
      responseMode: 'json'
    },
    response: { lifecycle: 'async', ...response },
    statusMapping: {
      queued: 'submitted',
      running: 'running',
      completed: 'downloading',
      failed: 'failed',
      cancelled: 'cancelled'
    }
  }
}

describe('declarative image response extraction', () => {
  it('extracts an async handle and nested completed outputs', () => {
    const submitted = extractDeclarativeSubmit({
      status: 200,
      body: { id: 'provider-task-1', status: 'queued' },
      profile: asyncProfile({
        taskIdPath: 'id',
        statusPath: 'status',
        outputsPaths: ['result.data']
      }),
      providerBaseURL: 'https://toapis.example/v1'
    })
    assert.equal(submitted.kind, 'async')
    if (submitted.kind !== 'async') assert.fail('expected an async handle')
    assert.equal(
      submitted.handle.statusUrl,
      'https://toapis.example/v1/images/generations/provider-task-1'
    )

    const completed = extractDeclarativePoll({
      status: 200,
      body: {
        status: 'completed',
        result: { data: [{ url: 'https://cdn.example/final.png' }] }
      },
      profile: asyncProfile({
        statusPath: 'status',
        outputsPaths: ['result.data']
      }),
      handle: submitted.handle
    })
    assert.deepEqual(completed, {
      kind: 'completed',
      outputs: [{ url: 'https://cdn.example/final.png' }]
    })
  })

  it('classifies a 2xx shape mismatch without exposing values', () => {
    assert.throws(
      () =>
        extractDeclarativeSubmit({
          status: 200,
          body: {
            secret: 'sk-never-log',
            prompt: 'private prompt',
            unexpected: { nested: true }
          },
          profile: asyncProfile({
            taskIdPath: 'id',
            outputsPaths: ['result.data']
          }),
          providerBaseURL: 'https://gateway.example/v1'
        }),
      (error: unknown) => {
        const value = error as {
          imageErrorCode?: string
          details?: Record<string, unknown>
        }
        assert.equal(value.imageErrorCode, 'protocol_response_mismatch')
        assert.deepEqual(value.details?.topLevelKeys, [
          'prompt',
          'secret',
          'unexpected'
        ])
        assert.equal(JSON.stringify(value.details).includes('sk-never-log'), false)
        return true
      }
    )
  })

  it('extracts upload id and URL from declared paths', () => {
    assert.deepEqual(
      extractDeclarativeUpload({
        status: 200,
        body: {
          success: true,
          data: {
            id: 'upload-1',
            url: 'https://files.example/source.png'
          }
        },
        mapping: {
          fileIdPath: 'data.id',
          urlPath: 'data.url'
        },
        now: 1_000
      }),
      {
        fileId: 'upload-1',
        uri: 'https://files.example/source.png',
        expiresAt: 3_601_000
      }
    )
  })

  it('keeps protocol_response_mismatch stable and redacted at submit phase', () => {
    let mismatch: unknown
    try {
      extractDeclarativeSubmit({
        status: 200,
        body: {
          secret: 'sk-never-log',
          prompt: 'private prompt',
          unexpected: { nested: true }
        },
        profile: asyncProfile({
          taskIdPath: 'id',
          outputsPaths: ['result.data']
        }),
        providerBaseURL: 'https://gateway.example/v1'
      })
    } catch (error) {
      mismatch = error
    }
    const classified = classifyImageError(mismatch, { phase: 'submit' })
    assert.equal(classified.code, 'protocol_response_mismatch')
    assert.equal(classified.retryable, false)
    assert.deepEqual(classified.details?.topLevelKeys, [
      'prompt',
      'secret',
      'unexpected'
    ])
    assert.equal(
      JSON.stringify(classified.details).includes('sk-never-log'),
      false
    )
    assert.equal(
      JSON.stringify(classified.details).includes('private prompt'),
      false
    )
    const diagnostic = classifyAiImageError(mismatch)
    assert.notEqual(diagnostic.code, 'AI_IMAGE_NETWORK')
    assert.equal(diagnostic.retryable, false)
    const wrapped = classifyAiImageError({
      message: 'terminated',
      statusCode: 200,
      imageErrorCode: 'protocol_response_mismatch'
    })
    assert.notEqual(wrapped.code, 'AI_IMAGE_NETWORK')
    assert.equal(wrapped.retryable, false)
  })
})
