import { randomUUID } from 'node:crypto'
import type {
  AiImageArtifact,
  AiImageProviderDescription,
  AiImageRequest,
  AiImageRequestSummary,
  AiImageTask,
  AiImageTaskError,
  AiImageTaskState,
  AiProviderConfig
} from '../../../shared/types/ai'
import type {
  AttachmentOwnerContext,
  AttachmentStoreLike,
  RemoteAttachmentScope
} from '../attachments'
import type {
  AdapterImageOutput,
  AdapterSubmitContext,
  AdapterSubmitPlan,
  AdapterSubmitResult,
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
import type { ResolvedImageProfile } from './provider-profile'
import { normalizeImageRequest } from './request-normalizer'
import type { ImageSecretCodec } from './secret-codec'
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
}

export interface ImageInputUploadResult {
  fileId: string
  uri: string
  expiresAt: number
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
  }) => AiImageArtifact | Promise<AiImageArtifact>
  artifactTempDir?: string
  randomId?: () => string
  now?: () => number
}

const TERMINAL_STATES = new Set<AiImageTaskState>([
  'completed',
  'failed',
  'cancelled'
])
const SETTLED_STATES = new Set<AiImageTaskState>([
  ...TERMINAL_STATES,
  'blocked',
  'unknown'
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
  private readonly submissionLocks = new Map<string, Promise<void>>()
  private readonly pendingHandles = new Map<
    string,
    { handle: ProviderTaskHandle; execution: ResolvedImageExecution }
  >()

  constructor(private readonly deps: ImageTaskServiceDependencies) {
    this.randomId = deps.randomId || randomUUID
    this.now = deps.now || Date.now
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
    owner: AttachmentOwnerContext
  ): Promise<AiImageTask> {
    if (!this.deps.codec.isAvailable()) {
      throw new Error('Image secure storage unavailable')
    }
    const request = normalizeImageRequest(input)
    const execution = await this.deps.resolveExecution(request)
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
      requestEncrypted: this.deps.codec.encrypt(JSON.stringify(normalized)),
      requestSummaryJson: JSON.stringify(requestSummary(normalized))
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
    const execution = await this.deps.resolveExecution(request, {
      providerId: record.providerId,
      profileId: record.profileId,
      profileVersion: record.profileVersion,
      adapterId: record.adapterId,
      adapterVersion: record.adapterVersion
    })
    const pinnedProfile = JSON.parse(
      this.deps.codec.decrypt(record.profileSnapshotEncrypted)
    ) as ResolvedImageProfile['profile']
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
      const content = await this.deps.attachmentStore.read(
        imageInput.attachmentId,
        input.owner
      )
      prepared.push({
        attachmentId: imageInput.attachmentId,
        role: imageInput.role,
        data: arrayBufferFrom(content),
        mimeType: attachment.mimeType,
        filename: attachment.filename
      })
    }

    if (input.execution.profile.profile.request.editTransport !== 'uploads') {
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
        taskStore: this.deps.store
      })
    }
    if (input.output.url) {
      return await downloadImageArtifact({
        taskId: input.taskId,
        ownerPluginId: input.ownerPluginId,
        url: input.output.url,
        tempDir: this.deps.artifactTempDir,
        attachmentStore: this.deps.attachmentStore,
        taskStore: this.deps.store,
        guardOptions: {
          allowInsecureLocalhost: input.execution.allowInsecureLocalhost,
          providerOrigin: input.execution.provider.baseURL
        }
      })
    }
    throw new Error('Image adapter output contains no image data')
  }

  private async persistAsyncHandle(
    taskId: string,
    handle: ProviderTaskHandle,
    execution: ResolvedImageExecution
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
      ['submitting'],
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
    this.pendingHandles.set(taskId, { handle, execution })
    return false
  }

  private async executeSubmission(taskId: string): Promise<void> {
    const record = this.deps.store.get(taskId)
    if (!record || record.state !== 'queued' || record.submitStartedAt) return
    const owner = { ownerPluginId: record.ownerPluginId }
    const { request, execution } = await this.loadExecution(record)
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
        request,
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
      this.deps.store.transition(taskId, ['preparing'], {
        state: ambiguousUpload ? 'blocked' : 'failed',
        billed: blockedError.billed,
        errorJson: JSON.stringify(blockedError),
        completedAt: ambiguousUpload ? null : this.now()
      })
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
      this.deps.store.transition(taskId, ['submitting'], {
        state:
          classified.code === 'submit_ambiguous' ? 'unknown' : 'failed',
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
        execution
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

    if (
      !this.deps.store.transition(taskId, ['submitting'], {
        state: 'downloading',
        billed: 'yes'
      })
    ) {
      return
    }
    try {
      for (const output of result.outputs) {
        await this.persistOutput({
          taskId,
          ownerPluginId: record.ownerPluginId,
          output,
          execution
        })
      }
      this.deps.store.transition(taskId, ['downloading'], {
        state: 'completed',
        progress: 1,
        billed: 'yes',
        completedAt: this.now()
      })
    } catch (error) {
      const classified = classifyImageError(error, { phase: 'download' })
      this.deps.store.transition(taskId, ['downloading'], {
        state: 'failed',
        billed: 'yes',
        errorJson: JSON.stringify({ ...classified, billed: 'yes' }),
        completedAt: this.now()
      })
    }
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
  }): AiImageTask[] {
    return this.deps.store.list(input).map((record) => this.toPublicTask(record))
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
      retryOf: record.retryOf,
      cancellation: parseJson(record.cancellationJson),
      usage: parseJson(record.usageJson),
      createdAt: toIso(record.createdAt) as string,
      updatedAt: toIso(record.updatedAt) as string,
      completedAt: toIso(record.completedAt)
    }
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

  async restore(): Promise<void> {
    for (const [taskId, pending] of this.pendingHandles) {
      try {
        await this.persistAsyncHandle(
          taskId,
          pending.handle,
          pending.execution
        )
      } catch {
        // Retain in-memory handle and try again on the next restore/wake.
      }
    }
    for (const record of this.deps.store.listRecoverable()) {
      if (
        record.submitStartedAt &&
        !record.providerTaskIdEncrypted &&
        record.state !== 'unknown' &&
        record.state !== 'blocked'
      ) {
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
      } else if (
        !record.submitStartedAt &&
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
    }
  }
}
