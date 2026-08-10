import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLegacyImageFacadeHarness } from './helpers/image-legacy-harness'
import {
  LEGACY_IMAGE_BASE64_MAX_BYTES_PER_IMAGE,
  LEGACY_IMAGE_BASE64_MAX_TOTAL_BYTES,
  assertLegacyImageResultFitsBase64Limits
} from '../images/legacy-facade'

describe('legacy image facade', () => {
  it('preserves every structured error field for failed tasks', async () => {
    const harness = createLegacyImageFacadeHarness()
    harness.fail({
      message: 'Generated image download failed',
      code: 'download_failed',
      phase: 'download',
      retryable: true,
      billed: 'yes'
    }, 'resume_download')

    await assert.rejects(
      () => harness.facade.generate({ prompt: 'page', model: 'm', count: 1 }),
      (error: unknown) => {
        const value = error as Error & Record<string, unknown>
        assert.equal(value.message, 'Generated image download failed')
        assert.equal(value.code, 'download_failed')
        assert.equal(value.phase, 'download')
        assert.equal(value.taskId, 'task-1')
        assert.equal(value.retryable, true)
        assert.equal(value.billed, 'yes')
        assert.equal(value.recoveryAction, 'resume_download')
        assert.deepEqual(Object.keys(value).sort(), [
          'billed',
          'code',
          'phase',
          'recoveryAction',
          'retryable',
          'taskId'
        ])
        return true
      }
    )
  })

  it('returns Base64 images and legacy tokens from completed artifacts', async () => {
    const harness = createLegacyImageFacadeHarness()
    harness.completeWith(Buffer.from('img'), 'image/png')
    const result = await harness.facade.generate({
      prompt: 'page',
      model: 'openai:gpt-image-1',
      size: '1024x1536',
      count: 1
    })
    assert.deepEqual(result.images, [
      Buffer.from('img').toString('base64')
    ])
    assert.deepEqual(result.tokens, {
      inputTokens: 0,
      outputTokens: 0
    })
  })

  it('maps native preview events and keeps the legacy request ID', async () => {
    const harness = createLegacyImageFacadeHarness()
    const chunks: unknown[] = []
    const promise = harness.facade.generateStream(
      { prompt: 'page', model: 'm' },
      (chunk) => chunks.push(chunk),
      'request-1'
    )
    harness.preview(
      'request-1',
      'data:image/png;base64,cHJldmlldw=='
    )
    harness.completeWith(
      Buffer.from('final'),
      'image/png',
      'request-1'
    )
    await promise
    assert.deepEqual(chunks[0], { __requestId: 'request-1' })
    assert.equal((chunks[1] as { type: string }).type, 'preview')
  })

  it('maps persistent task state changes to legacy status chunks', async () => {
    const harness = createLegacyImageFacadeHarness()
    const chunks: unknown[] = []
    const promise = harness.facade.generateStream(
      { prompt: 'page', model: 'm' },
      (chunk) => chunks.push(chunk),
      'state-request'
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    harness.state('state-request', 'downloading')
    harness.completeWith(
      Buffer.from('final'),
      'image/png',
      'state-request'
    )
    await promise
    assert.equal(
      chunks.some(
        (chunk) =>
          (chunk as { type?: string; message?: string }).type ===
            'status' &&
          /下载|保存/.test(
            (chunk as { message?: string }).message || ''
          )
      ),
      true
    )
  })

  it('maps edit requestId to task cancellation', async () => {
    const harness = createLegacyImageFacadeHarness()
    const pending = harness.facade.edit({
      imageAttachmentId: 'source',
      prompt: 'edit',
      model: 'm',
      requestId: 'edit-1'
    })
    await harness.facade.abort('edit-1')
    await assert.rejects(pending, /cancel/i)
  })

  it('rejects an oversized legacy result before reading attachment bytes', async () => {
    const harness = createLegacyImageFacadeHarness()
    harness.completeWithDeclaredSize(
      Buffer.from('not-read'),
      'image/png',
      LEGACY_IMAGE_BASE64_MAX_BYTES_PER_IMAGE + 1
    )

    await assert.rejects(
      () =>
        harness.facade.generate({
          prompt: 'page',
          model: 'm'
        }),
      (error: unknown) =>
        (error as { code?: string }).code ===
        'legacy_result_too_large'
    )
    assert.equal(harness.attachmentReads, 0)
  })

  it('preserves recovery details when a legacy result is too large', async () => {
    const harness = createLegacyImageFacadeHarness()
    harness.completeWithDeclaredSize(
      Buffer.from('not-read'),
      'image/png',
      LEGACY_IMAGE_BASE64_MAX_BYTES_PER_IMAGE + 1
    )

    await assert.rejects(
      () => harness.facade.generate({ prompt: 'page', model: 'm' }),
      (error: unknown) => {
        const value = error as Error & Record<string, unknown>
        assert.equal(value.code, 'legacy_result_too_large')
        assert.equal(value.phase, 'download')
        assert.equal(value.recoveryAction, 'none')
        return true
      }
    )
  })

  it('preserves recovery details when completed task has no artifacts', async () => {
    const harness = createLegacyImageFacadeHarness()
    harness.completeWithoutArtifacts()

    await assert.rejects(
      () => harness.facade.generate({ prompt: 'page', model: 'm' }),
      (error: unknown) => {
        const value = error as Error & Record<string, unknown>
        assert.equal(value.code, 'download_failed')
        assert.equal(value.phase, 'download')
        assert.equal(value.recoveryAction, 'none')
        return true
      }
    )
  })

  it('enforces the documented aggregate legacy Base64 limit', () => {
    const now = new Date().toISOString()
    assert.throws(
      () =>
        assertLegacyImageResultFitsBase64Limits({
          taskId: 'large-batch',
          request: {
            operation: 'generate',
            model: 'm',
            inputCount: 0
          },
          state: 'completed',
          revision: 1,
          billed: 'yes',
          downloadAttempt: 0,
          recoveryAction: 'none',
          artifacts: Array.from({ length: 5 }, (_, index) => ({
            artifactId: `artifact-${index}`,
            attachmentId: `attachment-${index}`,
            mimeType: 'image/png',
            size: LEGACY_IMAGE_BASE64_MAX_TOTAL_BYTES / 4,
            sha256: `hash-${index}`,
            createdAt: now
          })),
          createdAt: now,
          updatedAt: now,
          completedAt: now
        }),
      (error: unknown) =>
        (error as { code?: string }).code ===
        'legacy_result_too_large'
    )
  })
})
