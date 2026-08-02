import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createImageTaskHarness } from './helpers/image-task-harness'

describe('image task submission safety', () => {
  it('persists submit_started_at before the provider call', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      assert.ok(harness.store.get(harness.taskId)?.submitStartedAt)
      return {
        kind: 'completed',
        outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
      }
    }
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await harness.service.waitForTerminal(task.taskId)
    assert.equal(harness.submitCalls, 1)
  })

  it('marks a dispatched timeout unknown and never calls submit again', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      throw Object.assign(new Error('response timeout'), {
        code: 'ETIMEDOUT',
        dispatched: true
      })
    }
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const terminal = await harness.service.waitForSettled(task.taskId)
    assert.equal(terminal.state, 'unknown')
    assert.equal(terminal.recoveryAction, 'confirm_regenerate')
    await assert.rejects(
      () =>
        harness.service.retry(
          { taskId: task.taskId },
          { ownerPluginId: 'plugin-a' }
        ),
      /confirmBillableRisk/
    )
    await harness.service.restore()
    assert.equal(harness.submitCalls, 1)
  })

  it('does not classify a generic 400 as protocol fallback', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      throw Object.assign(new Error('bad request'), { statusCode: 400 })
    }
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const result = await harness.service.waitForSettled(task.taskId)
    assert.equal(result.state, 'failed')
    assert.equal(result.error?.code, 'provider_rejected')
    assert.equal(result.recoveryAction, 'confirm_regenerate')
    await assert.rejects(
      () =>
        harness.service.retry(
          { taskId: task.taskId },
          { ownerPluginId: 'plugin-a' }
        ),
      /confirmBillableRisk/
    )
    assert.equal(harness.submitCalls, 1)
  })

  it('never stores prompt, profile snapshot, task handle, or signed URL in plaintext', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    harness.request.prompt = 'private-prompt'
    harness.asyncHandle = {
      providerTaskId: 'provider-secret-id',
      statusUrl: 'https://gateway.example/tasks/1?token=signed-secret'
    }
    await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const raw = harness.dumpDatabaseText()
    assert.equal(raw.includes('private-prompt'), false)
    assert.equal(raw.includes('provider-secret-id'), false)
    assert.equal(raw.includes('signed-secret'), false)
  })

  it('retries accepted async-handle persistence without restart or resubmission', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    const originalTransition = harness.store.transition.bind(harness.store)
    let failuresRemaining = 3
    harness.store.transition = ((taskId, fromStates, patch) => {
      if (
        patch.state === 'submitted' &&
        fromStates.includes('submitting') &&
        failuresRemaining > 0
      ) {
        failuresRemaining -= 1
        throw new Error('simulated database busy')
      }
      return originalTransition(taskId, fromStates, patch)
    }) as typeof harness.store.transition
    harness.pollResults.push({
      state: 'completed',
      outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
    })

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(task.state, 'submitting')

    await harness.worker.runUntilIdle()

    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
    assert.equal(failuresRemaining, 0)
    assert.equal(harness.submitCalls, 1)
  })

  it('blocks an ambiguous non-idempotent input upload before generation submit', async () => {
    const harness = createImageTaskHarness({ uploadTransport: true })
    harness.onUpload = () => {
      throw Object.assign(new Error('upload response timeout'), {
        dispatched: true
      })
    }
    const task = await harness.service.submit(harness.editRequest, {
      ownerPluginId: 'plugin-a'
    })
    const result = await harness.service.waitForSettled(task.taskId)
    assert.equal(result.state, 'blocked')
    assert.equal(result.error?.code, 'input_upload_failed')
    assert.equal(harness.submitCalls, 0)
  })

  it('rejects attachment MIME violations before upload or billable submit', async () => {
    const harness = createImageTaskHarness({
      uploadTransport: true,
      attachmentMimeType: 'image/gif'
    })
    const task = await harness.service.submit(harness.editRequest, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(task.state, 'failed')
    assert.equal(task.error?.code, 'invalid_request')
    assert.equal(harness.submitCalls, 0)
  })

  it('rejects attachment byte-size violations before upload or billable submit', async () => {
    const harness = createImageTaskHarness({
      uploadTransport: true,
      attachmentBytes: Buffer.alloc(11),
      maxBytesPerImage: 10
    })
    const task = await harness.service.submit(harness.editRequest, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(task.state, 'failed')
    assert.equal(task.error?.code, 'invalid_request')
    assert.equal(harness.submitCalls, 0)
  })

  it('retries a nested proven pre-dispatch failure on the original task', async () => {
    const harness = createImageTaskHarness()
    let failBeforeDispatch = true
    let actualProviderDispatches = 0
    harness.onSubmit = () => {
      if (failBeforeDispatch) {
        failBeforeDispatch = false
        throw Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'ECONNREFUSED' }
        })
      }
      actualProviderDispatches += 1
      return {
        kind: 'completed',
        outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
      }
    }
    const owner = { ownerPluginId: 'plugin-a' }
    const first = await harness.service.submit(harness.request, owner)
    const originalRecord = harness.store.get(first.taskId)

    assert.equal(first.state, 'failed')
    assert.equal(first.billed, 'no')
    assert.equal(first.error?.code, 'provider_unavailable')
    assert.equal(first.error?.providerCode, 'ECONNREFUSED')
    assert.equal(first.recoveryAction, 'retry_pre_dispatch')
    assert.equal(originalRecord?.submitStartedAt, undefined)
    assert.equal(actualProviderDispatches, 0)

    const retried = await harness.service.retry({ taskId: first.taskId }, owner)
    const finalRecord = harness.store.get(first.taskId)

    assert.equal(retried.createdNewTask, false)
    assert.equal(retried.task.taskId, first.taskId)
    assert.equal(finalRecord?.correlationId, originalRecord?.correlationId)
    assert.equal(finalRecord?.retryOf, undefined)
    assert.equal(retried.task.state, 'completed')
    assert.equal(harness.submitCalls, 2)
    assert.equal(actualProviderDispatches, 1)
  })

  it('does not expose pre-dispatch retry for a URL policy failure', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => {
      throw Object.assign(new Error('blocked URL'), {
        imageUrlPolicyViolation: true,
        imageErrorRetryable: false,
        dispatched: false
      })
    }

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    assert.equal(task.state, 'failed')
    assert.equal(task.billed, 'no')
    assert.equal(task.error?.code, 'network_policy')
    assert.equal(task.error?.phase, 'submit')
    assert.equal(task.error?.retryable, false)
    assert.equal(task.recoveryAction, 'confirm_regenerate')
    await assert.rejects(
      () =>
        harness.service.retry(
          { taskId: task.taskId },
          { ownerPluginId: 'plugin-a' }
        ),
      /confirmBillableRisk/
    )
  })
})
