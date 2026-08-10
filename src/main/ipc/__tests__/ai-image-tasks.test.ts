import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import {
  registerImageTaskHandlers,
  resolveImageOwner
} from '../ai-image-tasks'

interface FakeSender {
  send: (channel: string, payload: unknown) => void
  once: (event: 'destroyed', listener: () => void) => unknown
  removeListener?: (event: 'destroyed', listener: () => void) => unknown
}

function sender(): FakeSender {
  return {
    send: () => undefined,
    once: () => undefined
  }
}

describe('AI image task IPC ownership', () => {
  it('guards image task export before opening a save dialog and returns only safe export metadata', async () => {
    const handlers = new Map<
      string,
      (
        event: { sender: FakeSender },
        input: unknown
      ) => unknown | Promise<unknown>
    >()
    let caller: Parameters<typeof resolveImageOwner>[0] = {
      source: 'plugin',
      pluginId: 'manga'
    }
    let showDialogResult: string | null = null
    const showDialogCalls: Array<{ sender: FakeSender; defaultFileName: string }> = []
    const previewCalls: unknown[] = []
    const exportCalls: Array<{ request: unknown; destinationPath: string }> = []
    let getPlatformCalls = 0
    const selection = {
      scope: { kind: 'selected' as const, taskIds: ['task-1'] },
      contents: {
        prompt: false,
        base64: false,
        sourceUrls: false,
        imageBinary: false
      }
    }
    const exportRequest = {
      ...selection,
      confirmSensitive: true
    }

    registerImageTaskHandlers({
      ipc: {
        handle(channel, handler) {
          handlers.set(channel, handler)
        }
      },
      resolveCaller: () => caller,
      showExportSaveDialog: async (dialogSender, defaultFileName) => {
        showDialogCalls.push({ sender: dialogSender, defaultFileName })
        return showDialogResult
      },
      getPlatform: () => {
        getPlatformCalls += 1
        return {
          systemTasks: {
            list: () => ({ tasks: [] }),
            getDetail: () => null,
            listEvents: () => ({ events: [] }),
            getArtifactPreview: async () => ({}) as never,
            previewExport(input: unknown) {
              previewCalls.push(input)
              return {
                taskCount: 1,
                artifactCount: 2,
                sourceUrlCount: 0,
                unavailableSourceTaskCount: 0,
                missingTaskIds: [],
                sensitiveKinds: []
              }
            },
            exportArchiveTo: async (request: unknown, destinationPath: string) => {
              exportCalls.push({ request, destinationPath })
              return { taskCount: 1, artifactCount: 2, bytesWritten: 42 }
            }
          }
        } as never
      }
    })

    const previewExport = handlers.get('ai:images:system-tasks:preview-export')
    const exportArchive = handlers.get('ai:images:system-tasks:export-archive')
    assert.ok(previewExport)
    assert.ok(exportArchive)

    await assert.rejects(
      async () => await previewExport({ sender: sender() }, selection),
      /system UI/
    )
    await assert.rejects(
      async () => await exportArchive({ sender: sender() }, exportRequest),
      /system UI/
    )
    assert.deepEqual(previewCalls, [])
    assert.equal(showDialogCalls.length, 0)
    assert.deepEqual(exportCalls, [])
    assert.equal(getPlatformCalls, 0)

    caller = { source: 'untrusted' }
    await assert.rejects(
      async () => await previewExport({ sender: sender() }, selection),
      /system UI/
    )
    await assert.rejects(
      async () => await exportArchive({ sender: sender() }, exportRequest),
      /system UI/
    )
    assert.deepEqual(previewCalls, [])
    assert.equal(showDialogCalls.length, 0)
    assert.deepEqual(exportCalls, [])
    assert.equal(getPlatformCalls, 0)

    caller = { source: 'app' }
    const sensitiveRequest = {
      ...exportRequest,
      contents: { ...selection.contents, prompt: true },
      confirmSensitive: false
    }
    await assert.rejects(
      async () => await exportArchive({ sender: sender() }, sensitiveRequest),
      /requires confirmation/
    )
    assert.equal(showDialogCalls.length, 0)
    assert.deepEqual(exportCalls, [])
    assert.equal(getPlatformCalls, 0)

    assert.deepEqual(
      await exportArchive({ sender: sender() }, exportRequest),
      { cancelled: true }
    )
    assert.deepEqual(exportCalls, [])
    assert.equal(getPlatformCalls, 0)

    showDialogResult = '/chosen/mulby-ai-image-tasks.zip'
    const result = await exportArchive({ sender: sender() }, exportRequest)
    assert.deepEqual(exportCalls, [{
      request: exportRequest,
      destinationPath: '/chosen/mulby-ai-image-tasks.zip'
    }])
    assert.equal('destinationPath' in exportRequest, false)
    assert.deepEqual(result, {
      cancelled: false,
      fileName: 'mulby-ai-image-tasks.zip',
      taskCount: 1,
      artifactCount: 2,
      bytesWritten: 42
    })
    assert.equal(JSON.stringify(result).includes('/chosen/'), false)
    assert.match(showDialogCalls[0].defaultFileName, /^mulby-ai-image-tasks-\d{8}-\d{6}\.zip$/)
  })

  it('rejects non-app callers from system task data and forwards app list filters', async () => {
    const handlers = new Map<
      string,
      (
        event: { sender: FakeSender },
        input: unknown
      ) => unknown | Promise<unknown>
    >()
    const systemListInputs: unknown[] = []
    let getPlatformCalls = 0
    const systemTaskCalls = new Map<string, number>()
    const countSystemTaskCall = (method: string) => {
      systemTaskCalls.set(
        method,
        (systemTaskCalls.get(method) || 0) + 1
      )
    }
    let caller: Parameters<typeof resolveImageOwner>[0] = {
      source: 'plugin',
      pluginId: 'manga'
    }
    registerImageTaskHandlers({
      ipc: {
        handle(channel, handler) {
          handlers.set(channel, handler)
        }
      },
      resolveCaller: () => caller,
      showExportSaveDialog: async () => null,
      getPlatform: () => {
        getPlatformCalls += 1
        return {
          systemTasks: {
            list(input: unknown) {
              countSystemTaskCall('list')
              systemListInputs.push(input)
              return { tasks: [] }
            },
            getDetail: () => {
              countSystemTaskCall('get-detail')
              return null
            },
            listEvents: () => {
              countSystemTaskCall('list-events')
              return { events: [] }
            },
            getArtifactPreview: async () => {
              countSystemTaskCall('artifact-preview')
              return {}
            }
          }
        } as never
      }
    })

    for (const channel of [
      'ai:images:system-tasks:list',
      'ai:images:system-tasks:get-detail',
      'ai:images:system-tasks:list-events',
      'ai:images:system-tasks:artifact-preview'
    ]) {
      const handler = handlers.get(channel)
      assert.ok(handler)
      getPlatformCalls = 0
      systemTaskCalls.clear()
      await assert.rejects(
        async () => await handler({ sender: sender() }, {}),
        /system UI/
      )
      assert.equal(getPlatformCalls, 0)
      assert.equal(systemTaskCalls.size, 0)

      caller = { source: 'untrusted' }
      getPlatformCalls = 0
      systemTaskCalls.clear()
      await assert.rejects(
        async () => await handler({ sender: sender() }, {}),
        /system UI/
      )
      assert.equal(getPlatformCalls, 0)
      assert.equal(systemTaskCalls.size, 0)
      caller = { source: 'plugin', pluginId: 'manga' }
    }

    caller = { source: 'app' }
    const list = handlers.get('ai:images:system-tasks:list')
    assert.ok(list)
    await list(
      { sender: sender() },
      { group: 'active', query: 'manga' }
    )
    assert.deepEqual(systemListInputs, [
      { group: 'active', query: 'manga' }
    ])
    assert.equal(getPlatformCalls, 1)
    assert.deepEqual([...systemTaskCalls], [['list', 1]])
  })

  it('exposes verified Profile ID suggestions only to the system UI', async () => {
    const handlers = new Map<
      string,
      (
        event: { sender: FakeSender },
        input: unknown
      ) => unknown | Promise<unknown>
    >()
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
      showExportSaveDialog: async () => null,
      getPlatform: () =>
        ({
          listProfileIds: () => [
            'gemini-images',
            'catalog-manga-v2'
          ],
          tasks: {}
        }) as never
    })
    const listProfiles = handlers.get('ai:images:profiles:list')
    assert.ok(listProfiles)
    await assert.rejects(
      async () =>
        await listProfiles({ sender: sender() }, undefined),
      /system UI/
    )

    caller = { source: 'app' }
    assert.deepEqual(
      await listProfiles({ sender: sender() }, undefined),
      ['gemini-images', 'catalog-manga-v2']
    )
  })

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
      showExportSaveDialog: async () => null,
      getPlatform: () => ({
        describe: async () => ({ providerId: 'p' }) as never,
        validate: async () => ({ valid: true }) as never,
        worker: { wake: () => undefined },
        systemTasks: {
          list: () => ({ tasks: [] }),
          getDetail: async () => null,
          listEvents: () => ({ events: [] }),
          getArtifactPreview: async () => ({}) as never,
          previewExport: () => ({
            taskCount: 0,
            artifactCount: 0,
            sourceUrlCount: 0,
            unavailableSourceTaskCount: 0,
            missingTaskIds: [],
            sensitiveKinds: []
          }),
          exportArchiveTo: async () => ({
            taskCount: 0,
            artifactCount: 0,
            bytesWritten: 0
          })
        },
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
      showExportSaveDialog: async () => null,
      getPlatform: () => ({
        describe: async () => ({ providerId: 'p' }) as never,
        validate: async () => ({ valid: true }) as never,
        worker: { wake: () => undefined },
        tasks: {
          submit: async () => ({}) as never,
          get: () => null,
          list(input: Record<string, unknown>) {
            listedInputs.push(input)
            return input.beforeTaskId ? [allTasks[1]] : allTasks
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

  it('normalizes limits and only emits a cursor when an extra row exists', async () => {
    const handlers = new Map<
      string,
      (
        event: { sender: FakeSender },
        input: unknown
      ) => unknown | Promise<unknown>
    >()
    const requestedLimits: number[] = []
    let returnedCount = 0
    registerImageTaskHandlers({
      ipc: {
        handle(channel, handler) {
          handlers.set(channel, handler)
        }
      },
      resolveCaller: () => ({ source: 'plugin', pluginId: 'a' }),
      showExportSaveDialog: async () => null,
      getPlatform: () =>
        ({
          describe: async () => ({}),
          validate: async () => ({ valid: true }),
          worker: { wake: () => undefined },
          tasks: {
            submit: async () => ({}),
            get: () => null,
            list(input: { limit: number }) {
              requestedLimits.push(input.limit)
              const createdAt = new Date(1_000).toISOString()
              return Array.from(
                { length: returnedCount },
                (_, index) => ({
                  taskId: `task-${String(index).padStart(3, '0')}`,
                  createdAt
                })
              )
            },
            cancel: async () => ({}),
            retry: async () => ({}),
            subscribe: () => ({
              subscriptionId: 'sub',
              snapshots: []
            }),
            unsubscribe: () => undefined
          }
        }) as never
    })
    const list = handlers.get('ai:images:tasks:list')
    assert.ok(list)

    returnedCount = 21
    const defaultPage = (await list(
      { sender: sender() },
      {}
    )) as { tasks: unknown[]; nextCursor?: string }
    assert.equal(requestedLimits.at(-1), 21)
    assert.equal(defaultPage.tasks.length, 20)
    assert.ok(defaultPage.nextCursor)

    returnedCount = 101
    const clampedPage = (await list(
      { sender: sender() },
      { limit: 1_000 }
    )) as { tasks: unknown[]; nextCursor?: string }
    assert.equal(requestedLimits.at(-1), 101)
    assert.equal(clampedPage.tasks.length, 100)
    assert.ok(clampedPage.nextCursor)

    returnedCount = 20
    const exactEnd = (await list(
      { sender: sender() },
      {}
    )) as { tasks: unknown[]; nextCursor?: string }
    assert.equal(exactEnd.tasks.length, 20)
    assert.equal(exactEnd.nextCursor, undefined)
  })

  it('removes the sender destroy listener when a task subscription is explicitly removed', async () => {
    const handlers = new Map<
      string,
      (
        event: { sender: FakeSender },
        input: unknown
      ) => unknown | Promise<unknown>
    >()
    let nextSubscription = 0
    registerImageTaskHandlers({
      ipc: {
        handle(channel, handler) {
          handlers.set(channel, handler)
        }
      },
      resolveCaller: () => ({ source: 'app' }),
      showExportSaveDialog: async () => null,
      getPlatform: () => ({
        tasks: {
          subscribe: () => ({
            subscriptionId: `subscription-${++nextSubscription}`,
            snapshots: []
          }),
          unsubscribe: () => undefined
        }
      } as never)
    })
    const subscribe = handlers.get('ai:images:tasks:subscribe')
    const unsubscribe = handlers.get('ai:images:tasks:unsubscribe')
    assert.ok(subscribe)
    assert.ok(unsubscribe)
    class Sender extends EventEmitter {
      send(): void {}
    }
    const eventSender = new Sender()
    const event = { sender: eventSender as FakeSender }

    for (let index = 0; index < 12; index += 1) {
      const result = await subscribe(event, {}) as {
        subscriptionId: string
      }
      await unsubscribe(event, {
        subscriptionId: result.subscriptionId
      })
    }

    assert.equal(eventSender.listenerCount('destroyed'), 0)
  })
})
