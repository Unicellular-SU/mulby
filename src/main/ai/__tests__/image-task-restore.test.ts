import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createImageTaskHarness } from './helpers/image-task-harness'

describe('image task restart recovery', () => {
  it('restores a submitted task by polling its pinned handle', async () => {
    const harness = createImageTaskHarness({
      asyncSubmit: true,
      autoRun: false
    })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const restarted = harness.restart()
    restarted.pollResults.push({
      state: 'completed',
      outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
    })
    await restarted.service.restore()
    await restarted.worker.runUntilIdle()
    assert.equal(restarted.submitCalls, 0)
    assert.equal(restarted.store.get(task.taskId)?.state, 'completed')
  })

  it('restores a sentinel-without-handle task as unknown', async () => {
    const harness = createImageTaskHarness({ autoRun: false })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    harness.store.transition(task.taskId, ['queued'], {
      state: 'submitting'
    })
    harness.store.markSubmitStarted(task.taskId)
    await harness.service.restore()
    assert.equal(harness.store.get(task.taskId)?.state, 'unknown')
    assert.equal(harness.submitCalls, 0)
  })

  it('safely resumes a pre-sentinel submitting task exactly once', async () => {
    const harness = createImageTaskHarness({ autoRun: false })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    harness.store.transition(task.taskId, ['queued'], {
      state: 'submitting'
    })
    await harness.service.restore()
    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
    assert.equal(harness.submitCalls, 1)
  })

  it('never treats a partial multi-image artifact set as completed', async () => {
    const harness = createImageTaskHarness({ autoRun: false })
    harness.request.output = {
      exactSize: { width: 1024, height: 1024 },
      count: 2
    }
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    harness.store.transition(task.taskId, ['queued'], {
      state: 'downloading',
      billed: 'yes'
    })
    harness.db
      .prepare(
        `INSERT INTO ai_attachments (
          attachment_id, owner_plugin_id, relative_path, mime_type, size,
          sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'partial-attachment',
        'plugin-a',
        'partial-attachment',
        'image/png',
        1,
        'partial-hash',
        Date.now()
      )
    harness.store.addArtifact({
      artifactId: 'partial-artifact',
      taskId: task.taskId,
      attachmentId: 'partial-attachment',
      relativePath: 'partial-attachment',
      mimeType: 'image/png',
      size: 1,
      sha256: 'partial-hash',
      createdAt: new Date().toISOString()
    })
    await harness.worker.runUntilIdle()
    assert.equal(harness.store.get(task.taskId)?.state, 'failed')
  })
})
