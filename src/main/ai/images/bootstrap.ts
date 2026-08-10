import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { generateImage } from 'ai'
import type {
  AiImageProviderDescription,
  AiImageRequest,
  AiImageValidationResult,
  AiModel,
  AiProviderConfig,
  AiSettings
} from '../../../shared/types/ai'
import {
  getRotatedApiKey,
  splitApiKeyString
} from '../../../shared/ai/apiKeyPool'
import { resolveProviderBaseURL } from '../../../shared/ai/providerDefaults'
import type { AttachmentStoreLike } from '../attachments'
import { getModelDevIdentity } from '../modelSpecs'
import { createProviderRuntime, resolveImageModelKey } from '../providerRuntime'
import { buildApiKeyScope } from '../service/utils'
import type {
  AdapterHttpPlan,
  AdapterHttpResponse,
  AdapterRecoveryParseContext,
  AdapterStreamEvent,
  AdapterSubmitPlan,
  AdapterSubmitResult,
  AiImageAdapter
} from './adapter'
import { ImageAdapterRegistry } from './adapter'
import { createDeclarativeHttpImagesAdapter } from './adapters/declarative-http-images'
import { createGeminiImagesAdapter } from './adapters/gemini-images'
import { createOpenAiImagesAdapter } from './adapters/openai-images'
import { validateImageRequest } from './capability-validator'
import { ImageEventHub } from './event-hub'
import {
  listAvailableImageProfileIds,
  resolveImageProfile,
  toPublicImageProtocolDiagnostic,
  type ImageProfileResolution
} from './profile-registry'
import { providerImageModelId } from './model-id'
import type { AiImageProviderProfile } from './provider-profile'
import type { ImageSecretCodec } from './secret-codec'
import {
  ImageTaskService,
  type ResolvedImageExecution
} from './task-service'
import {
  createImageResultFetcher,
  type ImageResultFetcher
} from './result-fetcher'
import {
  ImageTaskStore,
  type ImageSqliteLike
} from './task-store'
import { ImageTaskWorker } from './task-worker'
import { ImageSystemTaskService } from './system-task-service'
import {
  assertImageUrlAllowed,
  fetchImageUrl
} from './url-guard'
import type {
  ImageProfileCatalog,
  SignedImageProfileCatalogUpdate
} from './catalog-service'

/**
 * 运行时 models.dev 身份补全：已保存的 `AiModel.catalogIdentity` 优先；
 * 未保存时查 models.dev 目录快照（本地打包/磁盘缓存，非计费、绝不探测
 * provider 的图片生成端点）。仅确定性命中（exact / unique-alias）附加身份；
 * ambiguous / none 不伪造身份。Pinned 路径不经过此函数，不重算 binding。
 */
function withRuntimeImageModelIdentity(
  model: AiModel | undefined,
  hints: {
    modelId?: string
    providerInstanceId?: string
    providerType?: string
  }
): AiModel | undefined {
  if (model?.catalogIdentity) return model
  const identity = getModelDevIdentity(hints.modelId, {
    providerInstanceId: hints.providerInstanceId,
    providerType: hints.providerType
  })
  if (
    !identity ||
    (identity.match !== 'exact-provider-model' &&
      identity.match !== 'unique-alias')
  ) {
    return model
  }
  const catalogIdentity: NonNullable<AiModel['catalogIdentity']> = {
    source: 'models.dev',
    providerModelId: identity.providerModelId,
    match: identity.match
  }
  if (identity.modelsDevProviderId) {
    catalogIdentity.providerId = identity.modelsDevProviderId
  }
  if (identity.canonicalModelId) {
    catalogIdentity.canonicalModelId = identity.canonicalModelId
  }
  if (identity.family) catalogIdentity.family = identity.family
  const base: AiModel = model || {
    id: hints.modelId || '',
    label: identity.providerModelId,
    description: ''
  }
  return {
    ...base,
    catalogIdentity,
    ...(identity.modalities
      ? {
          modalities: {
            input: [...identity.modalities.input],
            output: [...identity.modalities.output]
          } as AiModel['modalities']
        }
      : {})
  }
}

interface ProviderRuntimeResolution {
  providerType: string
  providerConfig?: AiProviderConfig
}

type ProviderRuntimeResolver = (input: {
  modelId?: string
  providerIdOverride?: string
}) => ProviderRuntimeResolution

type FetchLike = (
  url: string,
  init: RequestInit
) => Promise<Response>

const DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_PROVIDER_MAX_RESPONSE_BYTES = 256 * 1024 * 1024
const DEFAULT_PROVIDER_MAX_SSE_FRAME_BYTES = 72 * 1024 * 1024
const DEFAULT_PROVIDER_MAX_SSE_FRAMES = 10_000

interface ProviderResponseLimits {
  maxBytes: number
  maxSseFrameBytes: number
  maxSseFrames: number
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallback
}

function providerResponseLimitError(
  kind: 'bytes' | 'sse_frame_bytes' | 'sse_frames',
  limit: number
): Error {
  return Object.assign(
    new Error('Image provider response exceeded its resource limit'),
    {
      imageErrorCode: 'protocol_response_mismatch' as const,
      imageErrorRetryable: false as const,
      dispatched: true as const,
      details: { responseLimit: kind, limit }
    }
  )
}

function providerTimeoutError(timeoutMs: number): Error {
  return Object.assign(
    new Error(`Image provider request timed out after ${timeoutMs}ms`),
    {
      name: 'TimeoutError',
      code: 'ETIMEDOUT',
      dispatched: true as const
    }
  )
}

async function withProviderDeadline<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = providerTimeoutError(timeoutMs)
      controller.abort(error)
      reject(error)
    }, timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([operation(controller.signal), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface CreateImagePlatformOptions {
  db: ImageSqliteLike
  attachmentStore: AttachmentStoreLike
  getSettings: () => AiSettings
  resolveProviderRuntime: ProviderRuntimeResolver
  secretCodec: ImageSecretCodec
  artifactRoot: () => string
  fetchImpl?: FetchLike
  resultFetchImpl?: FetchLike
  /** @internal Main-process/test resource limits; never populated from plugin input. */
  providerRequestTimeoutMs?: number
  /** @internal Main-process/test resource limits; never populated from plugin input. */
  providerMaxResponseBytes?: number
  /** @internal Main-process/test resource limits; never populated from plugin input. */
  providerMaxSseFrameBytes?: number
  /** @internal Main-process/test resource limits; never populated from plugin input. */
  providerMaxSseFrames?: number
  catalogService?: {
    load(): Promise<ImageProfileCatalog | undefined>
    installSignedUpdate?(
      update: SignedImageProfileCatalogUpdate
    ): Promise<ImageProfileCatalog>
  }
  generateImageImpl?: (input: {
    model: unknown
    prompt: unknown
    size?: string
    aspectRatio?: string
    n?: number
    maxRetries: number
    abortSignal?: AbortSignal
  }) => Promise<unknown>
}

export interface ImagePlatform {
  store: ImageTaskStore
  tasks: ImageTaskService
  systemTasks: ImageSystemTaskService
  worker: ImageTaskWorker
  listProfileIds(): string[]
  start(): Promise<void>
  installSignedCatalogUpdate?(
    update: SignedImageProfileCatalogUpdate
  ): Promise<ImageProfileCatalog>
  describe(input: {
    providerId?: string
    model?: string
  }): Promise<AiImageProviderDescription>
  validate(
    request: AiImageRequest
  ): Promise<AiImageValidationResult>
}

function resolvePlanUrl(
  value: string,
  provider: AiProviderConfig
): string {
  if (/^https?:\/\//i.test(value)) return value
  if (!provider.baseURL) {
    throw new Error('Image provider baseURL is required')
  }
  return new URL(
    value.replace(/^\/+/, ''),
    `${provider.baseURL.replace(/\/+$/, '')}/`
  ).toString()
}

function authHeaders(
  execution: ResolvedImageExecution
): Record<string, string> {
  const key = execution.provider.apiKey
  if (!key) return {}
  const type = String(
    execution.provider.type || execution.provider.id
  ).toLowerCase()
  if (type === 'azure' || type === 'azure-openai') {
    return { 'api-key': key }
  }
  return { Authorization: `Bearer ${key}` }
}

function requestHeaders(
  plan: AdapterHttpPlan | Extract<AdapterSubmitPlan, { kind: 'http' }>,
  execution: ResolvedImageExecution
): Record<string, string> {
  return {
    ...(execution.provider.headers || {}),
    ...plan.headers,
    ...authHeaders(execution)
  }
}

function configuredControlOrigins(
  execution: ResolvedImageExecution
): Set<string> {
  const origins = new Set<string>()
  const add = (value?: string) => {
    if (!value) return
    try {
      origins.add(
        new URL(
          value,
          execution.provider.baseURL
            ? `${execution.provider.baseURL.replace(/\/+$/, '')}/`
            : undefined
        ).origin
      )
    } catch {
      // Invalid declarative endpoints fail later when their plan is resolved.
    }
  }
  add(execution.provider.baseURL)
  for (const origin of
    execution.profile.profile.allowedControlOrigins || []) {
    add(origin)
  }
  return origins
}

function assertTrustedRequestOrigin(
  value: string,
  execution: ResolvedImageExecution,
  declarativeOrigin?: string
): void {
  const origin = new URL(value).origin
  if (
    origin !== declarativeOrigin &&
    !configuredControlOrigins(execution).has(origin)
  ) {
    throw Object.assign(
      new Error(
        'Image provider task-control URL origin is not declaratively trusted'
      ),
      { code: 'untrusted_origin', dispatched: false }
    )
  }
}

async function parseResponseBody(
  response: Response,
  responseMode: 'json' | 'sse',
  limits: ProviderResponseLimits,
  onSseData?: (value: unknown) => boolean | void
): Promise<unknown> {
  if (responseMode === 'json') {
    if (!response.body) return {}
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const chunks: string[] = []
    let totalBytes = 0
    let completed = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        totalBytes += value.byteLength
        if (totalBytes > limits.maxBytes) {
          throw providerResponseLimitError('bytes', limits.maxBytes)
        }
        chunks.push(decoder.decode(value, { stream: true }))
      }
      chunks.push(decoder.decode())
      completed = true
    } finally {
      if (!completed) await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    const text = chunks.join('')
    if (!text.trim()) return {}
    try {
      return JSON.parse(text)
    } catch {
      throw Object.assign(
        new Error('Image provider returned invalid JSON'),
        { status: response.status }
      )
    }
  }
  if (!response.body) return []
  const events: unknown[] = []
  const decoder = new TextDecoder()
  let pending = ''
  let pendingBytes = 0
  let totalBytes = 0
  let frameCount = 0
  const consume = (frame: string, frameBytes: number) => {
    if (frameBytes > limits.maxSseFrameBytes) {
      throw providerResponseLimitError(
        'sse_frame_bytes',
        limits.maxSseFrameBytes
      )
    }
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
      .trim()
    if (!data || data === '[DONE]') return
    frameCount += 1
    if (frameCount > limits.maxSseFrames) {
      throw providerResponseLimitError('sse_frames', limits.maxSseFrames)
    }
    try {
      const parsed = JSON.parse(data) as unknown
      const retain = onSseData?.(parsed)
      if (!onSseData || retain === true) {
        if (onSseData) events.length = 0
        events.push(parsed)
      }
    } catch {
      // Ignore malformed provider frames while keeping the stream alive.
    }
  }
  const reader = response.body.getReader()
  let completed = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > limits.maxBytes) {
        throw providerResponseLimitError('bytes', limits.maxBytes)
      }
      const decoded = decoder.decode(value, { stream: true })
      pending += decoded
      pendingBytes += Buffer.byteLength(decoded, 'utf8')
      let boundary = /\r?\n\r?\n/.exec(pending)
      while (boundary) {
        const frame = pending.slice(0, boundary.index)
        const frameBytes = Buffer.byteLength(frame, 'utf8')
        consume(frame, frameBytes)
        pending = pending.slice(
          boundary.index + boundary[0].length
        )
        pendingBytes -= frameBytes + boundary[0].length
        boundary = /\r?\n\r?\n/.exec(pending)
      }
      if (pendingBytes > limits.maxSseFrameBytes) {
        throw providerResponseLimitError(
          'sse_frame_bytes',
          limits.maxSseFrameBytes
        )
      }
    }
    const decoded = decoder.decode()
    pending += decoded
    pendingBytes += Buffer.byteLength(decoded, 'utf8')
    if (pending.trim()) consume(pending, pendingBytes)
    completed = true
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return events
}

async function executeHttpPlan(input: {
  plan: AdapterHttpPlan | Extract<AdapterSubmitPlan, { kind: 'http' }>
  execution: ResolvedImageExecution
  fetchImpl?: FetchLike
  onSseData?: (value: unknown) => boolean | void
  originKind?: 'control' | 'declarative'
  timeoutMs?: number
  responseLimits?: Partial<ProviderResponseLimits>
}): Promise<AdapterHttpResponse> {
  const timeoutMs = positiveInteger(
    input.timeoutMs,
    DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS
  )
  const responseLimits: ProviderResponseLimits = {
    maxBytes: positiveInteger(
      input.responseLimits?.maxBytes,
      DEFAULT_PROVIDER_MAX_RESPONSE_BYTES
    ),
    maxSseFrameBytes: positiveInteger(
      input.responseLimits?.maxSseFrameBytes,
      DEFAULT_PROVIDER_MAX_SSE_FRAME_BYTES
    ),
    maxSseFrames: positiveInteger(
      input.responseLimits?.maxSseFrames,
      DEFAULT_PROVIDER_MAX_SSE_FRAMES
    )
  }
  return await withProviderDeadline(timeoutMs, async (signal) => {
    const initialUrl = resolvePlanUrl(
      input.plan.url,
      input.execution.provider
    )
    const initialOrigin = new URL(initialUrl).origin
    let currentUrl = initialUrl

    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const guardOptions = {
        allowInsecureLocalhost:
          input.execution.allowInsecureLocalhost,
        providerOrigin: currentUrl
      }
      assertTrustedRequestOrigin(
        currentUrl,
        input.execution,
        input.originKind === 'declarative'
          ? initialOrigin
          : undefined
      )
      if (new URL(currentUrl).origin !== initialOrigin) {
        throw new Error(
          'Image provider redirect changed origin; credentials were not forwarded'
        )
      }

      let response: Response
      try {
        const requestInit: RequestInit = {
          method: input.plan.method,
          headers: requestHeaders(input.plan, input.execution),
          body:
            input.plan.method === 'GET'
              ? undefined
              : input.plan.body,
          redirect: 'manual',
          signal
        }
        if (input.fetchImpl) {
          await assertImageUrlAllowed(currentUrl, guardOptions)
          response = await input.fetchImpl(currentUrl, requestInit)
        } else {
          response = await fetchImageUrl(
            currentUrl,
            requestInit,
            guardOptions
          )
        }
      } catch (error) {
        throw error instanceof Error
          ? error
          : new Error(String(error))
      }

      if (response.status < 300 || response.status >= 400) {
        return {
          status: response.status,
          headers: response.headers,
          body: await parseResponseBody(
            response,
            input.plan.responseMode,
            responseLimits,
            input.onSseData
          )
        }
      }

      if (input.plan.method !== 'GET') {
        await response.body?.cancel().catch(() => undefined)
        throw Object.assign(
          new Error(
            'Image provider redirected a billable request; automatic replay is disabled'
          ),
          { dispatched: true }
        )
      }
      const location = response.headers.get('location')
      if (!location) {
        throw new Error('Image provider redirect has no location')
      }
      if (redirectCount === 5) {
        throw new Error('Image provider exceeded five redirects')
      }
      await response.body?.cancel().catch(() => undefined)
      currentUrl = new URL(location, currentUrl).toString()
    }
    throw new Error('Image provider redirect handling failed')
  })
}

function parseSseSubmit(
  adapter: AiImageAdapter,
  response: AdapterHttpResponse,
  execution: ResolvedImageExecution
): AdapterSubmitResult {
  const events = Array.isArray(response.body) ? response.body : []
  let completed: AdapterSubmitResult | undefined
  for (let index = 0; index < events.length; index += 1) {
    const parsed = adapter.parseStreamEvent?.(
      events[index],
      execution.profile.profile
    )
    if (parsed?.type === 'completed') {
      completed = { kind: 'completed', outputs: parsed.outputs }
    }
  }
  if (completed) return completed
  const last = events.at(-1)
  if (last !== undefined) {
    return adapter.parseSubmit(
      { ...response, body: last },
      execution.profile.profile,
      { provider: execution.provider, bindingId: execution.bindingId }
    )
  }
  throw new Error('Image provider stream did not contain a result')
}

function publicProviderError(
  error: unknown
): AiImageValidationResult {
  return {
    valid: false,
    errors: [
      {
        code: 'invalid_request',
        message:
          error instanceof Error
            ? error.message
            : String(error)
      }
    ],
    warnings: []
  }
}

export function createImagePlatform(
  options: CreateImagePlatformOptions
): ImagePlatform {
  const store = new ImageTaskStore(options.db)
  const eventHub = new ImageEventHub()
  const adapters = new ImageAdapterRegistry([
    createOpenAiImagesAdapter(),
    createGeminiImagesAdapter(),
    createDeclarativeHttpImagesAdapter()
  ])
  const fetchImpl = options.fetchImpl
  const providerRequestTimeoutMs = positiveInteger(
    options.providerRequestTimeoutMs,
    DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS
  )
  const providerResponseLimits: ProviderResponseLimits = {
    maxBytes: positiveInteger(
      options.providerMaxResponseBytes,
      DEFAULT_PROVIDER_MAX_RESPONSE_BYTES
    ),
    maxSseFrameBytes: positiveInteger(
      options.providerMaxSseFrameBytes,
      DEFAULT_PROVIDER_MAX_SSE_FRAME_BYTES
    ),
    maxSseFrames: positiveInteger(
      options.providerMaxSseFrames,
      DEFAULT_PROVIDER_MAX_SSE_FRAMES
    )
  }
  const providerHttpOptions = {
    timeoutMs: providerRequestTimeoutMs,
    responseLimits: providerResponseLimits
  }
  const resultFetcher: ImageResultFetcher | undefined =
    options.resultFetchImpl
      ? createImageResultFetcher(options.resultFetchImpl)
      : undefined

  const resolveExecution = async (
    request: AiImageRequest,
    pinned?: {
      providerId: string
      profileId: string
      profileVersion: string
      adapterId: string
      adapterVersion: string
      profileSnapshot: AiImageProviderProfile
      credentialGeneration: string
    },
    providerIdOverride?: string
  ): Promise<ResolvedImageExecution> => {
    const runtime = options.resolveProviderRuntime({
      modelId: request.model,
      providerIdOverride:
        pinned?.providerId || providerIdOverride
    })
    const configured = runtime.providerConfig
    if (!configured || configured.enabled === false) {
      throw new Error('Image provider is not configured or enabled')
    }
    if (
      pinned &&
      String(configured.id) !== pinned.providerId
    ) {
      throw new Error('Pinned image provider is unavailable')
    }

    const resolvedBaseURL = resolveProviderBaseURL({
      providerType: runtime.providerType,
      provider: configured,
      baseURL: configured.baseURL
    })
    const configuredKeys = splitApiKeyString(configured.apiKey)
    let selectedKey: string | undefined
    if (pinned) {
      if (pinned.credentialGeneration === 'no-credential') {
        selectedKey = undefined
      } else if (
        pinned.credentialGeneration === 'legacy-unpinned'
      ) {
        if (configuredKeys.length > 0) {
          throw new Error(
            'Legacy image task credential cannot be selected safely; retry explicitly to pin the current credential'
          )
        }
        selectedKey = undefined
      } else {
        selectedKey = configuredKeys.find(
          (key) =>
            createHash('sha256').update(key).digest('hex') ===
            pinned.credentialGeneration
        )
        if (!selectedKey) {
          throw new Error(
            'Pinned image task credential generation is no longer configured'
          )
        }
      }
    } else {
      selectedKey = getRotatedApiKey(
        configured.apiKey,
        buildApiKeyScope({
          providerId: String(configured.id),
          providerType: runtime.providerType,
          baseURL: resolvedBaseURL
        })
      )
    }
    const provider: AiProviderConfig = {
      ...configured,
      type: configured.type || runtime.providerType,
      baseURL: resolvedBaseURL || configured.baseURL,
      apiKey: selectedKey
    }
    const configuredModel = options
      .getSettings()
      .models?.find((candidate) => candidate.id === request.model)
    // 非 pinned 路径在运行时补全 models.dev 身份（本地目录快照，零生成探测）；
    // pinned 路径继续使用加密固定的 Profile 快照，不因新 catalog 重算 binding。
    const model = pinned
      ? configuredModel
      : withRuntimeImageModelIdentity(configuredModel, {
          modelId: request.model,
          providerInstanceId: String(configured.id),
          providerType: runtime.providerType
        })
    const resolved: ImageProfileResolution = pinned
      ? {
          profile: pinned.profileSnapshot,
          capabilities: pinned.profileSnapshot.capabilities,
          capabilitySources: {
            operations: 'profile' as const,
            input: 'profile' as const,
            output: 'profile' as const,
            lifecycle: 'profile' as const
          },
          requiresConfirmation: false,
          warnings: []
        }
      : resolveImageProfile({ provider, model })
    const adapterId = pinned?.adapterId || resolved.profile.adapter
    const adapter = adapters.get(adapterId)
    if (
      pinned &&
      adapter.version !== pinned.adapterVersion
    ) {
      throw new Error('Pinned image adapter is unavailable')
    }
    const diagnostic = resolved.diagnostic
    return {
      provider,
      profile: resolved,
      adapter,
      credentialGeneration: selectedKey
        ? createHash('sha256').update(selectedKey).digest('hex')
        : 'no-credential',
      allowInsecureLocalhost:
        provider.images?.allowInsecureLocalhost === true,
      ...(diagnostic?.matchedBindingId
        ? { bindingId: diagnostic.matchedBindingId }
        : {}),
      ...(diagnostic
        ? { resolution: toPublicImageProtocolDiagnostic(diagnostic) }
        : {})
    }
  }

  const executeSubmit = async (
    plan: AdapterSubmitPlan,
    context: {
      taskId: string
      execution: ResolvedImageExecution
    }
  ): Promise<AdapterSubmitResult> => {
    const adapter = context.execution.adapter
    if (plan.kind === 'http') {
      const publishStreamEvent = (event: AdapterStreamEvent) => {
        if (event.type === 'progress') {
          const progress =
            event.progress !== undefined && event.progress > 1
              ? event.progress / 100
              : event.progress
          store.publishEvent(context.taskId, {
            type: 'progress',
            progress
          })
          return
        }
        if (event.type === 'preview' && event.output.base64) {
          store.publishEvent(context.taskId, {
            type: 'preview',
            preview: {
              image: `data:${event.output.mimeType || 'image/png'};base64,${event.output.base64}`,
              index: event.index,
              mimeType: event.output.mimeType || 'image/png'
            }
          })
        }
      }
      const response = await executeHttpPlan({
        plan,
        execution: context.execution,
        fetchImpl,
        originKind: 'declarative',
        ...providerHttpOptions,
        onSseData:
          plan.responseMode === 'sse'
            ? (value) => {
                const event = adapter.parseStreamEvent?.(
                  value,
                  context.execution.profile.profile
                )
                if (event) publishStreamEvent(event)
                return event?.type === 'completed' ||
                  !adapter.parseStreamEvent
              }
            : undefined
      })
      if (plan.responseMode === 'sse') {
        return parseSseSubmit(
          adapter,
          response,
          context.execution
        )
      }
      return adapter.parseSubmit(
        response,
        context.execution.profile.profile,
        {
          provider: context.execution.provider,
          bindingId: context.execution.bindingId
        }
      )
    }

    const runtime = createProviderRuntime(
      context.execution.provider,
      String(
        context.execution.provider.type ||
          context.execution.provider.id
      )
    )
    const model = resolveImageModelKey(
      runtime,
      providerImageModelId(plan.modelId)
    )
    if (!model) {
      throw new Error(
        'Configured provider does not expose an image model'
      )
    }
    const call =
      options.generateImageImpl ||
      (async (input: {
        model: unknown
        prompt: unknown
        size?: string
        aspectRatio?: string
        n?: number
        maxRetries: number
        abortSignal?: AbortSignal
      }) =>
        await (generateImage as unknown as (
          value: typeof input
        ) => Promise<unknown>)(input))
    let result: unknown
    try {
      result = await withProviderDeadline(
        providerRequestTimeoutMs,
        async (abortSignal) => await call({
          model,
          prompt: plan.prompt,
          size: plan.size,
          aspectRatio: plan.aspectRatio,
          n: plan.count,
          maxRetries: 0,
          abortSignal
        })
      )
    } catch (error) {
      throw Object.assign(
        error instanceof Error
          ? error
          : new Error(String(error)),
        { dispatched: true }
      )
    }
    if (!adapter.parseSdkResult) {
      throw new Error('Image adapter cannot parse SDK results')
    }
    return adapter.parseSdkResult(result)
  }

  const tasks = new ImageTaskService({
    store,
    codec: options.secretCodec,
    attachmentStore: options.attachmentStore,
    eventHub,
    resultFetcher,
    artifactTempDir: join(options.artifactRoot(), 'downloads'),
    resolveExecution: (request, pinned) =>
      resolveExecution(request, pinned),
    executeSubmit,
    pollTask: async ({ handle, execution }) => {
      const adapter = execution.adapter
      if (!adapter.buildPoll || !adapter.parsePoll) {
        throw new Error('Image adapter cannot poll provider tasks')
      }
      const plan = adapter.buildPoll(
        handle,
        execution.profile.profile
      )
      const response = await executeHttpPlan({
        plan,
        execution,
        fetchImpl,
        ...providerHttpOptions
      })
      return adapter.parsePoll(
        response,
        execution.profile.profile,
        handle
      )
    },
    recoverTask: async ({
      taskId,
      correlationId,
      request,
      elapsedMs,
      execution
    }) => {
      const adapter = execution.adapter
      if (!adapter.buildRecover || !adapter.parseRecover) {
        throw new Error('Image adapter cannot recover submissions')
      }
      const context: AdapterRecoveryParseContext = {
        taskId,
        correlationId,
        clientTag: request.clientTag,
        profile: execution.profile.profile,
        provider: execution.provider,
        elapsedMs,
        bindingId: execution.bindingId
      }
      const plan = adapter.buildRecover(context)
      if (plan.method !== 'GET' || plan.body !== undefined) {
        throw new Error('Image recovery requests must use GET without a body')
      }
      const response = await executeHttpPlan({
        plan,
        execution,
        fetchImpl,
        originKind: 'declarative',
        ...providerHttpOptions
      })
      return adapter.parseRecover(
        response,
        execution.profile.profile,
        context
      )
    },
    cancelTask: async ({ handle, execution }) => {
      const adapter = execution.adapter
      if (!adapter.buildCancel) {
        throw new Error('Image adapter cannot cancel provider tasks')
      }
      const response = await executeHttpPlan({
        plan: adapter.buildCancel(
          handle,
          execution.profile.profile
        ),
        execution,
        fetchImpl,
        ...providerHttpOptions
      })
      if (response.status < 200 || response.status >= 300) {
        throw Object.assign(
          new Error(
            `Image task cancellation returned HTTP ${response.status}`
          ),
          { status: response.status }
        )
      }
      return { state: 'cancelling' as const }
    },
    uploadInput: async ({
      prepared,
      endpoint,
      execution
    }) => {
      const adapter = execution.adapter
      // 声明式上传：固定 adapter 的 buildUpload/parseUpload 按 Profile 的
      // upload mapping 构造与解析；不在这里硬编码字段名或响应路径。
      if (adapter.buildUpload && adapter.parseUpload) {
        const response = await executeHttpPlan({
          plan: adapter.buildUpload({
            endpoint,
            prepared,
            profile: execution.profile.profile
          }),
          execution,
          fetchImpl,
          originKind: 'declarative',
          ...providerHttpOptions
        })
        return adapter.parseUpload(
          response,
          execution.profile.profile
        )
      }
      // Legacy compatibility mapping：旧 v1 Profile（openai-images adapter）
      // 没有 upload mapping，保留既有字段/路径解析以保证旧固定任务可恢复。
      if (!prepared.data) {
        throw new Error('Image upload input has no bytes')
      }
      const form = new FormData()
      form.set(
        'file',
        new Blob([prepared.data], {
          type:
            prepared.mimeType || 'application/octet-stream'
        }),
        prepared.filename || `${prepared.attachmentId}.bin`
      )
      form.set('purpose', 'image-input')
      const response = await executeHttpPlan({
        plan: {
          kind: 'http',
          method: 'POST',
          url: endpoint,
          headers: {},
          body: form,
          responseMode: 'json'
        },
        execution,
        fetchImpl,
        originKind: 'declarative',
        ...providerHttpOptions
      })
      if (response.status < 200 || response.status >= 300) {
        throw Object.assign(
          new Error(
            `Image input upload returned HTTP ${response.status}`
          ),
          { status: response.status }
        )
      }
      const body =
        response.body &&
        typeof response.body === 'object'
          ? (response.body as Record<string, unknown>)
          : {}
      const nested =
        body.data && typeof body.data === 'object'
          ? (body.data as Record<string, unknown>)
          : {}
      const fileId = String(
        body.file_id || body.id || nested.file_id || nested.id || ''
      )
      const uri = String(
        body.uri || body.url || nested.uri || nested.url || ''
      )
      if (!fileId || !uri) {
        throw new Error(
          'Image input upload response requires file ID and URI'
        )
      }
      return {
        fileId,
        uri,
        expiresAt:
          Number(body.expires_at || nested.expires_at) ||
          Date.now() + 60 * 60 * 1000
      }
    }
  })
  const systemTasks = new ImageSystemTaskService({
    store,
    tasks,
    codec: options.secretCodec,
    attachmentStore: options.attachmentStore
  })
  const worker = new ImageTaskWorker({ store, service: tasks })

  // describe/validate 与 submit 共用同一个 resolver；解析诊断（已脱敏为
  // 公共结构）随描述一起返回，全程零图片生成探测。
  const describeResolvedExecution = (
    execution: ResolvedImageExecution,
    model?: string
  ): AiImageProviderDescription => {
    const description = tasks.describeExecution(execution, model)
    if (execution.resolution) {
      description.resolution = execution.resolution
    }
    return description
  }

  const describe = async (input: {
    providerId?: string
    model?: string
  }): Promise<AiImageProviderDescription> => {
    const settings = options.getSettings()
    const model =
      input.model ||
      (input.providerId
        ? settings.providers.find(
            (provider) =>
              String(provider.id) === input.providerId
          )?.defaultModel
        : undefined) ||
      settings.defaultModel ||
      settings.models?.[0]?.id ||
      'image-model'
    const execution = await resolveExecution(
      {
        operation: 'generate',
        model,
        prompt: 'capability-description'
      },
      undefined,
      input.providerId
    )
    return describeResolvedExecution(execution, input.model)
  }

  const validate = async (
    request: AiImageRequest
  ): Promise<AiImageValidationResult> => {
    try {
      const execution = await resolveExecution(request)
      const result = validateImageRequest(
        request,
        execution.profile.capabilities
      )
      return {
        ...result,
        warnings: [
          ...result.warnings,
          ...execution.profile.warnings.map((message) => ({
            code: 'unsupported_parameter' as const,
            message
          }))
        ],
        provider: describeResolvedExecution(
          execution,
          request.model
        )
      }
    } catch (error) {
      return publicProviderError(error)
    }
  }

  const start = async (): Promise<void> => {
    await options.catalogService?.load()
    await worker.start()
  }
  const installSignedCatalogUpdate =
    options.catalogService?.installSignedUpdate
      ? async (
          update: SignedImageProfileCatalogUpdate
        ): Promise<ImageProfileCatalog> =>
          await options.catalogService?.installSignedUpdate?.(
            update
          ) as ImageProfileCatalog
      : undefined

  return {
    store,
    tasks,
    systemTasks,
    worker,
    listProfileIds: listAvailableImageProfileIds,
    start,
    installSignedCatalogUpdate,
    describe,
    validate
  }
}
