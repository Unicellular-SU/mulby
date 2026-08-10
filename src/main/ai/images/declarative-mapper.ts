import type {
  AdapterRecoveryContext,
  AdapterRecoveryPlan,
  AdapterSubmitContext,
  AdapterSubmitPlan,
  PreparedImageInput
} from './adapter'
import type {
  AiImageFieldMapping,
  AiImageMappingSource,
  AiImageProviderProfile,
  AiImageRequestMappingV2,
  AiImageUploadMapping
} from './provider-profile'

export interface DeclarativeSubmitInput {
  taskId: string
  endpoint: string
  context: AdapterSubmitContext
  mapping: AiImageRequestMappingV2
}

export interface DeclarativeUploadInput {
  endpoint: string
  prepared: PreparedImageInput
  mapping: AiImageUploadMapping
}

function requiredLookupSafety(
  profile: AiImageProviderProfile
): Extract<AiImageProviderProfile['submissionSafety'], { mode: 'lookup' }> {
  const safety = profile.submissionSafety
  if (!safety || safety.mode !== 'lookup') {
    throw new Error(
      `Image profile has no lookup recovery contract: ${profile.id}`
    )
  }
  return safety
}

// Declarative builders only produce HTTP plans; the narrowed variant keeps
// body/headers accessible while remaining assignable to AdapterSubmitPlan.
export type DeclarativeSubmitPlan = Extract<AdapterSubmitPlan, { kind: 'http' }>

type AiImageMappingTransform = NonNullable<AiImageFieldMapping['transform']>

const BLOCKED_PATH_SEGMENTS = new Set([
  '__proto__',
  'prototype',
  'constructor'
])

const PATH_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]*$/

// Mirrors the catalog validator whitelist; re-checked at runtime so a profile
// can never turn an auth or hop-by-hop header into an idempotency carrier.
const IDEMPOTENCY_HEADER_TARGETS = new Set([
  'idempotency-key',
  'x-idempotency-key',
  'x-request-id',
  'x-correlation-id'
])

export function parseSafeImagePathSegments(path: string): string[] {
  const segments = path.split('.')
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        !PATH_SEGMENT.test(segment) || BLOCKED_PATH_SEGMENTS.has(segment)
    )
  ) {
    throw new Error(`Invalid declarative image target path: ${path}`)
  }
  return segments
}

function setJsonPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown
): void {
  const segments = path.split('.')
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        !/^[A-Za-z][A-Za-z0-9_-]*$/.test(segment) ||
        BLOCKED_PATH_SEGMENTS.has(segment)
    )
  ) {
    throw new Error(`Invalid declarative image target path: ${path}`)
  }
  let cursor = target
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment]
    if (next !== undefined && (!next || typeof next !== 'object' || Array.isArray(next))) {
      throw new Error(`Image target path collides with a scalar: ${path}`)
    }
    cursor[segment] = (next as Record<string, unknown> | undefined) || {}
    cursor = cursor[segment] as Record<string, unknown>
  }
  cursor[segments[segments.length - 1]] = value
}

function resolveEndpoint(baseURL: string | undefined, endpoint: string): string {
  if (!endpoint) {
    throw new Error('Declarative image endpoint is required')
  }
  if (/^https?:\/\//i.test(endpoint)) return endpoint
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(endpoint)) {
    throw new Error(`Unsupported declarative image endpoint: ${endpoint}`)
  }
  if (!baseURL) {
    throw new Error(
      'Image provider baseURL is required for a relative endpoint'
    )
  }
  return `${baseURL.replace(/\/+$/, '')}/${endpoint.replace(/^\/+/, '')}`
}

export function buildDeclarativeRecover(
  context: AdapterRecoveryContext
): AdapterRecoveryPlan {
  const safety = requiredLookupSafety(context.profile)
  const recoveryId =
    safety.recoverIdSource === 'task.id'
      ? context.correlationId
      : context.clientTag
  if (!recoveryId) {
    throw new Error(
      `Declarative recovery requires ${safety.recoverIdSource}`
    )
  }
  const endpoint = safety.recoverEndpoint.replaceAll(
    '{recoveryId}',
    encodeURIComponent(recoveryId)
  )
  if (endpoint === safety.recoverEndpoint || /[{}]/.test(endpoint)) {
    throw new Error(
      'Declarative recovery endpoint must contain only {recoveryId}'
    )
  }
  return {
    kind: 'http',
    url: resolveEndpoint(context.provider.baseURL, endpoint),
    method: 'GET',
    headers: {},
    responseMode: 'json'
  }
}

function preparedInputUrls(inputs: PreparedImageInput[]): string[] {
  return inputs
    .filter((input) => input.role !== 'mask')
    .map((input) => {
      if (typeof input.providerUrl !== 'string' || !input.providerUrl) {
        throw new Error(
          `Declarative image mapping requires a prepared provider URL: ${input.attachmentId}`
        )
      }
      return input.providerUrl
    })
}

function sourceValue(
  source: AiImageMappingSource,
  input: DeclarativeSubmitInput
): unknown {
  const { request } = input.context
  const output = request.output
  switch (source) {
    case 'model':
      return request.model
    case 'prompt':
      return request.prompt
    case 'output.count':
      return output?.count
    case 'output.exactSize':
      return output?.exactSize
    case 'output.aspectRatio':
      return output?.aspectRatio
    case 'output.resolution':
      return output?.resolution
    case 'output.format':
      return output?.format
    case 'output.quality':
      return output?.quality
    case 'output.background':
      return output?.background
    case 'preparedInputs.urls':
      return preparedInputUrls(input.context.inputs)
    case 'task.id':
      return input.taskId
    case 'request.clientTag':
      return request.clientTag
    default: {
      const exhaustive: never = source
      throw new Error(
        `Unsupported declarative image mapping source: ${String(exhaustive)}`
      )
    }
  }
}

function transformValue(
  transform: AiImageMappingTransform,
  value: unknown
): unknown {
  if (value === undefined || value === null) return value
  switch (transform) {
    case 'identity':
      return value
    case 'string':
      if (['string', 'number', 'boolean'].includes(typeof value)) {
        return String(value)
      }
      break
    case 'number':
      if (typeof value === 'number') return value
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        if (!Number.isNaN(parsed)) return parsed
      }
      break
    case 'boolean':
      if (typeof value === 'boolean') return value
      break
    case 'array':
      if (Array.isArray(value)) return [...value]
      break
    case 'size-wxh': {
      const size = value as { width?: unknown; height?: unknown }
      if (typeof size.width === 'number' && typeof size.height === 'number') {
        return `${size.width}x${size.height}`
      }
      break
    }
    case 'aspect-ratio':
      if (typeof value === 'string' && /^\d+:\d+$/.test(value)) return value
      break
    default: {
      const exhaustive: never = transform
      throw new Error(
        `Unsupported declarative image transform: ${String(exhaustive)}`
      )
    }
  }
  throw new Error(
    `Declarative image transform ${transform} cannot handle the source value`
  )
}

// Omits only undefined/null/empty string/empty array; false and 0 are kept.
function isOmittable(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === '' ||
    (Array.isArray(value) && value.length === 0)
  )
}

function appendFormScalar(
  form: FormData,
  target: string,
  value: unknown
): void {
  if (typeof value === 'string') {
    form.append(target, value)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    form.append(target, String(value))
    return
  }
  throw new Error(
    `Declarative multipart field cannot hold a non-scalar value: ${target}`
  )
}

function appendFormValue(
  form: FormData,
  target: string,
  value: unknown
): void {
  parseSafeImagePathSegments(target)
  if (Array.isArray(value)) {
    for (const item of value) appendFormScalar(form, target, item)
    return
  }
  appendFormScalar(form, target, value)
}

function appendPreparedFile(
  form: FormData,
  target: string,
  prepared: PreparedImageInput
): void {
  if (prepared.role === 'mask') {
    throw new Error(
      `Declarative image mapping cannot route mask inputs: ${prepared.attachmentId}`
    )
  }
  if (!prepared.data) {
    throw new Error(
      `Prepared image input has no bytes: ${prepared.attachmentId}`
    )
  }
  form.append(
    target,
    new Blob([prepared.data], {
      type: prepared.mimeType || 'application/octet-stream'
    }),
    prepared.filename || `${prepared.attachmentId}.bin`
  )
}

function applySubmissionSafety(
  input: DeclarativeSubmitInput,
  headers: Record<string, string>,
  json: Record<string, unknown> | undefined,
  form: FormData | undefined
): void {
  const safety = input.context.profile.submissionSafety
  if (!safety || safety.mode === 'none') return
  if (safety.mode === 'idempotency') {
    if (safety.location === 'header') {
      if (!IDEMPOTENCY_HEADER_TARGETS.has(safety.target.toLowerCase())) {
        throw new Error(
          `Declarative idempotency header is not whitelisted: ${safety.target}`
        )
      }
      headers[safety.target] = input.taskId
      return
    }
    if (!json) {
      throw new Error(
        'Declarative idempotency json target requires json encoding'
      )
    }
    setJsonPath(json, safety.target, input.taskId)
    return
  }
  const value =
    safety.recoverIdSource === 'task.id'
      ? input.taskId
      : input.context.request.clientTag
  if (typeof value !== 'string' || !value) {
    throw new Error(
      `Declarative lookup submission safety requires ${safety.recoverIdSource}`
    )
  }
  if (json) {
    setJsonPath(json, safety.requestTarget, value)
    return
  }
  if (form) {
    parseSafeImagePathSegments(safety.requestTarget)
    form.set(safety.requestTarget, value)
  }
}

export function buildDeclarativeSubmit(
  input: DeclarativeSubmitInput
): DeclarativeSubmitPlan {
  const { mapping } = input
  if (mapping.encoding !== 'json' && mapping.encoding !== 'multipart') {
    throw new Error(
      `Unsupported declarative image encoding: ${String(mapping.encoding)}`
    )
  }
  const url = resolveEndpoint(input.context.provider.baseURL, input.endpoint)
  const headers: Record<string, string> = {}
  const json: Record<string, unknown> | undefined =
    mapping.encoding === 'json' ? {} : undefined
  const form: FormData | undefined =
    mapping.encoding === 'multipart' ? new FormData() : undefined
  if (json) headers['Content-Type'] = 'application/json'

  const writeField = (
    target: string,
    value: unknown,
    transport: 'json' | 'multipart'
  ): void => {
    if (transport === 'json') {
      if (!json) {
        throw new Error(
          `Declarative json field requires json encoding: ${target}`
        )
      }
      setJsonPath(json, target, value)
      return
    }
    if (!form) {
      throw new Error(
        `Declarative multipart field requires multipart encoding: ${target}`
      )
    }
    appendFormValue(form, target, value)
  }

  for (const field of mapping.fieldMappings) {
    if ((field.source === undefined) === (field.constant === undefined)) {
      throw new Error(
        'Declarative field mapping requires exactly one of source or constant'
      )
    }
    const raw =
      field.constant !== undefined
        ? field.constant
        : sourceValue(field.source as AiImageMappingSource, input)
    const value = transformValue(field.transform || 'identity', raw)
    if (field.omitIfEmpty && isOmittable(value)) continue
    writeField(field.target, value, field.transport)
  }

  if (mapping.referenceImages) {
    const reference = mapping.referenceImages
    if (reference.mode === 'uploaded-urls') {
      const urls = preparedInputUrls(input.context.inputs)
      if (reference.maxCount !== undefined && urls.length > reference.maxCount) {
        throw new Error(
          `Declarative reference images exceed maxCount: ${reference.maxCount}`
        )
      }
      if (urls.length > 0) {
        if (json) {
          setJsonPath(json, reference.target, urls)
        } else if (form) {
          parseSafeImagePathSegments(reference.target)
          for (const referenceUrl of urls) {
            form.append(reference.target, referenceUrl)
          }
        }
      }
    } else if (reference.mode === 'inline-multipart') {
      if (!form) {
        throw new Error(
          'Declarative inline-multipart reference images require multipart encoding'
        )
      }
      if (
        reference.maxCount !== undefined &&
        input.context.inputs.length > reference.maxCount
      ) {
        throw new Error(
          `Declarative reference images exceed maxCount: ${reference.maxCount}`
        )
      }
      parseSafeImagePathSegments(reference.target)
      for (const prepared of input.context.inputs) {
        appendPreparedFile(form, reference.target, prepared)
      }
    } else {
      const exhaustive: never = reference.mode
      throw new Error(
        `Unsupported declarative reference image mode: ${String(exhaustive)}`
      )
    }
  }

  applySubmissionSafety(input, headers, json, form)

  return {
    kind: 'http',
    url,
    method: 'POST',
    headers,
    body: json ? JSON.stringify(json) : (form as FormData),
    responseMode: mapping.responseMode
  }
}

export function buildDeclarativeUpload(
  input: DeclarativeUploadInput
): DeclarativeSubmitPlan {
  if (!/^https?:\/\//i.test(input.endpoint)) {
    throw new Error(
      'Declarative image upload endpoint must be an absolute http(s) URL'
    )
  }
  if (input.mapping.encoding !== 'multipart') {
    throw new Error('Declarative image upload encoding must be multipart')
  }
  if (!input.prepared.data) {
    throw new Error(
      `Prepared image input has no bytes: ${input.prepared.attachmentId}`
    )
  }
  const form = new FormData()
  for (const field of input.mapping.fieldMappings || []) {
    if (field.transport !== 'multipart') {
      throw new Error(
        `Declarative upload field requires multipart transport: ${field.target}`
      )
    }
    if (field.constant === undefined) {
      throw new Error(
        `Declarative upload field requires a constant value: ${field.target}`
      )
    }
    const value = transformValue(field.transform || 'identity', field.constant)
    if (field.omitIfEmpty && isOmittable(value)) continue
    appendFormValue(form, field.target, value)
  }
  parseSafeImagePathSegments(input.mapping.fileField)
  form.append(
    input.mapping.fileField,
    new Blob([input.prepared.data], {
      type: input.prepared.mimeType || 'application/octet-stream'
    }),
    input.prepared.filename || `${input.prepared.attachmentId}.bin`
  )
  return {
    kind: 'http',
    url: input.endpoint,
    method: 'POST',
    headers: {},
    body: form,
    responseMode: 'json'
  }
}
