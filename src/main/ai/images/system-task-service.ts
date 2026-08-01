import sharp from 'sharp'
import type {
  AiImageArtifact,
  AiImageArtifactPreview,
  AiImageCapabilities,
  AiImageRequest,
  AiImageSystemTaskDetail,
  AiImageSystemTaskEvent,
  AiImageSystemTaskEventPage,
  AiImageSystemTaskListInput,
  AiImageSystemTaskSummary,
  AiImageTaskError,
  AiImageUsage,
  ImageProtocolResolutionDiagnostic
} from '../../../shared/types/ai'
import type { AttachmentStoreLike } from '../attachments'
import type { ImageSecretCodec } from './secret-codec'
import { ImageTaskService } from './task-service'
import {
  buildImageTaskPage,
  decodeImageTaskCursor,
  normalizeImageTaskListLimit,
  type ImageTaskRecord,
  type ImageTaskStore
} from './task-store'

const EVENT_LIST_DEFAULT_LIMIT = 20
const EVENT_LIST_MAX_LIMIT = 100
const MIME_TYPE_TOKEN = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i

function parseJson(value: string | undefined): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function publicMimeType(value: unknown): string | undefined {
  const mimeType = optionalString(value)
  return mimeType && MIME_TYPE_TOKEN.test(mimeType) ? mimeType : undefined
}

function normalizeEventLimit(limit?: number): number {
  if (!Number.isFinite(limit)) return EVENT_LIST_DEFAULT_LIMIT
  return Math.max(
    1,
    Math.min(EVENT_LIST_MAX_LIMIT, Math.floor(limit as number))
  )
}

function decodeEventCursor(cursor?: string): number | undefined {
  if (!cursor) return undefined
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as { revision?: unknown }
    return typeof parsed.revision === 'number' &&
      Number.isInteger(parsed.revision) &&
      parsed.revision >= 0
      ? parsed.revision
      : undefined
  } catch {
    return undefined
  }
}

function encodeEventCursor(revision: number): string {
  return Buffer.from(JSON.stringify({ revision }), 'utf8').toString('base64url')
}

function publicLifecycle(value: unknown): AiImageCapabilities['lifecycle'] | undefined {
  const lifecycle = objectValue(value)
  if (
    lifecycle?.mode !== 'sync' &&
    lifecycle?.mode !== 'stream' &&
    lifecycle?.mode !== 'async'
  ) {
    return undefined
  }
  if (
    typeof lifecycle.nativePreview !== 'boolean' ||
    typeof lifecycle.cancellable !== 'boolean'
  ) {
    return undefined
  }
  return {
    mode: lifecycle.mode,
    nativePreview: lifecycle.nativePreview,
    cancellable: lifecycle.cancellable
  }
}

function sourceExport(
  record: ImageTaskRecord,
  codec: ImageSecretCodec
): AiImageSystemTaskDetail['sourceExport'] {
  if (record.state !== 'completed') {
    return {
      available: false,
      urlCount: 0,
      unavailableReason: 'task_not_completed'
    }
  }
  if (!record.outputSourcesEncrypted) {
    return {
      available: false,
      urlCount: 0,
      unavailableReason: 'historical_source_not_retained'
    }
  }
  try {
    const parsed = JSON.parse(codec.decrypt(record.outputSourcesEncrypted))
    if (
      !Array.isArray(parsed) ||
      parsed.length > 100 ||
      !parsed.every(
        (value) => typeof value === 'string' && value.trim().length > 0
      )
    ) {
      throw new Error('invalid source snapshot')
    }
    const urlCount = parsed.length
    if (urlCount === 0) {
      return {
        available: false,
        urlCount: 0,
        unavailableReason: 'provider_returned_no_urls'
      }
    }
    return { available: true, urlCount }
  } catch {
    return {
      available: false,
      urlCount: 0,
      unavailableReason: 'decrypt_failed'
    }
  }
}

function eventFromRecord(
  record: {
    eventId: string
    taskId: string
    revision: number
    type: AiImageSystemTaskEvent['type']
    payloadJson: string
    createdAt: number
  },
  fallbackState: AiImageSystemTaskEvent['state']
): AiImageSystemTaskEvent {
  const payload = objectValue(parseJson(record.payloadJson))
  const preview = objectValue(payload?.preview)
  const previewImage = optionalString(preview?.image)
  const previewAvailable =
    typeof preview?.available === 'boolean'
      ? preview.available
      : Boolean(previewImage)
  const previewIndex = optionalNumber(preview?.index)
  const previewMimeType = publicMimeType(preview?.mimeType)
  const artifact = objectValue(payload?.artifact) as AiImageArtifact | undefined
  const error = objectValue(payload?.error) as AiImageTaskError | undefined
  const usage = objectValue(payload?.usage) as AiImageUsage | undefined
  return {
    eventId: record.eventId,
    taskId: record.taskId,
    revision: record.revision,
    type: record.type,
    state: optionalString(payload?.state) as AiImageSystemTaskEvent['state'] || fallbackState,
    progress: optionalNumber(payload?.progress),
    ...(preview
      ? {
          preview: {
            available: previewAvailable,
            ...(previewIndex === undefined ? {} : { index: previewIndex }),
            ...(previewMimeType ? { mimeType: previewMimeType } : {})
          }
        }
      : {}),
    ...(artifact ? { artifact } : {}),
    ...(error ? { error } : {}),
    ...(usage ? { usage } : {}),
    timestamp: record.createdAt
  }
}

export class ImageSystemTaskService {
  constructor(private readonly deps: {
    store: ImageTaskStore
    tasks: ImageTaskService
    codec: ImageSecretCodec
    attachmentStore: AttachmentStoreLike
  }) {}

  list(input: AiImageSystemTaskListInput = {}): {
    tasks: AiImageSystemTaskSummary[]
    nextCursor?: string
  } {
    const limit = normalizeImageTaskListLimit(input.limit)
    const cursor = decodeImageTaskCursor(input.cursor)
    const records = this.deps.store.listSystem({
      group: input.group,
      query: input.query,
      limit: limit + 1,
      ...cursor
    })
    const page = buildImageTaskPage(
      records.map((record) => ({
        taskId: record.taskId,
        createdAt: new Date(record.createdAt).toISOString(),
        record
      })),
      limit
    )
    return {
      tasks: page.tasks.map(({ record }) => this.summary(record)),
      nextCursor: page.nextCursor
    }
  }

  getDetail(input: { taskId: string }): AiImageSystemTaskDetail | null {
    const record = this.deps.store.get(input.taskId)
    if (!record) return null
    const detail: AiImageSystemTaskDetail = {
      ...this.summary(record),
      sourceExport: sourceExport(record, this.deps.codec)
    }
    try {
      detail.fullRequest = JSON.parse(
        this.deps.codec.decrypt(record.requestEncrypted)
      ) as AiImageRequest
    } catch {
      detail.fullRequestUnavailableReason = 'decrypt_failed'
    }
    try {
      const profile = objectValue(JSON.parse(
        this.deps.codec.decrypt(record.profileSnapshotEncrypted)
      ))
      const capabilities = objectValue(profile?.capabilities)
      const lifecycle = publicLifecycle(capabilities?.lifecycle)
      if (lifecycle) detail.lifecycle = lifecycle
    } catch {
      // The public summary remains usable when a historical snapshot cannot decrypt.
    }
    return detail
  }

  listEvents(input: {
    taskId: string
    cursor?: string
    limit?: number
  }): AiImageSystemTaskEventPage {
    const task = this.deps.store.get(input.taskId)
    if (!task) return { events: [] }
    const limit = normalizeEventLimit(input.limit)
    const records = this.deps.store.listEventsPage({
      taskId: input.taskId,
      afterRevision: decodeEventCursor(input.cursor),
      limit: limit + 1
    })
    const events = records.slice(0, limit).map((record) =>
      eventFromRecord(record, task.state)
    )
    const last = events.at(-1)
    return {
      events,
      nextCursor:
        records.length > limit && last
          ? encodeEventCursor(last.revision)
          : undefined
    }
  }

  async getArtifactPreview(input: {
    taskId: string
    artifactId: string
  }): Promise<AiImageArtifactPreview> {
    try {
      const artifact = this.deps.store.getArtifact(
        input.taskId,
        input.artifactId
      )
      const task = this.deps.store.get(input.taskId)
      if (!artifact || !task) throw new Error('artifact unavailable')
      const content = await this.deps.attachmentStore.read(
        artifact.attachmentId,
        { ownerPluginId: task.ownerPluginId }
      )
      const image = sharp(content).rotate().resize({
        width: 512,
        height: 512,
        fit: 'inside',
        withoutEnlargement: true
      })
      const { data, info } = await image.webp({ quality: 80 }).toBuffer({
        resolveWithObject: true
      })
      return {
        artifactId: artifact.artifactId,
        mimeType: 'image/webp',
        width: info.width,
        height: info.height,
        dataUrl: `data:image/webp;base64,${data.toString('base64')}`
      }
    } catch {
      throw new Error(
        `Image artifact preview unavailable: ${input.taskId}/${input.artifactId}`
      )
    }
  }

  private summary(record: ImageTaskRecord): AiImageSystemTaskSummary {
    const task = this.deps.tasks.get(record.taskId, {
      ownerPluginId: '__app__'
    })
    if (!task) throw new Error(`Image task not found: ${record.taskId}`)
    const resolution = parseJson(record.resolutionDiagnosticJson) as
      | ImageProtocolResolutionDiagnostic
      | undefined
    return {
      ...task,
      ownerPluginId: record.ownerPluginId,
      providerId: record.providerId,
      profileId: record.profileId,
      profileVersion: record.profileVersion,
      bindingId: record.bindingId,
      adapter: { id: record.adapterId, version: record.adapterVersion },
      ...(resolution ? { resolution } : {})
    }
  }
}
