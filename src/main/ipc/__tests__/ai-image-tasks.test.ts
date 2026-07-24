import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  registerImageTaskHandlers,
  resolveImageOwner
} from '../ai-image-tasks'

interface FakeSender {
  send: (channel: string, payload: unknown) => void
  once: (event: string, listener: () => void) => void
}

function sender(): FakeSender {
  return {
    send: () => undefined,
    once: () => undefined
  }
}

describe('AI image task IPC ownership', () => {
  it('maps trusted callers to stable owner buckets and rejects unknown windows', () => {
    assert.equal(
      resolveImageOwner({ source: 'plugin', pluginId: 'a' }),
      'a'
    )
    assert.equal(resolveImageOwner({ source: 'app' }), '__app__')
    assert.throws(
      () => resolveImageOwner({ source: 'untrusted' }),
      /Access denied/
    )
  })

  it('scopes task reads to plugins while allowing the app to administer all tasks', async () => {
    const handlers = new Map<
      string,
      (
        event: { sender: FakeSender },
        input: unknown
      ) => unknown | Promise<unknown>
    >()
    const tasks = new Map([
      ['a-task', { taskId: 'a-task', owner: 'a' }],
      ['b-task', { taskId: 'b-task', owner: 'b' }]
    ])
    let caller: Parameters<typeof resolveImageOwner>[0] = {
      source: 'plugin',
      pluginId: 'a'
    }

    registerImageTaskHandlers({
      ipc: {
        handle(channel, handler) {
          handlers.set(channel, handler)
        }
      },
      resolveCaller: () => caller,
      getPlatform: () => ({
        describe: async () => ({ providerId: 'p' }) as never,
        validate: async () => ({ valid: true }) as never,
        worker: { wake: () => undefined },
        tasks: {
          submit: async () => ({}) as never,
          get(taskId: string, owner: { ownerPluginId: string }) {
            const task = tasks.get(taskId)
            if (!task) return null
            return owner.ownerPluginId === '__app__' ||
              task.owner === owner.ownerPluginId
              ? (task as never)
              : null
          },
          list: () => [],
          cancel: async () => ({}) as never,
          retry: async () => ({}) as never,
          subscribe: () => ({
            subscriptionId: 'sub',
            snapshots: []
          }),
          unsubscribe: () => undefined
        }
      })
    })

    const get = handlers.get('ai:images:tasks:get')
    assert.ok(get)
    assert.deepEqual(
      await get({ sender: sender() }, { taskId: 'a-task' }),
      { taskId: 'a-task', owner: 'a' }
    )
    assert.equal(
      await get({ sender: sender() }, { taskId: 'b-task' }),
      null
    )

    caller = { source: 'app' }
    assert.deepEqual(
      await get({ sender: sender() }, { taskId: 'b-task' }),
      { taskId: 'b-task', owner: 'b' }
    )
  })
})
