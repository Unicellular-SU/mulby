import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createImageTaskHarness } from './helpers/image-task-harness'

class ManualHeartbeatClock {
  private current = 0
  private readonly intervals = new Map<
    { unref(): void },
    { callback: () => void; intervalMs: number; nextAt: number }
  >()
  readonly scheduledIntervals: number[] = []
  heartbeatRuns = 0
  clearedIntervals = 0

  readonly now = (): number => this.current

  readonly heartbeatTimer = {
    setInterval: (callback: () => void, intervalMs: number) => {
      const handle = { unref() {} }
      this.scheduledIntervals.push(intervalMs)
      this.intervals.set(handle, {
        callback,
        intervalMs,
        nextAt: this.current + intervalMs
      })
      return handle
    },
    clearInterval: (handle: { unref?(): void }) => {
      if (this.intervals.delete(handle as { unref(): void })) {
        this.clearedIntervals += 1
      }
    }
  }

  advanceBy(milliseconds: number): void {
    const target = this.current + milliseconds
    while (true) {
      let nextAt = Number.POSITIVE_INFINITY
      for (const interval of this.intervals.values()) {
        nextAt = Math.min(nextAt, interval.nextAt)
      }
      if (nextAt > target) break
      this.current = nextAt
      for (const interval of [...this.intervals.values()]) {
        if (interval.nextAt !== nextAt) continue
        interval.nextAt += interval.intervalMs
        this.heartbeatRuns += 1
        interval.callback()
      }
    }
    this.current = target
  }
}

describe('image task lifecycle', () => {
  it('retains encrypted final output URLs after artifacts complete', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [{ url: 'https://cdn.example/signed.png?token=secret' }]
    })

    await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    const record = harness.store.get(harness.taskId)
    assert.deepEqual(
      JSON.parse(harness.codec.decrypt(record!.outputSourcesEncrypted!)),
      ['https://cdn.example/signed.png?token=secret']
    )
    assert.equal(record?.resultUrlEncrypted, undefined)
    assert.doesNotMatch(
      harness.dumpDatabaseText(),
      /cdn\.example|signed\.png|token=secret/
    )
  })

  it('does not duplicate inline Base64 in the output source snapshot', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
    })

    await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    const record = harness.store.get(harness.taskId)
    assert.deepEqual(
      JSON.parse(
        harness.codec.decrypt(
          record!.outputSourcesEncrypted!
        )
      ),
      []
    )
    assert.equal(record?.downloadAttempt, 0)
  })

  it('trims and deduplicates final output URLs in the source snapshot', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [
        { url: ' https://cdn.example/one.png ' },
        { url: 'https://cdn.example/two.png' },
        { url: 'https://cdn.example/one.png' }
      ]
    })

    await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    assert.deepEqual(
      JSON.parse(
        harness.codec.decrypt(
          harness.store.get(harness.taskId)!.outputSourcesEncrypted!
        )
      ),
      ['https://cdn.example/one.png', 'https://cdn.example/two.png']
    )
  })

  it('restores final URL sources before completing an interrupted download with all artifacts', async () => {
    const harness = createImageTaskHarness()
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const outputs = [{ url: 'https://cdn.example/recovered.png?token=secret' }]
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs
          })
        )
      }),
      true
    )
    harness.store.addArtifact({
      taskId: task.taskId,
      artifactId: 'artifact-after-interruption',
      attachmentId: 'attachment-after-interruption',
      relativePath: 'attachment-after-interruption',
      mimeType: 'image/png',
      size: 3,
      sha256: 'recovered-hash',
      createdAt: new Date().toISOString()
    })

    const restarted = harness.restart()
    await restarted.worker.runUntilIdle()

    const recovered = restarted.store.get(task.taskId)
    assert.equal(recovered?.state, 'completed')
    assert.deepEqual(
      JSON.parse(
        restarted.codec.decrypt(recovered!.outputSourcesEncrypted!)
      ),
      ['https://cdn.example/recovered.png?token=secret']
    )
  })

  it('does not treat a legacy pending result URL as an output source', async () => {
    const harness = createImageTaskHarness()
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          'https://gateway.example/temporary-result.png?token=secret'
        )
      }),
      true
    )

    await harness.worker.runUntilIdle()

    const restored = harness.store.get(task.taskId)
    assert.equal(restored?.state, 'completed')
    assert.equal(restored?.outputSourcesEncrypted, undefined)
  })

  it('reconciles an ambiguous lookup submission without resubmitting', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'lookup'
    })
    harness.failSubmitAfterDispatch()
    harness.recoverResults.push({
      kind: 'found',
      result: {
        kind: 'async',
        handle: harness.asyncHandle
      }
    })

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(task.state, 'reconciling')

    await harness.worker.runOnce()
    assert.equal(harness.store.get(task.taskId)?.state, 'submitted')
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.recoverCalls, 1)
  })

  it('keeps early lookup absence reconciling', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'lookup'
    })
    harness.failSubmitAfterDispatch()
    harness.recoverResults.push({ kind: 'pending', retryAfterMs: 1_000 })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    await harness.worker.runOnce()

    assert.equal(harness.store.get(task.taskId)?.state, 'reconciling')
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.recoverCalls, 1)
  })

  it('marks authoritative absence safe without automatic submission', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'lookup'
    })
    harness.failSubmitAfterDispatch()
    harness.recoverResults.push({ kind: 'not_found_authoritative' })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    await harness.worker.runUntilIdle()

    assert.equal(harness.store.get(task.taskId)?.state, 'safe_to_retry')
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.recoverCalls, 1)
  })

  it('requires billable-risk confirmation before regenerating an authoritative absence', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'lookup'
    })
    harness.failSubmitAfterDispatch()
    harness.recoverResults.push({ kind: 'not_found_authoritative' })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await harness.worker.runUntilIdle()
    assert.equal(
      harness.service.get(task.taskId, { ownerPluginId: 'plugin-a' })
        ?.recoveryAction,
      'confirm_regenerate'
    )
    await assert.rejects(
      () =>
        harness.service.retry(
          { taskId: task.taskId },
          { ownerPluginId: 'plugin-a' }
        ),
      /confirmBillableRisk/
    )
    assert.equal(harness.submitCalls, 1)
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
    assert.equal(retried.task.retryOf, task.taskId)
    assert.equal(retried.task.state, 'completed')
    assert.equal(harness.submitCalls, 2)
  })

  it('never resubmits an ambiguous no-guarantee request after restore', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'none'
    })
    harness.failSubmitAfterDispatch()
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const restarted = harness.restart()
    await restarted.service.restore()
    await restarted.worker.runUntilIdle()

    assert.equal(restarted.store.get(task.taskId)?.state, 'unknown')
    assert.equal(restarted.store.get(task.taskId)?.billed, 'unknown')
    assert.equal(harness.recoverCalls, 0)
    assert.equal(harness.submitCalls, 1)
    assert.equal(restarted.submitCalls, 0)
  })

  it('never resubmits an ambiguous idempotency-mode request', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'idempotency'
    })
    harness.failSubmitAfterDispatch()

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const restarted = harness.restart()
    await restarted.service.restore()
    await restarted.worker.runUntilIdle()

    assert.equal(harness.submitCalls, 1)
    assert.equal(restarted.submitCalls, 0)
    assert.equal(restarted.store.get(task.taskId)?.state, 'unknown')
    assert.equal(restarted.store.get(task.taskId)?.billed, 'unknown')
  })

  it('does not replay a persisted zero-timestamp no-guarantee submission', async () => {
    const harness = createImageTaskHarness({ submissionSafety: 'none' })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.db
        .prepare(
          `UPDATE ai_image_tasks
           SET state = 'submitting', submit_started_at = 0
           WHERE task_id = ?`
        )
        .run(task.taskId).changes,
      1
    )

    const restarted = harness.restart()
    await restarted.service.restore()
    await restarted.worker.runUntilIdle()

    assert.equal(harness.submitCalls, 0)
    assert.equal(restarted.submitCalls, 0)
    assert.equal(restarted.store.get(task.taskId)?.state, 'unknown')
    assert.equal(restarted.store.get(task.taskId)?.billed, 'unknown')
  })

  it('does not replay a persisted zero-timestamp idempotency submission', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'idempotency'
    })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.db
        .prepare(
          `UPDATE ai_image_tasks
           SET state = 'submitting', submit_started_at = 0
           WHERE task_id = ?`
        )
        .run(task.taskId).changes,
      1
    )

    const restarted = harness.restart()
    await restarted.service.restore()
    await restarted.worker.runUntilIdle()

    assert.equal(harness.submitCalls, 0)
    assert.equal(restarted.submitCalls, 0)
    assert.equal(restarted.store.get(task.taskId)?.state, 'unknown')
    assert.equal(restarted.store.get(task.taskId)?.billed, 'unknown')
  })

  it('reconciles a persisted zero-timestamp lookup submission without replaying it', async () => {
    const harness = createImageTaskHarness({ submissionSafety: 'lookup' })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.db
        .prepare(
          `UPDATE ai_image_tasks
           SET state = 'submitting', submit_started_at = 0
           WHERE task_id = ?`
        )
        .run(task.taskId).changes,
      1
    )

    const restarted = harness.restart()
    restarted.recoverResults.push({
      kind: 'found',
      result: { kind: 'async', handle: restarted.asyncHandle }
    })
    await restarted.service.restore()
    assert.equal(restarted.store.get(task.taskId)?.state, 'reconciling')
    await restarted.worker.runOnce()

    assert.equal(harness.submitCalls, 0)
    assert.equal(restarted.submitCalls, 0)
    assert.equal(restarted.recoverCalls, 1)
    assert.equal(restarted.store.get(task.taskId)?.state, 'submitted')
  })

  it('completes from a recovered lookup result without another submission', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'lookup'
    })
    harness.failSubmitAfterDispatch()
    harness.recoverResults.push({
      kind: 'found',
      result: {
        kind: 'completed',
        outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
      }
    })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    await harness.worker.runUntilIdle()

    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.recoverCalls, 1)
  })

  it('marks a non-retryable lookup failure unknown', async () => {
    const harness = createImageTaskHarness({
      submissionSafety: 'lookup'
    })
    harness.failSubmitAfterDispatch()
    harness.recoverResults.push({
      kind: 'failed',
      error: {
        code: 'reconcile_failed',
        phase: 'poll',
        message: 'lookup rejected',
        retryable: false,
        billed: 'unknown'
      }
    })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })

    await harness.worker.runUntilIdle()

    const record = harness.store.get(task.taskId)
    assert.equal(record?.state, 'unknown')
    assert.equal(JSON.parse(record?.errorJson || '{}').code, 'reconcile_failed')
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.recoverCalls, 1)
  })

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
      /Image task has no available recovery action/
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

  it('reuses the original task for a second URL download pass', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [{ url: 'https://cdn.example/retryable.png' }]
    })
    harness.persistOutputErrors.push(
      Object.assign(new Error('artifact gateway unavailable'), {
        statusCode: 503
      })
    )

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await harness.worker.runUntilIdle()

    const completed = harness.store.get(task.taskId)
    assert.equal(completed?.state, 'completed')
    assert.equal(completed?.downloadAttempt, 2)
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.persistOutputCalls, 2)
    assert.deepEqual(harness.persistedOutputUrls, [
      'https://cdn.example/retryable.png',
      'https://cdn.example/retryable.png'
    ])
  })

  it('stops automatic URL download recovery after the third retryable failure', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [{ url: 'https://cdn.example/exhausted.png' }]
    })
    harness.persistOutputErrors.push(
      Object.assign(new Error('temporary failure one'), { statusCode: 503 }),
      Object.assign(new Error('temporary failure two'), { statusCode: 503 }),
      Object.assign(new Error('temporary failure three'), { statusCode: 503 })
    )

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await harness.worker.runUntilIdle()

    const failed = harness.store.get(task.taskId)
    assert.equal(failed?.state, 'failed')
    assert.equal(failed?.billed, 'yes')
    assert.equal(failed?.downloadAttempt, 3)
    assert.ok(failed?.resultUrlEncrypted)
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.persistOutputCalls, 3)
  })

  it('refreshes one expired async output URL from the original provider handle', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    harness.pollResults.push(
      {
        state: 'completed',
        outputs: [{ url: 'https://cdn.example/expired.png' }]
      },
      {
        state: 'completed',
        outputs: [{ url: 'https://cdn.example/refreshed.png' }]
      }
    )
    harness.persistOutputErrors.push(
      Object.assign(new Error('expired signed result'), { statusCode: 403 })
    )

    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await harness.worker.runUntilIdle()

    const completed = harness.store.get(task.taskId)
    assert.equal(completed?.state, 'completed')
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.pollCalls, 2)
    assert.deepEqual(harness.persistedOutputUrls, [
      'https://cdn.example/expired.png',
      'https://cdn.example/refreshed.png'
    ])
    assert.equal(
      harness
        .store
        .listEvents(task.taskId)
        .filter((event) => event.type === 'output_refreshed').length,
      1
    )
    assert.equal(harness.polledHandles[1]?.resultUrl, undefined)

    const repeated = createImageTaskHarness({ asyncSubmit: true })
    repeated.pollResults.push(
      {
        state: 'completed',
        outputs: [{ url: 'https://cdn.example/expired-once.png' }]
      },
      {
        state: 'completed',
        outputs: [{ url: 'https://cdn.example/expired-twice.png' }]
      }
    )
    repeated.persistOutputErrors.push(
      Object.assign(new Error('expired once'), { statusCode: 403 }),
      Object.assign(new Error('expired twice'), { statusCode: 403 })
    )
    const repeatedTask = await repeated.service.submit(repeated.request, {
      ownerPluginId: 'plugin-a'
    })
    await repeated.worker.runUntilIdle()

    assert.equal(repeated.store.get(repeatedTask.taskId)?.state, 'failed')
    assert.equal(repeated.submitCalls, 1)
    assert.equal(
      repeated
        .store
        .listEvents(repeatedTask.taskId)
        .filter((event) => event.type === 'output_refreshed').length,
      1
    )
  })

  it('aborts an active URL download when locally cancelling the task', async () => {
    const harness = createImageTaskHarness()
    harness.onSubmit = () => ({
      kind: 'completed',
      outputs: [{ url: 'https://cdn.example/cancelled.png' }]
    })
    let activeSignal: AbortSignal | undefined
    let started!: () => void
    const startedDownload = new Promise<void>((resolve) => {
      started = resolve
    })
    harness.onPersistOutput = async ({ signal }) => {
      activeSignal = signal
      started()
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
      throw new Error('unreachable')
    }

    const submission = harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    await startedDownload
    const cancelled = await harness.service.cancel(harness.taskId, {
      ownerPluginId: 'plugin-a'
    })

    assert.equal(activeSignal?.aborted, true)
    assert.equal(cancelled.state, 'cancelled')
    await submission
    assert.equal(harness.store.get(harness.taskId)?.state, 'cancelled')
  })

  it('claims only one concurrent URL download pass and cancels that pass', async () => {
    const harness = createImageTaskHarness()
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/racing.png' }]
          })
        )
      }),
      true
    )
    let started!: () => void
    const startedDownload = new Promise<void>((resolve) => {
      started = resolve
    })
    const signals: AbortSignal[] = []
    harness.onPersistOutput = async ({ signal }) => {
      assert.ok(signal)
      signals.push(signal)
      started()
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
      throw new Error('unreachable')
    }

    const first = harness.service.processPendingTask(task.taskId)
    await startedDownload
    const second = harness.service.processPendingTask(task.taskId)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const cancelled = await harness.service.cancel(task.taskId, {
      ownerPluginId: 'plugin-a'
    })

    assert.equal(harness.persistOutputCalls, 1)
    assert.deepEqual(signals.map((signal) => signal.aborted), [true])
    assert.equal(cancelled.state, 'cancelled')
    await Promise.all([first, second])
    assert.equal(harness.store.listArtifacts(task.taskId).length, 0)
    assert.equal(harness.store.get(task.taskId)?.state, 'cancelled')
  })

  it('renews an active URL lease beyond 60 seconds and keeps a contender busy', async () => {
    const clock = new ManualHeartbeatClock()
    const harness = createImageTaskHarness({
      now: clock.now,
      heartbeatTimer: clock.heartbeatTimer
    })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/slow.png' }]
          })
        )
      }),
      true
    )
    let started!: () => void
    const persistenceStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let release!: () => void
    const persistenceReleased = new Promise<void>((resolve) => {
      release = resolve
    })
    harness.onPersistOutput = async () => {
      started()
      await persistenceReleased
      return {
        artifactId: 'artifact-slow',
        attachmentId: 'attachment-slow',
        mimeType: 'image/png',
        size: 1,
        sha256: 'slow-hash',
        createdAt: new Date(clock.now()).toISOString()
      }
    }

    const owner = harness.service.processPendingTask(task.taskId)
    await persistenceStarted
    try {
      assert.deepEqual(clock.scheduledIntervals, [20_000])
      const claimed = harness.store.get(task.taskId)
      assert.ok(claimed?.downloadLeaseId)
      assert.equal(claimed.downloadLeaseExpiresAt, 60_000)

      clock.advanceBy(61_000)
      const renewed = harness.store.get(task.taskId)
      assert.equal(clock.heartbeatRuns, 3)
      assert.equal(renewed?.downloadLeaseExpiresAt, 120_000)

      const contender = harness.restart()
      await contender.service.processPendingTask(task.taskId)
      const stillOwned = harness.store.get(task.taskId)
      assert.equal(contender.persistOutputCalls, 0)
      assert.equal(stillOwned?.state, 'downloading')
      assert.equal(stillOwned?.downloadLeaseId, claimed.downloadLeaseId)
      assert.equal(stillOwned?.downloadLeaseExpiresAt, 120_000)
      assert.equal(stillOwned?.downloadAttempt, 1)
    } finally {
      release()
      await owner
    }

    const completed = harness.store.get(task.taskId)
    assert.equal(completed?.state, 'completed')
    assert.equal(completed?.downloadLeaseId, undefined)
    assert.equal(completed?.downloadLeaseExpiresAt, undefined)
    assert.equal(clock.clearedIntervals, 1)
  })

  it('leaves persisted task data unchanged when a cross-store contender loses the download lease', async () => {
    let now = 100
    const harness = createImageTaskHarness({ now: () => now })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/owned.png' }]
          })
        ),
        nextPollAt: 123,
        errorJson: JSON.stringify({
          code: 'download_failed',
          phase: 'download',
          message: 'previous attempt failed',
          retryable: true,
          billed: 'yes'
        })
      }),
      true
    )
    let started!: () => void
    const persistenceStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let release!: () => void
    const persistenceReleased = new Promise<void>((resolve) => {
      release = resolve
    })
    harness.onPersistOutput = async () => {
      started()
      await persistenceReleased
      return {
        artifactId: 'artifact-owned',
        attachmentId: 'attachment-owned',
        mimeType: 'image/png',
        size: 1,
        sha256: 'owned-hash',
        createdAt: new Date().toISOString()
      }
    }

    const owner = harness.service.processPendingTask(task.taskId)
    await persistenceStarted
    const before = harness.store.get(task.taskId)
    const eventsBefore = harness.store.listEvents(task.taskId)
    now = 200
    const contender = harness.restart()
    try {
      await contender.service.processPendingTask(task.taskId)

      const after = harness.store.get(task.taskId)
      assert.equal(contender.persistOutputCalls, 0)
      assert.equal(after?.revision, before?.revision)
      assert.equal(after?.updatedAt, before?.updatedAt)
      assert.equal(after?.state, before?.state)
      assert.equal(after?.nextPollAt, before?.nextPollAt)
      assert.equal(after?.errorJson, before?.errorJson)
      assert.deepEqual(after?.resultUrlEncrypted, before?.resultUrlEncrypted)
      assert.deepEqual(
        after?.outputSourcesEncrypted,
        before?.outputSourcesEncrypted
      )
      assert.equal(after?.downloadAttempt, before?.downloadAttempt)
      assert.deepEqual(harness.store.listEvents(task.taskId), eventsBefore)
    } finally {
      release()
      await owner
    }

    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
    assert.equal(harness.persistOutputCalls, 1)
  })

  it('aborts and fences a URL worker after lease renewal loses ownership', async () => {
    const clock = new ManualHeartbeatClock()
    const harness = createImageTaskHarness({
      now: clock.now,
      heartbeatTimer: clock.heartbeatTimer
    })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/fenced.png' }]
          })
        )
      }),
      true
    )
    let started!: () => void
    const persistenceStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let activeSignal: AbortSignal | undefined
    harness.onPersistOutput = async ({ signal }) => {
      activeSignal = signal
      started()
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
      throw new Error('unreachable')
    }

    const owner = harness.service.processPendingTask(task.taskId)
    await persistenceStarted
    const originalLeaseId = harness.store.get(task.taskId)?.downloadLeaseId
    assert.ok(originalLeaseId)
    harness.db
      .prepare(
        `UPDATE ai_image_tasks
         SET download_lease_id = ?, download_lease_expires_at = ?
         WHERE task_id = ? AND download_lease_id = ?`
      )
      .run('replacement-owner', 60_000, task.taskId, originalLeaseId)

    clock.advanceBy(20_000)
    await owner

    const fenced = harness.store.get(task.taskId)
    assert.equal(activeSignal?.aborted, true)
    assert.equal(fenced?.state, 'downloading')
    assert.equal(fenced?.downloadLeaseId, 'replacement-owner')
    assert.equal(fenced?.downloadLeaseExpiresAt, 60_000)
    assert.equal(fenced?.completedAt, undefined)
    assert.equal(harness.store.listArtifacts(task.taskId).length, 0)
    assert.equal(clock.clearedIntervals, 1)
  })

  it('completes existing artifacts through the service only after a lease is stale', async () => {
    const clock = new ManualHeartbeatClock()
    const harness = createImageTaskHarness({ now: clock.now })
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/existing.png' }]
          })
        )
      }),
      true
    )
    harness.store.addArtifact({
      taskId: task.taskId,
      artifactId: 'artifact-existing',
      attachmentId: 'attachment-existing',
      relativePath: 'attachment-existing',
      mimeType: 'image/png',
      size: 1,
      sha256: 'existing-hash',
      createdAt: new Date(clock.now()).toISOString()
    })
    assert.deepEqual(
      harness.store.claimDownloadPass(task.taskId, 'active-owner'),
      { kind: 'claimed', downloadAttempt: 1 }
    )

    const restarted = harness.restart()
    await restarted.service.processPendingTask(task.taskId)
    const active = harness.store.get(task.taskId)
    assert.equal(active?.state, 'downloading')
    assert.equal(active?.downloadLeaseId, 'active-owner')
    assert.equal(active?.downloadLeaseExpiresAt, 60_000)

    clock.advanceBy(60_001)
    await restarted.service.processPendingTask(task.taskId)
    const completed = harness.store.get(task.taskId)
    assert.equal(completed?.state, 'completed')
    assert.equal(completed?.resultUrlEncrypted, undefined)
    assert.equal(completed?.downloadLeaseId, undefined)
    assert.equal(completed?.downloadLeaseExpiresAt, undefined)
  })

  it('does not start a fourth automatic URL download pass after restart', async () => {
    const harness = createImageTaskHarness()
    const task = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/already-exhausted.png' }]
          })
        )
      }),
      true
    )
    harness.db
      .prepare(
        `UPDATE ai_image_tasks SET download_attempt = 3 WHERE task_id = ?`
      )
      .run(task.taskId)

    await harness.restart().service.processPendingTask(task.taskId)

    const failed = harness.store.get(task.taskId)
    assert.equal(failed?.state, 'failed')
    assert.equal(failed?.downloadAttempt, 3)
    assert.equal(harness.persistOutputCalls, 0)
    assert.ok(failed?.resultUrlEncrypted)
  })

  it('does not refresh an expired output URL after the third automatic pass', async () => {
    const harness = createImageTaskHarness({ asyncSubmit: true })
    const task = await harness.service.submit(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.equal(
      harness.store.transition(task.taskId, ['submitted'], {
        state: 'downloading',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/exhausted-expiry.png' }]
          })
        )
      }),
      true
    )
    harness.db
      .prepare(
        `UPDATE ai_image_tasks SET download_attempt = 2 WHERE task_id = ?`
      )
      .run(task.taskId)
    harness.persistOutputErrors.push(
      Object.assign(new Error('expired signed result'), { statusCode: 403 })
    )

    await harness.service.processPendingTask(task.taskId)

    const failed = harness.store.get(task.taskId)
    assert.equal(failed?.state, 'failed')
    assert.equal(failed?.downloadAttempt, 3)
    assert.equal(harness.persistOutputCalls, 1)
    assert.equal(harness.pollCalls, 0)
    assert.equal(
      harness
        .store
        .listEvents(task.taskId)
        .filter((event) => event.type === 'output_refreshed').length,
      0
    )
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

  it('derives cancellation expectation from the actual provider cancellation prerequisites', async () => {
    const localHarness = createImageTaskHarness({ asyncSubmit: true })
    const localTask = await localHarness.service.submit(localHarness.request, {
      ownerPluginId: 'plugin-a'
    })
    assert.deepEqual(
      await localHarness.service.getCancellationExpectation(
        localTask.taskId,
        { ownerPluginId: 'plugin-a' }
      ),
      { scope: 'local', remoteMayContinue: true }
    )

    const providerHarness = createImageTaskHarness({
      asyncSubmit: true,
      cancellable: true
    })
    const providerTask = await providerHarness.service.submit(
      providerHarness.request,
      { ownerPluginId: 'plugin-a' }
    )
    assert.deepEqual(
      await providerHarness.service.getCancellationExpectation(
        providerTask.taskId,
        { ownerPluginId: 'plugin-a' }
      ),
      { scope: 'provider', remoteMayContinue: false }
    )
  })

  it('reports local-only cancellation while submission has no persisted remote handle', async () => {
    const harness = createImageTaskHarness({
      asyncSubmit: true,
      cancellable: true
    })
    let resolveSubmit:
      | ((value: {
          kind: 'async'
          handle: typeof harness.asyncHandle
        }) => void)
      | undefined
    harness.onSubmit = () => new Promise((resolve) => {
      resolveSubmit = resolve
    })
    const created = await harness.service.create(harness.request, {
      ownerPluginId: 'plugin-a'
    })
    const submission = harness.service.runSubmission(created.taskId)
    while (harness.store.get(created.taskId)?.state !== 'submitting') {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    assert.deepEqual(
      await harness.service.getCancellationExpectation(
        created.taskId,
        { ownerPluginId: 'plugin-a' }
      ),
      { scope: 'local', remoteMayContinue: true }
    )

    resolveSubmit?.({ kind: 'async', handle: harness.asyncHandle })
    await submission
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
      /Image task has no available recovery action/
    )
    assert.equal(harness.submitCalls, 0)
  })

  it('derives recovery actions from settled task evidence in priority order', async () => {
    const harness = createImageTaskHarness()
    const owner = { ownerPluginId: 'plugin-a' }
    const preDispatch = await harness.service.create(harness.request, owner)
    const withHandle = await harness.service.create(harness.request, owner)
    const withOutputEnvelope = await harness.service.create(harness.request, owner)
    const unrecoverable = await harness.service.create(harness.request, owner)
    const completed = await harness.service.create(harness.request, owner)
    const active = await harness.service.create(harness.request, owner)
    const outputEnvelope = harness.codec.encrypt(
      JSON.stringify({
        kind: 'image_outputs',
        version: 1,
        outputs: [{ url: 'https://cdn.example/retained.png' }]
      })
    )
    const providerTaskIdEncrypted = harness.codec.encrypt('provider-task')
    const statusUrlEncrypted = harness.codec.encrypt(
      'https://gateway.example/tasks/provider-task'
    )

    assert.equal(
      harness.store.transition(preDispatch.taskId, ['queued'], {
        state: 'failed',
        billed: 'no'
      }),
      true
    )
    assert.equal(
      harness.store.transition(withHandle.taskId, ['queued'], {
        state: 'failed',
        billed: 'unknown',
        providerTaskIdEncrypted,
        statusUrlEncrypted
      }),
      true
    )
    assert.equal(
      harness.store.transition(withOutputEnvelope.taskId, ['queued'], {
        state: 'failed',
        billed: 'yes',
        resultUrlEncrypted: outputEnvelope,
        providerTaskIdEncrypted,
        statusUrlEncrypted
      }),
      true
    )
    assert.equal(
      harness.store.transition(unrecoverable.taskId, ['queued'], {
        state: 'failed',
        billed: 'yes'
      }),
      true
    )
    assert.equal(
      harness.store.transition(completed.taskId, ['queued'], {
        state: 'completed',
        billed: 'yes'
      }),
      true
    )

    assert.equal(
      harness.service.get(preDispatch.taskId, owner)?.recoveryAction,
      'retry_pre_dispatch'
    )
    assert.equal(
      harness.service.get(withHandle.taskId, owner)?.recoveryAction,
      'resume_poll'
    )
    assert.equal(
      harness.service.get(withOutputEnvelope.taskId, owner)?.recoveryAction,
      'resume_download'
    )
    assert.equal(
      harness.service.get(unrecoverable.taskId, owner)?.recoveryAction,
      'confirm_regenerate'
    )
    assert.equal(
      harness.service.get(completed.taskId, owner)?.recoveryAction,
      'none'
    )
    assert.equal(
      harness.service.get(active.taskId, owner)?.recoveryAction,
      'none'
    )
  })

  it('retries a pre-dispatch failure through the original task once', async () => {
    const harness = createImageTaskHarness()
    const owner = { ownerPluginId: 'plugin-a' }
    const task = await harness.service.create(harness.request, owner)
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'blocked',
        billed: 'no',
        errorJson: JSON.stringify({
          code: 'provider_unavailable',
          phase: 'submit',
          message: 'submit did not start',
          retryable: true,
          billed: 'no'
        }),
        completedAt: Date.now()
      }),
      true
    )
    harness.db
      .prepare(
        `UPDATE ai_image_tasks SET download_attempt = 2 WHERE task_id = ?`
      )
      .run(task.taskId)

    const retried = await harness.service.retry({ taskId: task.taskId }, owner)

    assert.equal(retried.task.taskId, task.taskId)
    assert.equal(retried.createdNewTask, false)
    assert.equal(harness.submitCalls, 1)
    assert.equal(retried.task.state, 'completed')
    assert.equal(retried.task.downloadAttempt, 2)
  })

  it('resumes retained output once without resetting or extending the automatic download group', async () => {
    const harness = createImageTaskHarness()
    const owner = { ownerPluginId: 'plugin-a' }
    const task = await harness.service.create(harness.request, owner)
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'failed',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ url: 'https://cdn.example/manual-resume.png' }]
          })
        ),
        completedAt: Date.now()
      }),
      true
    )
    harness.db
      .prepare(
        `UPDATE ai_image_tasks SET download_attempt = 3 WHERE task_id = ?`
      )
      .run(task.taskId)
    harness.persistOutputErrors.push(
      Object.assign(new Error('one manual download failure'), { statusCode: 503 })
    )

    const retried = await harness.service.retry({ taskId: task.taskId }, owner)
    await harness.service.processPendingTask(task.taskId)

    assert.equal(retried.task.taskId, task.taskId)
    assert.equal(retried.createdNewTask, false)
    assert.equal(harness.submitCalls, 0)
    assert.equal(harness.persistOutputCalls, 1)
    assert.equal(harness.store.get(task.taskId)?.downloadAttempt, 3)
    assert.equal(harness.store.get(task.taskId)?.state, 'failed')
  })

  it('leases a manual inline-output resume to one concurrent worker and fences cancellation', async () => {
    const harness = createImageTaskHarness()
    const owner = { ownerPluginId: 'plugin-a' }
    const task = await harness.service.create(harness.request, owner)
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'failed',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
          })
        )
      }),
      true
    )
    harness.db.prepare(
      `UPDATE ai_image_tasks SET download_attempt = 3 WHERE task_id = ?`
    ).run(task.taskId)
    await harness.service.retry({ taskId: task.taskId }, owner)

    let release!: () => void
    const persisted = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const startedPersistence = new Promise<void>((resolve) => {
      started = resolve
    })
    const signals: AbortSignal[] = []
    const leases: Array<string | undefined> = []
    let staleArtifactAdded: boolean | undefined
    harness.onPersistOutput = async ({ signal, expectedDownloadLeaseId }) => {
      signals.push(signal as AbortSignal)
      leases.push(expectedDownloadLeaseId)
      started()
      await persisted
      staleArtifactAdded = harness.store.addArtifact({
        taskId: task.taskId,
        artifactId: 'manual-inline-artifact',
        attachmentId: 'manual-inline-attachment',
        relativePath: 'manual-inline-attachment',
        mimeType: 'image/png',
        size: 3,
        sha256: 'manual-inline-hash',
        createdAt: new Date().toISOString()
      }, expectedDownloadLeaseId)
      throw new Error('stale manual inline artifact was fenced')
    }

    const first = harness.service.processPendingTask(task.taskId)
    await startedPersistence
    const second = harness.service.processPendingTask(task.taskId)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const cancelled = await harness.service.cancel(task.taskId, owner)
    release()
    await Promise.all([first, second])

    assert.equal(harness.persistOutputCalls, 1)
    assert.ok(signals[0])
    assert.equal(signals[0].aborted, true)
    assert.ok(leases[0])
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(staleArtifactAdded, false)
    assert.equal(harness.store.listArtifacts(task.taskId).length, 0)
    assert.equal(harness.store.get(task.taskId)?.manualDownloadResume, false)
    assert.equal(harness.store.get(task.taskId)?.downloadLeaseId, undefined)
  })

  it('reclaims a crashed manual inline-output lease after restart', async () => {
    let now = 100
    const harness = createImageTaskHarness({ now: () => now })
    const owner = { ownerPluginId: 'plugin-a' }
    const task = await harness.service.create(harness.request, owner)
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'failed',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
          })
        )
      }),
      true
    )
    harness.db.prepare(
      `UPDATE ai_image_tasks SET download_attempt = 3 WHERE task_id = ?`
    ).run(task.taskId)
    await harness.service.retry({ taskId: task.taskId }, owner)
    assert.deepEqual(
      harness.store.claimDownloadPass(task.taskId, 'crashed-manual-owner', 10),
      { kind: 'claimed', downloadAttempt: 3 }
    )
    now = 111

    const restarted = harness.restart()
    const leases: Array<string | undefined> = []
    restarted.onPersistOutput = async ({ expectedDownloadLeaseId }) => {
      leases.push(expectedDownloadLeaseId)
      return {
        artifactId: 'reclaimed-inline-artifact',
        attachmentId: 'reclaimed-inline-attachment',
        mimeType: 'image/png',
        size: 3,
        sha256: 'reclaimed-inline-hash',
        createdAt: new Date(now).toISOString()
      }
    }

    await restarted.service.processPendingTask(task.taskId)

    assert.equal(leases.length, 1)
    assert.ok(leases[0])
    assert.notEqual(leases[0], 'crashed-manual-owner')
    assert.equal(restarted.persistOutputCalls, 1)
    assert.equal(restarted.store.get(task.taskId)?.downloadAttempt, 3)
    assert.equal(restarted.store.get(task.taskId)?.manualDownloadResume, false)
    assert.equal(restarted.store.get(task.taskId)?.state, 'completed')
  })

  it('terminates a retryable manual inline failure without automatic rescheduling', async () => {
    const harness = createImageTaskHarness()
    const owner = { ownerPluginId: 'plugin-a' }
    const task = await harness.service.create(harness.request, owner)
    assert.equal(
      harness.store.transition(task.taskId, ['queued'], {
        state: 'failed',
        billed: 'yes',
        resultUrlEncrypted: harness.codec.encrypt(
          JSON.stringify({
            kind: 'image_outputs',
            version: 1,
            outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
          })
        )
      }),
      true
    )
    harness.db.prepare(
      `UPDATE ai_image_tasks SET download_attempt = 3 WHERE task_id = ?`
    ).run(task.taskId)
    harness.persistOutputErrors.push(
      Object.assign(new Error('manual inline temporary failure'), {
        statusCode: 503
      })
    )
    await harness.service.retry({ taskId: task.taskId }, owner)

    await harness.service.processPendingTask(task.taskId)

    const failed = harness.store.get(task.taskId)
    assert.equal(harness.persistOutputCalls, 1)
    assert.equal(failed?.state, 'failed')
    assert.equal(failed?.nextPollAt, undefined)
    assert.equal(failed?.downloadAttempt, 3)
    assert.equal(failed?.manualDownloadResume, false)
  })

  it('rejects retry when no recovery action is available', async () => {
    const harness = createImageTaskHarness()
    const owner = { ownerPluginId: 'plugin-a' }
    const task = await harness.service.submit(harness.request, owner)

    await assert.rejects(
      () => harness.service.retry({ taskId: task.taskId }, owner),
      /Image task has no available recovery action/
    )
    assert.equal(harness.submitCalls, 1)
    assert.equal(harness.store.get(task.taskId)?.state, 'completed')
  })
})
