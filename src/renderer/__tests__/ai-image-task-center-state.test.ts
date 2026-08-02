import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  AiImageArtifact,
  AiImageSystemTaskDetail,
  AiImageSystemTaskListInput,
  AiImageSystemTaskSummary,
  AiImageTaskError,
  AiImageTaskExportRequest,
  AiImageTaskExportSelection
} from '../../shared/types/ai'
import {
  eventMayChangeImageTaskGroup,
  imageTaskRetryRisk,
  mergeImageTaskEvent
} from '../components/ai-image-tasks/state'
import {
  createAiImageTasksCoordinator,
  startAiImageTaskLiveSync
} from '../components/ai-image-tasks/useAiImageTasksViewModel'

const baseArtifact: AiImageArtifact = {
  artifactId: 'artifact-1',
  attachmentId: 'attachment-1',
  mimeType: 'image/png',
  size: 10,
  sha256: 'sha-1',
  createdAt: '2026-08-01T00:00:00.000Z'
}

function systemTaskSummary(
  overrides: Partial<AiImageSystemTaskSummary> = {}
): AiImageSystemTaskSummary {
  return {
    taskId: 'task-1',
    request: {
      operation: 'generate',
      model: 'image-model',
      inputCount: 1
    },
    state: 'running',
    revision: 4,
    progress: 0.2,
    artifacts: [baseArtifact],
    billed: 'no',
    downloadAttempt: 0,
    recoveryAction: 'none',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:01.000Z',
    ownerPluginId: 'plugin.example',
    providerId: 'provider.example',
    profileId: 'profile.example',
    profileVersion: '1.0.0',
    bindingId: 'binding.example',
    adapter: { id: 'adapter.example', version: '2.0.0' },
    ...overrides
  }
}

describe('AI image task event state', () => {
  it('merges progress events without losing system metadata', () => {
    const current = systemTaskSummary()
    const merged = mergeImageTaskEvent(current, {
      eventId: 'event-5',
      taskId: current.taskId,
      revision: 5,
      type: 'progress',
      state: 'running',
      progress: 0.7,
      timestamp: 2
    })

    assert.equal(merged.progress, 0.7)
    assert.equal(merged.revision, 5)
    assert.equal(merged.ownerPluginId, 'plugin.example')
    assert.deepEqual(merged.adapter, {
      id: 'adapter.example',
      version: '2.0.0'
    })
  })

  it('ignores an event whose revision is not newer', () => {
    const current = systemTaskSummary({ revision: 8, progress: 0.8 })

    const merged = mergeImageTaskEvent(current, {
      eventId: 'event-7',
      taskId: current.taskId,
      revision: 7,
      type: 'progress',
      state: 'running',
      progress: 0.1,
      timestamp: 3
    })

    assert.equal(merged, current)
    assert.equal(merged.progress, 0.8)
  })

  it('adds a new artifact and replaces a newer copy of an existing artifact', () => {
    const current = systemTaskSummary()
    const addedArtifact: AiImageArtifact = {
      artifactId: 'artifact-2',
      attachmentId: 'attachment-2',
      mimeType: 'image/webp',
      size: 20,
      sha256: 'sha-2',
      createdAt: '2026-08-01T00:00:02.000Z'
    }
    const added = mergeImageTaskEvent(current, {
      eventId: 'event-5',
      taskId: current.taskId,
      revision: 5,
      type: 'artifact_ready',
      state: 'downloading',
      artifact: addedArtifact,
      timestamp: 4
    })

    assert.deepEqual(added.artifacts, [baseArtifact, addedArtifact])

    const replacement = { ...baseArtifact, size: 99, sha256: 'sha-new' }
    const replaced = mergeImageTaskEvent(added, {
      eventId: 'event-6',
      taskId: current.taskId,
      revision: 6,
      type: 'artifact_ready',
      state: 'downloading',
      artifact: replacement,
      timestamp: 5
    })

    assert.deepEqual(replaced.artifacts, [replacement, addedArtifact])
  })

  it('publishes the newest terminal error', () => {
    const previousError: AiImageTaskError = {
      code: 'poll_failed',
      phase: 'poll',
      message: 'old public message',
      retryable: true,
      billed: 'no'
    }
    const terminalError: AiImageTaskError = {
      code: 'provider_unavailable',
      phase: 'poll',
      message: 'provider is temporarily unavailable',
      retryable: true,
      billed: 'unknown'
    }
    const current = systemTaskSummary({ error: previousError })
    const merged = mergeImageTaskEvent(current, {
      eventId: 'event-5',
      taskId: current.taskId,
      revision: 5,
      type: 'terminal',
      state: 'failed',
      error: terminalError,
      timestamp: 6
    })

    assert.equal(merged.state, 'failed')
    assert.deepEqual(merged.error, terminalError)
  })
})

describe('AI image task filters and retry risk', () => {
  it('classifies events that can move a task out of the current group', () => {
    assert.equal(eventMayChangeImageTaskGroup('active', 'completed'), true)
    assert.equal(eventMayChangeImageTaskGroup('active', 'running'), false)
    assert.equal(eventMayChangeImageTaskGroup('completed', 'completed'), false)
    assert.equal(eventMayChangeImageTaskGroup('failed_or_blocked', 'cancelled'), false)
    assert.equal(eventMayChangeImageTaskGroup('billing_risk', 'unknown'), false)
    assert.equal(eventMayChangeImageTaskGroup('all', 'completed'), false)
  })

  it('requires confirmation for ambiguous retry billing states', () => {
    assert.equal(
      imageTaskRetryRisk(systemTaskSummary({ state: 'unknown', billed: 'no' })),
      'high'
    )
    assert.equal(
      imageTaskRetryRisk(systemTaskSummary({ state: 'failed', billed: 'unknown' })),
      'high'
    )
    assert.equal(
      imageTaskRetryRisk(systemTaskSummary({
        state: 'failed',
        billed: 'no',
        error: {
          code: 'submit_ambiguous',
          phase: 'submit',
          message: 'submission outcome is unknown',
          retryable: true,
          billed: 'no'
        }
      })),
      'high'
    )
    assert.equal(
      imageTaskRetryRisk(systemTaskSummary({ state: 'failed', billed: 'no' })),
      'normal'
    )
  })
})

class FakeEventTarget {
  visibilityState: DocumentVisibilityState = 'visible'
  private listeners = new Map<string, Set<() => void>>()

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? new Set<() => void>()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatch(type: string): void {
    this.listeners.get(type)?.forEach((listener) => listener())
  }
}

function nextMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve())
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

class FakeScheduler {
  private nextId = 1
  private timeouts = new Map<number, { callback: () => void; delay: number }>()
  private intervals = new Map<number, { callback: () => void; delay: number }>()

  setTimeout(callback: () => void, delay: number): number {
    const id = this.nextId++
    this.timeouts.set(id, { callback, delay })
    return id
  }

  clearTimeout(id: number): void {
    this.timeouts.delete(id)
  }

  setInterval(callback: () => void, delay: number): number {
    const id = this.nextId++
    this.intervals.set(id, { callback, delay })
    return id
  }

  clearInterval(id: number): void {
    this.intervals.delete(id)
  }

  runTimeout(delay: number): void {
    const entry = [...this.timeouts.entries()].find(
      ([, timeout]) => timeout.delay === delay
    )
    assert.ok(entry, `expected a ${delay}ms timeout`)
    this.timeouts.delete(entry[0])
    entry[1].callback()
  }
}

function systemTaskDetail(
  taskId: string,
  overrides: Partial<AiImageSystemTaskDetail> = {}
): AiImageSystemTaskDetail {
  return {
    ...systemTaskSummary({ taskId }),
    cancelExpectation: {
      scope: 'local',
      remoteMayContinue: true
    },
    sourceExport: {
      available: false,
      urlCount: 0,
      unavailableReason: 'task_not_completed'
    },
    ...overrides
  }
}

describe('AI image task live sync lifecycle', () => {
  it('subscribes after installing the event listener and cleans up refresh sources', async () => {
    const effects: string[] = []
    const intervalDelays: number[] = []
    const clearedIntervals: number[] = []
    const windowTarget = new FakeEventTarget()
    const documentTarget = new FakeEventTarget()
    let intervalCallback: (() => void) | undefined

    const cleanup = startAiImageTaskLiveSync({
      tasks: {
        onEvent: () => {
          effects.push('onEvent')
          return () => effects.push('offEvent')
        },
        subscribe: async () => {
          effects.push('subscribe')
          return { subscriptionId: 'subscription-1', snapshots: [] }
        },
        unsubscribe: async ({ subscriptionId }) => {
          effects.push(`unsubscribe:${subscriptionId}`)
        }
      },
      onTaskEvent: () => {},
      refresh: async () => {
        effects.push('refresh')
      },
      setDegraded: (degraded) => effects.push(`degraded:${degraded}`),
      windowTarget,
      documentTarget,
      timers: {
        setInterval: (callback, delay) => {
          intervalCallback = callback
          intervalDelays.push(delay)
          return 11
        },
        clearInterval: (timer) => clearedIntervals.push(timer)
      }
    })

    await nextMicrotasks()
    assert.deepEqual(effects.slice(0, 3), ['onEvent', 'subscribe', 'refresh'])
    assert.deepEqual(intervalDelays, [30_000])

    intervalCallback?.()
    windowTarget.dispatch('focus')
    documentTarget.visibilityState = 'hidden'
    documentTarget.dispatch('visibilitychange')
    documentTarget.visibilityState = 'visible'
    documentTarget.dispatch('visibilitychange')
    await nextMicrotasks()
    assert.equal(effects.filter((effect) => effect === 'refresh').length, 4)

    cleanup()
    await nextMicrotasks()
    assert.deepEqual(clearedIntervals, [11])
    assert.ok(effects.includes('offEvent'))
    assert.ok(effects.includes('unsubscribe:subscription-1'))

    windowTarget.dispatch('focus')
    documentTarget.dispatch('visibilitychange')
    await nextMicrotasks()
    assert.equal(effects.filter((effect) => effect === 'refresh').length, 4)
  })

  it('falls back to a 15 second refresh cycle when subscription fails', async () => {
    const intervalDelays: number[] = []
    const degradedStates: boolean[] = []
    let refreshCount = 0

    const cleanup = startAiImageTaskLiveSync({
      tasks: {
        onEvent: () => () => {},
        subscribe: async () => {
          throw new Error('subscription unavailable')
        },
        unsubscribe: async () => {}
      },
      onTaskEvent: () => {},
      refresh: async () => {
        refreshCount += 1
      },
      setDegraded: (degraded) => degradedStates.push(degraded),
      windowTarget: new FakeEventTarget(),
      documentTarget: new FakeEventTarget(),
      timers: {
        setInterval: (_callback, delay) => {
          intervalDelays.push(delay)
          return 12
        },
        clearInterval: () => {}
      }
    })

    await nextMicrotasks()
    assert.deepEqual(degradedStates, [true])
    assert.deepEqual(intervalDelays, [15_000])
    assert.equal(refreshCount, 1)
    cleanup()
  })
})

function createCoordinatorHarness() {
  const scheduler = new FakeScheduler()
  const windowTarget = new FakeEventTarget()
  const documentTarget = new FakeEventTarget()
  const listCalls: Array<AiImageSystemTaskListInput | undefined> = []
  const listDeferreds: Array<Deferred<{
    tasks: AiImageSystemTaskSummary[]
    nextCursor?: string
  }>> = []
  const detailDeferreds = new Map<
    string,
    Deferred<AiImageSystemTaskDetail | null>
  >()
  const eventDeferreds = new Map<
    string,
    Deferred<{ events: []; nextCursor?: string }>
  >()
  const previewDeferreds = new Map<
    string,
    Deferred<{
      artifactId: string
      mimeType: 'image/webp'
      dataUrl: string
    }>
  >()
  const cancelCalls: Array<{ taskId: string }> = []
  const retryCalls: Array<{
    taskId: string
    confirmBillableRisk?: boolean
  }> = []
  const previewExportCalls: AiImageTaskExportSelection[] = []
  const exportArchiveCalls: AiImageTaskExportRequest[] = []
  const unsubscribeCalls: Array<{ subscriptionId: string }> = []
  const subscribeDeferred = deferred<{
    subscriptionId: string
    snapshots: []
  }>()

  const coordinator = createAiImageTasksCoordinator({
    tasks: {
      onEvent: () => () => {},
      subscribe: () => subscribeDeferred.promise,
      unsubscribe: async (input) => {
        unsubscribeCalls.push(input)
      },
      cancel: async (input) => {
        cancelCalls.push(input)
        return systemTaskSummary({ taskId: input.taskId, revision: 9 })
      },
      retry: async (input) => {
        retryCalls.push(input)
        if (input.taskId === 'task-resume') {
          return {
            task: systemTaskSummary({
              taskId: input.taskId,
              state: 'running',
              revision: 9
            }),
            createdNewTask: false
          }
        }
        return {
          task: systemTaskSummary({ taskId: `${input.taskId}-retry` }),
          createdNewTask: true
        }
      }
    },
    systemTasks: {
      list: (input) => {
        listCalls.push(input)
        const result = deferred<{
          tasks: AiImageSystemTaskSummary[]
          nextCursor?: string
        }>()
        listDeferreds.push(result)
        return result.promise
      },
      getDetail: ({ taskId }) => {
        const result = deferred<AiImageSystemTaskDetail | null>()
        detailDeferreds.set(taskId, result)
        return result.promise
      },
      listEvents: ({ taskId }) => {
        const result = deferred<{ events: []; nextCursor?: string }>()
        eventDeferreds.set(taskId, result)
        return result.promise
      },
      getArtifactPreview: ({ taskId, artifactId }) => {
        const result = deferred<{
          artifactId: string
          mimeType: 'image/webp'
          dataUrl: string
        }>()
        previewDeferreds.set(`${taskId}/${artifactId}`, result)
        return result.promise
      },
      previewExport: async (selection) => {
        previewExportCalls.push(selection)
        return {
          taskCount: 1,
          artifactCount: 1,
          sourceUrlCount: 0,
          unavailableSourceTaskCount: 0,
          missingTaskIds: [],
          sensitiveKinds: ['prompt']
        }
      },
      exportArchive: async (request) => {
        exportArchiveCalls.push(request)
        return {
          cancelled: false,
          fileName: 'tasks.zip',
          taskCount: 1,
          artifactCount: 1,
          bytesWritten: 100
        }
      }
    },
    scheduler,
    windowTarget,
    documentTarget
  })

  return {
    coordinator,
    scheduler,
    listCalls,
    listDeferreds,
    detailDeferreds,
    eventDeferreds,
    previewDeferreds,
    cancelCalls,
    retryCalls,
    previewExportCalls,
    exportArchiveCalls,
    unsubscribeCalls,
    subscribeDeferred
  }
}

describe('AI image task view model coordinator', () => {
  it('keeps the applied page when raw query changes back before debounce', async () => {
    const harness = createCoordinatorHarness()
    harness.coordinator.actions.setQuery('A')
    harness.scheduler.runTimeout(300)
    harness.listDeferreds[0].resolve({
      tasks: [systemTaskSummary({ taskId: 'task-A' })],
      nextCursor: 'cursor-A'
    })
    await nextMicrotasks()
    harness.coordinator.selection.toggle('task-A')

    harness.coordinator.actions.setQuery('B')
    harness.coordinator.actions.setQuery('A')

    assert.equal(harness.coordinator.getSnapshot().list.nextCursor, 'cursor-A')
    assert.deepEqual(
      [...harness.coordinator.getSnapshot().selection.taskIds],
      ['task-A']
    )
    assert.equal(harness.listCalls.length, 1)
  })

  it('applies a debounced query as a fresh first-page request', async () => {
    const harness = createCoordinatorHarness()
    const initial = harness.coordinator.actions.refresh()
    harness.listDeferreds[0].resolve({
      tasks: [systemTaskSummary()],
      nextCursor: 'cursor-old'
    })
    await initial
    harness.coordinator.selection.toggle('task-1')

    harness.coordinator.actions.setQuery('new query')
    assert.equal(
      harness.coordinator.getSnapshot().list.nextCursor,
      'cursor-old'
    )
    assert.equal(harness.coordinator.getSnapshot().selection.taskIds.size, 1)

    harness.scheduler.runTimeout(300)
    assert.equal(harness.coordinator.getSnapshot().list.nextCursor, undefined)
    assert.equal(harness.coordinator.getSnapshot().selection.taskIds.size, 0)
    assert.deepEqual(harness.listCalls[1], {
      group: 'all',
      query: 'new query',
      limit: 50
    })
    harness.listDeferreds[1].resolve({ tasks: [], nextCursor: undefined })
    await nextMicrotasks()
  })

  it('gives first-page refresh priority over loadMore in both start orders', async () => {
    const harness = createCoordinatorHarness()
    const initial = harness.coordinator.actions.refresh()
    harness.listDeferreds[0].resolve({
      tasks: [systemTaskSummary({ taskId: 'old-task' })],
      nextCursor: 'cursor-old'
    })
    await initial

    const refresh = harness.coordinator.actions.refresh()
    await harness.coordinator.actions.loadMore()
    assert.equal(harness.listCalls.length, 2)
    harness.listDeferreds[1].resolve({
      tasks: [systemTaskSummary({ taskId: 'fresh-task' })],
      nextCursor: 'cursor-fresh'
    })
    await refresh
    assert.deepEqual(
      harness.coordinator.getSnapshot().list.tasks.map((task) => task.taskId),
      ['fresh-task']
    )

    const loadMore = harness.coordinator.actions.loadMore()
    assert.deepEqual(harness.listCalls[2], {
      group: 'all',
      limit: 50,
      cursor: 'cursor-fresh'
    })
    const newestRefresh = harness.coordinator.actions.refresh()
    harness.listDeferreds[3].resolve({
      tasks: [systemTaskSummary({ taskId: 'newest-task' })]
    })
    await newestRefresh
    harness.listDeferreds[2].resolve({
      tasks: [systemTaskSummary({ taskId: 'stale-append' })]
    })
    await loadMore
    assert.deepEqual(
      harness.coordinator.getSnapshot().list.tasks.map((task) => task.taskId),
      ['newest-task']
    )
  })

  it('isolates stale detail and individual preview results', async () => {
    const harness = createCoordinatorHarness()
    const oldArtifact = { ...baseArtifact, artifactId: 'artifact-old' }
    harness.coordinator.actions.selectTask('task-old')
    harness.detailDeferreds.get('task-old')?.resolve(
      systemTaskDetail('task-old', { artifacts: [oldArtifact] })
    )
    harness.eventDeferreds.get('task-old')?.resolve({ events: [] })
    await nextMicrotasks()
    assert.ok(harness.previewDeferreds.has('task-old/artifact-old'))

    const goodArtifact = { ...baseArtifact, artifactId: 'artifact-good' }
    const badArtifact = { ...baseArtifact, artifactId: 'artifact-bad' }
    harness.coordinator.actions.selectTask('task-new')
    harness.detailDeferreds.get('task-new')?.resolve(
      systemTaskDetail('task-new', {
        artifacts: [goodArtifact, badArtifact]
      })
    )
    harness.eventDeferreds.get('task-new')?.resolve({ events: [] })
    await nextMicrotasks()
    harness.previewDeferreds.get('task-new/artifact-good')?.resolve({
      artifactId: 'artifact-good',
      mimeType: 'image/webp',
      dataUrl: 'data:image/webp;base64,good'
    })
    harness.previewDeferreds
      .get('task-new/artifact-bad')
      ?.reject(new Error('preview unavailable'))
    await nextMicrotasks()

    harness.previewDeferreds.get('task-old/artifact-old')?.resolve({
      artifactId: 'artifact-old',
      mimeType: 'image/webp',
      dataUrl: 'data:image/webp;base64,old'
    })
    await nextMicrotasks()

    const detail = harness.coordinator.getSnapshot().detail
    assert.equal(detail.task?.taskId, 'task-new')
    assert.equal(
      detail.previews['artifact-good'].preview?.dataUrl,
      'data:image/webp;base64,good'
    )
    assert.equal(detail.previews['artifact-bad'].preview, null)
    assert.equal(detail.previews['artifact-old'], undefined)
  })

  it('unsubscribes a late subscription without refreshing after cleanup', async () => {
    const harness = createCoordinatorHarness()
    const cleanup = harness.coordinator.start()
    cleanup()

    harness.subscribeDeferred.resolve({
      subscriptionId: 'late-subscription',
      snapshots: []
    })
    await nextMicrotasks()

    assert.deepEqual(harness.unsubscribeCalls, [
      { subscriptionId: 'late-subscription' }
    ])
    assert.equal(harness.listCalls.length, 0)
    assert.equal(harness.coordinator.getSnapshot().list.degraded, false)
  })

  it('forwards exact task and export action payloads', async () => {
    const harness = createCoordinatorHarness()
    const initial = harness.coordinator.actions.refresh()
    harness.listDeferreds[0].resolve({
      tasks: [systemTaskSummary({
        taskId: 'task-risk',
        state: 'unknown',
        billed: 'unknown'
      })]
    })
    await initial
    assert.equal(harness.retryCalls.length, 0)

    await harness.coordinator.actions.cancelTask('task-risk')
    await harness.coordinator.actions.retryTask('task-risk')
    await harness.coordinator.actions.retryTask('task-risk', true)
    const selection = {
      scope: { kind: 'selected' as const, taskIds: ['task-risk'] },
      contents: {
        prompt: true,
        base64: false,
        sourceUrls: false,
        imageBinary: true
      }
    }
    await harness.coordinator.actions.previewExport(selection)
    const request = { ...selection, confirmSensitive: true }
    await harness.coordinator.actions.exportArchive(request)

    assert.deepEqual(harness.cancelCalls, [{ taskId: 'task-risk' }])
    assert.deepEqual(harness.retryCalls, [
      { taskId: 'task-risk' },
      { taskId: 'task-risk', confirmBillableRisk: true }
    ])
    assert.deepEqual(harness.previewExportCalls, [selection])
    assert.deepEqual(harness.exportArchiveCalls, [request])
  })

  it('restores the original task when retry does not create a new task', async () => {
    const harness = createCoordinatorHarness()
    const initial = harness.coordinator.actions.refresh()
    harness.listDeferreds[0].resolve({
      tasks: [systemTaskSummary({
        taskId: 'task-resume',
        state: 'safe_to_retry',
        revision: 4
      })]
    })
    await initial

    const result = await harness.coordinator.actions.retryTask('task-resume')

    assert.equal(result.createdNewTask, false)
    assert.equal(result.task.taskId, 'task-resume')
    assert.equal(
      harness.coordinator.getSnapshot().list.tasks[0].state,
      'running'
    )
    assert.equal(harness.coordinator.getSnapshot().detail.loading, false)
    assert.deepEqual(harness.retryCalls, [{ taskId: 'task-resume' }])

    harness.listDeferreds[1].resolve({
      tasks: [systemTaskSummary({
        taskId: 'task-resume',
        state: 'running',
        revision: 9
      })]
    })
    await new Promise((resolve) => setImmediate(resolve))
  })
})
