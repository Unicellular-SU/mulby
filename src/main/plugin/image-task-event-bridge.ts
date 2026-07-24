import type { AiImageTaskEvent } from '../../shared/types/ai'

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
