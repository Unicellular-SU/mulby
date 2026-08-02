import type {
  AiImageGenerateProgressChunk,
  AiImageRequest,
  AiImageTask,
  AiImageTaskEvent,
  AiTokenBreakdown
} from '../../../shared/types/ai'
import type {
  AttachmentOwnerContext,
  AttachmentStoreLike
} from '../attachments'
import {
  normalizeLegacyEditInput,
  normalizeLegacyGenerateInput,
  type LegacyImageEditInput,
  type LegacyImageGenerateInput
} from './request-normalizer'

export interface LegacyImageTaskApi {
  create(
    request: AiImageRequest,
    owner: AttachmentOwnerContext,
    options?: {
      legacySize?: string
      legacyAspectRatio?: string
    }
  ): Promise<AiImageTask>
  runSubmission(taskId: string): Promise<void>
  get(
    taskId: string,
    owner: AttachmentOwnerContext
  ): AiImageTask | null
  subscribe(
    input: {
      taskId?: string
      clientTag?: string
      sinceRevision?: number
    },
    owner: AttachmentOwnerContext,
    send: (event: AiImageTaskEvent) => void
  ): { subscriptionId: string; snapshots: AiImageTask[] }
  unsubscribe(
    subscriptionId: string,
    owner: AttachmentOwnerContext
  ): void
  cancel(
    taskId: string,
    owner: AttachmentOwnerContext
  ): Promise<AiImageTask>
}

interface LegacyImageFacadeOptions {
  tasks: LegacyImageTaskApi
  attachments: Pick<AttachmentStoreLike, 'read'>
  worker: { wake(delayMs?: number): void }
  defaultOwner?: AttachmentOwnerContext
}

type LegacyImageResult = {
  images: string[]
  tokens: AiTokenBreakdown
}

export const LEGACY_IMAGE_BASE64_MAX_BYTES_PER_IMAGE =
  16 * 1024 * 1024
export const LEGACY_IMAGE_BASE64_MAX_TOTAL_BYTES =
  64 * 1024 * 1024

function legacyResultTooLarge(task: AiImageTask): Error {
  return Object.assign(
    new Error(
      'Legacy Base64 image result exceeds the compatibility size limit'
    ),
    {
      code: 'legacy_result_too_large',
      phase: 'download',
      taskId: task.taskId,
      retryable: false,
      billed: task.billed,
      recoveryAction: task.recoveryAction
    }
  )
}

export function assertLegacyImageResultFitsBase64Limits(
  task: AiImageTask
): void {
  let totalBytes = 0
  for (const artifact of task.artifacts) {
    totalBytes += artifact.size
    if (
      artifact.size > LEGACY_IMAGE_BASE64_MAX_BYTES_PER_IMAGE ||
      totalBytes > LEGACY_IMAGE_BASE64_MAX_TOTAL_BYTES
    ) {
      throw legacyResultTooLarge(task)
    }
  }
}

const SETTLED_STATES = new Set<AiImageTask['state']>([
  'completed',
  'failed',
  'cancelled',
  'blocked',
  'unknown',
  'safe_to_retry'
])

function imageTaskError(task: AiImageTask): Error {
  return Object.assign(
    new Error(task.error?.message || `Image task ${task.state}`),
    {
      code: task.error?.code || 'internal_error',
      phase: task.error?.phase || 'download',
      taskId: task.taskId,
      retryable: task.error?.retryable || false,
      billed: task.error?.billed ?? task.billed,
      recoveryAction: task.recoveryAction
    }
  )
}

export class LegacyImageFacade {
  private readonly defaultOwner: AttachmentOwnerContext
  private readonly requestTasks = new Map<
    string,
    { taskId: string; owner: AttachmentOwnerContext }
  >()
  private readonly pendingAborts = new Map<
    string,
    AttachmentOwnerContext
  >()
  private readonly pendingRequests = new Set<string>()

  constructor(private readonly options: LegacyImageFacadeOptions) {
    this.defaultOwner =
      options.defaultOwner || { ownerPluginId: '__app__' }
  }

  private owner(
    value?: AttachmentOwnerContext
  ): AttachmentOwnerContext {
    return value || this.defaultOwner
  }

  private sameOwner(
    caller: AttachmentOwnerContext,
    actual: AttachmentOwnerContext
  ): boolean {
    return (
      caller.ownerPluginId === '__app__' ||
      caller.ownerPluginId === actual.ownerPluginId
    )
  }

  private emitLegacyEvent(
    event: AiImageTaskEvent,
    onChunk?: (chunk: AiImageGenerateProgressChunk) => void
  ): void {
    if (!onChunk) return
    if (event.type === 'preview' && event.preview?.image) {
      onChunk({
        type: 'preview',
        stage: 'partial',
        image: event.preview.image,
        index: event.preview.index
      })
      return
    }
    if (event.type === 'progress') {
      onChunk({
        type: 'status',
        stage: 'partial',
        message:
          event.progress === undefined
            ? '图片生成中...'
            : `图片生成中... ${Math.round(event.progress * 100)}%`
      })
      return
    }
    if (event.type === 'state_changed') {
      const messages: Partial<
        Record<AiImageTask['state'], string>
      > = {
        queued: '图片任务已排队...',
        preparing: '正在准备图片输入...',
        submitting: '正在提交图片生成请求...',
        submitted: '图片请求已提交...',
        running: '图片生成中...',
        downloading: '正在下载并保存生成图片...',
        cancelling: '正在取消图片任务...'
      }
      const message = messages[event.state]
      if (message) {
        onChunk({
          type: 'status',
          stage: 'partial',
          message
        })
      }
    }
  }

  private async readResult(
    task: AiImageTask,
    owner: AttachmentOwnerContext
  ): Promise<LegacyImageResult> {
    if (task.state !== 'completed') throw imageTaskError(task)
    assertLegacyImageResultFitsBase64Limits(task)
    const images: string[] = []
    let actualTotalBytes = 0
    for (const artifact of task.artifacts) {
      const content = await this.options.attachments.read(
        artifact.attachmentId,
        owner
      )
      actualTotalBytes += content.byteLength
      if (
        content.byteLength >
          LEGACY_IMAGE_BASE64_MAX_BYTES_PER_IMAGE ||
        actualTotalBytes > LEGACY_IMAGE_BASE64_MAX_TOTAL_BYTES
      ) {
        throw legacyResultTooLarge(task)
      }
      images.push(content.toString('base64'))
    }
    if (images.length === 0) {
      throw Object.assign(
        new Error('Completed image task has no artifacts'),
        {
          code: 'download_failed',
          phase: 'download',
          taskId: task.taskId,
          retryable: false,
          billed: task.billed,
          recoveryAction: task.recoveryAction
        }
      )
    }
    return {
      images,
      tokens: {
        inputTokens: task.usage?.inputTokens || 0,
        outputTokens: task.usage?.outputTokens || 0
      }
    }
  }

  private async execute(input: {
    request: AiImageRequest
    legacySize?: string
    legacyAspectRatio?: string
    requestId?: string
    owner?: AttachmentOwnerContext
    onChunk?: (chunk: AiImageGenerateProgressChunk) => void
  }): Promise<LegacyImageResult> {
    const owner = this.owner(input.owner)
    if (input.requestId && input.onChunk) {
      input.onChunk({ __requestId: input.requestId })
    }
    if (input.requestId) {
      this.pendingRequests.add(input.requestId)
    }
    const request = input.requestId
      ? { ...input.request, clientTag: input.requestId }
      : input.request
    const created = await this.options.tasks.create(request, owner, {
      legacySize: input.legacySize,
      legacyAspectRatio: input.legacyAspectRatio
    })
    if (input.requestId) {
      this.requestTasks.set(input.requestId, {
        taskId: created.taskId,
        owner
      })
    }

    let resolveSettled: (task: AiImageTask) => void = () => undefined
    let rejectSettled: (error: unknown) => void = () => undefined
    const settled = new Promise<AiImageTask>((resolve, reject) => {
      resolveSettled = resolve
      rejectSettled = reject
    })
    let finished = false
    const settle = (task: AiImageTask | null) => {
      if (
        finished ||
        !task ||
        !SETTLED_STATES.has(task.state)
      ) {
        return
      }
      finished = true
      resolveSettled(task)
    }
    const subscription = this.options.tasks.subscribe(
      { taskId: created.taskId },
      owner,
      (event) => {
        try {
          this.emitLegacyEvent(event, input.onChunk)
          settle(this.options.tasks.get(created.taskId, owner))
        } catch (error) {
          if (!finished) {
            finished = true
            rejectSettled(error)
          }
        }
      }
    )
    for (const snapshot of subscription.snapshots) settle(snapshot)

    try {
      const pendingOwner = input.requestId
        ? this.pendingAborts.get(input.requestId)
        : undefined
      if (
        pendingOwner &&
        this.sameOwner(pendingOwner, owner)
      ) {
        await this.options.tasks.cancel(created.taskId, owner)
        this.pendingAborts.delete(input.requestId as string)
      } else {
        await this.options.tasks.runSubmission(created.taskId)
      }
      this.options.worker.wake()
      settle(this.options.tasks.get(created.taskId, owner))
      const terminal = await settled
      if (input.onChunk && terminal.state === 'completed') {
        input.onChunk({
          type: 'status',
          stage: 'completed',
          message: `生成完成，返回 ${terminal.artifacts.length} 张`,
          received: terminal.artifacts.length,
          total:
            terminal.request.output?.count ||
            terminal.artifacts.length
        })
      }
      return await this.readResult(terminal, owner)
    } finally {
      this.options.tasks.unsubscribe(
        subscription.subscriptionId,
        owner
      )
      if (input.requestId) {
        this.requestTasks.delete(input.requestId)
        this.pendingAborts.delete(input.requestId)
        this.pendingRequests.delete(input.requestId)
      }
    }
  }

  async generate(
    input: LegacyImageGenerateInput,
    owner?: AttachmentOwnerContext
  ): Promise<LegacyImageResult> {
    return await this.execute({
      request: normalizeLegacyGenerateInput(input),
      legacySize: input.size,
      legacyAspectRatio: input.aspectRatio,
      owner
    })
  }

  async generateStream(
    input: LegacyImageGenerateInput,
    onChunk: (chunk: AiImageGenerateProgressChunk) => void,
    requestId: string,
    owner?: AttachmentOwnerContext
  ): Promise<LegacyImageResult> {
    return await this.execute({
      request: normalizeLegacyGenerateInput(input),
      legacySize: input.size,
      legacyAspectRatio: input.aspectRatio,
      requestId,
      owner,
      onChunk
    })
  }

  async edit(
    input: LegacyImageEditInput,
    owner?: AttachmentOwnerContext
  ): Promise<LegacyImageResult> {
    return await this.execute({
      request: normalizeLegacyEditInput(input),
      legacySize: input.size,
      legacyAspectRatio: input.aspectRatio,
      requestId: input.requestId,
      owner
    })
  }

  async abort(
    requestId: string,
    owner?: AttachmentOwnerContext
  ): Promise<void> {
    const caller = this.owner(owner)
    const binding = this.requestTasks.get(requestId)
    if (!binding) {
      if (this.pendingRequests.has(requestId)) {
        this.pendingAborts.set(requestId, caller)
      }
      return
    }
    if (!this.sameOwner(caller, binding.owner)) return
    await this.options.tasks.cancel(binding.taskId, binding.owner)
    this.options.worker.wake()
  }
}
