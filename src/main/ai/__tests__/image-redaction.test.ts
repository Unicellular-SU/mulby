import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redactImageDiagnostic } from '../images/redaction'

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
})
