import type { ImageTaskService } from './task-service'
import type { ImageTaskRecord, ImageTaskStore } from './task-store'

const WORKER_STATES = new Set([
  'reconciling',
  'submitted',
  'running',
  'cancelling',
  'downloading'
])

export interface ImageTaskWorkerOptions {
  store: ImageTaskStore
  service: ImageTaskService
  now?: () => number
  setTimer?: typeof setTimeout
  clearTimer?: typeof clearTimeout
}

export class ImageTaskWorker {
  private readonly now: () => number
  private readonly setTimer: typeof setTimeout
  private readonly clearTimer: typeof clearTimeout
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private started = false
  private readonly locks = new Set<string>()

  constructor(private readonly options: ImageTaskWorkerOptions) {
    this.now = options.now || Date.now
    this.setTimer = options.setTimer || setTimeout
    this.clearTimer = options.clearTimer || clearTimeout
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.options.service.restore()
    this.wake()
  }

  stop(): void {
    this.started = false
    if (this.timer) this.clearTimer(this.timer)
    this.timer = undefined
  }

  wake(delayMs = 0): void {
    if (!this.started) return
    if (this.timer) this.clearTimer(this.timer)
    this.timer = this.setTimer(() => {
      this.timer = undefined
      void this.runOnce()
    }, Math.max(0, delayMs))
  }

  private processable(force: boolean): ImageTaskRecord[] {
    const now = this.now()
    return this.options.store
      .listRecoverable()
      .filter(
        (record) =>
          WORKER_STATES.has(record.state) &&
          (force ||
            record.nextPollAt === undefined ||
            record.nextPollAt <= now)
      )
  }

  private async process(record: ImageTaskRecord): Promise<void> {
    if (this.locks.has(record.taskId)) return
    this.locks.add(record.taskId)
    try {
      await this.options.service.processPendingTask(record.taskId)
    } catch {
      const current = this.options.store.get(record.taskId)
      if (current && WORKER_STATES.has(current.state)) {
        const phase =
          current.state === 'downloading' ? 'download' : 'poll'
        this.options.store.transition(
          current.taskId,
          [current.state],
          {
            state: 'blocked',
            billed: current.billed,
            nextPollAt: null,
            errorJson: JSON.stringify({
              code: 'internal_error',
              phase,
              message:
                'Image task processing is blocked until its pinned secure configuration is available',
              retryable: true,
              billed: current.billed
            })
          }
        )
      }
    } finally {
      this.locks.delete(record.taskId)
    }
  }

  async runOnce(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      await this.options.service.retryPendingHandlePersistence()
      for (const record of this.processable(false)) {
        await this.process(record)
      }
    } finally {
      this.running = false
      if (this.started) {
        if (this.options.service.hasPendingHandlePersistence()) {
          this.wake(250)
        } else {
          const next = this.options.store
            .listRecoverable()
            .filter((record) => WORKER_STATES.has(record.state))
            .reduce<number | undefined>((earliest, record) => {
              const candidate = record.nextPollAt ?? this.now()
              return earliest === undefined
                ? candidate
                : Math.min(earliest, candidate)
            }, undefined)
          if (next !== undefined) {
            this.wake(Math.max(0, next - this.now()))
          }
        }
      }
    }
  }

  async runUntilIdle(maxIterations = 100): Promise<void> {
    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
      await this.options.service.retryPendingHandlePersistence()
      const records = this.processable(true)
      if (
        records.length === 0 &&
        !this.options.service.hasPendingHandlePersistence()
      ) {
        return
      }
      if (records.length === 0) continue
      const before = records.map(
        (record) =>
          `${record.taskId}:${record.state}:${record.revision}:${record.pollAttempt}`
      )
      for (const record of records) await this.process(record)
      const after = records.map((record) => {
        const current = this.options.store.get(record.taskId)
        return current
          ? `${current.taskId}:${current.state}:${current.revision}:${current.pollAttempt}`
          : 'missing'
      })
      if (before.every((value, index) => value === after[index])) return
    }
    throw new Error('Image task worker did not become idle')
  }
}
