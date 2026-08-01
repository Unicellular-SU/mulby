import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  AiImageArtifact,
  AiImageSystemTaskSummary,
  AiImageTaskError
} from '../../shared/types/ai'
import {
  eventMayChangeImageTaskGroup,
  imageTaskRetryRisk,
  mergeImageTaskEvent
} from '../components/ai-image-tasks/state'
import { startAiImageTaskLiveSync } from '../components/ai-image-tasks/useAiImageTasksViewModel'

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
