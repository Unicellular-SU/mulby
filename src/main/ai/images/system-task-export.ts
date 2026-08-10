import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { once } from 'node:events'
import { ZipArchive, type EntryData } from 'archiver'
import type {
  AiImageArtifact,
  AiImageOutputOptions,
  AiImageRequestSummary,
  AiImageSystemTaskGroup,
  AiImageSystemTaskEvent,
  AiImageTask,
  AiImageTaskError,
  AiImageTaskExportPreview,
  AiImageTaskExportRequest,
  AiImageTaskExportSelection,
  AiImageTaskState,
  AiImageUsage
} from '../../../shared/types/ai'
import type { AttachmentStoreLike } from '../attachments'
import type { ImageSecretCodec } from './secret-codec'
import type { ImageTaskService } from './task-service'
import type {
  ImageArtifactRecord,
  ImageTaskEventRecord,
  ImageTaskRecord,
  ImageTaskStore
} from './task-store'

const EXPORT_PAGE_SIZE = 100
const MAX_EXPLICIT_TASK_IDS = 10_000
const SAFE_ARCHIVE_IDENTIFIER = /^[A-Za-z0-9._:-]+$/
const ARTIFACT_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp'
}
const IMAGE_TASK_STATES = new Set<AiImageTaskState>([
  'queued', 'preparing', 'submitting', 'submitted', 'running', 'cancelling',
  'downloading', 'completed', 'failed', 'cancelled', 'blocked', 'unknown',
  'reconciling', 'safe_to_retry'
])
const IMAGE_ERROR_CODES = new Set<AiImageTaskError['code']>([
  'invalid_request', 'unsupported_operation', 'unsupported_parameter',
  'auth_failed', 'permission_denied', 'rate_limited', 'quota_exceeded',
  'content_policy', 'input_upload_failed', 'provider_rejected',
  'provider_unavailable', 'network_policy', 'submit_ambiguous',
  'provider_task_not_found', 'poll_failed', 'download_failed',
  'protocol_response_mismatch', 'reconcile_failed',
  'legacy_result_too_large', 'cancelled', 'timeout', 'internal_error'
])
const IMAGE_ERROR_PHASES = new Set<AiImageTaskError['phase']>([
  'validate', 'prepare', 'submit', 'poll', 'cancel', 'download'
])

type ArtifactExportErrorCode =
  | 'invalid_artifact_identifier'
  | 'unsupported_artifact_mime_type'
  | 'image_binary_read_failed'
  | 'base64_read_failed'

interface ArtifactExportError {
  code: ArtifactExportErrorCode
}

export interface ResolvedImageTaskExportSelection {
  records: ImageTaskRecord[]
  missingTaskIds: string[]
}

export interface ImageTaskExportDependencies {
  store: ImageTaskStore
  tasks: ImageTaskService
  codec: ImageSecretCodec
  attachmentStore: AttachmentStoreLike
  resolveSelection(
    selection: AiImageTaskExportSelection
  ): ResolvedImageTaskExportSelection
  now?: () => number
  randomId?: () => string
  /** @internal Main-process/test seam; never populated from IPC or renderer input. */
  createArchive?: () => ImageTaskExportArchive
}

interface ImageTaskExportArchive {
  append(source: Readable | Buffer | string, data: { name: string }): this
  pipe(destination: Writable): Writable
  finalize(): Promise<void>
  abort(): this
  on(event: 'entry', listener: (entry: EntryData) => void): this
  on(event: 'error' | 'warning', listener: (error: Error) => void): this
  once(event: 'error' | 'warning', listener: (error: Error) => void): this
  off(event: 'entry', listener: (entry: EntryData) => void): this
  off(event: 'error' | 'warning', listener: (error: Error) => void): this
}

interface RetainedSources {
  values: string[]
  unavailableReason?:
    | 'historical_source_not_retained'
    | 'provider_returned_no_urls'
    | 'task_not_completed'
    | 'decrypt_failed'
}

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
  return mimeType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType)
    ? mimeType
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined
}

function sanitizedError(value: unknown): AiImageTaskError | undefined {
  const error = objectValue(value)
  if (!error) return undefined
  const code = IMAGE_ERROR_CODES.has(error.code as AiImageTaskError['code'])
    ? error.code as AiImageTaskError['code']
    : 'internal_error'
  const phase = IMAGE_ERROR_PHASES.has(error.phase as AiImageTaskError['phase'])
    ? error.phase as AiImageTaskError['phase']
    : 'submit'
  const billed = error.billed === 'yes' || error.billed === 'no'
    ? error.billed
    : 'unknown'
  const httpStatus = finiteNumber(error.httpStatus)
  const providerCode = optionalString(error.providerCode)
  return {
    code,
    phase,
    message: 'Image task failed',
    retryable: error.retryable === true,
    billed,
    ...(providerCode && /^[A-Za-z0-9._:-]{1,128}$/.test(providerCode)
      ? { providerCode }
      : {}),
    ...(httpStatus !== undefined &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
      ? { httpStatus }
      : {})
  }
}

function sanitizedArtifact(value: unknown): AiImageArtifact | undefined {
  const artifact = objectValue(value)
  if (!artifact) return undefined
  const artifactId = optionalString(artifact.artifactId)
  const attachmentId = optionalString(artifact.attachmentId)
  const mimeType = publicMimeType(artifact.mimeType)
  const size = finiteNumber(artifact.size)
  const sha256 = optionalString(artifact.sha256)
  const createdAt = optionalString(artifact.createdAt)
  if (
    !artifactId ||
    !attachmentId ||
    !mimeType ||
    size === undefined ||
    size < 0 ||
    !sha256 ||
    !createdAt
  ) {
    return undefined
  }
  const width = finiteNumber(artifact.width)
  const height = finiteNumber(artifact.height)
  return {
    artifactId,
    attachmentId,
    mimeType,
    size,
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    sha256,
    createdAt
  }
}

function sanitizedUsage(value: unknown): AiImageUsage | undefined {
  const usage = objectValue(value)
  if (!usage || (usage.source !== 'provider' && usage.source !== 'estimated')) {
    return undefined
  }
  const inputTokens = finiteNumber(usage.inputTokens)
  const outputTokens = finiteNumber(usage.outputTokens)
  const generatedImages = finiteNumber(usage.generatedImages)
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(generatedImages === undefined ? {} : { generatedImages }),
    source: usage.source
  }
}

function sanitizedRequestSummary(
  summary: AiImageRequestSummary
): AiImageRequestSummary {
  const output = objectValue(summary.output)
  let sanitizedOutput: AiImageOutputOptions | undefined
  if (output) {
    const exactSize = objectValue(output.exactSize)
    const width = finiteNumber(exactSize?.width)
    const height = finiteNumber(exactSize?.height)
    sanitizedOutput = {
      ...(typeof output.aspectRatio === 'string'
        ? { aspectRatio: output.aspectRatio }
        : {}),
      ...(width !== undefined && height !== undefined
        ? { exactSize: { width, height } }
        : {}),
      ...(output.resolution === 'auto' || output.resolution === '512' ||
        output.resolution === '1K' || output.resolution === '2K' ||
        output.resolution === '4K'
        ? { resolution: output.resolution }
        : {}),
      ...(typeof output.quality === 'string' ? { quality: output.quality } : {}),
      ...(output.format === 'png' || output.format === 'jpeg' ||
        output.format === 'webp'
        ? { format: output.format }
        : {}),
      ...(output.background === 'auto' || output.background === 'opaque' ||
        output.background === 'transparent'
        ? { background: output.background }
        : {}),
      ...(finiteNumber(output.count) === undefined
        ? {}
        : { count: finiteNumber(output.count) })
    }
  }
  return {
    operation: summary.operation,
    model: summary.model,
    ...(summary.clientTag === undefined ? {} : { clientTag: summary.clientTag }),
    inputCount: summary.inputCount,
    ...(sanitizedOutput ? { output: sanitizedOutput } : {})
  }
}

function sanitizedCancellation(
  value: unknown
): AiImageTask['cancellation'] | undefined {
  const cancellation = objectValue(value)
  if (
    !cancellation ||
    (cancellation.scope !== 'provider' && cancellation.scope !== 'local') ||
    typeof cancellation.remoteMayContinue !== 'boolean' ||
    typeof cancellation.requestedAt !== 'string'
  ) {
    return undefined
  }
  return {
    scope: cancellation.scope,
    remoteMayContinue: cancellation.remoteMayContinue,
    requestedAt: cancellation.requestedAt
  }
}

export function imageSystemEventFromRecord(
  record: ImageTaskEventRecord,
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
  const artifact = sanitizedArtifact(payload?.artifact)
  const error = sanitizedError(payload?.error)
  const usage = sanitizedUsage(payload?.usage)
  const state = IMAGE_TASK_STATES.has(payload?.state as AiImageTaskState)
    ? payload?.state as AiImageTaskState
    : fallbackState
  return {
    eventId: record.eventId,
    taskId: record.taskId,
    revision: record.revision,
    type: record.type,
    state,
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

function resolveExplicitIds(
  store: ImageTaskStore,
  taskIds: string[]
): ResolvedImageTaskExportSelection {
  const seen = new Set<string>()
  const records: ImageTaskRecord[] = []
  const missingTaskIds: string[] = []
  for (const taskId of taskIds) {
    if (seen.has(taskId)) continue
    seen.add(taskId)
    const record = store.get(taskId)
    if (record) records.push(record)
    else missingTaskIds.push(taskId)
  }
  return { records, missingTaskIds }
}

function collectAllPages(
  store: ImageTaskStore,
  input: { group?: AiImageSystemTaskGroup; query?: string }
): ResolvedImageTaskExportSelection {
  const records: ImageTaskRecord[] = []
  let cursor: { beforeCreatedAt?: number; beforeTaskId?: string } = {}
  while (true) {
    const page = store.listSystem({
      group: input.group,
      query: input.query,
      limit: EXPORT_PAGE_SIZE,
      ...cursor
    })
    records.push(...page)
    if (page.length < EXPORT_PAGE_SIZE) break
    const last = page.at(-1)
    if (!last) break
    cursor = {
      beforeCreatedAt: last.createdAt,
      beforeTaskId: last.taskId
    }
  }
  return { records, missingTaskIds: [] }
}

export function resolveSelection(
  store: ImageTaskStore,
  selection: AiImageTaskExportSelection
): ResolvedImageTaskExportSelection {
  switch (selection.scope.kind) {
    case 'current':
      return resolveExplicitIds(store, [selection.scope.taskId])
    case 'selected':
      return resolveExplicitIds(
        store,
        selection.scope.taskIds.slice(0, MAX_EXPLICIT_TASK_IDS)
      )
    case 'filtered':
      return collectAllPages(store, {
        group: selection.scope.group,
        query: selection.scope.query
      })
    case 'all':
      return collectAllPages(store, { group: 'all' })
  }
}

function retainedSources(
  record: ImageTaskRecord,
  codec: ImageSecretCodec
): RetainedSources {
  if (record.state !== 'completed') {
    return { values: [], unavailableReason: 'task_not_completed' }
  }
  if (!record.outputSourcesEncrypted) {
    return {
      values: [],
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
      return { values: [], unavailableReason: 'decrypt_failed' }
    }
    if (parsed.length === 0) {
      return {
        values: [],
        unavailableReason: 'provider_returned_no_urls'
      }
    }
    return { values: parsed as string[] }
  } catch {
    return { values: [], unavailableReason: 'decrypt_failed' }
  }
}

function isSafeIdentifier(value: string): boolean {
  return SAFE_ARCHIVE_IDENTIFIER.test(value) && value !== '.' && value !== '..'
}

function artifactArchivePath(
  taskId: string,
  artifact: ImageArtifactRecord
): { path?: string; error?: ArtifactExportErrorCode } {
  if (!isSafeIdentifier(taskId) || !isSafeIdentifier(artifact.artifactId)) {
    return { error: 'invalid_artifact_identifier' }
  }
  const extension = ARTIFACT_EXTENSIONS[artifact.mimeType]
  if (!extension) return { error: 'unsupported_artifact_mime_type' }
  return {
    path: `images/${taskId}/${artifact.artifactId}.${extension}`
  }
}

function artifactKey(taskId: string, artifactId: string): string {
  return `${taskId}\0${artifactId}`
}

function appendError(
  errors: Map<string, ArtifactExportError[]>,
  taskId: string,
  artifactId: string,
  code: ArtifactExportErrorCode
): void {
  const key = artifactKey(taskId, artifactId)
  const existing = errors.get(key) || []
  existing.push({ code })
  errors.set(key, existing)
}

function imageTaskExportInfrastructureError(): Error & {
  code: 'image_task_export_failed'
} {
  const error = Object.assign(new Error('Image task export failed'), {
    code: 'image_task_export_failed' as const
  })
  error.stack = undefined
  return error
}

function collectEvents(
  store: ImageTaskStore,
  record: ImageTaskRecord
): AiImageSystemTaskEvent[] {
  const events: AiImageSystemTaskEvent[] = []
  let afterRevision: number | undefined
  while (true) {
    const page = store.listEventsPage({
      taskId: record.taskId,
      afterRevision,
      throughRevision: record.revision,
      limit: EXPORT_PAGE_SIZE
    })
    events.push(...page.map((event) =>
      imageSystemEventFromRecord(event, record.state)
    ))
    if (page.length < EXPORT_PAGE_SIZE) break
    const last = page.at(-1)
    if (!last) break
    afterRevision = last.revision
  }
  return events
}

async function appendBufferEntry(
  archive: ImageTaskExportArchive,
  content: Buffer,
  name: string
): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const cleanup = () => {
      archive.off('entry', onEntry)
      archive.off('error', onError)
      archive.off('warning', onError)
    }
    const onEntry = (entry: EntryData) => {
      if (entry.name !== name) return
      cleanup()
      resolvePromise()
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    archive.on('entry', onEntry)
    archive.on('error', onError)
    archive.on('warning', onError)
    try {
      archive.append(content, { name })
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

async function writeChunk(stream: PassThrough, value: string): Promise<void> {
  if (!stream.write(value, 'utf8')) await once(stream, 'drain')
}

export class ImageTaskExportService {
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly createArchive: () => ImageTaskExportArchive

  constructor(private readonly deps: ImageTaskExportDependencies) {
    this.now = deps.now || Date.now
    this.randomId = deps.randomId || randomUUID
    this.createArchive = deps.createArchive ||
      (() => new ZipArchive({ zlib: { level: 6 } }))
  }

  preview(selection: AiImageTaskExportSelection): AiImageTaskExportPreview {
    const snapshot = this.deps.resolveSelection(selection)
    let artifactCount = 0
    let sourceUrlCount = 0
    let unavailableSourceTaskCount = 0
    for (const record of snapshot.records) {
      artifactCount += this.deps.store.listArtifacts(record.taskId).length
      const sources = retainedSources(record, this.deps.codec)
      sourceUrlCount += sources.values.length
      if (sources.unavailableReason) unavailableSourceTaskCount += 1
    }
    const sensitiveKinds: AiImageTaskExportPreview['sensitiveKinds'] = []
    if (selection.contents.prompt) sensitiveKinds.push('prompt')
    if (selection.contents.base64) sensitiveKinds.push('base64')
    if (selection.contents.sourceUrls) sensitiveKinds.push('sourceUrls')
    if (selection.contents.imageBinary) sensitiveKinds.push('imageBinary')
    return {
      taskCount: snapshot.records.length,
      artifactCount,
      sourceUrlCount,
      unavailableSourceTaskCount,
      missingTaskIds: snapshot.missingTaskIds,
      sensitiveKinds
    }
  }

  async exportTo(
    request: AiImageTaskExportRequest,
    destinationPath: string
  ): Promise<{
    taskCount: number
    artifactCount: number
    bytesWritten: number
  }> {
    if (!/\.zip$/i.test(destinationPath)) {
      throw new Error('Image task export destination must end with .zip')
    }
    if (
      Object.values(request.contents).some(Boolean) &&
      !request.confirmSensitive
    ) {
      throw new Error('Sensitive image task export requires confirmation')
    }

    const snapshot = this.deps.resolveSelection(request)
    const artifactsByTask = new Map<string, ImageArtifactRecord[]>()
    const publicTasksById = new Map<string, AiImageTask>()
    let artifactCount = 0
    for (const record of snapshot.records) {
      const publicTask = this.deps.tasks.get(record.taskId, {
        ownerPluginId: '__app__'
      })
      if (!publicTask) {
        throw new Error('Image task export snapshot is unavailable')
      }
      publicTasksById.set(record.taskId, publicTask)
      const artifacts = this.deps.store.listArtifacts(record.taskId)
      artifactsByTask.set(record.taskId, artifacts)
      artifactCount += artifacts.length
    }

    const randomId = this.randomId()
    if (!isSafeIdentifier(randomId)) {
      throw new Error('Image task export temporary identifier is invalid')
    }
    const temporaryPath = join(
      dirname(destinationPath),
      `.${basename(destinationPath)}.tmp-${randomId}`
    )
    let archive: ImageTaskExportArchive
    try {
      archive = this.createArchive()
    } catch {
      throw imageTaskExportInfrastructureError()
    }
    let output: ReturnType<typeof createWriteStream> | undefined
    let outputSettled: Promise<void> | undefined
    const errors = new Map<string, ArtifactExportError[]>()
    let manifest: PassThrough | undefined
    let ownsTemporaryFile = false

    try {
      const createdOutput = createWriteStream(temporaryPath, { flags: 'wx' })
      output = createdOutput
      outputSettled = finished(createdOutput).catch(() => undefined)
      createdOutput.once('open', () => {
        ownsTemporaryFile = true
      })
      const outputClosed = new Promise<void>((resolvePromise) => {
        createdOutput.once('close', resolvePromise)
      })
      const archiveFailed = new Promise<never>((_resolvePromise, reject) => {
        archive.once('warning', reject)
        archive.once('error', reject)
        createdOutput.once('error', reject)
      })
      void archiveFailed.catch(() => undefined)
      archive.pipe(createdOutput)

      if (request.contents.imageBinary) {
        for (const record of snapshot.records) {
          for (const artifact of artifactsByTask.get(record.taskId) || []) {
            const entry = artifactArchivePath(record.taskId, artifact)
            if (!entry.path) {
              appendError(
                errors,
                record.taskId,
                artifact.artifactId,
                entry.error || 'invalid_artifact_identifier'
              )
              continue
            }
            let content: Buffer | undefined
            try {
              content = await this.deps.attachmentStore.read(
                artifact.attachmentId,
                { ownerPluginId: record.ownerPluginId }
              )
            } catch {
              appendError(
                errors,
                record.taskId,
                artifact.artifactId,
                'image_binary_read_failed'
              )
              continue
            }
            await Promise.race([
              appendBufferEntry(archive, content, entry.path),
              archiveFailed
            ])
            content = undefined
          }
        }
      }

      manifest = new PassThrough({ highWaterMark: 1 })
      archive.append(manifest, { name: 'manifest.json' })
      await Promise.race([
        this.writeManifest({
          stream: manifest,
          request,
          snapshot,
          artifactsByTask,
          publicTasksById,
          errors
        }),
        archiveFailed
      ])
      manifest.end()

      await Promise.race([archive.finalize(), archiveFailed])
      await Promise.race([outputClosed, archiveFailed])
      const bytesWritten = (await stat(temporaryPath)).size
      await rename(temporaryPath, destinationPath)
      return {
        taskCount: snapshot.records.length,
        artifactCount,
        bytesWritten
      }
    } catch {
      manifest?.destroy()
      try {
        archive.abort()
      } catch {}
      output?.destroy()
      await outputSettled
      if (ownsTemporaryFile) {
        await unlink(temporaryPath).catch(() => undefined)
      }
      throw imageTaskExportInfrastructureError()
    }
  }

  private async writeManifest(input: {
    stream: PassThrough
    request: AiImageTaskExportRequest
    snapshot: ResolvedImageTaskExportSelection
    artifactsByTask: Map<string, ImageArtifactRecord[]>
    publicTasksById: Map<string, AiImageTask>
    errors: Map<string, ArtifactExportError[]>
  }): Promise<void> {
    const prefix = {
      formatVersion: 1,
      exportedAt: new Date(this.now()).toISOString(),
      selection: input.request.scope,
      contents: { metadata: true, ...input.request.contents },
      missingTaskIds: input.snapshot.missingTaskIds
    }
    await writeChunk(
      input.stream,
      `${JSON.stringify(prefix).slice(0, -1)},"tasks":[`
    )
    for (let taskIndex = 0; taskIndex < input.snapshot.records.length; taskIndex += 1) {
      const record = input.snapshot.records[taskIndex] as ImageTaskRecord
      const publicTask = input.publicTasksById.get(record.taskId)
      if (!publicTask) {
        throw new Error('Image task export snapshot is unavailable')
      }
      let prompt: string | undefined
      if (input.request.contents.prompt) {
        try {
          const fullRequest = JSON.parse(
            this.deps.codec.decrypt(record.requestEncrypted)
          ) as { prompt?: unknown }
          if (typeof fullRequest.prompt === 'string') prompt = fullRequest.prompt
        } catch {
          prompt = undefined
        }
      }
      const sourceUrls = input.request.contents.sourceUrls
        ? retainedSources(record, this.deps.codec)
        : undefined
      const taskPrefix = {
        taskId: record.taskId,
        ownerPluginId: record.ownerPluginId,
        providerId: record.providerId,
        profileId: record.profileId,
        profileVersion: record.profileVersion,
        bindingId: record.bindingId,
        adapter: { id: record.adapterId, version: record.adapterVersion },
        state: publicTask.state,
        billed: publicTask.billed,
        request: {
          summary: sanitizedRequestSummary(publicTask.request),
          ...(prompt === undefined ? {} : { prompt })
        },
        error: sanitizedError(publicTask.error),
        usage: sanitizedUsage(publicTask.usage),
        cancellation: sanitizedCancellation(publicTask.cancellation),
        timestamps: {
          createdAt: publicTask.createdAt,
          updatedAt: publicTask.updatedAt,
          completedAt: publicTask.completedAt
        },
        events: collectEvents(this.deps.store, record),
        ...(sourceUrls ? { sourceUrls } : {})
      }
      if (taskIndex > 0) await writeChunk(input.stream, ',')
      await writeChunk(
        input.stream,
        `${JSON.stringify(taskPrefix).slice(0, -1)},"artifacts":[`
      )
      const artifacts = input.artifactsByTask.get(record.taskId) || []
      for (let artifactIndex = 0; artifactIndex < artifacts.length; artifactIndex += 1) {
        const artifact = artifacts[artifactIndex] as ImageArtifactRecord
        const entry = artifactArchivePath(record.taskId, artifact)
        let base64: string | undefined
        if (input.request.contents.base64) {
          try {
            let content: Buffer | undefined =
              await this.deps.attachmentStore.read(
                artifact.attachmentId,
                { ownerPluginId: record.ownerPluginId }
              )
            base64 = content.toString('base64')
            content = undefined
          } catch {
            appendError(
              input.errors,
              record.taskId,
              artifact.artifactId,
              'base64_read_failed'
            )
          }
        }
        const artifactManifest = {
          artifactId: artifact.artifactId,
          mimeType: artifact.mimeType,
          size: artifact.size,
          width: artifact.width,
          height: artifact.height,
          sha256: artifact.sha256,
          createdAt: artifact.createdAt,
          ...(entry.path && input.request.contents.imageBinary &&
            !(input.errors.get(artifactKey(record.taskId, artifact.artifactId)) || [])
              .some((error) => error.code === 'image_binary_read_failed')
            ? { archivePath: entry.path }
            : {}),
          ...(base64 === undefined ? {} : { base64 }),
          ...((input.errors.get(
            artifactKey(record.taskId, artifact.artifactId)
          ) || []).length > 0
            ? {
                errors: input.errors.get(
                  artifactKey(record.taskId, artifact.artifactId)
                )
              }
            : {})
        }
        if (artifactIndex > 0) await writeChunk(input.stream, ',')
        await writeChunk(input.stream, JSON.stringify(artifactManifest))
        base64 = undefined
      }
      await writeChunk(input.stream, ']}')
    }
    await writeChunk(input.stream, ']}')
  }
}
