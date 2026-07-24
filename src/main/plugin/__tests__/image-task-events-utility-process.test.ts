import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import type { AiImageTaskEvent } from '../../../shared/types/ai'
import type {
  ApiCallResponse,
  DeliverImageTaskEventRequest
} from '../host-protocol'
import {
  ImageTaskEventCallbackRegistry,
  createImageTaskEventWorkerAiProxy,
  deliverImageTaskEventToRegistry
} from '../image-task-event-bridge'

const require = createRequire(import.meta.url)
const electronModulePath = require.resolve('electron')
const electronLogModulePath = require.resolve('electron-log')
const sqliteModulePath = require.resolve('better-sqlite3')
const originalElectronExport = require.cache[electronModulePath]?.exports
const originalElectronLogExport =
  require.cache[electronLogModulePath]?.exports
const originalSqliteExport =
  require.cache[sqliteModulePath]?.exports

function installModuleMock(
  modulePath: string,
  exportsValue: unknown
): void {
  ;(
    require.cache as Record<
      string,
      NodeJS.Module | undefined
    >
  )[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports: exportsValue,
    children: [],
    paths: [],
    parent: null,
    path: '',
    require,
    isPreloading: false
  } as unknown as NodeJS.Module
}

installModuleMock(electronModulePath, {
  app: {
    getPath: () => '/tmp',
    getVersion: () => '0.0.0-test',
    isReady: () => false,
    on: () => {},
    whenReady: () => Promise.resolve()
  },
  session: {
    defaultSession: {
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {}
    }
  },
  utilityProcess: {}
})
installModuleMock(electronLogModulePath, {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  transports: {
    console: {},
    file: {}
  }
})
installModuleMock(
  sqliteModulePath,
  class FakeDatabase {
    pragma(value: string): unknown {
      return value === 'user_version'
        ? [{ user_version: 2 }]
        : undefined
    }

    exec(): void {}

    close(): void {}

    prepare(): Record<string, () => unknown> {
      return {
        all: () => [],
        get: () => undefined,
        run: () => ({ changes: 0 })
      }
    }

    transaction<T extends (...args: never[]) => unknown>(
      callback: T
    ): T {
      return callback
    }
  }
)

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8')
}

describe('UtilityProcess image task event callbacks', () => {
  it('registers worker-local callbacks, delivers events, and cleans only backend subscriptions', () => {
    const protocol = source('src/main/plugin/host-protocol.ts')
    const worker = source('src/main/plugin/host-worker.ts')
    const manager = source('src/main/plugin/host-manager.ts')
    const bridge = source(
      'src/main/plugin/image-task-event-bridge.ts'
    )

    assert.match(protocol, /deliverImageTaskEvent/)
    assert.match(worker, /imageTaskEventCallbacks/)
    assert.match(
      worker,
      /createImageTaskEventWorkerAiProxy/
    )
    assert.match(bridge, /__image_task_event_on__/)
    assert.match(worker, /handleDeliverImageTaskEvent/)
    assert.match(manager, /__image_task_event_on__/)
    assert.match(manager, /deliverImageTaskEvent/)
    assert.match(
      manager,
      /cleanupPluginImageTaskSubscriptions\(pluginName\)/
    )
    assert.doesNotMatch(manager, /unsubscribeOwner/)
  })

  it('crosses the HostManager protocol boundary and tears down only its own callback', async () => {
    const hostManagerModule =
      await import('../host-manager')
    const manager = Object.create(
      hostManagerModule.PluginHostManager.prototype
    ) as {
      handleApiCall(
        host: unknown,
        message: ApiCallResponse,
        plugin: unknown
      ): Promise<void>
      sendRequest(
        pluginName: string,
        request: DeliverImageTaskEventRequest
      ): Promise<unknown>
    }
    const registry = new ImageTaskEventCallbackRegistry()
    const received: AiImageTaskEvent[] = []
    const backendListeners = new Set<
      (event: AiImageTaskEvent) => void | Promise<void>
    >()
    let rendererDeliveries = 0
    backendListeners.add(() => {
      rendererDeliveries += 1
    })
    const pluginApi = {
      ai: {
        images: {
          tasks: {
            onEvent: (
              listener: (
                event: AiImageTaskEvent
              ) => void | Promise<void>
            ) => {
              backendListeners.add(listener)
              return () => {
                backendListeners.delete(listener)
              }
            }
          }
        }
      }
    }
    const host = {
      pluginName: 'plugin-a',
      cachedApi: pluginApi,
      imageTaskEventUnsubscribers: new Map<
        string,
        () => void
      >(),
      process: {
        postMessage: () => {}
      }
    }
    const plugin = {
      id: 'plugin-a',
      manifest: { name: 'plugin-a' }
    }
    manager.sendRequest = async (
      pluginName,
      request
    ) => {
      assert.equal(pluginName, 'plugin-a')
      assert.equal(request.type, 'deliverImageTaskEvent')
      const delivered =
        await deliverImageTaskEventToRegistry(
          registry,
          request
        )
      return { success: delivered }
    }
    const pendingApiCalls: Promise<void>[] = []
    let apiCallId = 0
    const workerAi =
      createImageTaskEventWorkerAiProxy(
        (api, args) => {
          const pending = manager.handleApiCall(
            host,
            {
              id: `api-${++apiCallId}`,
              type: 'apiCall',
              payload: { api, args }
            },
            plugin
          )
          pendingApiCalls.push(pending)
          return pending
        },
        registry
      )
    const unsubscribe = workerAi.images.tasks.onEvent(
      async (event: AiImageTaskEvent) => {
        received.push(event)
      }
    ) as unknown as () => void
    await Promise.all(pendingApiCalls.splice(0))

    assert.equal(backendListeners.size, 2)
    assert.equal(
      host.imageTaskEventUnsubscribers.size,
      1
    )

    const event: AiImageTaskEvent = {
      eventId: 'event-2',
      taskId: 'task-1',
      revision: 2,
      type: 'state_changed',
      state: 'running',
      timestamp: 2
    }

    await Promise.all(
      [...backendListeners].map((listener) =>
        listener(event)
      )
    )

    assert.deepEqual(received, [event])
    assert.equal(rendererDeliveries, 1)

    unsubscribe()
    await Promise.all(pendingApiCalls.splice(0))

    assert.equal(backendListeners.size, 1)
    assert.equal(
      host.imageTaskEventUnsubscribers.size,
      0
    )
    await Promise.all(
      [...backendListeners].map((listener) =>
        listener(event)
      )
    )
    assert.deepEqual(received, [event])
    assert.equal(rendererDeliveries, 2)
  })
})

process.on('exit', () => {
  if (
    originalElectronExport !== undefined &&
    require.cache[electronModulePath]
  ) {
    require.cache[electronModulePath]!.exports =
      originalElectronExport
  }
  if (
    originalElectronLogExport !== undefined &&
    require.cache[electronLogModulePath]
  ) {
    require.cache[electronLogModulePath]!.exports =
      originalElectronLogExport
  }
  if (
    originalSqliteExport !== undefined &&
    require.cache[sqliteModulePath]
  ) {
    require.cache[sqliteModulePath]!.exports =
      originalSqliteExport
  }
})
