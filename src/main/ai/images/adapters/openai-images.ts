import type {
  AdapterHttpResponse,
  AdapterHttpPlan,
  AdapterImageOutput,
  AdapterStreamEvent,
  AdapterSubmitContext,
  AdapterSubmitParseContext,
  AdapterSubmitPlan,
  AdapterSubmitResult,
  AdapterPollResult,
  AiImageAdapter,
  PreparedImageInput,
  ProviderTaskHandle
} from '../adapter'
import {
  buildDeclarativeSubmit,
  type DeclarativeSubmitPlan
} from '../declarative-mapper'
import {
  extractDeclarativePoll,
  extractDeclarativeSubmit
} from '../declarative-response'
import type {
  AiImageFieldMapping,
  AiImageProviderProfile,
  AiImageRequestMappingV2
} from '../provider-profile'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function getPath(value: unknown, path?: string): unknown {
  if (!path) return undefined
  return path
    .split('.')
    .reduce<unknown>((current, key) => record(current)?.[key], value)
}

function safeProviderCode(body: unknown): string | undefined {
  const candidates = [
    getPath(body, 'error.code'),
    getPath(body, 'data.error.code'),
    getPath(body, 'code')
  ]
  const code = candidates.find((value) => typeof value === 'string')
  return typeof code === 'string' &&
    /^[A-Za-z0-9_.:-]{1,128}$/.test(code)
    ? code
    : undefined
}

// Non-2xx responses keep the v1 error-envelope handling (provider code +
// declarative errorRules); the 2xx structure is parsed by the shared
// extractor, which fails closed on any shape mismatch.
function providerHttpError(
  response: AdapterHttpResponse,
  profile: AiImageProviderProfile,
  label: string
): Error {
  const providerCode = safeProviderCode(response.body)
  const rule = profile.errorRules?.find(
    (candidate) =>
      (candidate.status === undefined ||
        candidate.status === response.status) &&
      (candidate.providerCode === undefined ||
        candidate.providerCode === providerCode)
  )
  return Object.assign(
    new Error(`${label} returned HTTP ${response.status}`),
    {
      status: response.status,
      providerCode,
      imageErrorCode: rule?.code,
      imageErrorRetryable: rule?.retryable
    }
  )
}

function outputFrom(value: unknown): AdapterImageOutput | undefined {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return { url: value }
    if (/^data:image\//i.test(value)) {
      const match = /^data:([^;,]+);base64,(.+)$/i.exec(value)
      return match
        ? { mimeType: match[1], base64: match[2] }
        : undefined
    }
    return { base64: value }
  }
  const item = record(value)
  if (!item) return undefined
  const base64 =
    typeof item.b64_json === 'string'
      ? item.b64_json
      : typeof item.base64 === 'string'
        ? item.base64
        : typeof item.data === 'string'
          ? item.data
          : undefined
  const url =
    typeof item.url === 'string'
      ? item.url
      : typeof item.image_url === 'string'
        ? item.image_url
        : undefined
  const mimeType =
    typeof item.mime_type === 'string'
      ? item.mime_type
      : typeof item.mimeType === 'string'
        ? item.mimeType
        : undefined
  return base64 || url ? { base64, url, mimeType } : undefined
}

function extractOutputs(
  body: unknown,
  profile: AiImageProviderProfile
): AdapterImageOutput[] {
  const candidates = profile.response.outputsPaths || [
    'data',
    'output',
    'result',
    'images'
  ]
  for (const path of candidates) {
    const candidate = getPath(body, path)
    const values = Array.isArray(candidate) ? candidate : [candidate]
    const outputs = values
      .map((value) => outputFrom(value))
      .filter((value): value is AdapterImageOutput => Boolean(value))
    if (outputs.length > 0) return outputs

    const nested = record(candidate)
    if (nested) {
      const nestedValues = [
        nested.data,
        nested.output,
        nested.result,
        nested.images
      ].flatMap((value) => (Array.isArray(value) ? value : [value]))
      const nestedOutputs = nestedValues
        .map((value) => outputFrom(value))
        .filter((value): value is AdapterImageOutput => Boolean(value))
      if (nestedOutputs.length > 0) return nestedOutputs
    }
  }
  const rootOutput = outputFrom(body)
  return rootOutput ? [rootOutput] : []
}

function resolveEndpoint(baseURL: string | undefined, endpoint: string): string {
  if (/^https?:\/\//i.test(endpoint)) return endpoint
  if (!baseURL) throw new Error('Image provider baseURL is required')
  return `${baseURL.replace(/\/+$/, '')}/${endpoint.replace(/^\/+/, '')}`
}

function endpointFor(
  context: AdapterSubmitContext,
  operation: AdapterSubmitContext['request']['operation']
): string {
  const endpoint =
    operation === 'generate' ||
    (operation === 'edit' &&
      context.profile.request.editTransport === 'uploads')
      ? context.profile.endpoints.generate
      : operation === 'variation'
        ? context.profile.endpoints.variation
      : context.profile.endpoints.edit
  if (!endpoint) {
    throw new Error(`Image profile has no ${operation} endpoint`)
  }
  return resolveEndpoint(context.provider.baseURL, endpoint)
}

function sizeFieldMapping(
  profile: AiImageProviderProfile,
  transport: 'json' | 'multipart'
): AiImageFieldMapping | undefined {
  switch (profile.request.sizeMode) {
    case 'exact':
      return {
        source: 'output.exactSize',
        target: 'size',
        transport,
        transform: 'size-wxh',
        omitIfEmpty: true
      }
    case 'ratio':
      return {
        source: 'output.aspectRatio',
        target: 'size',
        transport,
        transform: 'aspect-ratio',
        omitIfEmpty: true
      }
    case 'resolution':
      return {
        source: 'output.resolution',
        target: 'size',
        transport,
        transform: 'string',
        omitIfEmpty: true
      }
    default:
      return undefined
  }
}

// Deterministic local conversion of a v1 OpenAI-family profile into the
// shared declarative mapping. Pinned snapshots from before v2 mappings existed
// always resolve through this compatibility mapping; nothing is read remotely.
export function openAiV1CompatibilityMapping(
  profile: AiImageProviderProfile,
  transport: 'json' | 'multipart'
): AiImageRequestMappingV2 {
  const size = sizeFieldMapping(profile, transport)
  const fieldMappings: AiImageFieldMapping[] = [
    { source: 'model', target: 'model', transport },
    { source: 'prompt', target: 'prompt', transport },
    {
      source: 'output.count',
      target: 'n',
      transport,
      transform: 'number',
      omitIfEmpty: true
    },
    ...(size ? [size] : []),
    {
      source: 'output.quality',
      target: 'quality',
      transport,
      transform: 'string',
      omitIfEmpty: true
    },
    {
      source: 'output.format',
      target: 'output_format',
      transport,
      transform: 'string',
      omitIfEmpty: true
    },
    {
      source: 'output.background',
      target: 'background',
      transport,
      transform: 'string',
      omitIfEmpty: true
    }
  ]
  return {
    encoding: transport,
    responseMode: profile.request.responseMode || 'json',
    fieldMappings,
    ...(transport === 'json' && profile.request.editTransport === 'uploads'
      ? {
          referenceImages: {
            mode: 'uploaded-urls' as const,
            target: 'image_urls'
          }
        }
      : transport === 'multipart'
        ? {
            referenceImages: {
              mode: 'inline-multipart' as const,
              target: 'image'
            }
          }
        : {})
  }
}

// The v1 adapter always wrote `n` (defaulting to 1); the declarative mapper
// only sees declared sources, so the legacy default is applied up front.
function withLegacyCountDefault(
  context: AdapterSubmitContext
): AdapterSubmitContext {
  return {
    ...context,
    request: {
      ...context.request,
      output: {
        ...context.request.output,
        count: context.request.output?.count || 1
      }
    }
  }
}

// The declarative reference mapping has a single target and cannot route
// masks; v1 multipart submissions appended them under `mask`.
function appendMaskInputs(
  plan: DeclarativeSubmitPlan,
  masks: PreparedImageInput[]
): DeclarativeSubmitPlan {
  if (masks.length === 0) return plan
  const form = plan.body
  if (!(form instanceof FormData)) {
    throw new Error('OpenAI image mask inputs require multipart encoding')
  }
  for (const mask of masks) {
    if (!mask.data) {
      throw new Error(`Prepared image input has no bytes: ${mask.attachmentId}`)
    }
    form.append(
      'mask',
      new Blob([mask.data], {
        type: mask.mimeType || 'application/octet-stream'
      }),
      mask.filename || `${mask.attachmentId}.bin`
    )
  }
  return plan
}

// Declared providerOptions are copied verbatim (json) or stringified
// (multipart), matching the v1 adapter; the mapper has no source for them.
function applyProviderOptions(
  plan: DeclarativeSubmitPlan,
  context: AdapterSubmitContext
): DeclarativeSubmitPlan {
  const names = Object.keys(
    context.profile.capabilities.providerOptions || {}
  ).filter((name) => context.request.providerOptions?.[name] !== undefined)
  if (names.length === 0) return plan
  if (typeof plan.body === 'string') {
    const body = JSON.parse(plan.body) as Record<string, unknown>
    for (const name of names) {
      body[name] = context.request.providerOptions?.[name]
    }
    return { ...plan, body: JSON.stringify(body) }
  }
  const form = plan.body
  if (!(form instanceof FormData)) return plan
  for (const name of names) {
    form.set(name, String(context.request.providerOptions?.[name]))
  }
  return plan
}

function buildSubmit(context: AdapterSubmitContext): AdapterSubmitPlan {
  const transport =
    context.request.operation === 'generate' ||
    context.profile.request.editTransport === 'uploads'
      ? ('json' as const)
      : ('multipart' as const)
  const mapping = openAiV1CompatibilityMapping(context.profile, transport)
  const effectiveContext = withLegacyCountDefault(context)
  const masks =
    transport === 'multipart'
      ? context.inputs.filter((input) => input.role === 'mask')
      : []
  const plan = buildDeclarativeSubmit({
    taskId: context.taskId || '',
    endpoint: endpointFor(context, context.request.operation),
    context: {
      ...effectiveContext,
      // The v1 adapter never applied submissionSafety; the idempotency and
      // recovery wiring is owned by the recovery contract task.
      profile: { ...effectiveContext.profile, submissionSafety: undefined },
      inputs:
        masks.length > 0
          ? effectiveContext.inputs.filter((input) => input.role !== 'mask')
          : effectiveContext.inputs
    },
    mapping
  })
  return applyProviderOptions(appendMaskInputs(plan, masks), context)
}

function parseSubmit(
  response: AdapterHttpResponse,
  profile: AiImageProviderProfile,
  context?: AdapterSubmitParseContext
): AdapterSubmitResult {
  if (response.status < 200 || response.status >= 300) {
    throw providerHttpError(response, profile, 'Image provider')
  }
  return extractDeclarativeSubmit({
    status: response.status,
    body: response.body,
    profile,
    providerBaseURL: context?.provider.baseURL,
    bindingId: context?.bindingId
  })
}

function buildHandleRequest(
  url: string,
  method: 'POST' | 'GET'
): AdapterHttpPlan {
  return {
    kind: 'http',
    url,
    method,
    headers: {},
    responseMode: 'json'
  }
}

function parsePoll(
  response: AdapterHttpResponse,
  profile: AiImageProviderProfile,
  handle: ProviderTaskHandle
): AdapterPollResult {
  if (response.status < 200 || response.status >= 300) {
    throw providerHttpError(response, profile, 'Image task poll')
  }
  return extractDeclarativePoll({
    status: response.status,
    body: response.body,
    profile,
    handle
  })
}

function parseStreamEvent(
  event: unknown,
  profile: AiImageProviderProfile
): AdapterStreamEvent | null {
  const value = record(event)
  if (!value) return null
  const outputs = extractOutputs(value, profile)
  if (outputs.length > 0) {
    const final =
      value.type === 'completed' ||
      value.status === 'completed' ||
      value.stage === 'completed'
    return final
      ? { type: 'completed', outputs }
      : { type: 'preview', output: outputs[0] }
  }
  const progress =
    typeof value.progress === 'number' ? value.progress : undefined
  const message = typeof value.message === 'string' ? value.message : undefined
  return progress !== undefined || message
    ? { type: 'progress', progress, message }
    : null
}

export function createOpenAiImagesAdapter(): AiImageAdapter {
  return {
    id: 'openai-images',
    version: '1',
    buildSubmit,
    parseSubmit,
    buildPoll(handle) {
      return buildHandleRequest(handle.statusUrl, 'GET')
    },
    parsePoll,
    buildCancel(handle) {
      if (!handle.cancelUrl) {
        throw new Error('Image provider task has no cancel URL')
      }
      return buildHandleRequest(handle.cancelUrl, 'POST')
    },
    parseStreamEvent
  }
}
