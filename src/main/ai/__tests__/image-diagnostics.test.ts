import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildImageTaskDiagnostic,
  redactImageDiagnostic
} from '../images/redaction'

describe('image task diagnostics', () => {
  it('keeps profile, adapter, revision, state timing and removes sensitive data', () => {
    const diagnostic = buildImageTaskDiagnostic({
      task: {
        taskId: 'task-1',
        ownerPluginId: 'plugin-a',
        clientTag: 'page-1',
        operation: 'generate',
        model: 'gateway:image-model',
        providerId: 'gateway',
        profileId: 'async-job-images',
        profileVersion: '2',
        adapterId: 'openai-images',
        adapterVersion: '1',
        state: 'running',
        revision: 4,
        pollAttempt: 2,
        billed: 'unknown',
        createdAt: 1000,
        updatedAt: 1750,
        submitStartedAt: 1100
      },
      events: [
        {
          eventId: 'event-1',
          taskId: 'task-1',
          revision: 1,
          type: 'state_changed',
          state: 'submitting',
          timestamp: 1100
        },
        {
          eventId: 'event-2',
          taskId: 'task-1',
          revision: 4,
          type: 'progress',
          state: 'running',
          progress: 0.5,
          timestamp: 1750
        }
      ],
      capabilitySources: {
        operations: 'profile',
        output: 'provider'
      },
      details: {
        prompt: 'private prompt',
        authorization: 'Bearer top-secret',
        cookie: 'session=cookie-secret',
        multipart: 'boundary=multipart-secret',
        resultUrl:
          'https://cdn.example/image.png?token=signed-secret',
        image: 'data:image/png;base64,aW1n'
      }
    })
    const serialized = JSON.stringify(diagnostic)
    assert.match(serialized, /async-job-images/)
    assert.match(serialized, /openai-images/)
    assert.match(serialized, /"revision":4/)
    assert.match(serialized, /"state":"running"/)
    assert.match(serialized, /"elapsedMs":750/)
    assert.doesNotMatch(serialized, /private prompt/)
    assert.doesNotMatch(serialized, /top-secret/)
    assert.doesNotMatch(serialized, /cookie-secret/)
    assert.doesNotMatch(serialized, /multipart-secret/)
    assert.doesNotMatch(serialized, /signed-secret/)
    assert.doesNotMatch(serialized, /aW1n/)
  })

  it('redacts nested signed URLs and encoded image values', () => {
    const output = redactImageDiagnostic({
      nested: {
        previewImage: 'aW1n',
        url: 'https://cdn.example/a.png?X-Amz-Signature=secret'
      }
    })
    const serialized = JSON.stringify(output)
    assert.doesNotMatch(serialized, /aW1n|secret/)
    assert.match(serialized, /https:\/\/cdn\.example\/a\.png/)
  })
})
