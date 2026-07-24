import type { AiImageTaskEvent } from '../../../shared/types/ai'

export interface ImageEventSubscriber {
  id: string
  owner: string
  taskId?: string
  clientTag?: string
  sinceRevision?: number
  send: (event: AiImageTaskEvent) => void
}

interface StoredSubscriber extends ImageEventSubscriber {
  initialRevision: number
  lastRevisionByTask: Map<string, number>
  progressSentAt: Map<string, number>
}

export class ImageEventHub {
  private readonly subscribers = new Map<string, StoredSubscriber>()
  private readonly now: () => number
  private readonly progressThrottleMs: number

  constructor(
    options: { now?: () => number; progressThrottleMs?: number } = {}
  ) {
    this.now = options.now || Date.now
    this.progressThrottleMs = Math.max(
      0,
      options.progressThrottleMs ?? 250
    )
  }

  subscribe(input: ImageEventSubscriber): void {
    if (this.subscribers.has(input.id)) {
      throw new Error(`Image event subscription already exists: ${input.id}`)
    }
    this.subscribers.set(input.id, {
      ...input,
      initialRevision: input.sinceRevision ?? -1,
      lastRevisionByTask: new Map(),
      progressSentAt: new Map()
    })
  }

  unsubscribe(id: string, owner?: string): boolean {
    const subscriber = this.subscribers.get(id)
    if (!subscriber) return false
    if (
      owner &&
      owner !== '__app__' &&
      subscriber.owner !== owner
    ) {
      return false
    }
    return this.subscribers.delete(id)
  }

  unsubscribeOwner(owner: string): number {
    let removed = 0
    for (const [id, subscriber] of this.subscribers) {
      if (subscriber.owner === owner) {
        this.subscribers.delete(id)
        removed += 1
      }
    }
    return removed
  }

  subscriberCount(): number {
    return this.subscribers.size
  }

  emit(
    owner: string,
    event: AiImageTaskEvent,
    clientTag?: string
  ): void {
    const now = this.now()
    for (const subscriber of this.subscribers.values()) {
      if (subscriber.owner !== '__app__' && subscriber.owner !== owner) {
        continue
      }
      if (subscriber.taskId && subscriber.taskId !== event.taskId) continue
      if (
        subscriber.clientTag &&
        subscriber.clientTag !== clientTag
      ) {
        continue
      }
      const lastRevision =
        subscriber.lastRevisionByTask.get(event.taskId) ??
        subscriber.initialRevision
      if (event.revision <= lastRevision) continue

      if (event.type === 'progress') {
        const lastSentAt =
          subscriber.progressSentAt.get(event.taskId) ?? -Infinity
        if (now - lastSentAt < this.progressThrottleMs) {
          continue
        }
        subscriber.progressSentAt.set(event.taskId, now)
      } else if (event.type === 'terminal') {
        subscriber.progressSentAt.delete(event.taskId)
      }

      subscriber.lastRevisionByTask.set(event.taskId, event.revision)
      try {
        subscriber.send(event)
      } catch {
        // A renderer failure must not prevent delivery to other subscribers.
      }
    }
  }
}
