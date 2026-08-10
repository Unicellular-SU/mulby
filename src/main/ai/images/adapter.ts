import type {
  AiImageRequest,
  AiImageTaskError,
  AiImageTaskState,
  AiProviderConfig
} from '../../../shared/types/ai'
import type { AiImageProviderProfile } from './provider-profile'

export interface PreparedImageInput {
  attachmentId: string
  role: 'source' | 'reference' | 'mask'
  data?: ArrayBuffer
  mimeType?: string
  filename?: string
  providerUrl?: string
}

export interface AdapterSubmitContext {
  taskId?: string
  request: AiImageRequest
  profile: AiImageProviderProfile
  provider: AiProviderConfig
  inputs: PreparedImageInput[]
}

export type AdapterSubmitPlan =
  | {
      kind: 'http'
      url: string
      method: 'POST'
      headers: Record<string, string>
      body: string | FormData
      responseMode: 'json' | 'sse'
    }
  | {
      kind: 'sdk'
      modelId: string
      prompt: string | { text: string; images: unknown[]; mask?: unknown }
      size?: string
      aspectRatio?: string
      count: number
    }

export interface AdapterHttpPlan {
  kind: 'http'
  url: string
  method: 'GET' | 'POST' | 'DELETE'
  headers: Record<string, string>
  body?: string | FormData
  responseMode: 'json' | 'sse'
}

export interface AdapterHttpResponse {
  status: number
  headers: Headers
  body: unknown
}

// Execution details are always passed explicitly; adapters never read a
// module-level "current provider".
export interface AdapterSubmitParseContext {
  provider: AiProviderConfig
  bindingId?: string
}

export interface AdapterRecoveryContext {
  taskId: string
  correlationId: string
  clientTag?: string
  profile: AiImageProviderProfile
  provider: AiProviderConfig
}

export interface AdapterRecoveryParseContext
  extends AdapterRecoveryContext {
  elapsedMs: number
  bindingId?: string
}

export type AdapterRecoveryPlan = Omit<
  AdapterHttpPlan,
  'method' | 'body'
> & {
  method: 'GET'
  body?: never
}

export interface AdapterUploadContext {
  endpoint: string
  prepared: PreparedImageInput
  profile: AiImageProviderProfile
}

export interface AdapterUploadResult {
  fileId: string
  uri: string
  expiresAt: number
}

export interface AdapterImageOutput {
  base64?: string
  url?: string
  mimeType?: string
}

export interface ProviderTaskHandle {
  providerTaskId: string
  statusUrl: string
  resultUrl?: string
  cancelUrl?: string
}

export type AdapterSubmitResult =
  | { kind: 'completed'; outputs: AdapterImageOutput[] }
  | { kind: 'async'; handle: ProviderTaskHandle }

export type AdapterRecoveryResult =
  | { kind: 'found'; result: AdapterSubmitResult }
  | { kind: 'pending'; retryAfterMs?: number }
  | { kind: 'not_found_authoritative' }
  | { kind: 'failed'; error: AiImageTaskError }

export type AdapterPollResult =
  | {
      kind: 'pending'
      state: Extract<
        AiImageTaskState,
        'submitted' | 'running' | 'cancelling'
      >
      progress?: number
      handle?: ProviderTaskHandle
    }
  | { kind: 'completed'; outputs: AdapterImageOutput[] }
  | { kind: 'failed'; error: AiImageTaskError }
  | { kind: 'cancelled' }

export type AdapterStreamEvent =
  | { type: 'progress'; progress?: number; message?: string }
  | { type: 'preview'; output: AdapterImageOutput; index?: number }
  | { type: 'completed'; outputs: AdapterImageOutput[] }

export interface AiImageAdapter {
  readonly id: string
  readonly version: string
  buildSubmit(context: AdapterSubmitContext): AdapterSubmitPlan
  parseSubmit(
    response: AdapterHttpResponse,
    profile: AiImageProviderProfile,
    context?: AdapterSubmitParseContext
  ): AdapterSubmitResult
  buildPoll?(
    handle: ProviderTaskHandle,
    profile: AiImageProviderProfile
  ): AdapterHttpPlan
  parsePoll?(
    response: AdapterHttpResponse,
    profile: AiImageProviderProfile,
    handle: ProviderTaskHandle
  ): AdapterPollResult
  buildRecover?(context: AdapterRecoveryContext): AdapterRecoveryPlan
  parseRecover?(
    response: AdapterHttpResponse,
    profile: AiImageProviderProfile,
    context: AdapterRecoveryParseContext
  ): AdapterRecoveryResult
  buildCancel?(
    handle: ProviderTaskHandle,
    profile: AiImageProviderProfile
  ): AdapterHttpPlan
  buildUpload?(context: AdapterUploadContext): AdapterHttpPlan
  parseUpload?(
    response: AdapterHttpResponse,
    profile: AiImageProviderProfile
  ): AdapterUploadResult
  parseStreamEvent?(
    event: unknown,
    profile: AiImageProviderProfile
  ): AdapterStreamEvent | null
  parseSdkResult?(result: unknown): AdapterSubmitResult
}

export class ImageAdapterRegistry {
  private readonly adapters = new Map<string, AiImageAdapter>()

  constructor(adapters: AiImageAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter)
  }

  register(adapter: AiImageAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`Image adapter is already registered: ${adapter.id}`)
    }
    this.adapters.set(adapter.id, adapter)
  }

  get(id: string): AiImageAdapter {
    const adapter = this.adapters.get(id)
    if (!adapter) throw new Error(`Unknown image adapter: ${id}`)
    return adapter
  }
}
