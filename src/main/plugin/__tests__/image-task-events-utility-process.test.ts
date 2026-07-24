import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import type { AiImageTaskEvent } from '../../../shared/types/ai'
import {
  ImageTaskEventCallbackRegistry,
  bindImageTaskEventDelivery
} from '../image-task-event-bridge'

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8')
}

describe('UtilityProcess image task event callbacks', () => {
  it('registers worker-local callbacks, delivers events, and cleans only backend subscriptions', () => {
    const protocol = source('src/main/plugin/host-protocol.ts')
    const worker = source('src/main/plugin/host-worker.ts')
    const manager = source('src/main/plugin/host-manager.ts')

    assert.match(protocol, /deliverImageTaskEvent/)
    assert.match(worker, /imageTaskEventCallbacks/)
    assert.match(worker, /__image_task_event_on__/)
    assert.match(worker, /handleDeliverImageTaskEvent/)
    assert.match(manager, /__image_task_event_on__/)
    assert.match(manager, /deliverImageTaskEvent/)
    assert.match(
      manager,
      /cleanupPluginImageTaskSubscriptions\(pluginName\)/
    )
    assert.doesNotMatch(manager, /unsubscribeOwner/)
  })

  it('delivers a backend event through the host bridge to the worker callback registry', async () => {
    const registry = new ImageTaskEventCallbackRegistry()
    const received: AiImageTaskEvent[] = []
    const listener = async (event: AiImageTaskEvent) => {
      received.push(event)
    }
    const handlerId = registry.add(listener)
    let backendListener:
      | ((event: AiImageTaskEvent) => void | Promise<void>)
      | undefined
    let backendUnsubscribed = false
    const unsubscribe = bindImageTaskEventDelivery(
      (callback) => {
        backendListener = callback
        return () => {
          backendUnsubscribed = true
        }
      },
      handlerId,
      async (delivery) => {
        await registry.deliver(
          delivery.handlerId,
          delivery.event
        )
      }
    )
    const event: AiImageTaskEvent = {
      eventId: 'event-2',
      taskId: 'task-1',
      revision: 2,
      type: 'state_changed',
      state: 'running',
      timestamp: 2
    }

    await backendListener?.(event)

    assert.deepEqual(received, [event])
    unsubscribe()
    registry.remove(listener)
    assert.equal(backendUnsubscribed, true)
    assert.equal(await registry.deliver(handlerId, event), false)
  })
})
