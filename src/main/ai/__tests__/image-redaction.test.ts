import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildImageTaskDiagnostic,
  redactImageDiagnostic
} from '../images/redaction'

describe('image diagnostic redaction', () => {
  it('removes signed query values, authorization and base64', () => {
    const output = redactImageDiagnostic({
      url: 'https://cdn.example/image.png?token=secret',
      headers: { Authorization: 'Bearer secret' },
      image: 'data:image/png;base64,aW1n',
      prompt: 'private prompt'
    })
    assert.equal(JSON.stringify(output).includes('secret'), false)
    assert.equal(JSON.stringify(output).includes('aW1n'), false)
    assert.equal(JSON.stringify(output).includes('private prompt'), false)
  })

  it('keeps download attempts while removing encrypted output URLs from diagnostics', () => {
    const diagnostic = buildImageTaskDiagnostic({
      task: {
        taskId: 'task-1',
        providerId: 'provider-a',
        profileId: 'profile-a',
        profileVersion: '1',
        adapterId: 'adapter-a',
        adapterVersion: '1',
        state: 'downloading',
        revision: 2,
        downloadAttempt: 2,
        createdAt: 1,
        updatedAt: 2
      },
      details: {
        resultUrl: 'https://signed.example/image.png?token=secret'
      }
    }) as { downloadAttempt?: number }

    assert.equal(diagnostic.downloadAttempt, 2)
    assert.equal(JSON.stringify(diagnostic).includes('signed.example'), false)
  })
})
