import type { AiImageTaskEvent } from '../../shared/types/ai'
import type { DeliverImageTaskEventRequest } from './host-protocol'
import {
  createNamespaceProxy,
  type ApiInvoke,
  type NamespaceProxy
} from './host-api-proxy'

export interface ImageTaskEventDelivery {
  handlerId: string
  event: AiImageTaskEvent
}

type ImageTaskEventListener = (
  event: AiImageTaskEvent
) => void | Promise<void>

export class ImageTaskEventCallbackRegistry {
  private readonly handlers = new Map<
    string,
    ImageTaskEventListener
  >()
  private readonly handlerIds = new WeakMap<
    ImageTaskEventListener,
    string
  >()

  add(listener: ImageTaskEventListener): string {
    let handlerId = this.handlerIds.get(listener)
    if (!handlerId) {
      handlerId = `image_event_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`
      this.handlerIds.set(listener, handlerId)
    }
    this.handlers.set(handlerId, listener)
    return handlerId
  }

  remove(listener: ImageTaskEventListener): string | undefined {
    const handlerId = this.handlerIds.get(listener)
    if (!handlerId) return undefined
    this.handlers.delete(handlerId)
    this.handlerIds.delete(listener)
    return handlerId
  }

  async deliver(
    handlerId: string,
    event: AiImageTaskEvent
  ): Promise<boolean> {
    const handler = this.handlers.get(handlerId)
    if (!handler) return false
    await handler(event)
    return true
  }
}

export function bindImageTaskEventDelivery(
  onEvent: (
    listener: ImageTaskEventListener
  ) => () => void,
  handlerId: string,
  deliver: (
    delivery: ImageTaskEventDelivery
  ) => void | Promise<void>
): () => void {
  return onEvent((event) =>
    deliver({
      handlerId,
      event
    })
  )
}

export function createImageTaskEventWorkerAiProxy(
  invoke: ApiInvoke,
  registry: ImageTaskEventCallbackRegistry
): NamespaceProxy {
  const aiProxy = createNamespaceProxy('ai', invoke)
  return new Proxy(aiProxy, {
    get(aiTarget, aiProperty) {
      if (aiProperty !== 'images') {
        return Reflect.get(aiTarget, aiProperty)
      }
      const imagesProxy = createNamespaceProxy(
        'ai.images',
        invoke
      )
      return new Proxy(imagesProxy, {
        get(imagesTarget, imagesProperty) {
          if (imagesProperty !== 'tasks') {
            return Reflect.get(
              imagesTarget,
              imagesProperty
            )
          }
          const tasksProxy = createNamespaceProxy(
            'ai.images.tasks',
            invoke
          )
          return new Proxy(tasksProxy, {
            get(tasksTarget, tasksProperty) {
              if (tasksProperty !== 'onEvent') {
                return Reflect.get(
                  tasksTarget,
                  tasksProperty
                )
              }
              return (
                callback: ImageTaskEventListener
              ): (() => void) => {
                if (typeof callback !== 'function') {
                  return () => undefined
                }
                const handlerId = registry.add(callback)
                void invoke('ai.images.tasks.onEvent', [
                  '__image_task_event_on__',
                  handlerId
                ])
                return () => {
                  registry.remove(callback)
                  void invoke('ai.images.tasks.onEvent', [
                    '__image_task_event_off__',
                    handlerId
                  ])
                }
              }
            }
          })
        }
      })
    }
  }) as NamespaceProxy
}

export function deliverImageTaskEventToRegistry(
  registry: ImageTaskEventCallbackRegistry,
  request: DeliverImageTaskEventRequest
): Promise<boolean> {
  return registry.deliver(
    request.payload.handlerId,
    request.payload.event
  )
}
