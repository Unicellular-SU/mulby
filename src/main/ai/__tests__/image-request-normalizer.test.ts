import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  normalizeImageRequest,
  normalizeLegacyEditInput,
  normalizeLegacyGenerateInput
} from '../images/request-normalizer'

describe('image request normalization', () => {
  it('maps legacy size and count to an exact-size generate request', () => {
    assert.deepEqual(
      normalizeLegacyGenerateInput({
        prompt: 'page',
        model: 'openai:gpt-image-1',
        size: '1024x1536',
        count: 2
      }),
      {
        operation: 'generate',
        model: 'openai:gpt-image-1',
        prompt: 'page',
        output: { exactSize: { width: 1024, height: 1536 }, count: 2 }
      }
    )
  })

  it('maps a masked legacy edit to inpaint with ordered inputs', () => {
    const request = normalizeLegacyEditInput({
      imageAttachmentId: 'main',
      referenceAttachmentIds: ['ref'],
      maskAttachmentId: 'mask',
      prompt: 'replace',
      model: 'openai:gpt-image-1',
      aspectRatio: '2:3'
    })
    assert.equal(request.operation, 'inpaint')
    assert.deepEqual(request.inputs, [
      { attachmentId: 'main', role: 'source' },
      { attachmentId: 'ref', role: 'reference' },
      { attachmentId: 'mask', role: 'mask' }
    ])
  })

  it('rejects conflicting output selectors before provider resolution', () => {
    assert.throws(
      () =>
        normalizeImageRequest({
          operation: 'generate',
          model: 'm',
          prompt: 'p',
          output: {
            exactSize: { width: 1024, height: 1024 },
            aspectRatio: '1:1'
          }
        }),
      /only one of exactSize or aspectRatio/
    )
  })

  it('allows a resolution tier alongside an aspect ratio', () => {
    const request = normalizeImageRequest({
      operation: 'generate',
      model: 'm',
      prompt: 'p',
      output: { aspectRatio: '3:4', resolution: '2K' }
    })
    assert.equal(request.output?.aspectRatio, '3:4')
    assert.equal(request.output?.resolution, '2K')
  })
})
