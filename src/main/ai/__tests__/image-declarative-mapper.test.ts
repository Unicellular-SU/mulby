import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  AdapterSubmitContext,
  AdapterSubmitPlan
} from '../images/adapter'
import {
  buildDeclarativeSubmit,
  buildDeclarativeUpload,
  type DeclarativeSubmitInput
} from '../images/declarative-mapper'
import { getBuiltinImageProfile } from '../images/profile-registry'
import type {
  AiImageProviderProfile,
  AiImageSubmissionSafety
} from '../images/provider-profile'

function testProfile(
  submissionSafety?: AiImageSubmissionSafety
): AiImageProviderProfile {
  const profile = getBuiltinImageProfile('openai-images')
  return submissionSafety ? { ...profile, submissionSafety } : profile
}

function editContextWithUrls(urls: string[]): AdapterSubmitContext {
  return {
    request: {
      operation: 'edit',
      model: 'nano-banana-2',
      prompt: 'keep the character',
      output: { aspectRatio: '3:4' },
      inputs: urls.map((_, index) => ({
        attachmentId: `att-${index}`,
        role: 'source' as const
      }))
    },
    profile: testProfile(),
    provider: {
      id: 'gateway',
      enabled: true,
      baseURL: 'https://gateway.example/v1'
    },
    inputs: urls.map((url, index) => ({
      attachmentId: `att-${index}`,
      role: 'source' as const,
      providerUrl: url
    }))
  }
}

function generateContext(
  submissionSafety?: AiImageSubmissionSafety
): AdapterSubmitContext {
  return {
    request: {
      operation: 'generate',
      model: 'gpt-image-1',
      prompt: 'a page'
    },
    profile: testProfile(submissionSafety),
    provider: {
      id: 'openai',
      type: 'openai',
      enabled: true,
      baseURL: 'https://api.openai.com/v1'
    },
    inputs: []
  }
}

function multipartInput(): DeclarativeSubmitInput {
  return {
    taskId: 'mulby-task-2',
    endpoint: '/images/edits',
    context: {
      request: {
        operation: 'edit',
        model: 'gpt-image-1',
        prompt: 'remove the background'
      },
      profile: testProfile(),
      provider: {
        id: 'openai',
        type: 'openai',
        enabled: true,
        baseURL: 'https://api.openai.com/v1'
      },
      inputs: [
        {
          attachmentId: 'source-1',
          role: 'source',
          data: new Uint8Array([1, 2, 3]).buffer,
          mimeType: 'image/png',
          filename: 'source.png'
        }
      ]
    },
    mapping: {
      encoding: 'multipart',
      responseMode: 'json',
      fieldMappings: [
        { source: 'model', target: 'model', transport: 'multipart' },
        { source: 'prompt', target: 'prompt', transport: 'multipart' }
      ],
      referenceImages: { mode: 'inline-multipart', target: 'image' }
    }
  }
}

function assertThrowsBeforeDispatch(
  run: () => AdapterSubmitPlan,
  match: RegExp
): void {
  let dispatched: boolean | undefined
  assert.throws(() => {
    const plan = run()
    dispatched = true
    return plan
  }, match)
  assert.notEqual(dispatched, true)
}

describe('declarative image request mapper', () => {
  it('maps a ratio upload-reference edit to nested JSON', () => {
    const plan = buildDeclarativeSubmit({
      taskId: 'mulby-task-1',
      endpoint: '/images/generations',
      context: editContextWithUrls([
        'https://cdn.example/a.png',
        'https://cdn.example/b.png'
      ]),
      mapping: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'model', target: 'model', transport: 'json' },
          { source: 'prompt', target: 'prompt', transport: 'json' },
          {
            source: 'output.aspectRatio',
            target: 'parameters.aspect_ratio',
            transport: 'json',
            transform: 'aspect-ratio',
            omitIfEmpty: true
          },
          {
            source: 'preparedInputs.urls',
            target: 'image_urls',
            transport: 'json',
            transform: 'array'
          },
          {
            source: 'task.id',
            target: 'client_business_id',
            transport: 'json'
          }
        ],
        referenceImages: {
          mode: 'uploaded-urls',
          target: 'image_urls',
          maxCount: 8
        }
      }
    })

    assert.deepEqual(JSON.parse(String(plan.body)), {
      model: 'nano-banana-2',
      prompt: 'keep the character',
      parameters: { aspect_ratio: '3:4' },
      image_urls: [
        'https://cdn.example/a.png',
        'https://cdn.example/b.png'
      ],
      client_business_id: 'mulby-task-1'
    })
  })

  it('creates multipart fields without setting a manual content-type boundary', () => {
    const plan = buildDeclarativeSubmit(multipartInput())
    assert.equal(plan.body instanceof FormData, true)
    assert.equal(plan.headers['Content-Type'], undefined)
    const form = plan.body as FormData
    assert.equal(form.get('model'), 'gpt-image-1')
    assert.equal(form.getAll('image').length, 1)
  })

  it('maps a generic upload without hard-coding supplier field names', () => {
    const plan = buildDeclarativeUpload({
      endpoint: 'https://gateway.example/v1/uploads/images',
      prepared: {
        attachmentId: 'source-1',
        role: 'source',
        data: new Uint8Array([1, 2, 3]).buffer,
        mimeType: 'image/png',
        filename: 'source.png'
      },
      mapping: {
        encoding: 'multipart',
        fileField: 'file',
        fieldMappings: [
          {
            constant: 'generation',
            target: 'purpose',
            transport: 'multipart'
          }
        ],
        response: {
          fileIdPath: 'data.id',
          urlPath: 'data.url'
        }
      }
    })
    assert.equal(plan.body instanceof FormData, true)
    assert.equal((plan.body as FormData).get('purpose'), 'generation')
    assert.equal((plan.body as FormData).getAll('file').length, 1)
  })

  it('resolves a relative endpoint against the provider base URL', () => {
    const plan = buildDeclarativeSubmit({
      taskId: 'mulby-task-3',
      endpoint: '/images/generations',
      context: generateContext(),
      mapping: { encoding: 'json', responseMode: 'json', fieldMappings: [] }
    })
    assert.equal(plan.kind, 'http')
    assert.equal(plan.url, 'https://api.openai.com/v1/images/generations')
    assert.equal(plan.method, 'POST')
    assert.equal(plan.responseMode, 'json')
  })

  it('rejects invalid target paths before dispatch', () => {
    for (const target of [
      'a.__proto__.b',
      'constructor',
      'a.prototype.b',
      '1abc',
      'a..b'
    ]) {
      assertThrowsBeforeDispatch(
        () =>
          buildDeclarativeSubmit({
            taskId: 'mulby-task-4',
            endpoint: '/images/generations',
            context: generateContext(),
            mapping: {
              encoding: 'json',
              responseMode: 'json',
              fieldMappings: [{ constant: 'x', target, transport: 'json' }]
            }
          }),
        /Invalid declarative image target path/
      )
    }
  })

  it('rejects a nested target that collides with a scalar before dispatch', () => {
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeSubmit({
          taskId: 'mulby-task-5',
          endpoint: '/images/generations',
          context: generateContext(),
          mapping: {
            encoding: 'json',
            responseMode: 'json',
            fieldMappings: [
              { constant: 'x', target: 'parameters', transport: 'json' },
              { constant: 'y', target: 'parameters.ratio', transport: 'json' }
            ]
          }
        }),
      /collides with a scalar/
    )
  })

  it('rejects a relative endpoint without a provider base URL before dispatch', () => {
    const context = generateContext()
    const { baseURL, ...providerWithoutBaseURL } = context.provider
    void baseURL
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeSubmit({
          taskId: 'mulby-task-6',
          endpoint: '/images/generations',
          context: { ...context, provider: providerWithoutBaseURL },
          mapping: { encoding: 'json', responseMode: 'json', fieldMappings: [] }
        }),
      /baseURL/
    )
  })

  it('rejects a non-http endpoint scheme before dispatch', () => {
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeSubmit({
          taskId: 'mulby-task-7',
          endpoint: 'file:///etc/passwd',
          context: generateContext(),
          mapping: { encoding: 'json', responseMode: 'json', fieldMappings: [] }
        }),
      /endpoint/i
    )
  })

  it('omits only empty values and keeps false and 0', () => {
    const plan = buildDeclarativeSubmit({
      taskId: 'mulby-task-8',
      endpoint: '/images/generations',
      context: generateContext(),
      mapping: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          {
            constant: false,
            target: 'flag',
            transport: 'json',
            omitIfEmpty: true
          },
          {
            constant: 0,
            target: 'count',
            transport: 'json',
            omitIfEmpty: true
          },
          {
            constant: '',
            target: 'empty_string',
            transport: 'json',
            omitIfEmpty: true
          },
          {
            source: 'output.resolution',
            target: 'resolution',
            transport: 'json',
            omitIfEmpty: true
          },
          {
            source: 'preparedInputs.urls',
            target: 'image_urls',
            transport: 'json',
            transform: 'array',
            omitIfEmpty: true
          }
        ]
      }
    })
    assert.deepEqual(JSON.parse(String(plan.body)), { flag: false, count: 0 })
  })

  it('formats an exact size as widthxheight', () => {
    const context = generateContext()
    context.request.output = { exactSize: { width: 1024, height: 768 } }
    const plan = buildDeclarativeSubmit({
      taskId: 'mulby-task-9',
      endpoint: '/images/generations',
      context,
      mapping: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          {
            source: 'output.exactSize',
            target: 'size',
            transport: 'json',
            transform: 'size-wxh'
          }
        ]
      }
    })
    assert.deepEqual(JSON.parse(String(plan.body)), { size: '1024x768' })
  })

  it('requires prepared provider URLs for upload-reference edits', () => {
    const context = editContextWithUrls(['https://cdn.example/a.png'])
    context.inputs = [{ attachmentId: 'att-0', role: 'source' }]
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeSubmit({
          taskId: 'mulby-task-10',
          endpoint: '/images/generations',
          context,
          mapping: {
            encoding: 'json',
            responseMode: 'json',
            fieldMappings: [],
            referenceImages: { mode: 'uploaded-urls', target: 'image_urls' }
          }
        }),
      /provider URL/
    )
  })

  it('enforces the declared reference image maxCount', () => {
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeSubmit({
          taskId: 'mulby-task-11',
          endpoint: '/images/generations',
          context: editContextWithUrls([
            'https://cdn.example/a.png',
            'https://cdn.example/b.png'
          ]),
          mapping: {
            encoding: 'json',
            responseMode: 'json',
            fieldMappings: [],
            referenceImages: {
              mode: 'uploaded-urls',
              target: 'image_urls',
              maxCount: 1
            }
          }
        }),
      /maxCount/
    )
  })

  it('writes only the declared whitelisted idempotency header', () => {
    const plan = buildDeclarativeSubmit({
      taskId: 'mulby-task-12',
      endpoint: '/images/generations',
      context: generateContext({
        mode: 'idempotency',
        location: 'header',
        target: 'Idempotency-Key'
      }),
      mapping: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'task.id', target: 'client_business_id', transport: 'json' }
        ]
      }
    })
    assert.equal(plan.headers['Idempotency-Key'], 'mulby-task-12')
    assert.equal(
      JSON.parse(String(plan.body)).client_business_id,
      'mulby-task-12'
    )
  })

  it('rejects a non-whitelisted idempotency header before dispatch', () => {
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeSubmit({
          taskId: 'mulby-task-13',
          endpoint: '/images/generations',
          context: generateContext({
            mode: 'idempotency',
            location: 'header',
            target: 'Authorization'
          }),
          mapping: { encoding: 'json', responseMode: 'json', fieldMappings: [] }
        }),
      /idempotency header/
    )
  })

  it('writes the idempotency json target through the safe path writer', () => {
    const plan = buildDeclarativeSubmit({
      taskId: 'mulby-task-14',
      endpoint: '/images/generations',
      context: generateContext({
        mode: 'idempotency',
        location: 'json',
        target: 'metadata.request_id'
      }),
      mapping: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'task.id', target: 'client_business_id', transport: 'json' }
        ]
      }
    })
    assert.deepEqual(JSON.parse(String(plan.body)), {
      client_business_id: 'mulby-task-14',
      metadata: { request_id: 'mulby-task-14' }
    })
  })

  it('rejects an unsafe idempotency json target before dispatch', () => {
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeSubmit({
          taskId: 'mulby-task-15',
          endpoint: '/images/generations',
          context: generateContext({
            mode: 'idempotency',
            location: 'json',
            target: '__proto__.request_id'
          }),
          mapping: { encoding: 'json', responseMode: 'json', fieldMappings: [] }
        }),
      /Invalid declarative image target path/
    )
  })

  it('pins the lookup request target to the stable task id', () => {
    const plan = buildDeclarativeSubmit({
      taskId: 'mulby-task-16',
      endpoint: '/images/generations',
      context: generateContext({
        mode: 'lookup',
        requestTarget: 'client_business_id',
        recoverEndpoint: '/v1/tasks/{recoveryId}',
        recoverIdSource: 'task.id',
        consistencyWindowMs: 60000,
        authoritativeNotFound: false
      }),
      mapping: { encoding: 'json', responseMode: 'json', fieldMappings: [] }
    })
    assert.deepEqual(JSON.parse(String(plan.body)), {
      client_business_id: 'mulby-task-16'
    })
  })

  it('rejects an upload without prepared bytes before dispatch', () => {
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeUpload({
          endpoint: 'https://gateway.example/v1/uploads/images',
          prepared: { attachmentId: 'source-1', role: 'source' },
          mapping: {
            encoding: 'multipart',
            fileField: 'file',
            response: { fileIdPath: 'data.id', urlPath: 'data.url' }
          }
        }),
      /no bytes/
    )
  })

  it('rejects a relative upload endpoint before dispatch', () => {
    assertThrowsBeforeDispatch(
      () =>
        buildDeclarativeUpload({
          endpoint: '/v1/uploads/images',
          prepared: {
            attachmentId: 'source-1',
            role: 'source',
            data: new Uint8Array([1]).buffer,
            mimeType: 'image/png'
          },
          mapping: {
            encoding: 'multipart',
            fileField: 'file',
            response: { fileIdPath: 'data.id', urlPath: 'data.url' }
          }
        }),
      /absolute/
    )
  })
})
