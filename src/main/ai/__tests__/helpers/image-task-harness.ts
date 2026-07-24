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
  AdapterSubmitResult,
  ProviderTaskHandle
} from '../../images/adapter'
import { createOpenAiImagesAdapter } from '../../images/adapters/openai-images'
import { getBuiltinImageProfile } from '../../images/profile-registry'
import type { ImageSecretCodec } from '../../images/secret-codec'
import {
  ImageTaskService,
  type ImageInputUploadResult,
  type ResolvedImageExecution
} from '../../images/task-service'
import { ImageTaskStore } from '../../images/task-store'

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

class HarnessAttachmentStore implements AttachmentStoreLike {
  private readonly remote = new Map<string, RemoteAttachmentRef>()

  async upload(): Promise<AiAttachmentRef> {
    throw new Error('Harness attachment upload is not implemented')
  }

  get(attachmentId: string): AiAttachmentRef | null {
    return {
      attachmentId,
      mimeType: 'image/png',
      size: 1,
      filename: `${attachmentId}.png`
    }
  }

  getPath(): string | null {
    return null
  }

  async read(): Promise<Buffer> {
    return Buffer.from([1])
  }

  async delete(): Promise<void> {}

  getRemote(
    attachmentId: string,
    input: CompatibleRemoteScope
  ): RemoteAttachmentRef | null {
    return this.remote.get(
      `${attachmentId}:${input.credentialGeneration || 'legacy'}`
    ) || null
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

export interface ImageTaskHarness {
  db: DatabaseSync
  store: ImageTaskStore
  service: ImageTaskService
  taskId: string
  request: AiImageRequest
  editRequest: AiImageRequest
  submitCalls: number
  onSubmit: () => AdapterSubmitResult | Promise<AdapterSubmitResult>
  onUpload: () => ImageInputUploadResult | Promise<ImageInputUploadResult>
  asyncHandle: ProviderTaskHandle
  dumpDatabaseText(): string
}

export function createImageTaskHarness(
  options: {
    asyncSubmit?: boolean
    uploadTransport?: boolean
  } = {}
): ImageTaskHarness {
  const db = new DatabaseSync(':memory:')
  const store = new ImageTaskStore(db)
  const codec = new XorTestCodec()
  const attachmentStore = new HarnessAttachmentStore()
  const taskId = 'task-1'
  const request: AiImageRequest = {
    operation: 'generate',
    model: 'openai:gpt-image-1',
    prompt: 'draw a page',
    output: { exactSize: { width: 1024, height: 1024 }, count: 1 }
  }
  const editRequest: AiImageRequest = {
    operation: 'edit',
    model: 'openai:gpt-image-1',
    prompt: 'keep the character',
    inputs: [{ attachmentId: 'source-1', role: 'source' }],
    output: { exactSize: { width: 1024, height: 1024 }, count: 1 }
  }
  const controls = {
    submitCalls: 0,
    asyncHandle: {
      providerTaskId: 'provider-task-1',
      statusUrl: 'https://gateway.example/tasks/provider-task-1'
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
    randomId: () => taskId,
    resolveExecution: () => execution,
    executeSubmit: async () => {
      controls.submitCalls += 1
      return await (controls.onSubmit as () =>
        | AdapterSubmitResult
        | Promise<AdapterSubmitResult>)()
    },
    uploadInput: async () =>
      await (controls.onUpload as () =>
        | ImageInputUploadResult
        | Promise<ImageInputUploadResult>)(),
    persistOutput: async ({ taskId: persistedTaskId }) =>
      ({
        artifactId: 'artifact-1',
        attachmentId: 'attachment-1',
        mimeType: 'image/png',
        size: 3,
        sha256: 'hash',
        createdAt: new Date().toISOString(),
        taskId: persistedTaskId
      }) as AiImageArtifact
  })

  const harness: ImageTaskHarness = {
    db,
    store,
    service,
    taskId,
    request,
    editRequest,
    get submitCalls() {
      return controls.submitCalls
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
