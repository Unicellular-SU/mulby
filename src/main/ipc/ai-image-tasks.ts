import type {
  AiImageArtifactPreview,
  AiImageProviderDescription,
  AiImageRequest,
  AiImageSystemTaskDetail,
  AiImageSystemTaskEventPage,
  AiImageSystemTaskListInput,
  AiImageSystemTaskSummary,
  AiImageTaskExportPreview,
  AiImageTaskExportRequest,
  AiImageTaskExportSelection,
  AiImageTaskExportResult,
  AiImageTask,
  AiImageTaskEvent,
  AiImageTaskState,
  AiImageValidationResult
} from '../../shared/types/ai'
import { basename } from 'node:path'
import {
  buildImageTaskPage,
  decodeImageTaskCursor,
  normalizeImageTaskListLimit
} from '../ai/images/task-store'
import type { IpcCallerInfo } from '../services/ipc-caller-resolver'

interface ImageOwnerContext {
  ownerPluginId: string
}

interface ImageTaskApi {
  submit(
    request: AiImageRequest,
    owner: ImageOwnerContext
  ): Promise<AiImageTask>
  get(taskId: string, owner: ImageOwnerContext): AiImageTask | null
  list(input: {
    ownerPluginId: string
    states?: AiImageTaskState[]
    clientTag?: string
    limit?: number
    beforeCreatedAt?: number
    beforeTaskId?: string
  }): AiImageTask[]
  cancel(
    taskId: string,
    owner: ImageOwnerContext
  ): Promise<AiImageTask>
  retry(
    input: { taskId: string; confirmBillableRisk?: boolean },
    owner: ImageOwnerContext
  ): Promise<{ task: AiImageTask; createdNewTask: boolean }>
  subscribe(
    input: {
      taskId?: string
      clientTag?: string
      sinceRevision?: number
    },
    owner: ImageOwnerContext,
    send: (event: AiImageTaskEvent) => void
  ): { subscriptionId: string; snapshots: AiImageTask[] }
  unsubscribe(
    subscriptionId: string,
    owner: ImageOwnerContext
  ): void
}

interface ImageSystemTaskApi {
  list(input?: AiImageSystemTaskListInput): {
    tasks: AiImageSystemTaskSummary[]
    nextCursor?: string
  }
  getDetail(input: { taskId: string }): Promise<AiImageSystemTaskDetail | null>
  listEvents(input: {
    taskId: string
    cursor?: string
    limit?: number
  }): AiImageSystemTaskEventPage
  getArtifactPreview(input: {
    taskId: string
    artifactId: string
  }): Promise<AiImageArtifactPreview>
  previewExport(
    selection: AiImageTaskExportSelection
  ): AiImageTaskExportPreview
  exportArchiveTo(
    request: AiImageTaskExportRequest,
    destinationPath: string
  ): Promise<{
    taskCount: number
    artifactCount: number
    bytesWritten: number
  }>
}

export interface ImageTaskIpcPlatform {
  listProfileIds?(): string[]
  describe(input: {
    providerId?: string
    model?: string
  }): Promise<AiImageProviderDescription>
  validate(request: AiImageRequest): Promise<AiImageValidationResult>
  tasks: ImageTaskApi
  systemTasks: ImageSystemTaskApi
  worker: {
    wake(delayMs?: number): void
  }
}

interface IpcSenderLike {
  send(channel: string, payload: unknown): void
  once(event: 'destroyed', listener: () => void): unknown
  removeListener?(
    event: 'destroyed',
    listener: () => void
  ): unknown
}

interface IpcEventLike {
  sender: IpcSenderLike
}

interface IpcRegistrarLike {
  handle(
    channel: string,
    handler: (event: IpcEventLike, input: any) => unknown
  ): void
}

export function resolveImageOwner(caller: IpcCallerInfo): string {
  if (caller.source === 'app') return '__app__'
  if (caller.source === 'plugin' && caller.pluginId) {
    return caller.pluginId
  }
  throw new Error('[AI Images] Access denied: untrusted caller')
}

function assertImageSystemUiCaller(caller: IpcCallerInfo): void {
  if (caller.source !== 'app') {
    throw new Error(
      '[AI Images] System task data is available only to the system UI'
    )
  }
}

function imageTaskExportFileName(now = new Date()): string {
  const iso = now.toISOString()
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}-${
    iso.slice(11, 19).replace(/:/g, '')
  }`
  return `mulby-ai-image-tasks-${stamp}.zip`
}

function requiresSensitiveExportConfirmation(
  request: AiImageTaskExportRequest
): boolean {
  return Object.values(request.contents).some(Boolean) &&
    !request.confirmSensitive
}

export function registerImageTaskHandlers(input: {
  ipc: IpcRegistrarLike
  resolveCaller: (sender: IpcSenderLike) => IpcCallerInfo
  getPlatform: () => ImageTaskIpcPlatform
  showExportSaveDialog: (
    sender: IpcSenderLike,
    defaultFileName: string
  ) => Promise<string | null>
}): void {
  const subscriptionDestroyListeners = new Map<
    string,
    { sender: IpcSenderLike; listener: () => void }
  >()
  const removeSubscriptionDestroyListener = (
    subscriptionId: string,
    sender?: IpcSenderLike
  ): void => {
    const entry = subscriptionDestroyListeners.get(subscriptionId)
    if (!entry || (sender && entry.sender !== sender)) return
    entry.sender.removeListener?.('destroyed', entry.listener)
    subscriptionDestroyListeners.delete(subscriptionId)
  }
  const ownerFor = (event: IpcEventLike): ImageOwnerContext => ({
    ownerPluginId: resolveImageOwner(input.resolveCaller(event.sender))
  })

  input.ipc.handle(
    'ai:images:profiles:list',
    async (event) => {
      if (input.resolveCaller(event.sender).source !== 'app') {
        throw new Error(
          '[AI Images] Profile catalog suggestions are available only to the system UI'
        )
      }
      const listProfileIds = input.getPlatform().listProfileIds
      if (!listProfileIds) {
        throw new Error(
          '[AI Images] Profile catalog suggestions are unavailable'
        )
      }
      return listProfileIds()
    }
  )

  input.ipc.handle(
    'ai:images:providers:describe',
    async (event, request: { providerId?: string; model?: string }) => {
      ownerFor(event)
      return await input.getPlatform().describe(request || {})
    }
  )

  input.ipc.handle(
    'ai:images:system-tasks:list',
    async (
      event,
      request: AiImageSystemTaskListInput = {}
    ) => {
      const caller = input.resolveCaller(event.sender)
      assertImageSystemUiCaller(caller)
      return input.getPlatform().systemTasks.list(request)
    }
  )

  input.ipc.handle(
    'ai:images:system-tasks:get-detail',
    async (event, request: { taskId: string }) => {
      const caller = input.resolveCaller(event.sender)
      assertImageSystemUiCaller(caller)
      return input.getPlatform().systemTasks.getDetail(request)
    }
  )

  input.ipc.handle(
    'ai:images:system-tasks:list-events',
    async (
      event,
      request: { taskId: string; cursor?: string; limit?: number }
    ) => {
      const caller = input.resolveCaller(event.sender)
      assertImageSystemUiCaller(caller)
      return input.getPlatform().systemTasks.listEvents(request)
    }
  )

  input.ipc.handle(
    'ai:images:system-tasks:artifact-preview',
    async (
      event,
      request: { taskId: string; artifactId: string }
    ) => {
      const caller = input.resolveCaller(event.sender)
      assertImageSystemUiCaller(caller)
      return await input.getPlatform().systemTasks.getArtifactPreview(request)
    }
  )

  input.ipc.handle(
    'ai:images:system-tasks:preview-export',
    async (event, selection: AiImageTaskExportSelection) => {
      const caller = input.resolveCaller(event.sender)
      assertImageSystemUiCaller(caller)
      return input.getPlatform().systemTasks.previewExport(selection)
    }
  )

  input.ipc.handle(
    'ai:images:system-tasks:export-archive',
    async (
      event,
      request: AiImageTaskExportRequest
    ): Promise<AiImageTaskExportResult> => {
      const caller = input.resolveCaller(event.sender)
      assertImageSystemUiCaller(caller)
      if (requiresSensitiveExportConfirmation(request)) {
        throw new Error('Sensitive image task export requires confirmation')
      }
      const destinationPath = await input.showExportSaveDialog(
        event.sender,
        imageTaskExportFileName()
      )
      if (!destinationPath) return { cancelled: true }
      const result = await input.getPlatform().systemTasks.exportArchiveTo(
        request,
        destinationPath
      )
      return {
        cancelled: false,
        fileName: basename(destinationPath),
        taskCount: result.taskCount,
        artifactCount: result.artifactCount,
        bytesWritten: result.bytesWritten
      }
    }
  )

  input.ipc.handle(
    'ai:images:validate',
    async (event, request: AiImageRequest) => {
      ownerFor(event)
      return await input.getPlatform().validate(request)
    }
  )

  input.ipc.handle(
    'ai:images:tasks:submit',
    async (event, request: AiImageRequest) => {
      const platform = input.getPlatform()
      const task = await platform.tasks.submit(request, ownerFor(event))
      platform.worker.wake()
      return task
    }
  )

  input.ipc.handle(
    'ai:images:tasks:get',
    async (event, request: { taskId: string }) =>
      input.getPlatform().tasks.get(request.taskId, ownerFor(event))
  )

  input.ipc.handle(
    'ai:images:tasks:list',
    async (
      event,
      request: {
        states?: AiImageTaskState[]
        clientTag?: string
        limit?: number
        cursor?: string
      } = {}
    ) => {
      const owner = ownerFor(event)
      const cursor = decodeImageTaskCursor(request.cursor)
      const effectiveLimit = normalizeImageTaskListLimit(request.limit)
      const fetched = input.getPlatform().tasks.list({
        ownerPluginId: owner.ownerPluginId,
        states: request.states,
        clientTag: request.clientTag,
        limit: effectiveLimit + 1,
        beforeCreatedAt: cursor.beforeCreatedAt,
        beforeTaskId: cursor.beforeTaskId
      })
      return buildImageTaskPage(fetched, effectiveLimit)
    }
  )

  input.ipc.handle(
    'ai:images:tasks:cancel',
    async (event, request: { taskId: string }) => {
      const platform = input.getPlatform()
      const task = await platform.tasks.cancel(
        request.taskId,
        ownerFor(event)
      )
      platform.worker.wake()
      return task
    }
  )

  input.ipc.handle(
    'ai:images:tasks:retry',
    async (
      event,
      request: {
        taskId: string
        confirmBillableRisk?: boolean
      }
    ) => {
      const platform = input.getPlatform()
      const result = await platform.tasks.retry(
        request,
        ownerFor(event)
      )
      platform.worker.wake()
      return result
    }
  )

  input.ipc.handle(
    'ai:images:tasks:subscribe',
    async (
      event,
      request: {
        taskId?: string
        clientTag?: string
        sinceRevision?: number
      } = {}
    ) => {
      const platform = input.getPlatform()
      const owner = ownerFor(event)
      const subscription = platform.tasks.subscribe(
        request,
        owner,
        (taskEvent) => {
          event.sender.send('ai:images:tasks:event', taskEvent)
        }
      )
      const destroyListener = () => {
        subscriptionDestroyListeners.delete(
          subscription.subscriptionId
        )
        platform.tasks.unsubscribe(
          subscription.subscriptionId,
          owner
        )
      }
      subscriptionDestroyListeners.set(subscription.subscriptionId, {
        sender: event.sender,
        listener: destroyListener
      })
      event.sender.once('destroyed', destroyListener)
      return subscription
    }
  )

  input.ipc.handle(
    'ai:images:tasks:unsubscribe',
    async (
      event,
      request: { subscriptionId: string }
    ) => {
      try {
        input.getPlatform().tasks.unsubscribe(
          request.subscriptionId,
          ownerFor(event)
        )
      } finally {
        removeSubscriptionDestroyListener(
          request.subscriptionId,
          event.sender
        )
      }
    }
  )
}
