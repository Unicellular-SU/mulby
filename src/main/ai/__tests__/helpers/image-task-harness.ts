import { DatabaseSync } from 'node:sqlite'
import type {
  AiAttachmentRef,
  AiImageArtifact,
  AiImageRequest
} from '../../../../shared/types/ai'
import type {
  AttachmentStoreLike,
  CompatibleRemoteInput,
  CompatibleRemoteScope,
  RemoteAttachmentRef
} from '../../attachments'
import type {
  AdapterRecoveryResult,
  AdapterSubmitResult,
  ProviderTaskHandle
} from '../../images/adapter'
import { createOpenAiImagesAdapter } from '../../images/adapters/openai-images'
import { getBuiltinImageProfile } from '../../images/profile-registry'
import type { ImageSecretCodec } from '../../images/secret-codec'
import {
  ImageTaskService,
  type ImageInputUploadResult,
  type ImageTaskLifecycleResult,
  type ResolvedImageExecution
} from '../../images/task-service'
import { ImageTaskStore } from '../../images/task-store'
import { ImageTaskWorker } from '../../images/task-worker'

class XorTestCodec implements ImageSecretCodec {
  isAvailable(): boolean {
    return true
  }

  encrypt(value: string): Buffer {
    return Buffer.from(Buffer.from(value).map((byte) => byte ^ 0xa5))
  }

  decrypt(value: Buffer): string {
    return Buffer.from(value.map((byte) => byte ^ 0xa5)).toString()
  }
}

interface HarnessOptions {
  asyncSubmit?: boolean
  uploadTransport?: boolean
  autoRun?: boolean
  cancellable?: boolean
  failPersistOutputOnceAt?: number
  attachmentMimeType?: string
  attachmentSize?: number
  attachmentBytes?: Buffer
  maxBytesPerImage?: number
  submissionSafety?: 'lookup' | 'idempotency' | 'none'
  now?: () => number
  heartbeatTimer?: {
    setInterval(
      callback: () => void,
      intervalMs: number
    ): { unref?(): void }
    clearInterval(handle: { unref?(): void }): void
  }
}

class HarnessAttachmentStore implements AttachmentStoreLike {
  private readonly remote = new Map<string, RemoteAttachmentRef>()

  constructor(private readonly options: HarnessOptions = {}) {}

  async upload(): Promise<AiAttachmentRef> {
    throw new Error('Harness attachment upload is not implemented')
  }

  get(attachmentId: string): AiAttachmentRef | null {
    return {
      attachmentId,
      mimeType: this.options.attachmentMimeType || 'image/png',
      size:
        this.options.attachmentSize ??
        this.options.attachmentBytes?.length ??
        1,
      filename: `${attachmentId}.png`
    }
  }

  getPath(): string | null {
    return null
  }

  async read(): Promise<Buffer> {
    return this.options.attachmentBytes || Buffer.from([1])
  }

  async delete(): Promise<void> {}

  getRemote(
    attachmentId: string,
    input: CompatibleRemoteScope
  ): RemoteAttachmentRef | null {
    return (
      this.remote.get(
        `${attachmentId}:${input.credentialGeneration || 'legacy'}`
      ) || null
    )
  }

  setRemote(
    attachmentId: string,
    input: CompatibleRemoteInput
  ): void {
    this.remote.set(
      `${attachmentId}:${input.credentialGeneration || 'legacy'}`,
      {
        providerId: input.providerId,
        fileId: input.fileId,
        purpose: input.purpose,
        uri: input.uri
      }
    )
  }
}

interface HarnessShared {
  db: DatabaseSync
  codec: XorTestCodec
  attachmentStore: HarnessAttachmentStore
  taskCounter: { value: number }
  artifactCounter: { value: number }
  persistAttemptCounter: { value: number }
  failedPersistAttempts: Set<number>
}

export interface ImageTaskHarness {
  db: DatabaseSync
  codec: ImageSecretCodec
  store: ImageTaskStore
  service: ImageTaskService
  worker: ImageTaskWorker
  taskId: string
  request: AiImageRequest
  editRequest: AiImageRequest
  submitCalls: number
  submitTaskIds: string[]
  recoverCalls: number
  pollCalls: number
  polledHandles: ProviderTaskHandle[]
  cancelCalls: number
  pollResults: Array<ImageTaskLifecycleResult | Error>
  recoverResults: Array<AdapterRecoveryResult | Error>
  cancelResults: Array<ImageTaskLifecycleResult | Error>
  persistOutputCalls: number
  persistedOutputUrls: string[]
  persistOutputErrors: Error[]
  onPersistOutput?: (input: {
    taskId: string
    ownerPluginId: string
    output: { url?: string; base64?: string; mimeType?: string }
    signal?: AbortSignal
    expectedDownloadLeaseId?: string
  }) => AiImageArtifact | Promise<AiImageArtifact>
  onSubmit: () => AdapterSubmitResult | Promise<AdapterSubmitResult>
  onUpload: () => ImageInputUploadResult | Promise<ImageInputUploadResult>
  asyncHandle: ProviderTaskHandle
  failSubmitAfterDispatch(): void
  restart(): ImageTaskHarness
  dumpDatabaseText(): string
}

function buildHarness(
  options: HarnessOptions,
  existing?: HarnessShared
): ImageTaskHarness {
  const shared: HarnessShared =
    existing || {
      db: new DatabaseSync(':memory:'),
      codec: new XorTestCodec(),
      attachmentStore: new HarnessAttachmentStore(options),
      taskCounter: { value: 0 },
      artifactCounter: { value: 0 },
      persistAttemptCounter: { value: 0 },
      failedPersistAttempts: new Set()
    }
  const { db, codec, attachmentStore } = shared
  const store = new ImageTaskStore(db, { now: options.now })
  db.prepare(
    `INSERT OR IGNORE INTO ai_attachments (
      attachment_id, owner_plugin_id, relative_path, mime_type, size,
      filename, sha256, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'source-1',
    'plugin-a',
    'source-1',
    options.attachmentMimeType || 'image/png',
    options.attachmentSize ??
      options.attachmentBytes?.length ??
      1,
    'source-1.png',
    'source-hash',
    Date.now()
  )
  const taskId = `task-${shared.taskCounter.value + 1}`
  const request: AiImageRequest = {
    operation: 'generate',
    model: 'openai:gpt-image-1',
    prompt: 'draw a page',
    output: {
      exactSize: { width: 1024, height: 1024 },
      count: 1
    }
  }
  const editRequest: AiImageRequest = {
    operation: 'edit',
    model: 'openai:gpt-image-1',
    prompt: 'keep the character',
    inputs: [{ attachmentId: 'source-1', role: 'source' }],
    output: {
      exactSize: { width: 1024, height: 1024 },
      count: 1
    }
  }
  const controls = {
    submitCalls: 0,
    submitTaskIds: [] as string[],
    recoverCalls: 0,
    pollCalls: 0,
    polledHandles: [] as ProviderTaskHandle[],
    cancelCalls: 0,
    pollResults: [] as Array<ImageTaskLifecycleResult | Error>,
    recoverResults: [] as Array<AdapterRecoveryResult | Error>,
    cancelResults: [] as Array<ImageTaskLifecycleResult | Error>,
    persistOutputCalls: 0,
    persistedOutputUrls: [] as string[],
    persistOutputErrors: [] as Error[],
    onPersistOutput: undefined as
      | ((input: {
          taskId: string
          ownerPluginId: string
          output: { url?: string; base64?: string; mimeType?: string }
          signal?: AbortSignal
          expectedDownloadLeaseId?: string
        }) => AiImageArtifact | Promise<AiImageArtifact>)
      | undefined,
    asyncHandle: {
      providerTaskId: 'provider-task-1',
      statusUrl: 'https://gateway.example/tasks/provider-task-1',
      ...(options.cancellable
        ? {
            cancelUrl:
              'https://gateway.example/tasks/provider-task-1/cancel'
          }
        : {})
    } as ProviderTaskHandle,
    onSubmit: undefined as
      | (() => AdapterSubmitResult | Promise<AdapterSubmitResult>)
      | undefined,
    onUpload: undefined as
      | (() => ImageInputUploadResult | Promise<ImageInputUploadResult>)
      | undefined
  }
  controls.onSubmit = () =>
    options.asyncSubmit
      ? { kind: 'async', handle: controls.asyncHandle }
      : {
          kind: 'completed',
          outputs: [{ base64: 'aW1n', mimeType: 'image/png' }]
        }
  controls.onUpload = () => ({
    fileId: 'remote-file-1',
    uri: 'https://cdn.example/source.png',
    expiresAt: Date.now() + 60_000
  })

  const adapter = createOpenAiImagesAdapter()
  const profile = getBuiltinImageProfile(
    options.uploadTransport
      ? 'legacy-openai-compatible'
      : options.asyncSubmit
        ? 'async-job-images'
        : 'openai-images'
  )
  if (options.uploadTransport) profile.request.editTransport = 'uploads'
  if (options.submissionSafety === 'lookup') {
    profile.submissionSafety = {
      mode: 'lookup',
      requestTarget: 'business_id',
      recoverEndpoint: '/images/generations/{recoveryId}',
      recoverIdSource: 'task.id',
      consistencyWindowMs: 30_000,
      authoritativeNotFound: true
    }
  } else if (options.submissionSafety === 'idempotency') {
    profile.submissionSafety = {
      mode: 'idempotency',
      location: 'header',
      target: 'Idempotency-Key'
    }
  } else if (options.submissionSafety === 'none') {
    profile.submissionSafety = { mode: 'none' }
  }
  if (options.maxBytesPerImage !== undefined) {
    profile.capabilities.input.maxBytesPerImage = options.maxBytesPerImage
  }
  if (options.cancellable) {
    profile.capabilities.lifecycle.cancellable = true
    profile.endpoints.cancel =
      'https://gateway.example/tasks/{taskId}/cancel'
  }
  const execution: ResolvedImageExecution = {
    provider: {
      id: 'openai',
      enabled: true,
      baseURL: 'https://gateway.example/v1'
    },
    profile: {
      profile,
      capabilities: profile.capabilities,
      capabilitySources: {
        operations: 'profile',
        input: 'profile',
        output: 'profile',
        lifecycle: 'profile'
      },
      requiresConfirmation: false,
      warnings: []
    },
    adapter,
    credentialGeneration: 'credential-1'
  }

  const service = new ImageTaskService({
    store,
    codec,
    attachmentStore,
    randomId: () => {
      shared.taskCounter.value += 1
      return `task-${shared.taskCounter.value}`
    },
    now: options.now,
    ...(options.heartbeatTimer
      ? { heartbeatTimer: options.heartbeatTimer }
      : {}),
    resolveExecution: () => execution,
    executeSubmit: async (_plan, context) => {
      controls.submitCalls += 1
      controls.submitTaskIds.push(context.taskId)
      return await (controls.onSubmit as () =>
        | AdapterSubmitResult
        | Promise<AdapterSubmitResult>)()
    },
    recoverTask: async () => {
      controls.recoverCalls += 1
      const result = controls.recoverResults.shift()
      if (!result) return { kind: 'pending', retryAfterMs: 1_000 }
      if (result instanceof Error) throw result
      return result
    },
    pollTask: async ({ handle }) => {
      controls.pollCalls += 1
      controls.polledHandles.push(handle)
      const result = controls.pollResults.shift()
      if (!result) {
        return { state: 'running', retryAfterMs: 1_000 }
      }
      if (result instanceof Error) throw result
      return result
    },
    cancelTask: async () => {
      controls.cancelCalls += 1
      const result = controls.cancelResults.shift()
      if (!result) return { state: 'cancelling', retryAfterMs: 1_000 }
      if (result instanceof Error) throw result
      return result
    },
    uploadInput: async () =>
      await (controls.onUpload as () =>
        | ImageInputUploadResult
        | Promise<ImageInputUploadResult>)(),
    persistOutput: async ({
      taskId: persistedTaskId,
      ownerPluginId,
      output,
      signal,
      expectedDownloadLeaseId
    }) => {
      controls.persistOutputCalls += 1
      if (output.url) controls.persistedOutputUrls.push(output.url)
      const persistError = controls.persistOutputErrors.shift()
      if (persistError) throw persistError
      if (controls.onPersistOutput) {
        return await controls.onPersistOutput({
          taskId: persistedTaskId,
          ownerPluginId,
          output,
          signal,
          expectedDownloadLeaseId
        })
      }
      shared.persistAttemptCounter.value += 1
      const persistAttempt = shared.persistAttemptCounter.value
      if (
        options.failPersistOutputOnceAt === persistAttempt &&
        !shared.failedPersistAttempts.has(persistAttempt)
      ) {
        shared.failedPersistAttempts.add(persistAttempt)
        throw new Error('simulated artifact persistence interruption')
      }
      shared.artifactCounter.value += 1
      const suffix = shared.artifactCounter.value
      const attachmentId = `attachment-${suffix}`
      const artifact: AiImageArtifact = {
        artifactId: `artifact-${suffix}`,
        attachmentId,
        mimeType: 'image/png',
        size: 3,
        sha256: `hash-${suffix}`,
        createdAt: new Date().toISOString()
      }
      db.prepare(
        `INSERT INTO ai_attachments (
          attachment_id, owner_plugin_id, relative_path, mime_type, size,
          sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        attachmentId,
        ownerPluginId,
        attachmentId,
        artifact.mimeType,
        artifact.size,
        artifact.sha256,
        Date.now()
      )
      store.addArtifact({
        ...artifact,
        taskId: persistedTaskId,
        relativePath: attachmentId
      }, expectedDownloadLeaseId)
      return artifact
    }
  })
  const worker = new ImageTaskWorker({ store, service })

  const harness: ImageTaskHarness = {
    db,
    codec,
    store,
    service,
    worker,
    taskId,
    request,
    editRequest,
    get submitCalls() {
      return controls.submitCalls
    },
    submitTaskIds: controls.submitTaskIds,
    get recoverCalls() {
      return controls.recoverCalls
    },
    get pollCalls() {
      return controls.pollCalls
    },
    polledHandles: controls.polledHandles,
    get cancelCalls() {
      return controls.cancelCalls
    },
    pollResults: controls.pollResults,
    recoverResults: controls.recoverResults,
    cancelResults: controls.cancelResults,
    get persistOutputCalls() {
      return controls.persistOutputCalls
    },
    persistedOutputUrls: controls.persistedOutputUrls,
    persistOutputErrors: controls.persistOutputErrors,
    get onPersistOutput() {
      return controls.onPersistOutput
    },
    set onPersistOutput(value) {
      controls.onPersistOutput = value
    },
    get onSubmit() {
      return controls.onSubmit as () =>
        | AdapterSubmitResult
        | Promise<AdapterSubmitResult>
    },
    set onSubmit(value) {
      controls.onSubmit = value
    },
    get onUpload() {
      return controls.onUpload as () =>
        | ImageInputUploadResult
        | Promise<ImageInputUploadResult>
    },
    set onUpload(value) {
      controls.onUpload = value
    },
    get asyncHandle() {
      return controls.asyncHandle
    },
    set asyncHandle(value) {
      controls.asyncHandle = value
    },
    failSubmitAfterDispatch() {
      controls.onSubmit = () => {
        throw Object.assign(new Error('connection closed'), {
          dispatched: true
        })
      }
    },
    restart() {
      return buildHarness(options, shared)
    },
    dumpDatabaseText() {
      const rows = db
        .prepare(
          `SELECT
            request_summary_json,
            hex(request_encrypted) AS request_encrypted,
            hex(profile_snapshot_encrypted) AS profile_snapshot_encrypted,
            hex(provider_task_id_encrypted) AS provider_task_id_encrypted,
            hex(status_url_encrypted) AS status_url_encrypted,
            hex(result_url_encrypted) AS result_url_encrypted,
            hex(cancel_url_encrypted) AS cancel_url_encrypted,
            hex(output_sources_encrypted) AS output_sources_encrypted,
            error_json
          FROM ai_image_tasks`
        )
        .all()
      const events = db
        .prepare('SELECT payload_json FROM ai_image_task_events')
        .all()
      return JSON.stringify({ rows, events })
    }
  }
  return harness
}

export function createImageTaskHarness(
  options: HarnessOptions = {}
): ImageTaskHarness {
  return buildHarness(options)
}
