import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createAiApi } from '../ai'

describe('preload AI image task API', () => {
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
