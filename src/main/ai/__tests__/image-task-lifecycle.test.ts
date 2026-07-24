import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createImageTaskHarness } from './helpers/image-task-harness'

describe('image task lifecycle', () => {
  it('keeps an in-flight sync submission reconcilable after local cancellation', async () => {
    const harness = createImageTaskHarness()
    let resolveSubmit:
      | ((value: {
          kind: 'completed'
          outputs: Array<{ base64: string; mimeType: string }>
        }) => void)
      | undefined
    harness.onSubmit = () =>
      new Promise((resolve) => {
        resolveSubmit = resolve
      })
    const created = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const submission = harness.service.runSubmission(created.taskId)
    while (harness.store.get(created.taskId)?.state !== 'submitting') {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    const cancelled = await harness.service.cancel(created.taskId, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(cancelled.state, 'submitting')
    assert.equal(cancelled.billed, 'unknown')
    assert.equal(cancelled.cancellation?.remoteMayContinue, true)
    await assert.rejects(
      () =>
        harness.service.retry(
          { taskId: created.taskId },
          { ownerPluginId: 'plugin-a' }
        ),
      /active/
    )

    resolveSubmit?.({
      kind: 'completed',
      outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
    })
    await submission
    assert.equal(harness.store.get(created.taskId)?.state, 'completed')
    assert.equal(harness.submitCalls, 1)
  })

  it('persists a late async handle after in-flight local cancellation', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    let resolveSubmit:
      | ((value: {
          kind: 'async'
          handle: typeof harness.asyncHandle
        }) => void)
      | undefined
    harness.onSubmit = () =>
      new Promise((resolve) => {
        resolveSubmit = resolve
      })
    const created = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const submission = harness.service.runSubmission(created.taskId)
    while (harness.store.get(created.taskId)?.state !== 'submitting') {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    await harness.service.cancel(created.taskId, {
      ownerPluginId: 'plugin-a'
    })
    resolveSubmit?.({
      kind: 'async',
      handle: harness.asyncHandle
    })
    await submission

    assert.equal(harness.store.get(created.taskId)?.state, 'submitted')
    assert.ok(
      harness.store.get(created.taskId)?.providerTaskIdEncrypted
    )
    assert.equal(harness.submitCalls, 1)
  })

  it('retries poll GET without resubmitting generation', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    harness.pollResults.push(
      Object.assign(new Error('gateway unavailable'), { statusCode: 503 }),
      {
        state: 'completed',
        outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
      }
    )
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await harness.worker.runUntilIdle()
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.pollCalls, 2)
    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
  })

  it('fails a polled task deterministically on a non-retryable provider 4xx', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    harness.pollResults.push(
      Object.assign(new Error('task rejected'), {
        status: 400,
        providerCode: 'invalid_task'
      })
    )
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    await harness.worker.runUntilIdle()

    const failed = harness.store.get(task.taskId)
    assert.equal(failed?.state, 'failed')
    assert.equal(failed?.billed, 'no')
    assert.deepEqual(
      JSON.parse(failed?.errorJson || '{}'),
      {
        code: 'provider_rejected',
        phase: 'poll',
        message: 'Image provider rejected the request',
        retryable: false,
        billed: 'no',
        providerCode: 'invalid_task',
        httpStatus: 400
      }
    )
  })

  it('terminates a permanent artifact failure instead of scheduling forever', async () => {
    const harness = createImageTaskHarness()
    harness.persistOutputErrors.push(
      Object.assign(new Error('missing artifact'), { statusCode: 404 })
    )

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    assert.equal(task.state, 'failed')
    assert.equal(task.error?.retryable, false)
    assert.equal(task.error?.httpStatus, 404)
    await harness.worker.runUntilIdle()
    assert.equal(harness.store.get(task.taskId)?.state, 'failed')
  })

  it('retries a transient artifact failure and completes without resubmitting', async () => {
    const harness = createImageTaskHarness()
    harness.persistOutputErrors.push(
      Object.assign(new Error('artifact gateway unavailable'), {
        statusCode: 503
      })
    )

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(task.state, 'downloading')

    await harness.worker.runUntilIdle()

    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
    assert.equal(harness.submitCalls, 1)
  })

  it('records local-only cancellation when the provider cannot cancel', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const cancelled = await harness.service.cancel(
      task.taskId,
      { ownerPluginId: 'plugin-a' }
    )
    assert.equal(cancelled.state, 'cancelled')
    assert.deepEqual(cancelled.cancellation, {
      scope: 'local',
      remoteMayContinue: true,
      requestedAt: cancelled.cancellation?.requestedAt
    })
    assert.equal(harness.submitCalls, 1)
  })

  it('lets a provider completion win a remote cancel race', async () => {
    const harness = createImageTaskHarness({
      asyncSubmit: true,
      cancellable: true
    })
    harness.cancelResults.push({
      state: 'completed',
      outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
    })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const completed = await harness.service.cancel(
      task.taskId,
      { ownerPluginId: 'plugin-a' }
    )
    assert.equal(completed.state, 'completed')
    assert.equal(harness.cancelCalls, 1)
  })

  it('waits for and records provider-side cancellation confirmation', async () => {
    const harness = createImageTaskHarness({
      asyncSubmit: true,
      cancellable: true
    })
    harness.cancelResults.push({ state: 'cancelled' })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const cancelled = await harness.service.cancel(
      task.taskId,
      { ownerPluginId: 'plugin-a' }
    )
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.cancellation?.scope, 'provider')
    assert.equal(cancelled.cancellation?.remoteMayContinue, false)
  })

  it('resumes a known provider handle without creating a new task', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    harness.store.transition(task.taskId, ['submitted'], {
      state: 'failed',
      billed: 'unknown',
      errorJson: JSON.stringify({
        code: 'poll_failed',
        phase: 'poll',
        message: 'poll failed',
        retryable: true,
        billed: 'unknown'
      }),
      completedAt: Date.now()
    })
    const retried = await harness.service.retry(
      { taskId: task.taskId },
      { ownerPluginId: 'plugin-a' }
    )
    assert.equal(retried.createdNewTask, false)
    assert.equal(retried.task.taskId, task.taskId)
    assert.equal(retried.task.state, 'submitted')
    assert.equal(harness.submitCalls, 1)
  })

  it('requires explicit billable-risk confirmation before replacing an unknown submit', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      throw Object.assign(new Error('timeout'), { dispatched: true })
    }
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await assert.rejects(
      () =>
        harness.service.retry(
          { taskId: task.taskId },
          { ownerPluginId: 'plugin-a' }
        ),
      /confirmBillableRisk/
    )
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
    })
    const retried = await harness.service.retry(
      { taskId: task.taskId, confirmBillableRisk: true },
      { ownerPluginId: 'plugin-a' }
    )
    assert.equal(retried.createdNewTask, true)
    assert.notEqual(retried.task.taskId, task.taskId)
    assert.equal(harness.submitCalls, 2)
  })

  it('rejects replacement retries while a task is still queued', async () => {
    const harness = createImageTaskHarness()
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await assert.rejects(
      () =>
        harness.service.retry(
          { taskId: task.taskId },
          { ownerPluginId: 'plugin-a' }
        ),
      /active/
    )
    assert.equal(harness.submitCalls, 0)
  })
})
