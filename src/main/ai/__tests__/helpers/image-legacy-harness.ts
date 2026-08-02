import type {
  AiImageTask,
  AiImageTaskEvent
} from '../../../../shared/types/ai'
import {
  LegacyImageFacade,
  type LegacyImageTaskApi
} from '../../images/legacy-facade'

const OWNER = { ownerPluginId: 'plugin-a' }

function task(
  taskId: string,
  model: string,
  state: AiImageTask['state'] = 'queued'
): AiImageTask {
  const now = new Date().toISOString()
  return {
    taskId,
    clientTag: taskId,
    request: {
      operation: 'generate',
      model,
      clientTag: taskId,
      inputCount: 0
    },
    state,
    revision: 0,
    artifacts: [],
    billed: 'no',
    downloadAttempt: 0,
    recoveryAction: 'none',
    createdAt: now,
    updatedAt: now
  }
}

export function createLegacyImageFacadeHarness() {
  const tasks = new Map<string, AiImageTask>()
  const contents = new Map<string, Buffer>()
  const subscribers = new Map<
    string,
    {
      taskId?: string
      send: (event: AiImageTaskEvent) => void
    }
  >()
  const queuedEvents = new Map<string, AiImageTaskEvent[]>()
  let nextCompletion:
    | {
        content: Buffer
        mimeType: string
        declaredSize?: number
        withoutArtifacts?: boolean
      }
    | undefined
  let nextFailure:
    | {
        error: NonNullable<AiImageTask['error']>
        recoveryAction: AiImageTask['recoveryAction']
      }
    | undefined
  let counter = 0
  let attachmentReads = 0

  const publish = (taskId: string, event: AiImageTaskEvent) => {
    let delivered = false
    for (const subscriber of subscribers.values()) {
      if (subscriber.taskId && subscriber.taskId !== taskId) continue
      subscriber.send(event)
      delivered = true
    }
    if (!delivered) {
      const queue = queuedEvents.get(taskId) || []
      queue.push(event)
      queuedEvents.set(taskId, queue)
    }
  }

  const complete = (
    taskId: string,
    content: Buffer,
    mimeType: string,
    declaredSize = content.length,
    withoutArtifacts = false
  ) => {
    const current = tasks.get(taskId)
    if (!current) {
      nextCompletion = { content, mimeType, declaredSize }
      return
    }
    current.state = 'completed'
    current.revision += 1
    if (!withoutArtifacts) {
      const attachmentId = `attachment-${taskId}`
      contents.set(attachmentId, content)
      current.artifacts = [
        {
          artifactId: `artifact-${taskId}`,
          attachmentId,
          mimeType,
          size: declaredSize,
          sha256: 'hash',
          createdAt: new Date().toISOString()
        }
      ]
    }
    publish(taskId, {
      eventId: `terminal-${taskId}`,
      taskId,
      revision: current.revision,
      type: 'terminal',
      state: 'completed',
      timestamp: Date.now()
    })
  }

  const taskApi: LegacyImageTaskApi = {
    async create(request) {
      counter += 1
      const taskId = request.clientTag || `task-${counter}`
      const created = task(taskId, request.model)
      created.request = {
        operation: request.operation,
        model: request.model,
        clientTag: request.clientTag,
        inputCount: request.inputs?.length || 0,
        output: request.output
      }
      tasks.set(taskId, created)
      return created
    },
    async runSubmission(taskId) {
      const current = tasks.get(taskId)
      if (!current || current.state !== 'queued') return
      current.state = 'running'
      current.revision += 1
      if (nextFailure) {
        const value = nextFailure
        nextFailure = undefined
        current.state = 'failed'
        current.error = value.error
        current.billed = value.error.billed
        current.recoveryAction = value.recoveryAction
        current.revision += 1
        publish(taskId, {
          eventId: `terminal-${taskId}`,
          taskId,
          revision: current.revision,
          type: 'terminal',
          state: 'failed',
          error: value.error,
          timestamp: Date.now()
        })
        return
      }
      if (nextCompletion) {
        const value = nextCompletion
        nextCompletion = undefined
        complete(
          taskId,
          value.content,
          value.mimeType,
          value.declaredSize,
          value.withoutArtifacts
        )
      }
    },
    get(taskId) {
      return tasks.get(taskId) || null
    },
    subscribe(input, _owner, send) {
      const subscriptionId = `subscription-${counter}`
      subscribers.set(subscriptionId, {
        taskId: input.taskId,
        send
      })
      const snapshots = input.taskId
        ? [tasks.get(input.taskId)].filter(
            (value): value is AiImageTask => Boolean(value)
          )
        : []
      queueMicrotask(() => {
        for (const event of queuedEvents.get(input.taskId || '') || []) {
          send(event)
        }
        if (input.taskId) queuedEvents.delete(input.taskId)
      })
      return { subscriptionId, snapshots }
    },
    unsubscribe(subscriptionId) {
      subscribers.delete(subscriptionId)
    },
    async cancel(taskId) {
      const current = tasks.get(taskId)
      if (!current) throw new Error(`Image task not found: ${taskId}`)
      current.state = 'cancelled'
      current.revision += 1
      current.error = {
        code: 'cancelled',
        phase: 'cancel',
        message: 'Image task was cancelled',
        retryable: false,
        billed: current.billed
      }
      publish(taskId, {
        eventId: `cancel-${taskId}`,
        taskId,
        revision: current.revision,
        type: 'terminal',
        state: 'cancelled',
        error: current.error,
        timestamp: Date.now()
      })
      return current
    }
  }

  const facade = new LegacyImageFacade({
    tasks: taskApi,
    attachments: {
      async read(attachmentId) {
        attachmentReads += 1
        const content = contents.get(attachmentId)
        if (!content) throw new Error(`Attachment not found: ${attachmentId}`)
        return content
      }
    },
    worker: { wake: () => undefined },
    defaultOwner: OWNER
  })

  return {
    facade,
    completeWith(
      content: Buffer,
      mimeType: string,
      requestId?: string
    ) {
      if (requestId) {
        complete(requestId, content, mimeType)
      } else {
        nextCompletion = { content, mimeType }
      }
    },
    completeWithDeclaredSize(
      content: Buffer,
      mimeType: string,
      declaredSize: number
    ) {
      nextCompletion = { content, mimeType, declaredSize }
    },
    completeWithoutArtifacts() {
      nextCompletion = {
        content: Buffer.alloc(0),
        mimeType: 'image/png',
        withoutArtifacts: true
      }
    },
    fail(
      error: NonNullable<AiImageTask['error']>,
      recoveryAction: AiImageTask['recoveryAction']
    ) {
      nextFailure = { error, recoveryAction }
    },
    get attachmentReads() {
      return attachmentReads
    },
    preview(requestId: string, image: string) {
      const current = tasks.get(requestId)
      const revision = (current?.revision || 0) + 1
      if (current) current.revision = revision
      publish(requestId, {
        eventId: `preview-${requestId}-${revision}`,
        taskId: requestId,
        revision,
        type: 'preview',
        state: current?.state || 'running',
        preview: { image },
        timestamp: Date.now()
      })
    },
    state(requestId: string, state: AiImageTask['state']) {
      const current = tasks.get(requestId)
      const revision = (current?.revision || 0) + 1
      if (current) {
        current.revision = revision
        current.state = state
      }
      publish(requestId, {
        eventId: `state-${requestId}-${revision}`,
        taskId: requestId,
        revision,
        type: 'state_changed',
        state,
        timestamp: Date.now()
      })
    }
  }
}
