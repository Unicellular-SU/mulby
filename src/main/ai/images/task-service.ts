import { randomUUID } from 'node:crypto'
import type {
  AiImageArtifact,
  AiImageCancellationExpectation,
  AiImageProviderDescription,
  AiImageRequest,
  AiImageRequestSummary,
  AiImageTask,
  AiImageTaskError,
  AiImageTaskEvent,
  AiImageRecoveryAction,
  AiImageTaskState,
  AiProviderConfig,
  ImageProtocolResolutionDiagnostic
} from '../../../shared/types/ai'
import type {
  AttachmentOwnerContext,
  AttachmentStoreLike,
  RemoteAttachmentScope
} from '../attachments'
import type {
  AdapterImageOutput,
  AdapterPollResult,
  AdapterRecoveryResult,
  AdapterSubmitContext,
  AdapterSubmitPlan,
  AdapterSubmitResult,
  AdapterUploadResult,
  AiImageAdapter,
  PreparedImageInput,
  ProviderTaskHandle
} from './adapter'
import {
  downloadImageArtifact,
  persistInlineImageArtifact
} from './artifact-store'
import { validateImageRequest } from './capability-validator'
import {
  classifyImageError,
  isAmbiguousDispatchError
} from './errors'
import type { ImageEventHub } from './event-hub'
import { providerImageModelId } from './model-id'
import type {
  AiImageProviderProfile,
  ResolvedImageProfile
} from './provider-profile'
import {
  normalizeImageRequest,
  parseExactSize
} from './request-normalizer'
import { redactImageDiagnostic } from './redaction'
import type { ImageSecretCodec } from './secret-codec'
import type { ImageResultFetcher } from './result-fetcher'
import type {
  ImageTaskRecord,
  ImageTaskStore
} from './task-store'

export interface ResolvedImageExecution {
  provider: AiProviderConfig
  profile: ResolvedImageProfile
  adapter: AiImageAdapter
  credentialGeneration?: string
  allowInsecureLocalhost?: boolean
  /** Signed catalog binding selected for this execution, when applicable. */
  bindingId?: string
  /** Public resolution trace persisted for support diagnostics. */
  resolution?: ImageProtocolResolutionDiagnostic
}

export type ImageInputUploadResult = AdapterUploadResult

export type ImageTaskLifecycleResult =
  | AdapterPollResult
  | {
      state: 'completed'
      outputs: AdapterImageOutput[]
    }
  | {
      state: 'submitted' | 'running' | 'cancelling'
      progress?: number
      retryAfterMs?: number
    }
  | { state: 'cancelled' }
  | { state: 'failed'; error?: AiImageTaskError }

export interface ImageTaskHeartbeatHandle {
  unref?(): void
}

export interface ImageTaskHeartbeatTimer {
  setInterval(
    callback: () => void,
    intervalMs: number
  ): ImageTaskHeartbeatHandle
  clearInterval(handle: ImageTaskHeartbeatHandle): void
}

export interface ImageTaskServiceDependencies {
  store: ImageTaskStore
  codec: ImageSecretCodec
  attachmentStore: AttachmentStoreLike
  resolveExecution: (
    request: AiImageRequest,
    pinned?: {
      providerId: string
      profileId: string
      profileVersion: string
      adapterId: string
      adapterVersion: string
      profileSnapshot: AiImageProviderProfile
      credentialGeneration: string
    }
  ) => ResolvedImageExecution | Promise<ResolvedImageExecution>
  executeSubmit: (
    plan: AdapterSubmitPlan,
    context: {
      taskId: string
      request: AiImageRequest
      execution: ResolvedImageExecution
    }
  ) => AdapterSubmitResult | Promise<AdapterSubmitResult>
  pollTask?: (input: {
    taskId: string
    handle: ProviderTaskHandle
    execution: ResolvedImageExecution
  }) => ImageTaskLifecycleResult | Promise<ImageTaskLifecycleResult>
  recoverTask?: (input: {
    taskId: string
    correlationId: string
    request: AiImageRequest
    elapsedMs: number
    execution: ResolvedImageExecution
  }) => AdapterRecoveryResult | Promise<AdapterRecoveryResult>
  cancelTask?: (input: {
    taskId: string
    handle: ProviderTaskHandle
    execution: ResolvedImageExecution
  }) => ImageTaskLifecycleResult | Promise<ImageTaskLifecycleResult>
  prepareInputs?: (input: {
    taskId: string
    request: AiImageRequest
    owner: AttachmentOwnerContext
    execution: ResolvedImageExecution
  }) => PreparedImageInput[] | Promise<PreparedImageInput[]>
  uploadInput?: (input: {
    taskId: string
    attachmentId: string
    prepared: PreparedImageInput
    endpoint: string
    owner: AttachmentOwnerContext
    execution: ResolvedImageExecution
  }) => ImageInputUploadResult | Promise<ImageInputUploadResult>
  persistOutput?: (input: {
    taskId: string
    ownerPluginId: string
    output: AdapterImageOutput
    execution: ResolvedImageExecution
    signal?: AbortSignal
    expectedDownloadLeaseId?: string
  }) => AiImageArtifact | Promise<AiImageArtifact>
  resultFetcher?: ImageResultFetcher
  artifactTempDir?: string
  randomId?: () => string
  now?: () => number
  heartbeatTimer?: ImageTaskHeartbeatTimer
  eventHub?: ImageEventHub
}

const SYSTEM_HEARTBEAT_TIMER: ImageTaskHeartbeatTimer = {
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: (handle) => {
    clearInterval(handle as ReturnType<typeof setInterval>)
  }
}

const TERMINAL_STATES = new Set<AiImageTaskState>([
  'completed',
  'failed',
  'cancelled'
])
const SETTLED_STATES = new Set<AiImageTaskState>([
  ...TERMINAL_STATES,
  'blocked',
  'unknown',
  'safe_to_retry'
])

function resolveEndpoint(
  baseURL: string | undefined,
  endpoint: string
): string {
  if (/^https?:\/\//i.test(endpoint)) return endpoint
  if (!baseURL) throw new Error('Image provider baseURL is required')
  return `${baseURL.replace(/\/+$/, '')}/${endpoint.replace(/^\/+/, '')}`
}

function arrayBufferFrom(buffer: Buffer): ArrayBuffer {
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength
  ) as ArrayBuffer
}

function requestSummary(request: AiImageRequest): AiImageRequestSummary {
  return {
    operation: request.operation,
    model: request.model,
    clientTag: request.clientTag,
    inputCount: request.inputs?.length || 0,
    output: request.output
  }
}

function persistedRequestAttachmentIds(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Persisted image task request is invalid')
  }
  const inputs = (value as { inputs?: unknown }).inputs
  if (inputs === undefined) return []
  if (!Array.isArray(inputs)) {
    throw new Error('Persisted image task inputs are invalid')
  }
  return inputs.map((input) => {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof (input as { attachmentId?: unknown }).attachmentId !==
        'string' ||
      !(input as { attachmentId: string }).attachmentId
    ) {
      throw new Error('Persisted image task attachment is invalid')
    }
    return (input as { attachmentId: string }).attachmentId
  })
}

function parseJson<T>(value?: string): T | undefined {
  if (!value) return undefined
  try {
    return JSON.parse(value) as T
  } catch {
    return undefined
  }
}

function toIso(value?: number): string | undefined {
  return value === undefined ? undefined : new Date(value).toISOString()
}

export class ImageTaskService {
  private readonly randomId: () => string
  private readonly now: () => number
  private readonly heartbeatTimer: ImageTaskHeartbeatTimer
  private readonly submissionLocks = new Map<string, Promise<void>>()
  private readonly pendingHandles = new Map<
    string,
    {
      handle: ProviderTaskHandle
      execution: ResolvedImageExecution
      fromStates: AiImageTaskState[]
    }
  >()
  private readonly activeDownloads = new Map<string, AbortController>()

  constructor(private readonly deps: ImageTaskServiceDependencies) {
    this.randomId = deps.randomId || randomUUID
    this.now = deps.now || Date.now
    this.heartbeatTimer = deps.heartbeatTimer || SYSTEM_HEARTBEAT_TIMER
    if (deps.eventHub) {
      deps.store.setEventListener((owner, event, clientTag) => {
        deps.eventHub?.emit(owner, event, clientTag)
      })
    }
  }

  describeExecution(
    execution: ResolvedImageExecution,
    model?: string
  ): AiImageProviderDescription {
    return {
      providerId: String(execution.provider.id),
      model,
      profile: {
        id: execution.profile.profile.id,
        version: execution.profile.profile.version,
        adapter: execution.profile.profile.adapter
      },
      capabilities: execution.profile.capabilities,
      capabilitySources: execution.profile.capabilitySources,
      warnings: execution.profile.warnings.map((message) => ({
        code: 'unsupported_parameter',
        message
      })),
      requiresConfirmation: execution.profile.requiresConfirmation
    }
  }

  async create(
    input: AiImageRequest,
    owner: AttachmentOwnerContext,
    options: {
      retryOf?: string
      legacySize?: string
      legacyAspectRatio?: string
    } = {}
  ): Promise<AiImageTask> {
    if (!this.deps.codec.isAvailable()) {
      throw new Error('Image secure storage unavailable')
    }
    let request = normalizeImageRequest(input)
    const execution = await this.deps.resolveExecution(request)
    const sizeMode =
      execution.profile.capabilities.output.sizeMode
    const legacyExactSize = parseExactSize(options.legacySize)
    if (legacyExactSize && sizeMode === 'exact') {
      request = {
        ...request,
        output: {
          ...request.output,
          exactSize: legacyExactSize,
          aspectRatio: undefined,
          resolution: undefined
        }
      }
    }
    if (
      options.legacySize &&
      !options.legacyAspectRatio &&
      sizeMode === 'ratio' &&
      request.output?.exactSize
    ) {
      const { width, height } = request.output.exactSize
      const gcd = (left: number, right: number): number =>
        right === 0 ? left : gcd(right, left % right)
      const divisor = gcd(width, height)
      request = {
        ...request,
        output: {
          ...request.output,
          exactSize: undefined,
          aspectRatio: `${width / divisor}:${height / divisor}`
        }
      }
    }
    if (execution.profile.requiresConfirmation) {
      throw new Error('Image provider profile requires user confirmation')
    }
    const validation = validateImageRequest(
      request,
      execution.profile.capabilities
    )
    if (!validation.valid || !validation.normalized) {
      throw new Error(
        validation.errors[0]?.message || 'Image request validation failed'
      )
    }
    const normalized = validation.normalized
    const taskId = this.randomId()
    this.deps.store.insert({
      taskId,
      correlationId: taskId,
      bindingId: execution.bindingId,
      resolutionDiagnosticJson: execution.resolution
        ? JSON.stringify(redactImageDiagnostic(execution.resolution))
        : undefined,
      ownerPluginId: owner.ownerPluginId,
      clientTag: normalized.clientTag,
      operation: normalized.operation,
      model: normalized.model,
      providerId: String(execution.provider.id),
      profileId: execution.profile.profile.id,
      profileVersion: execution.profile.profile.version,
      profileSnapshotEncrypted: this.deps.codec.encrypt(
        JSON.stringify(execution.profile.profile)
      ),
      adapterId: execution.adapter.id,
      adapterVersion: execution.adapter.version,
      credentialGeneration:
        execution.credentialGeneration || 'no-credential',
      requestEncrypted: this.deps.codec.encrypt(JSON.stringify(normalized)),
      requestSummaryJson: JSON.stringify(requestSummary(normalized)),
      attachmentIds:
        normalized.inputs?.map((item) => item.attachmentId) || [],
      retryOf: options.retryOf
    })
    const task = this.get(taskId, owner)
    if (!task) throw new Error(`Image task not found after creation: ${taskId}`)
    return task
  }

  async submit(
    request: AiImageRequest,
    owner: AttachmentOwnerContext
  ): Promise<AiImageTask> {
    const created = await this.create(request, owner)
    await this.runSubmission(created.taskId)
    return this.get(created.taskId, owner) as AiImageTask
  }

  private async loadExecution(record: ImageTaskRecord): Promise<{
    request: AiImageRequest
    execution: ResolvedImageExecution
  }> {
    const request = JSON.parse(
      this.deps.codec.decrypt(record.requestEncrypted)
    ) as AiImageRequest
    const pinnedProfile = JSON.parse(
      this.deps.codec.decrypt(record.profileSnapshotEncrypted)
    ) as AiImageProviderProfile
    if (
      pinnedProfile.id !== record.profileId ||
      pinnedProfile.version !== record.profileVersion ||
      pinnedProfile.adapter !== record.adapterId
    ) {
      throw new Error('Pinned image profile snapshot is invalid')
    }
    const execution = await this.deps.resolveExecution(request, {
      providerId: record.providerId,
      profileId: record.profileId,
      profileVersion: record.profileVersion,
      adapterId: record.adapterId,
      adapterVersion: record.adapterVersion,
      profileSnapshot: pinnedProfile,
      credentialGeneration: record.credentialGeneration
    })
    if (
      String(execution.provider.id) !== record.providerId ||
      execution.adapter.id !== record.adapterId ||
      execution.adapter.version !== record.adapterVersion
    ) {
      throw new Error('Pinned image adapter is unavailable')
    }
    execution.profile = {
      ...execution.profile,
      profile: pinnedProfile,
      capabilities: pinnedProfile.capabilities
    }
    return { request, execution }
  }

  private encodePendingOutputs(outputs: AdapterImageOutput[]): Buffer {
    return this.deps.codec.encrypt(
      JSON.stringify({
        kind: 'image_outputs',
        version: 1,
        outputs
      })
    )
  }

  private decodePendingOutputEnvelope(
    value: Buffer
  ): AdapterImageOutput[] | undefined {
    try {
      const envelope = JSON.parse(this.deps.codec.decrypt(value)) as {
        kind?: unknown
        version?: unknown
        outputs?: unknown
      }
      if (
        envelope.kind === 'image_outputs' &&
        envelope.version === 1 &&
        Array.isArray(envelope.outputs)
      ) {
        return envelope.outputs.filter(
          (output): output is AdapterImageOutput =>
            Boolean(output) &&
            typeof output === 'object' &&
            (typeof (output as AdapterImageOutput).base64 === 'string' ||
              typeof (output as AdapterImageOutput).url === 'string')
        )
      }
    } catch {
      // The pending output may be a legacy encrypted result URL.
    }
    return undefined
  }

  private decodePendingOutputs(value: Buffer): AdapterImageOutput[] {
    const envelope = this.decodePendingOutputEnvelope(value)
    if (envelope) return envelope
    const decrypted = this.deps.codec.decrypt(value)
    return [{ url: decrypted }]
  }

  private async defaultPrepareInputs(input: {
    taskId: string
    request: AiImageRequest
    owner: AttachmentOwnerContext
    execution: ResolvedImageExecution
  }): Promise<PreparedImageInput[]> {
    const prepared: PreparedImageInput[] = []
    for (const imageInput of input.request.inputs || []) {
      const attachment = this.deps.attachmentStore.get(
        imageInput.attachmentId,
        input.owner
      )
      if (!attachment) {
        throw new Error(`Attachment not found: ${imageInput.attachmentId}`)
      }
      const acceptedMimeTypes =
        input.execution.profile.capabilities.input.acceptedMimeTypes.map(
          (value) => value.toLowerCase()
        )
      const mimeType = attachment.mimeType.toLowerCase()
      if (!acceptedMimeTypes.includes(mimeType)) {
        throw Object.assign(
          new Error(
            'Attachment MIME type is not accepted by the pinned image profile'
          ),
          { code: 'invalid_request' }
        )
      }
      const maxBytes =
        input.execution.profile.capabilities.input.maxBytesPerImage
      if (maxBytes !== undefined && attachment.size > maxBytes) {
        throw Object.assign(
          new Error(
            'Attachment exceeds the pinned image profile byte limit'
          ),
          { code: 'invalid_request' }
        )
      }
      const content = await this.deps.attachmentStore.read(
        imageInput.attachmentId,
        input.owner
      )
      if (maxBytes !== undefined && content.byteLength > maxBytes) {
        throw Object.assign(
          new Error(
            'Attachment exceeds the pinned image profile byte limit'
          ),
          { code: 'invalid_request' }
        )
      }
      prepared.push({
        attachmentId: imageInput.attachmentId,
        role: imageInput.role,
        data: arrayBufferFrom(content),
        mimeType: attachment.mimeType,
        filename: attachment.filename
      })
    }

    const requestMapping = input.execution.profile.profile.request as unknown as {
      editTransport?: string
      referenceImages?: { mode?: string }
    }
    const usesProviderUploads =
      requestMapping.editTransport === 'uploads' ||
      requestMapping.referenceImages?.mode === 'uploaded-urls'
    if (!usesProviderUploads) {
      return prepared
    }
    const endpointTemplate =
      input.execution.profile.profile.endpoints.upload
    if (!endpointTemplate) {
      throw new Error('Image upload-reference profile has no upload endpoint')
    }
    const endpoint = resolveEndpoint(
      input.execution.provider.baseURL,
      endpointTemplate
    )
    const purpose = `image-${input.request.operation}`
    if (!input.execution.credentialGeneration) {
      throw new Error(
        'Image upload-reference profile requires a credential generation'
      )
    }
    const remoteScope: RemoteAttachmentScope = {
      providerId: String(input.execution.provider.id),
      profileId: input.execution.profile.profile.id,
      profileVersion: input.execution.profile.profile.version,
      uploadEndpoint: endpoint,
      credentialGeneration: input.execution.credentialGeneration,
      purpose
    }

    for (const item of prepared) {
      if (item.role === 'mask') continue
      const cached = this.deps.attachmentStore.getRemote(
        item.attachmentId,
        remoteScope,
        input.owner
      )
      if (cached?.uri) {
        item.providerUrl = cached.uri
        continue
      }
      if (!this.deps.uploadInput) {
        throw new Error('Image input uploader is not configured')
      }
      const uploaded = await this.deps.uploadInput({
        taskId: input.taskId,
        attachmentId: item.attachmentId,
        prepared: item,
        endpoint,
        owner: input.owner,
        execution: input.execution
      })
      try {
        this.deps.attachmentStore.setRemote(
          item.attachmentId,
          {
            ...remoteScope,
            fileId: uploaded.fileId,
            uri: uploaded.uri,
            expiresAt: uploaded.expiresAt
          },
          input.owner
        )
      } catch (error) {
        throw Object.assign(
          error instanceof Error ? error : new Error(String(error)),
          { dispatched: true }
        )
      }
      item.providerUrl = uploaded.uri
    }
    return prepared
  }

  private async persistOutput(input: {
    taskId: string
    ownerPluginId: string
    output: AdapterImageOutput
    execution: ResolvedImageExecution
    signal?: AbortSignal
    expectedDownloadLeaseId?: string
  }): Promise<AiImageArtifact> {
    if (this.deps.persistOutput) return await this.deps.persistOutput(input)
    if (!this.deps.artifactTempDir) {
      throw new Error('Image artifact storage is not configured')
    }
    if (input.output.base64) {
      return await persistInlineImageArtifact({
        taskId: input.taskId,
        ownerPluginId: input.ownerPluginId,
        base64: input.output.base64,
        mimeType: input.output.mimeType,
        attachmentStore: this.deps.attachmentStore,
        taskStore: this.deps.store,
        expectedDownloadLeaseId: input.expectedDownloadLeaseId
      })
    }
    if (input.output.url) {
      if (!this.deps.resultFetcher) {
        throw new Error('Image result fetcher is not configured')
      }
      return await downloadImageArtifact({
        taskId: input.taskId,
        ownerPluginId: input.ownerPluginId,
        url: input.output.url,
        tempDir: this.deps.artifactTempDir,
        attachmentStore: this.deps.attachmentStore,
        taskStore: this.deps.store,
        expectedDownloadLeaseId: input.expectedDownloadLeaseId,
        signal: input.signal,
        resultFetcher: this.deps.resultFetcher
      })
    }
    throw new Error('Image adapter output contains no image data')
  }

  private async persistAsyncHandle(
    taskId: string,
    handle: ProviderTaskHandle,
    execution: ResolvedImageExecution,
    fromStates: AiImageTaskState[] = ['submitting']
  ): Promise<boolean> {
    const patch = {
      state: 'submitted' as const,
      providerTaskIdEncrypted: this.deps.codec.encrypt(handle.providerTaskId),
      statusUrlEncrypted: this.deps.codec.encrypt(handle.statusUrl),
      resultUrlEncrypted: handle.resultUrl
        ? this.deps.codec.encrypt(handle.resultUrl)
        : null,
      cancelUrlEncrypted: handle.cancelUrl
        ? this.deps.codec.encrypt(handle.cancelUrl)
        : null,
      nextPollAt: this.now(),
      billed: 'unknown' as const
    }
    const persisted = this.deps.store.transition(
      taskId,
      fromStates,
      patch
    )
    const current = persisted ? null : this.deps.store.get(taskId)
    const alreadyPersisted =
      current?.state === 'submitted' &&
      Boolean(current.providerTaskIdEncrypted)
    if (persisted || alreadyPersisted) {
      this.pendingHandles.delete(taskId)
      return true
    }
    this.pendingHandles.set(taskId, {
      handle,
      execution,
      fromStates
    })
    return false
  }

  hasPendingHandlePersistence(): boolean {
    return this.pendingHandles.size > 0
  }

  async retryPendingHandlePersistence(): Promise<void> {
    for (const [taskId, pending] of [...this.pendingHandles]) {
      try {
        await this.persistAsyncHandle(
          taskId,
          pending.handle,
          pending.execution,
          pending.fromStates
        )
      } catch {
        // Keep the accepted handle in memory for the worker's next wake.
      }
    }
  }

  private readHandle(record: ImageTaskRecord): ProviderTaskHandle | null {
    if (
      !record.providerTaskIdEncrypted ||
      !record.statusUrlEncrypted
    ) {
      return null
    }
    const resultUrl = record.resultUrlEncrypted
      ? this.decodePendingOutputEnvelope(record.resultUrlEncrypted)
        ? undefined
        : this.deps.codec.decrypt(record.resultUrlEncrypted)
      : undefined
    return {
      providerTaskId: this.deps.codec.decrypt(
        record.providerTaskIdEncrypted
      ),
      statusUrl: this.deps.codec.decrypt(record.statusUrlEncrypted),
      resultUrl,
      cancelUrl: record.cancelUrlEncrypted
        ? this.deps.codec.decrypt(record.cancelUrlEncrypted)
        : undefined
    }
  }

  private normalizeLifecycleResult(
    result: ImageTaskLifecycleResult
  ): AdapterPollResult & { retryAfterMs?: number } {
    if ('kind' in result) return result
    if (result.state === 'completed') {
      return { kind: 'completed', outputs: result.outputs }
    }
    if (result.state === 'cancelled') return { kind: 'cancelled' }
    if (result.state === 'failed') {
      return {
        kind: 'failed',
        error:
          result.error ||
          ({
            code: 'provider_rejected',
            phase: 'poll',
            message: 'Image provider task failed',
            retryable: false,
            billed: 'unknown'
          } satisfies AiImageTaskError)
      }
    }
    return {
      kind: 'pending',
      state: result.state,
      progress: result.progress,
      retryAfterMs: result.retryAfterMs
    }
  }

  private pollDelay(attempt: number, retryAfterMs?: number): number {
    if (retryAfterMs !== undefined) {
      return Math.max(250, Math.min(60_000, retryAfterMs))
    }
    return Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5))
  }

  private expectedArtifactCount(record: ImageTaskRecord): number {
    const summary = parseJson<AiImageRequestSummary>(
      record.requestSummaryJson
    )
    return Math.max(1, summary?.output?.count || 1)
  }

  private encryptedFinalOutputSources(
    outputs: AdapterImageOutput[]
  ): Buffer | undefined {
    if (outputs.length === 0) return undefined
    const sourceUrls = outputs
      .map((output) => output.url?.trim())
      .filter((url): url is string => Boolean(url))
    return this.deps.codec.encrypt(
      JSON.stringify([...new Set(sourceUrls)])
    )
  }

  private async completeOutputs(input: {
    record: ImageTaskRecord
    execution: ResolvedImageExecution
    outputs: AdapterImageOutput[]
    fromStates: AiImageTaskState[]
    persistOutputSources?: boolean
  }): Promise<void> {
    const { record, execution, outputs } = input
    const existingArtifacts = this.deps.store.listArtifacts(record.taskId)
    const pendingOutputsEncrypted =
      outputs.length > 0
        ? this.encodePendingOutputs(outputs)
        : record.resultUrlEncrypted
    const manualResume = record.manualDownloadResume
    const containsUrl = outputs.some((output) => Boolean(output.url))
    const needsDownloadLease = containsUrl || manualResume
    const outputSourcesEncrypted =
      input.persistOutputSources !== false
        ? this.encryptedFinalOutputSources(outputs)
        : undefined
    let leaseId: string | undefined
    let downloadAttempt = record.downloadAttempt
    if (needsDownloadLease) {
      leaseId = randomUUID()
      const claim = this.deps.store.claimPreparedDownloadPass({
        taskId: record.taskId,
        leaseId,
        fromStates: input.fromStates,
        resultUrlEncrypted: pendingOutputsEncrypted,
        outputSourcesEncrypted
      })
      if (claim.kind !== 'claimed') {
        if (claim.kind !== 'exhausted') return
        this.deps.store.transitionExhaustedDownload(
          record.taskId,
          input.fromStates,
          {
            state: 'failed',
            billed: 'yes',
            nextPollAt: null,
            errorJson: JSON.stringify({
              code: 'download_failed',
              phase: 'download',
              message: 'Generated image download retry limit reached',
              retryable: false,
              billed: 'yes'
            } satisfies AiImageTaskError),
            completedAt: this.now()
          }
        )
        return
      }
      downloadAttempt = claim.downloadAttempt
    } else {
      if (outputSourcesEncrypted) {
        if (!this.deps.store.setOutputSources(record.taskId, outputSourcesEncrypted)) {
          throw new Error(`Image task not found: ${record.taskId}`)
        }
      }
      if (existingArtifacts.length >= this.expectedArtifactCount(record)) {
        if (record.state !== 'downloading') {
          this.deps.store.transition(record.taskId, input.fromStates, {
            state: 'completed',
            progress: 1,
            billed: 'yes',
            completedAt: this.now(),
            errorJson: null,
            manualDownloadResume: false
          })
          return
        }
        this.deps.store.completeExistingArtifacts(record.taskId, {
          state: 'completed',
          progress: 1,
          billed: 'yes',
          completedAt: this.now(),
          errorJson: null,
          manualDownloadResume: false
        })
        return
      }
      if (
        !this.deps.store.transition(record.taskId, input.fromStates, {
          state: 'downloading',
          billed: 'yes',
          resultUrlEncrypted: pendingOutputsEncrypted || null,
          nextPollAt: null,
          errorJson: null,
          completedAt: null
        })
      ) {
        return
      }
    }
    if (existingArtifacts.length >= this.expectedArtifactCount(record)) {
      this.deps.store.transitionDownloadLease(record.taskId, leaseId!, {
        state: 'completed',
        progress: 1,
        billed: 'yes',
        resultUrlEncrypted: null,
        completedAt: this.now(),
        errorJson: null,
        manualDownloadResume: false
      })
      return
    }
    const controller = needsDownloadLease ? new AbortController() : undefined
    const heartbeat = leaseId
      ? this.heartbeatTimer.setInterval(() => {
          if (!this.deps.store.renewDownloadLease(record.taskId, leaseId!)) {
            controller?.abort()
          }
        }, 20_000)
      : undefined
    heartbeat?.unref?.()
    if (controller) {
      this.activeDownloads.set(record.taskId, controller)
    }
    try {
      for (const output of outputs.slice(existingArtifacts.length)) {
        await this.persistOutput({
          taskId: record.taskId,
          ownerPluginId: record.ownerPluginId,
          output,
          execution,
          signal: controller?.signal,
          expectedDownloadLeaseId: leaseId
        })
      }
      const patch = {
        state: 'completed',
        progress: 1,
        billed: 'yes',
        resultUrlEncrypted: null,
        completedAt: this.now(),
        errorJson: null,
        manualDownloadResume: false
      } as const
      if (leaseId) {
        this.deps.store.transitionDownloadLease(record.taskId, leaseId, patch)
      } else {
        this.deps.store.transition(record.taskId, ['downloading'], patch)
      }
    } catch (error) {
      const classified = classifyImageError(error, { phase: 'download' })
      const expiredOutputUrl =
        classified.phase === 'download' &&
        (classified.httpStatus === 401 ||
          classified.httpStatus === 403 ||
          classified.httpStatus === 404)
      if (
        !manualResume &&
        expiredOutputUrl &&
        leaseId &&
        this.deps.store.refreshExpiredOutput(record.taskId, leaseId)
      ) {
        return
      }
      if (
        classified.retryable &&
        pendingOutputsEncrypted &&
        !manualResume &&
        (!containsUrl || downloadAttempt < 3)
      ) {
        const patch = {
          state: 'downloading',
          billed: 'yes',
          nextPollAt: this.now() + this.pollDelay(record.pollAttempt),
          pollAttempt: record.pollAttempt + 1,
          errorJson: JSON.stringify({ ...classified, billed: 'yes' }),
          manualDownloadResume: false
        } as const
        if (leaseId) {
          this.deps.store.transitionDownloadLease(record.taskId, leaseId, patch)
        } else {
          this.deps.store.transition(record.taskId, ['downloading'], patch)
        }
      } else {
        const patch = {
          state: 'failed',
          billed: 'yes',
          nextPollAt: null,
          errorJson: JSON.stringify({ ...classified, billed: 'yes' }),
          completedAt: this.now(),
          manualDownloadResume: false
        } as const
        if (leaseId) {
          this.deps.store.transitionDownloadLease(record.taskId, leaseId, patch)
        } else {
          this.deps.store.transition(record.taskId, ['downloading'], patch)
        }
      }
    } finally {
      if (heartbeat) this.heartbeatTimer.clearInterval(heartbeat)
      if (controller && this.activeDownloads.get(record.taskId) === controller) {
        this.activeDownloads.delete(record.taskId)
      }
    }
  }

  async processPendingTask(taskId: string): Promise<void> {
    const record = this.deps.store.get(taskId)
    if (!record) return
    if (record.state === 'reconciling') {
      const { request, execution } = await this.loadExecution(record)
      if (!this.deps.recoverTask) {
        this.deps.store.transition(taskId, ['reconciling'], {
          state: 'unknown',
          billed: 'unknown',
          nextPollAt: null,
          errorJson: JSON.stringify({
            code: 'reconcile_failed',
            phase: 'poll',
            message: 'Image task reconciliation is not configured',
            retryable: false,
            billed: 'unknown'
          } satisfies AiImageTaskError)
        })
        return
      }
      let outcome: AdapterRecoveryResult
      try {
        outcome = await this.deps.recoverTask({
          taskId,
          correlationId: record.correlationId,
          request,
          elapsedMs: Math.max(
            0,
            this.now() - (record.reconcileStartedAt ?? record.updatedAt)
          ),
          execution
        })
      } catch (error) {
        const classified = classifyImageError(error, { phase: 'poll' })
        if (classified.retryable) {
          const attempt = record.pollAttempt + 1
          this.deps.store.transition(taskId, ['reconciling'], {
            state: 'reconciling',
            nextPollAt: this.now() + this.pollDelay(attempt),
            pollAttempt: attempt,
            errorJson: JSON.stringify({
              ...classified,
              code: 'reconcile_failed',
              billed: 'unknown'
            })
          })
          return
        }
        this.deps.store.transition(taskId, ['reconciling'], {
          state: 'unknown',
          billed: 'unknown',
          nextPollAt: null,
          errorJson: JSON.stringify({
            ...classified,
            code: 'reconcile_failed',
            retryable: false,
            billed: 'unknown'
          })
        })
        return
      }
      if (outcome.kind === 'pending') {
        const attempt = record.pollAttempt + 1
        this.deps.store.transition(taskId, ['reconciling'], {
          state: 'reconciling',
          nextPollAt:
            this.now() +
            this.pollDelay(attempt, outcome.retryAfterMs),
          pollAttempt: attempt
        })
        return
      }
      if (outcome.kind === 'not_found_authoritative') {
        this.deps.store.transition(taskId, ['reconciling'], {
          state: 'safe_to_retry',
          billed: 'no',
          nextPollAt: null,
          errorJson: null
        })
        return
      }
      if (outcome.kind === 'failed') {
        if (outcome.error.retryable) {
          const attempt = record.pollAttempt + 1
          this.deps.store.transition(taskId, ['reconciling'], {
            state: 'reconciling',
            nextPollAt: this.now() + this.pollDelay(attempt),
            pollAttempt: attempt,
            errorJson: JSON.stringify({
              ...outcome.error,
              code: 'reconcile_failed',
              billed: 'unknown'
            })
          })
          return
        }
        this.deps.store.transition(taskId, ['reconciling'], {
          state: 'unknown',
          billed: 'unknown',
          nextPollAt: null,
          errorJson: JSON.stringify({
            ...outcome.error,
            code: 'reconcile_failed',
            retryable: false,
            billed: 'unknown'
          })
        })
        return
      }
      if (outcome.result.kind === 'async') {
        this.pendingHandles.set(taskId, {
          handle: outcome.result.handle,
          execution,
          fromStates: ['reconciling']
        })
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            if (
              await this.persistAsyncHandle(
                taskId,
                outcome.result.handle,
                execution,
                ['reconciling']
              )
            ) {
              break
            }
          } catch {
            // Keep the recovered handle in memory and never submit again.
          }
        }
        return
      }
      await this.completeOutputs({
        record,
        execution,
        outputs: outcome.result.outputs,
        fromStates: ['reconciling']
      })
      return
    }
    if (record.state === 'downloading') {
      const existing = this.deps.store.listArtifacts(taskId)
      if (existing.length >= this.expectedArtifactCount(record)) {
        const pendingOutputs = record.resultUrlEncrypted
          ? this.decodePendingOutputEnvelope(record.resultUrlEncrypted)
          : undefined
        this.deps.store.completeExistingArtifacts(taskId, {
          state: 'completed',
          progress: 1,
          billed: 'yes',
          resultUrlEncrypted: null,
          outputSourcesEncrypted: pendingOutputs
            ? this.encryptedFinalOutputSources(pendingOutputs)
            : undefined,
          completedAt: this.now(),
          errorJson: null,
          manualDownloadResume: false
        })
        return
      }
      if (!record.resultUrlEncrypted) {
        const error: AiImageTaskError = {
          code: 'download_failed',
          phase: 'download',
          message: 'Generated image download cannot be resumed',
          retryable: false,
          billed: 'yes'
        }
        this.deps.store.transition(taskId, ['downloading'], {
          state: 'failed',
          billed: 'yes',
          errorJson: JSON.stringify(error),
          completedAt: this.now(),
          manualDownloadResume: false
        })
        return
      }
      const { execution } = await this.loadExecution(record)
      const pendingEnvelope = this.decodePendingOutputEnvelope(
        record.resultUrlEncrypted
      )
      await this.completeOutputs({
        record,
        execution,
        outputs:
          pendingEnvelope ||
          this.decodePendingOutputs(record.resultUrlEncrypted),
        fromStates: ['downloading'],
        persistOutputSources: pendingEnvelope !== undefined
      })
      return
    }
    if (
      record.state !== 'submitted' &&
      record.state !== 'running' &&
      record.state !== 'cancelling'
    ) {
      return
    }
    const handle = this.readHandle(record)
    if (!handle) {
      this.deps.store.transition(taskId, [record.state], {
        state: 'unknown',
        billed: 'unknown',
        errorJson: JSON.stringify({
          code: 'provider_task_not_found',
          phase: 'poll',
          message: 'Persisted image provider task handle is unavailable',
          retryable: false,
          billed: 'unknown'
        } satisfies AiImageTaskError)
      })
      return
    }
    const { execution } = await this.loadExecution(record)
    if (!this.deps.pollTask) {
      this.deps.store.transition(taskId, [record.state], {
        state: 'blocked',
        billed: record.billed,
        errorJson: JSON.stringify({
          code: 'poll_failed',
          phase: 'poll',
          message: 'Image task poller is not configured',
          retryable: true,
          billed: record.billed
        } satisfies AiImageTaskError)
      })
      return
    }

    let outcome: AdapterPollResult & { retryAfterMs?: number }
    try {
      outcome = this.normalizeLifecycleResult(
        await this.deps.pollTask({ taskId, handle, execution })
      )
    } catch (error) {
      const code =
        error && typeof error === 'object'
          ? (error as { code?: unknown }).code
          : undefined
      if (code === 'untrusted_origin') {
        this.deps.store.transition(taskId, [record.state], {
          state: 'blocked',
          billed: record.billed,
          nextPollAt: null,
          errorJson: JSON.stringify({
            code: 'poll_failed',
            phase: 'poll',
            message:
              'Image provider task-control URL origin is not trusted',
            retryable: false,
            billed: record.billed
          } satisfies AiImageTaskError)
        })
        return
      }
      const classified = classifyImageError(error, {
        phase: 'poll'
      })
      if (!classified.retryable) {
        this.deps.store.transition(taskId, [record.state], {
          state: 'failed',
          billed: classified.billed,
          nextPollAt: null,
          errorJson: JSON.stringify(classified),
          completedAt: this.now()
        })
        return
      }
      const attempt = record.pollAttempt + 1
      this.deps.store.transition(taskId, [record.state], {
        state: record.state,
        nextPollAt: this.now() + this.pollDelay(attempt),
        pollAttempt: attempt,
        errorJson: JSON.stringify(classified)
      })
      return
    }
    if (outcome.kind === 'completed') {
      await this.completeOutputs({
        record,
        execution,
        outputs: outcome.outputs,
        fromStates: [record.state]
      })
      return
    }
    if (outcome.kind === 'cancelled') {
      this.deps.store.transition(taskId, [record.state], {
        state: 'cancelled',
        billed: record.billed,
        completedAt: this.now(),
        errorJson: null
      })
      return
    }
    if (outcome.kind === 'failed') {
      this.deps.store.transition(taskId, [record.state], {
        state: 'failed',
        billed: outcome.error.billed,
        errorJson: JSON.stringify(outcome.error),
        completedAt: this.now()
      })
      return
    }
    const nextState =
      record.state === 'cancelling' ? 'cancelling' : outcome.state
    this.deps.store.transition(taskId, [record.state], {
      state: nextState,
      progress: outcome.progress,
      nextPollAt:
        this.now() +
        this.pollDelay(record.pollAttempt, outcome.retryAfterMs),
      pollAttempt: record.pollAttempt + 1,
      errorJson: null
    })
  }

  private async executeSubmission(taskId: string): Promise<void> {
    const record = this.deps.store.get(taskId)
    if (!record) return
    if (record.state !== 'queued' || record.submitStartedAt !== undefined) {
      return
    }
    const owner = { ownerPluginId: record.ownerPluginId }
    const { request, execution } = await this.loadExecution(record)
    const safety = execution.profile.profile.submissionSafety || {
      mode: 'none' as const
    }
    if (
      !this.deps.store.transition(taskId, ['queued'], {
        state: 'preparing'
      })
    ) {
      return
    }

    let inputs: PreparedImageInput[]
    let plan: AdapterSubmitPlan
    try {
      inputs = await (
        this.deps.prepareInputs ||
        ((value) => this.defaultPrepareInputs(value))
      )({ taskId, request, owner, execution })
      const context: AdapterSubmitContext = {
        taskId: record.correlationId,
        request: {
          ...request,
          model: providerImageModelId(request.model)
        },
        profile: execution.profile.profile,
        provider: execution.provider,
        inputs
      }
      plan = execution.adapter.buildSubmit(context)
    } catch (error) {
      const ambiguousUpload = isAmbiguousDispatchError(error)
      const classified = classifyImageError(error, {
        phase: 'prepare',
        dispatched: ambiguousUpload
      })
      const blockedError: AiImageTaskError = ambiguousUpload
        ? {
            ...classified,
            code: 'input_upload_failed',
            retryable: false,
            billed: 'unknown'
          }
        : classified
      this.deps.store.transition(
        taskId,
        ['preparing'],
        {
          state: ambiguousUpload ? 'blocked' : 'failed',
          billed: blockedError.billed,
          errorJson: JSON.stringify(blockedError),
          completedAt: ambiguousUpload ? null : this.now()
        }
      )
      return
    }

    if (
      !this.deps.store.transition(taskId, ['preparing'], {
        state: 'submitting'
      })
    ) {
      return
    }
    if (!this.deps.store.markSubmitStarted(taskId)) return

    let result: AdapterSubmitResult
    try {
      result = await this.deps.executeSubmit(plan, {
        taskId,
        request,
        execution
      })
    } catch (error) {
      const classified = classifyImageError(error, { phase: 'submit' })
      if (
        this.deps.store.transitionProvenPreDispatchSubmitFailure(
          taskId,
          classified,
          this.now()
        )
      ) {
        return
      }
      if (
        classified.code === 'submit_ambiguous' &&
        safety.mode === 'lookup'
      ) {
        const now = this.now()
        this.deps.store.transition(taskId, ['submitting'], {
          state: 'reconciling',
          billed: 'unknown',
          reconcileStartedAt: now,
          nextPollAt: now,
          errorJson: JSON.stringify(classified),
          completedAt: null
        })
        return
      }
      this.deps.store.transition(taskId, ['submitting'], {
        state: classified.code === 'submit_ambiguous' ? 'unknown' : 'failed',
        billed: classified.billed,
        errorJson: JSON.stringify(classified),
        completedAt:
          classified.code === 'submit_ambiguous' ? null : this.now()
      })
      return
    }

    if (result.kind === 'async') {
      this.pendingHandles.set(taskId, {
        handle: result.handle,
        execution,
        fromStates: ['submitting']
      })
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          if (
            await this.persistAsyncHandle(taskId, result.handle, execution)
          ) {
            break
          }
        } catch {
          // Keep the accepted handle in memory and never return to submission.
        }
      }
      return
    }

    await this.completeOutputs({
      record,
      execution,
      outputs: result.outputs,
      fromStates: ['submitting']
    })
  }

  async runSubmission(taskId: string): Promise<void> {
    const existing = this.submissionLocks.get(taskId)
    if (existing) return await existing
    const running = this.executeSubmission(taskId).finally(() => {
      this.submissionLocks.delete(taskId)
    })
    this.submissionLocks.set(taskId, running)
    return await running
  }

  get(
    taskId: string,
    owner: AttachmentOwnerContext = { ownerPluginId: '__app__' }
  ): AiImageTask | null {
    const record =
      owner.ownerPluginId === '__app__'
        ? this.deps.store.get(taskId)
        : this.deps.store.getForOwner(taskId, owner.ownerPluginId)
    return record ? this.toPublicTask(record) : null
  }

  list(input: {
    ownerPluginId: string
    states?: AiImageTaskState[]
    clientTag?: string
    limit?: number
    beforeCreatedAt?: number
    beforeTaskId?: string
  }): AiImageTask[] {
    return this.deps.store.list(input).map((record) => this.toPublicTask(record))
  }

  subscribe(
    input: {
      taskId?: string
      clientTag?: string
      sinceRevision?: number
    },
    owner: AttachmentOwnerContext,
    send: (event: AiImageTaskEvent) => void
  ): { subscriptionId: string; snapshots: AiImageTask[] } {
    if (!this.deps.eventHub) {
      throw new Error('Image task event hub is not configured')
    }
    const subscriptionId = randomUUID()
    this.deps.eventHub.subscribe({
      id: subscriptionId,
      owner: owner.ownerPluginId,
      taskId: input.taskId,
      clientTag: input.clientTag,
      sinceRevision: input.sinceRevision,
      send
    })
    const snapshots = input.taskId
      ? [this.get(input.taskId, owner)].filter(
          (task): task is AiImageTask => Boolean(task)
        )
      : this.list({
          ownerPluginId: owner.ownerPluginId,
          clientTag: input.clientTag,
          limit: 100
        })
    return { subscriptionId, snapshots }
  }

  unsubscribe(
    subscriptionId: string,
    owner: AttachmentOwnerContext
  ): void {
    this.deps.eventHub?.unsubscribe(
      subscriptionId,
      owner.ownerPluginId
    )
  }

  private toPublicTask(record: ImageTaskRecord): AiImageTask {
    const summary =
      parseJson<AiImageRequestSummary>(record.requestSummaryJson) || {
        operation: record.operation,
        model: record.model,
        inputCount: 0
      }
    return {
      taskId: record.taskId,
      clientTag: record.clientTag,
      request: summary,
      state: record.state,
      revision: record.revision,
      progress: record.progress,
      artifacts: this.deps.store.listArtifacts(record.taskId).map((stored) => ({
        artifactId: stored.artifactId,
        attachmentId: stored.attachmentId,
        mimeType: stored.mimeType,
        size: stored.size,
        width: stored.width,
        height: stored.height,
        sha256: stored.sha256,
        createdAt: stored.createdAt
      })),
      error: parseJson<AiImageTaskError>(record.errorJson),
      billed: record.billed,
      downloadAttempt: record.downloadAttempt,
      recoveryAction: this.recoveryAction(record),
      retryOf: record.retryOf,
      cancellation: parseJson(record.cancellationJson),
      usage: parseJson(record.usageJson),
      createdAt: toIso(record.createdAt) as string,
      updatedAt: toIso(record.updatedAt) as string,
      completedAt: toIso(record.completedAt)
    }
  }

  private recoveryAction(record: ImageTaskRecord): AiImageRecoveryAction {
    if (!SETTLED_STATES.has(record.state)) return 'none'
    if (
      record.resultUrlEncrypted &&
      (record.state === 'failed' ||
        record.state === 'blocked' ||
        record.state === 'unknown' ||
        record.state === 'cancelled')
    ) {
      return 'resume_download'
    }
    if (
      record.providerTaskIdEncrypted &&
      record.statusUrlEncrypted &&
      (record.state === 'failed' ||
        record.state === 'blocked' ||
        record.state === 'unknown' ||
        record.state === 'cancelled')
    ) {
      return 'resume_poll'
    }
    if (
      record.submitStartedAt === undefined &&
      record.billed === 'no' &&
      (record.state === 'failed' || record.state === 'blocked')
    ) {
      return 'retry_pre_dispatch'
    }
    if (
      record.state === 'failed' ||
      record.state === 'blocked' ||
      record.state === 'unknown' ||
      record.state === 'safe_to_retry' ||
      record.state === 'cancelled'
    ) {
      return 'confirm_regenerate'
    }
    return 'none'
  }

  private async waitFor(
    taskId: string,
    states: Set<AiImageTaskState>,
    timeoutMs = 5_000
  ): Promise<AiImageTask> {
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeoutMs) {
      const task = this.get(taskId)
      if (!task) throw new Error(`Image task not found: ${taskId}`)
      if (states.has(task.state)) return task
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 5))
    }
    throw new Error(`Timed out waiting for image task: ${taskId}`)
  }

  async waitForTerminal(taskId: string): Promise<AiImageTask> {
    return await this.waitFor(taskId, TERMINAL_STATES)
  }

  async waitForSettled(taskId: string): Promise<AiImageTask> {
    return await this.waitFor(taskId, SETTLED_STATES)
  }

  private localCancellationExpectation(
    record: ImageTaskRecord
  ): AiImageCancellationExpectation | undefined {
    if (TERMINAL_STATES.has(record.state)) {
      return { scope: 'local', remoteMayContinue: false }
    }
    if (
      (record.state === 'queued' ||
        record.state === 'preparing' ||
        record.state === 'submitting') &&
      record.submitStartedAt
    ) {
      return { scope: 'local', remoteMayContinue: true }
    }
    if (
      record.state === 'queued' ||
      record.state === 'preparing' ||
      record.state === 'downloading'
    ) {
      return { scope: 'local', remoteMayContinue: false }
    }
    return undefined
  }

  private async remoteCancellationContext(
    record: ImageTaskRecord
  ): Promise<{
    handle: ProviderTaskHandle
    execution: ResolvedImageExecution
    cancelTask: NonNullable<ImageTaskServiceDependencies['cancelTask']>
  } | null> {
    const handle = this.readHandle(record)
    const { execution } = await this.loadExecution(record)
    const cancelTask = this.deps.cancelTask
    if (
      !handle?.cancelUrl ||
      !execution.profile.capabilities.lifecycle.cancellable ||
      !cancelTask
    ) {
      return null
    }
    return { handle, execution, cancelTask }
  }

  async getCancellationExpectation(
    taskId: string,
    owner: AttachmentOwnerContext
  ): Promise<AiImageCancellationExpectation> {
    const record = owner.ownerPluginId === '__app__'
      ? this.deps.store.get(taskId)
      : this.deps.store.getForOwner(taskId, owner.ownerPluginId)
    if (!record) throw new Error(`Image task not found: ${taskId}`)
    const local = this.localCancellationExpectation(record)
    if (local) return local
    try {
      const remote = await this.remoteCancellationContext(record)
      return remote
        ? { scope: 'provider', remoteMayContinue: false }
        : { scope: 'local', remoteMayContinue: true }
    } catch {
      return { scope: 'local', remoteMayContinue: true }
    }
  }

  async cancel(
    taskId: string,
    owner: AttachmentOwnerContext
  ): Promise<AiImageTask> {
    const record =
      owner.ownerPluginId === '__app__'
        ? this.deps.store.get(taskId)
        : this.deps.store.getForOwner(taskId, owner.ownerPluginId)
    if (!record) throw new Error(`Image task not found: ${taskId}`)
    if (TERMINAL_STATES.has(record.state)) {
      return this.toPublicTask(record)
    }
    if (record.state === 'downloading') {
      this.activeDownloads.get(taskId)?.abort()
    }
    const requestedAt = new Date(this.now()).toISOString()
    const local = this.localCancellationExpectation(record)
    if (local?.remoteMayContinue) {
      this.deps.store.transition(taskId, [record.state], {
        state: record.state,
        billed: 'unknown',
        cancellationJson: JSON.stringify({
          ...local,
          requestedAt
        })
      })
      return this.get(taskId, owner) as AiImageTask
    }

    if (local) {
      const patch = {
        state: 'cancelled',
        billed: record.billed,
        cancellationJson: JSON.stringify({
          ...local,
          requestedAt
        }),
        completedAt: this.now(),
        manualDownloadResume: false
      } as const
      if (record.state === 'downloading') {
        this.deps.store.cancelDownloadLease(taskId, patch)
      } else {
        this.deps.store.transition(taskId, [record.state], patch)
      }
      return this.get(taskId, owner) as AiImageTask
    }

    const remote = await this.remoteCancellationContext(record)
    if (!remote) {
      this.deps.store.transition(taskId, [record.state], {
        state: 'cancelled',
        billed: record.billed,
        cancellationJson: JSON.stringify({
          scope: 'local',
          remoteMayContinue: true,
          requestedAt
        }),
        completedAt: this.now()
      })
      return this.get(taskId, owner) as AiImageTask
    }

    if (
      !this.deps.store.transition(taskId, [record.state], {
        state: 'cancelling',
        cancellationJson: JSON.stringify({
          scope: 'provider',
          remoteMayContinue: false,
          requestedAt
        }),
        nextPollAt: this.now()
      })
    ) {
      return this.get(taskId, owner) as AiImageTask
    }
    let outcome: AdapterPollResult & { retryAfterMs?: number }
    try {
      outcome = this.normalizeLifecycleResult(
        await remote.cancelTask({
          taskId,
          handle: remote.handle,
          execution: remote.execution
        })
      )
    } catch {
      return this.get(taskId, owner) as AiImageTask
    }
    const cancellingRecord = this.deps.store.get(taskId)
    if (!cancellingRecord) throw new Error(`Image task not found: ${taskId}`)
    if (outcome.kind === 'completed') {
      await this.completeOutputs({
        record: cancellingRecord,
        execution: remote.execution,
        outputs: outcome.outputs,
        fromStates: ['cancelling']
      })
    } else if (outcome.kind === 'cancelled') {
      this.deps.store.transition(taskId, ['cancelling'], {
        state: 'cancelled',
        billed: cancellingRecord.billed,
        completedAt: this.now(),
        errorJson: null
      })
    } else if (outcome.kind === 'failed') {
      this.deps.store.transition(taskId, ['cancelling'], {
        state: 'running',
        billed: cancellingRecord.billed,
        nextPollAt: this.now(),
        errorJson: null
      })
    }
    return this.get(taskId, owner) as AiImageTask
  }

  async retry(
    input: { taskId: string; confirmBillableRisk?: boolean },
    owner: AttachmentOwnerContext
  ): Promise<{ task: AiImageTask; createdNewTask: boolean }> {
    const record =
      owner.ownerPluginId === '__app__'
        ? this.deps.store.get(input.taskId)
        : this.deps.store.getForOwner(
            input.taskId,
            owner.ownerPluginId
          )
    if (!record) throw new Error(`Image task not found: ${input.taskId}`)
    const action = this.recoveryAction(record)
    if (action === 'none') {
      throw new Error('Image task has no available recovery action')
    }
    if (action === 'retry_pre_dispatch') {
      const retried = this.deps.store.transition(
        record.taskId,
        [record.state],
        {
          state: 'queued',
          nextPollAt: null,
          errorJson: null,
          completedAt: null
        }
      )
      if (!retried) throw new Error('Image task state changed while retrying')
      await this.runSubmission(record.taskId)
      return {
        task: this.get(record.taskId, owner) as AiImageTask,
        createdNewTask: false
      }
    }
    if (action === 'resume_poll') {
      const resumed = this.deps.store.transition(
        record.taskId,
        [record.state],
        {
          state: 'submitted',
          nextPollAt: this.now(),
          cancellationJson: null,
          errorJson: null,
          completedAt: null
        }
      )
      if (!resumed) throw new Error('Image task state changed while retrying')
      return {
        task: this.get(record.taskId, owner) as AiImageTask,
        createdNewTask: false
      }
    }
    if (action === 'resume_download') {
      const resumed = this.deps.store.transition(
        record.taskId,
        [record.state],
        {
          state: 'downloading',
          nextPollAt: this.now(),
          cancellationJson: null,
          errorJson: null,
          completedAt: null,
          manualDownloadResume: true
        }
      )
      if (!resumed) throw new Error('Image task state changed while retrying')
      return {
        task: this.get(record.taskId, owner) as AiImageTask,
        createdNewTask: false
      }
    }
    if (!input.confirmBillableRisk) {
      throw new Error(
        'confirmBillableRisk=true is required to replace this image task'
      )
    }
    const request = JSON.parse(
      this.deps.codec.decrypt(record.requestEncrypted)
    ) as AiImageRequest
    const created = await this.create(request, owner, {
      retryOf: record.taskId
    })
    await this.runSubmission(created.taskId)
    return {
      task: this.get(created.taskId, owner) as AiImageTask,
      createdNewTask: true
    }
  }

  async restore(): Promise<void> {
    await this.retryPendingHandlePersistence()
    for (const record of this.deps.store.listRecoverable()) {
      try {
        if (!record.inputLinksMigrated) {
          const request = JSON.parse(
            this.deps.codec.decrypt(record.requestEncrypted)
          ) as unknown
          this.deps.store.reconcileTaskInputs(
            record.taskId,
            record.ownerPluginId,
            persistedRequestAttachmentIds(request)
          )
        }
        if (
          record.submitStartedAt !== undefined &&
          !record.providerTaskIdEncrypted &&
          (record.state === 'queued' ||
            record.state === 'preparing' ||
            record.state === 'submitting')
        ) {
          const { execution } = await this.loadExecution(record)
          const safety =
            execution.profile.profile.submissionSafety || {
              mode: 'none' as const
            }
          if (safety.mode === 'lookup') {
            const now = this.now()
            this.deps.store.transition(record.taskId, [record.state], {
              state: 'reconciling',
              billed: 'unknown',
              reconcileStartedAt: record.reconcileStartedAt ?? now,
              nextPollAt: now,
              errorJson: JSON.stringify({
                code: 'submit_ambiguous',
                phase: 'submit',
                message:
                  'Image submission may have reached the provider; recovering by stable business ID',
                retryable: true,
                billed: 'unknown'
              } satisfies AiImageTaskError)
            })
          } else {
            this.deps.store.transition(record.taskId, [record.state], {
              state: 'unknown',
              billed: 'unknown',
              errorJson: JSON.stringify({
                code: 'submit_ambiguous',
                phase: 'submit',
                message:
                  'Image submission may have reached the provider; automatic resubmission is disabled',
                retryable: true,
                billed: 'unknown'
              } satisfies AiImageTaskError)
            })
          }
        } else if (
          record.submitStartedAt === undefined &&
          (record.state === 'queued' ||
            record.state === 'preparing' ||
            record.state === 'submitting')
        ) {
          if (record.state !== 'queued') {
            this.deps.store.transition(record.taskId, [record.state], {
              state: 'queued'
            })
          }
          await this.runSubmission(record.taskId)
        }
      } catch {
        const current = this.deps.store.get(record.taskId)
        if (current && !TERMINAL_STATES.has(current.state)) {
          this.deps.store.transition(record.taskId, [current.state], {
            state: 'blocked',
            nextPollAt: null,
            errorJson: JSON.stringify({
              code: 'internal_error',
              phase:
                current.state === 'downloading'
                  ? 'download'
                  : current.state === 'submitted' ||
                      current.state === 'running' ||
                      current.state === 'cancelling'
                    ? 'poll'
                    : 'prepare',
              message:
                'Image task recovery is blocked until its pinned secure configuration is available',
              retryable: true,
              billed: current.billed
            } satisfies AiImageTaskError)
          })
        }
      }
    }
  }
}
