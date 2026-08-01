import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createAiApi } from '../ai'

describe('preload AI image task API', () => {
  it('routes system task methods through their fixed IPC channels', async () => {
    const invokes: Array<{ channel: string; input: unknown }> = []
    const ipcRenderer = {
      invoke: async (channel: string, input: unknown) => {
        invokes.push({ channel, input })
        return undefined
      },
      on: () => ipcRenderer,
      removeListener: () => ipcRenderer
    }

    const api = createAiApi(ipcRenderer as never)
    const systemTasks = api.images.systemTasks
    assert.equal(typeof systemTasks.list, 'function')
    assert.equal(typeof systemTasks.getDetail, 'function')
    assert.equal(typeof systemTasks.listEvents, 'function')
    assert.equal(typeof systemTasks.getArtifactPreview, 'function')
    assert.equal(typeof systemTasks.previewExport, 'function')
    assert.equal(typeof systemTasks.exportArchive, 'function')

    await systemTasks.list({ group: 'active', query: 'manga' })
    await systemTasks.getDetail({ taskId: 'task-1' })
    await systemTasks.listEvents({ taskId: 'task-1', cursor: 'cursor-1', limit: 5 })
    await systemTasks.getArtifactPreview({ taskId: 'task-1', artifactId: 'artifact-1' })
    const selection = {
      scope: { kind: 'selected' as const, taskIds: ['task-1'] },
      contents: {
        prompt: false,
        base64: false,
        sourceUrls: false,
        imageBinary: false
      }
    }
    const exportRequest = { ...selection, confirmSensitive: true }
    await systemTasks.previewExport(selection)
    await systemTasks.exportArchive(exportRequest)
    assert.equal('destinationPath' in exportRequest, false)

    assert.deepEqual(invokes, [
      {
        channel: 'ai:images:system-tasks:list',
        input: { group: 'active', query: 'manga' }
      },
      {
        channel: 'ai:images:system-tasks:get-detail',
        input: { taskId: 'task-1' }
      },
      {
        channel: 'ai:images:system-tasks:list-events',
        input: { taskId: 'task-1', cursor: 'cursor-1', limit: 5 }
      },
      {
        channel: 'ai:images:system-tasks:artifact-preview',
        input: { taskId: 'task-1', artifactId: 'artifact-1' }
      },
      {
        channel: 'ai:images:system-tasks:preview-export',
        input: selection
      },
      {
        channel: 'ai:images:system-tasks:export-archive',
        input: exportRequest
      }
    ])
  })

  it('routes task calls and cleans up its single shared event listener', async () => {
    const invokes: Array<{ channel: string; input: unknown }> = []
    const listeners = new Map<
      string,
      (...args: unknown[]) => void
    >()
    let onCalls = 0
    let removeCalls = 0
    const ipcRenderer = {
      invoke: async (channel: string, input: unknown) => {
        invokes.push({ channel, input })
        if (channel === 'ai:images:tasks:subscribe') {
          return { subscriptionId: 'sub-1', snapshots: [] }
        }
        return undefined
      },
      on(channel: string, listener: (...args: unknown[]) => void) {
        onCalls += 1
        listeners.set(channel, listener)
        return this
      },
      removeListener(
        channel: string,
        listener: (...args: unknown[]) => void
      ) {
        removeCalls += 1
        assert.equal(listeners.get(channel), listener)
        listeners.delete(channel)
        return this
      }
    }

    const api = createAiApi(ipcRenderer as never)
    const listAvailableProfiles = (
      api.images as unknown as {
        profiles?: { listAvailable?: () => Promise<string[]> }
      }
    ).profiles?.listAvailable
    assert.equal(typeof listAvailableProfiles, 'function')
    await listAvailableProfiles?.()
    const received: unknown[] = []
    const unsubscribe = api.images.tasks!.onEvent((event) => {
      received.push(event)
    })
    await api.images.tasks!.subscribe({ clientTag: 'chapter-1' })

    const event = {
      eventId: 'e-1',
      taskId: 't-1',
      revision: 1,
      type: 'progress',
      state: 'running',
      timestamp: 1
    }
    listeners.get('ai:images:tasks:event')?.({}, event)
    unsubscribe()

    assert.deepEqual(received, [event])
    assert.equal(onCalls, 1)
    assert.equal(removeCalls, 1)
    assert.deepEqual(invokes, [
      {
        channel: 'ai:images:profiles:list',
        input: undefined
      },
      {
        channel: 'ai:images:tasks:subscribe',
        input: { clientTag: 'chapter-1' }
      }
    ])
  })
})
