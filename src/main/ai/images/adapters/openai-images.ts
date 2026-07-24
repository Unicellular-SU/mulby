import type {
  AdapterHttpResponse,
  AdapterHttpPlan,
  AdapterImageOutput,
  AdapterPollResult,
  AdapterStreamEvent,
  AdapterSubmitContext,
  AdapterSubmitPlan,
  AdapterSubmitResult,
  AiImageAdapter,
  PreparedImageInput,
  ProviderTaskHandle
} from '../adapter'
import type { AiImageProviderProfile } from '../provider-profile'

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

function imageSize(context: AdapterSubmitContext): string | undefined {
  const output = context.request.output
  if (context.profile.request.sizeMode === 'exact' && output?.exactSize) {
    return `${output.exactSize.width}x${output.exactSize.height}`
  }
  if (context.profile.request.sizeMode === 'ratio') {
    return output?.aspectRatio
  }
  if (context.profile.request.sizeMode === 'resolution') {
    return output?.resolution
  }
  return undefined
}

function assignOutputOptions(
  target: Record<string, unknown>,
  context: AdapterSubmitContext
): void {
  const output = context.request.output
  const size = imageSize(context)
  if (size) target.size = size
  if (output?.quality) target.quality = output.quality
  if (output?.format) target.output_format = output.format
  if (output?.background) target.background = output.background

  for (const name of Object.keys(context.profile.capabilities.providerOptions || {})) {
    if (context.request.providerOptions?.[name] !== undefined) {
      target[name] = context.request.providerOptions[name]
    }
  }
}

function appendInput(form: FormData, input: PreparedImageInput): void {
  if (!input.data) {
    throw new Error(`Prepared image input has no bytes: ${input.attachmentId}`)
  }
  const name = input.role === 'mask' ? 'mask' : 'image'
  const blob = new Blob([input.data], {
    type: input.mimeType || 'application/octet-stream'
  })
  form.append(name, blob, input.filename || `${input.attachmentId}.bin`)
}

function buildJsonSubmit(context: AdapterSubmitContext): AdapterSubmitPlan {
  const body: Record<string, unknown> = {
    model: context.request.model,
    prompt: context.request.prompt,
    n: context.request.output?.count || 1
  }
  if (context.profile.request.editTransport === 'uploads') {
    const imageUrls = context.inputs
      .filter((input) => input.role !== 'mask')
      .map((input) => input.providerUrl)
    if (
      imageUrls.length !== context.inputs.filter((input) => input.role !== 'mask').length
    ) {
      throw new Error('Upload-reference image edit requires prepared provider URLs')
    }
    body.image_urls = imageUrls
  }
  assignOutputOptions(body, context)
  return {
    kind: 'http',
    url: endpointFor(context, context.request.operation),
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    responseMode: context.profile.request.responseMode || 'json'
  }
}

function buildMultipartSubmit(context: AdapterSubmitContext): AdapterSubmitPlan {
  const form = new FormData()
  form.set('model', context.request.model)
  form.set('prompt', context.request.prompt)
  form.set('n', String(context.request.output?.count || 1))
  for (const input of context.inputs) appendInput(form, input)
  const extra: Record<string, unknown> = {}
  assignOutputOptions(extra, context)
  for (const [name, value] of Object.entries(extra)) {
    form.set(name, String(value))
  }
  return {
    kind: 'http',
    url: endpointFor(context, context.request.operation),
    method: 'POST',
    headers: {},
    body: form,
    responseMode: context.profile.request.responseMode || 'json'
  }
}

function templateUrl(template: string, taskId: string): string {
  if (!template.includes('{taskId}')) {
    throw new Error('Image task endpoint template must include {taskId}')
  }
  return template.replaceAll('{taskId}', encodeURIComponent(taskId))
}

function asyncHandle(
  body: unknown,
  profile: AiImageProviderProfile
): ProviderTaskHandle {
  const providerTaskId = getPath(body, profile.response.taskIdPath)
  if (typeof providerTaskId !== 'string' || !providerTaskId) {
    throw new Error('Async image response did not include a provider task ID')
  }
  const returnedStatusUrl = getPath(body, profile.response.statusUrlPath)
  const statusUrl =
    typeof returnedStatusUrl === 'string' && returnedStatusUrl
      ? returnedStatusUrl
      : profile.endpoints.poll
        ? templateUrl(profile.endpoints.poll, providerTaskId)
        : undefined
  if (!statusUrl) {
    throw new Error(
      'Async image response requires a status URL or poll endpoint template'
    )
  }
  const returnedResultUrl = getPath(body, profile.response.resultUrlPath)
  const returnedCancelUrl = getPath(body, profile.response.cancelUrlPath)
  return {
    providerTaskId,
    statusUrl,
    ...(typeof returnedResultUrl === 'string' && returnedResultUrl
      ? { resultUrl: returnedResultUrl }
      : {}),
    ...(typeof returnedCancelUrl === 'string' && returnedCancelUrl
      ? { cancelUrl: returnedCancelUrl }
      : profile.endpoints.cancel
        ? { cancelUrl: templateUrl(profile.endpoints.cancel, providerTaskId) }
        : {})
  }
}

function parseSubmit(
  response: AdapterHttpResponse,
  profile: AiImageProviderProfile
): AdapterSubmitResult {
  if (response.status < 200 || response.status >= 300) {
    throw providerHttpError(response, profile, 'Image provider')
  }
  if (profile.response.lifecycle === 'async') {
    return { kind: 'async', handle: asyncHandle(response.body, profile) }
  }
  const outputs = extractOutputs(response.body, profile)
  if (outputs.length === 0) {
    throw new Error('Image provider response did not contain any outputs')
  }
  return { kind: 'completed', outputs }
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
  const statusValue = getPath(response.body, profile.response.statusPath)
  const state =
    typeof statusValue === 'string'
      ? profile.statusMapping?.[statusValue.toLowerCase()]
      : undefined
  if (state === 'failed') {
    return {
      kind: 'failed',
      error: {
        code: 'provider_rejected',
        phase: 'poll',
        message: 'Image provider task failed',
        retryable: false,
        billed: 'unknown'
      }
    }
  }
  if (state === 'cancelled') return { kind: 'cancelled' }

  const outputs = extractOutputs(response.body, profile)
  if (state === 'downloading' || outputs.length > 0) {
    if (outputs.length === 0 && handle.resultUrl) {
      return {
        kind: 'completed',
        outputs: [{ url: handle.resultUrl }]
      }
    }
    if (outputs.length > 0) return { kind: 'completed', outputs }
  }

  const progressValue = getPath(response.body, 'progress')
  return {
    kind: 'pending',
    state:
      state === 'cancelling' || state === 'running' ? state : 'submitted',
    ...(typeof progressValue === 'number' ? { progress: progressValue } : {})
  }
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
    buildSubmit(context) {
      if (
        context.request.operation === 'generate' ||
        context.profile.request.editTransport === 'uploads'
      ) {
        return buildJsonSubmit(context)
      }
      return buildMultipartSubmit(context)
    },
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
