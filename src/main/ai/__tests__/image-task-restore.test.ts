import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createImageTaskHarness } from './helpers/image-task-harness'

describe('image task restart recovery', () => {
  it('restores a lookup-protected sentinel by reconciling without resubmission', async () => {
    const harness = createImageTaskHarness({
      autoRun: false,
      submissionSafety: 'lookup'
    })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    harness.store.transition(task.taskId, ['queued'], {
      state: 'submitting'
    })
    harness.store.markSubmitStarted(task.taskId)

    await harness.service.restore()

    assert.equal(harness.store.get(task.taskId)?.state, 'reconciling')
    assert.equal(harness.submitCalls, 0)
  })

  it('restores a strong-idempotency sentinel as unknown without resubmission', async () => {
    const harness = createImageTaskHarness({
      autoRun: false,
      submissionSafety: 'idempotency'
    })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    harness.store.transition(task.taskId, ['queued'], {
      state: 'submitting'
    })
    harness.store.markSubmitStarted(task.taskId)

    await harness.service.restore()

    const restored = harness.store.get(task.taskId)
    assert.equal(restored?.taskId, task.taskId)
    assert.equal(restored?.state, 'unknown')
    assert.equal(restored?.billed, 'unknown')
    assert.equal(restored?.submitAttempt, 0)
    assert.equal(harness.submitCalls, 0)
    assert.deepEqual(harness.submitTaskIds, [])
    assert.equal(restored?.correlationId, task.taskId)
  })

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

  it('resumes remaining multi-image artifacts without resubmitting generation', async () => {
    const harness = createImageTaskHarness({
      autoRun: false,
      failPersistOutputOnceAt: 2
    })
    harness.request.output = {
      exactSize: { width: 1024, height: 1024 },
      count: 2
    }
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [
        { base64: 'Zmlyc3Q=', mimeType: 'image/png' },
        { base64: 'c2Vjb25k', mimeType: 'image/png' }
      ]
    })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(harness.store.get(task.taskId)?.state, 'downloading')
    assert.equal(harness.store.listArtifacts(task.taskId).length, 1)

    const restarted = harness.restart()
    await restarted.service.restore()
    assert.equal(restarted.store.get(task.taskId)?.state, 'downloading')
    await restarted.worker.runUntilIdle()

    assert.equal(restarted.submitCalls, 0)
    assert.equal(restarted.store.get(task.taskId)?.state, 'completed')
    assert.equal(restarted.store.listArtifacts(task.taskId).length, 2)
  })

  it('blocks a corrupt queued task and continues restoring later tasks', async () => {
    const harness = createImageTaskHarness({ autoRun: false })
    const broken = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const healthy = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    harness.db
      .prepare(
        'UPDATE ai_image_tasks SET request_encrypted = ? WHERE task_id = ?'
      )
      .run(Buffer.from('corrupt'), broken.taskId)

    await assert.doesNotReject(() => harness.service.restore())
    assert.equal(harness.store.get(broken.taskId)?.state, 'blocked')
    assert.equal(harness.store.get(healthy.taskId)?.state, 'completed')
  })
})
