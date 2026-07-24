import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { generateImage } from 'ai'
import type {
  AiImageProviderDescription,
  AiImageRequest,
  AiImageValidationResult,
  AiProviderConfig,
  AiSettings
} from '../../../shared/types/ai'
import { getRotatedApiKey } from '../../../shared/ai/apiKeyPool'
import { resolveProviderBaseURL } from '../../../shared/ai/providerDefaults'
import type { AttachmentStoreLike } from '../attachments'
import { createProviderRuntime, resolveImageModelKey } from '../providerRuntime'
import { buildApiKeyScope } from '../service/utils'
import type {
  AdapterHttpPlan,
  AdapterHttpResponse,
  AdapterStreamEvent,
  AdapterSubmitPlan,
  AdapterSubmitResult,
  AiImageAdapter
} from './adapter'
import { ImageAdapterRegistry } from './adapter'
import { createGeminiImagesAdapter } from './adapters/gemini-images'
import { createOpenAiImagesAdapter } from './adapters/openai-images'
import { validateImageRequest } from './capability-validator'
import { ImageEventHub } from './event-hub'
import {
  resolveImageProfile
} from './profile-registry'
import type { AiImageProviderProfile } from './provider-profile'
import type { ImageSecretCodec } from './secret-codec'
import {
  ImageTaskService,
  type ResolvedImageExecution
} from './task-service'
import {
  ImageTaskStore,
  type ImageSqliteLike
} from './task-store'
import { ImageTaskWorker } from './task-worker'
import { assertImageUrlAllowed } from './url-guard'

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

export interface CreateImagePlatformOptions {
  db: ImageSqliteLike
  attachmentStore: AttachmentStoreLike
  getSettings: () => AiSettings
  resolveProviderRuntime: ProviderRuntimeResolver
  secretCodec: ImageSecretCodec
  artifactRoot: () => string
  fetchImpl?: FetchLike
  generateImageImpl?: (input: {
    model: unknown
    prompt: unknown
    size?: string
    aspectRatio?: string
    n?: number
  }) => Promise<unknown>
}

export interface ImagePlatform {
  store: ImageTaskStore
  tasks: ImageTaskService
  worker: ImageTaskWorker
  describe(input: {
    providerId?: string
    model?: string
  }): Promise<AiImageProviderDescription>
  validate(
    request: AiImageRequest
  ): Promise<AiImageValidationResult>
}

function modelToken(model: string): string {
  const separator = model.includes(':')
    ? ':'
    : model.includes('/')
      ? '/'
      : undefined
  return separator ? model.split(separator, 2)[1] || model : model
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

async function parseResponseBody(
  response: Response,
  responseMode: 'json' | 'sse'
): Promise<unknown> {
  const text = await response.text()
  if (!text.trim()) return {}
  if (responseMode === 'json') {
    try {
      return JSON.parse(text)
    } catch {
      throw Object.assign(
        new Error('Image provider returned invalid JSON'),
        { status: response.status }
      )
    }
  }
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== '[DONE]')
    .map((line) => {
      try {
        return JSON.parse(line) as unknown
      } catch {
        return undefined
      }
    })
    .filter((value) => value !== undefined)
}

async function executeHttpPlan(input: {
  plan: AdapterHttpPlan | Extract<AdapterSubmitPlan, { kind: 'http' }>
  execution: ResolvedImageExecution
  fetchImpl: FetchLike
}): Promise<AdapterHttpResponse> {
  const initialUrl = resolvePlanUrl(
    input.plan.url,
    input.execution.provider
  )
  const initialOrigin = new URL(initialUrl).origin
  let currentUrl = initialUrl

  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    await assertImageUrlAllowed(currentUrl, {
      allowInsecureLocalhost:
        input.execution.allowInsecureLocalhost,
      providerOrigin: input.execution.provider.baseURL
    })
    if (new URL(currentUrl).origin !== initialOrigin) {
      throw new Error(
        'Image provider redirect changed origin; credentials were not forwarded'
      )
    }

    let response: Response
    try {
      response = await input.fetchImpl(currentUrl, {
        method: input.plan.method,
        headers: requestHeaders(input.plan, input.execution),
        body:
          input.plan.method === 'GET'
            ? undefined
            : input.plan.body,
        redirect: 'manual'
      })
    } catch (error) {
      throw Object.assign(
        error instanceof Error
          ? error
          : new Error(String(error)),
        {
          dispatched: input.plan.method !== 'GET'
        }
      )
    }

    if (response.status < 300 || response.status >= 400) {
      return {
        status: response.status,
        headers: response.headers,
        body: await parseResponseBody(
          response,
          input.plan.responseMode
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
}

function parseSseSubmit(
  adapter: AiImageAdapter,
  response: AdapterHttpResponse,
  execution: ResolvedImageExecution,
  onEvent: (event: AdapterStreamEvent) => void
): AdapterSubmitResult {
  const events = Array.isArray(response.body) ? response.body : []
  let completed: AdapterSubmitResult | undefined
  for (let index = 0; index < events.length; index += 1) {
    const parsed = adapter.parseStreamEvent?.(
      events[index],
      execution.profile.profile
    )
    if (parsed) onEvent(parsed)
    if (parsed?.type === 'completed') {
      completed = { kind: 'completed', outputs: parsed.outputs }
    }
  }
  if (completed) return completed
  const last = events.at(-1)
  if (last !== undefined) {
    return adapter.parseSubmit(
      { ...response, body: last },
      execution.profile.profile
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
    createGeminiImagesAdapter()
  ])
  const fetchImpl: FetchLike =
    options.fetchImpl ||
    (async (url, init) => await fetch(url, init))

  const resolveExecution = async (
    request: AiImageRequest,
    pinned?: {
      providerId: string
      profileId: string
      profileVersion: string
      adapterId: string
      adapterVersion: string
      profileSnapshot: AiImageProviderProfile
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
    const selectedKey = getRotatedApiKey(
      configured.apiKey,
      buildApiKeyScope({
        providerId: String(configured.id),
        providerType: runtime.providerType,
        baseURL: resolvedBaseURL
      })
    )
    const provider: AiProviderConfig = {
      ...configured,
      type: configured.type || runtime.providerType,
      baseURL: resolvedBaseURL || configured.baseURL,
      apiKey: selectedKey
    }
    const model = options
      .getSettings()
      .models?.find((candidate) => candidate.id === request.model)
    const profile = pinned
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
    const adapterId = pinned?.adapterId || profile.profile.adapter
    const adapter = adapters.get(adapterId)
    if (
      pinned &&
      adapter.version !== pinned.adapterVersion
    ) {
      throw new Error('Pinned image adapter is unavailable')
    }
    return {
      provider,
      profile,
      adapter,
      credentialGeneration: selectedKey
        ? createHash('sha256').update(selectedKey).digest('hex')
        : 'no-credential',
      allowInsecureLocalhost:
        provider.images?.allowInsecureLocalhost === true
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
      const response = await executeHttpPlan({
        plan,
        execution: context.execution,
        fetchImpl
      })
      if (plan.responseMode === 'sse') {
        return parseSseSubmit(
          adapter,
          response,
          context.execution,
          (event) => {
            if (event.type === 'progress') {
              const progress =
                event.progress !== undefined &&
                event.progress > 1
                  ? event.progress / 100
                  : event.progress
              store.publishEvent(context.taskId, {
                type: 'progress',
                progress
              })
              return
            }
            if (
              event.type === 'preview' &&
              event.output.base64
            ) {
              store.publishEvent(context.taskId, {
                type: 'preview',
                preview: {
                  image: `data:${event.output.mimeType || 'image/png'};base64,${event.output.base64}`,
                  index: event.index,
                  mimeType:
                    event.output.mimeType || 'image/png'
                }
              })
            }
          }
        )
      }
      return adapter.parseSubmit(
        response,
        context.execution.profile.profile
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
      modelToken(plan.modelId)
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
      }) =>
        await (generateImage as unknown as (
          value: typeof input
        ) => Promise<unknown>)(input))
    let result: unknown
    try {
      result = await call({
        model,
        prompt: plan.prompt,
        size: plan.size,
        aspectRatio: plan.aspectRatio,
        n: plan.count
      })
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
        fetchImpl
      })
      return adapter.parsePoll(
        response,
        execution.profile.profile,
        handle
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
        fetchImpl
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
        fetchImpl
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
  const worker = new ImageTaskWorker({ store, service: tasks })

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
    return tasks.describeExecution(execution, input.model)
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
        provider: tasks.describeExecution(
          execution,
          request.model
        )
      }
    } catch (error) {
      return publicProviderError(error)
    }
  }

  return { store, tasks, worker, describe, validate }
}
