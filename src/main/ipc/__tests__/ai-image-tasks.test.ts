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

  it('uses an opaque composite cursor so equal-millisecond tasks are not skipped', async () => {
    const handlers = new Map<
      string,
      (
        event: { sender: FakeSender },
        input: unknown
      ) => unknown | Promise<unknown>
    >()
    const listedInputs: Array<Record<string, unknown>> = []
    const createdAt = new Date(1_000).toISOString()
    const allTasks = [
      { taskId: 'task-b', createdAt },
      { taskId: 'task-a', createdAt }
    ]
    registerImageTaskHandlers({
      ipc: {
        handle(channel, handler) {
          handlers.set(channel, handler)
        }
      },
      resolveCaller: () => ({ source: 'plugin', pluginId: 'a' }),
      getPlatform: () => ({
        describe: async () => ({ providerId: 'p' }) as never,
        validate: async () => ({ valid: true }) as never,
        worker: { wake: () => undefined },
        tasks: {
          submit: async () => ({}) as never,
          get: () => null,
          list(input: Record<string, unknown>) {
            listedInputs.push(input)
            return input.beforeTaskId ? [allTasks[1]] : [allTasks[0]]
          },
          cancel: async () => ({}) as never,
          retry: async () => ({}) as never,
          subscribe: () => ({
            subscriptionId: 'sub',
            snapshots: []
          }),
          unsubscribe: () => undefined
        }
      } as never)
    })
    const list = handlers.get('ai:images:tasks:list')
    assert.ok(list)
    const first = (await list(
      { sender: sender() },
      { limit: 1 }
    )) as { tasks: typeof allTasks; nextCursor?: string }
    assert.ok(first.nextCursor)
    assert.equal(Number.isFinite(Number(first.nextCursor)), false)
    const second = (await list(
      { sender: sender() },
      { limit: 1, cursor: first.nextCursor }
    )) as { tasks: typeof allTasks }
    assert.deepEqual(
      second.tasks.map((task) => task.taskId),
      ['task-a']
    )
    assert.equal(listedInputs[1].beforeCreatedAt, 1_000)
    assert.equal(listedInputs[1].beforeTaskId, 'task-b')
  })
})
