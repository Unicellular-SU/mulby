import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { ImageTaskService } from '../images/task-service'
import { ImageTaskStore } from '../images/task-store'
import { ImageTaskWorker } from '../images/task-worker'

function insertSubmitted(store: ImageTaskStore, taskId: string): void {
  store.insert({
    taskId,
    correlationId: taskId,
    ownerPluginId: 'plugin-a',
    operation: 'generate',
    model: 'm',
    providerId: 'p',
    profileId: 'openai-images',
    profileVersion: '1',
    adapterId: 'openai-images',
    adapterVersion: '1',
    profileSnapshotEncrypted: Buffer.from('profile'),
    requestEncrypted: Buffer.from('request'),
    requestSummaryJson: '{}'
  })
  store.transition(taskId, ['queued'], {
    state: 'submitted',
    nextPollAt: 0
  })
}

describe('image task worker resilience', () => {
  it('blocks one corrupt task, continues the queue, and reschedules from finally', async () => {
    const store = new ImageTaskStore(new DatabaseSync(':memory:'))
    insertSubmitted(store, 'broken')
    insertSubmitted(store, 'healthy')
    const processed: string[] = []
    const timers: Array<() => void> = []
    const service = {
      restore: async () => undefined,
      retryPendingHandlePersistence: async () => undefined,
      hasPendingHandlePersistence: () => false,
      processPendingTask: async (taskId: string) => {
        processed.push(taskId)
        if (taskId === 'broken') throw new Error('secure storage unavailable')
        store.transition(taskId, ['submitted'], {
          state: 'completed',
          completedAt: Date.now()
        })
      }
    } as unknown as ImageTaskService
    const worker = new ImageTaskWorker({
      store,
      service,
      setTimer: ((callback: () => void) => {
        timers.push(callback)
        return 1 as unknown as ReturnType<typeof setTimeout>
      }) as typeof setTimeout,
      clearTimer: (() => undefined) as typeof clearTimeout
    })
    await worker.start()
    await worker.runOnce()

    assert.deepEqual(processed, ['broken', 'healthy'])
    assert.equal(store.get('broken')?.state, 'blocked')
    assert.equal(store.get('healthy')?.state, 'completed')
    assert.ok(timers.length >= 1)
    worker.stop()
  })
})
