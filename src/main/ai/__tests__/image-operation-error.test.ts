import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { serializeImageOperationError } from '../images/operation-error'

describe('image operation error serialization', () => {
  it('keeps only the stable structured image operation error fields', () => {
    const error = Object.assign(
      new Error('Generated image download failed'),
      {
        code: 'download_failed',
        phase: 'download',
        taskId: 'task-1',
        retryable: true,
        billed: 'yes',
        recoveryAction: 'resume_download',
        stack: 'secret stack',
        prompt: 'secret prompt',
        signedUrl: 'https://secret.example/image',
        providerPayload: { token: 'secret' }
      }
    )

    assert.deepEqual(serializeImageOperationError(error), {
      message: 'Generated image download failed',
      code: 'download_failed',
      phase: 'download',
      taskId: 'task-1',
      retryable: true,
      billed: 'yes',
      recoveryAction: 'resume_download'
    })
  })

  it('defaults invalid values without copying arbitrary error properties', () => {
    const payload = serializeImageOperationError({
      message: 'not used for non-Error values',
      code: 'not-a-code',
      phase: 'not-a-phase',
      taskId: 1,
      retryable: 'true',
      billed: 'maybe',
      recoveryAction: 'retry_everything',
      secret: 'do not expose'
    })

    assert.deepEqual(payload, {
      message: '[object Object]',
      code: 'internal_error',
      phase: 'submit',
      taskId: '',
      retryable: false,
      billed: 'unknown',
      recoveryAction: 'none'
    })
    assert.equal('secret' in payload, false)
  })
})
