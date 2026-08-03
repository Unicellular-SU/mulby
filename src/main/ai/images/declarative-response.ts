import type {
  AdapterImageOutput,
  AdapterPollResult,
  AdapterRecoveryContext,
  AdapterRecoveryResult,
  AdapterSubmitResult,
  ProviderTaskHandle
} from './adapter'
import { parseSafeImagePathSegments } from './declarative-mapper'
import {
  classifyImageError,
  protocolResponseMismatch
} from './errors'
import type {
  AiImageProviderProfile,
  AiImageUploadMapping
} from './provider-profile'

export interface DeclarativeSubmitExtractInput {
  status: number
  body: unknown
  profile: AiImageProviderProfile
  providerBaseURL?: string
  bindingId?: string
}

export interface DeclarativePollExtractInput {
  status: number
  body: unknown
  profile: AiImageProviderProfile
  handle: ProviderTaskHandle
  bindingId?: string
}

export interface DeclarativeUploadExtractInput {
  status: number
  body: unknown
  mapping: AiImageUploadMapping['response']
  now: number
  profileId?: string
  bindingId?: string
}

export interface DeclarativeRecoverExtractInput {
  status: number
  body: unknown
  profile: AiImageProviderProfile
  elapsedMs: number
  context: AdapterRecoveryContext
  bindingId?: string
}

export interface DeclarativeUploadResult {
  fileId: string
  uri: string
  expiresAt: number
}

// Platform-fixed cache window for upload URLs whose response declares no
// expiry; mirrors the legacy upload fallback in bootstrap.ts.
const UPLOAD_URL_TTL_MS = 60 * 60 * 1000

// Output extraction never walks a body without a declared path; inside a
// candidate it recurses exactly one level into these keys and stops at the
// node budget so hostile payloads cannot cause unbounded traversal.
const NESTED_OUTPUT_KEYS = ['data', 'output', 'result', 'images']
const DEFAULT_OUTPUTS_PATHS = ['data', 'output', 'result', 'images']
const MAX_OUTPUT_CANDIDATE_NODES = 64

function readPath(body: unknown, path: string | undefined): unknown {
  if (!path) return undefined
  let current: unknown = body
  for (const segment of parseSafeImagePathSegments(path)) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function declaredText(
  body: unknown,
  path: string | undefined,
  maximumLength: number
): string | undefined {
  const value = readPath(body, path)
  return typeof value === 'string'
    ? value.trim().slice(0, maximumLength)
    : undefined
}

function ensureSuccessStatus(status: number, label: string): void {
  if (status < 200 || status >= 300) {
    throw Object.assign(new Error(`${label} returned HTTP ${status}`), {
      status
    })
  }
}

function mismatch(
  input: {
    status: number
    body: unknown
    profile: AiImageProviderProfile
    bindingId?: string
  },
  expectedPaths: string[]
): Error {
  return protocolResponseMismatch({
    httpStatus: input.status,
    lifecycle: input.profile.response.lifecycle,
    expectedPaths,
    body: input.body,
    profileId: input.profile.id,
    bindingId: input.bindingId
  })
}

function dataImageOutput(value: string): AdapterImageOutput | undefined {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(value)
  return match ? { mimeType: match[1], base64: match[2] } : undefined
}

function urlOutput(value: string): AdapterImageOutput | undefined {
  if (/^https?:\/\//i.test(value)) return { url: value }
  if (/^data:image\//i.test(value)) return dataImageOutput(value)
  return undefined
}

// Only the declared shapes are accepted: http(s) URLs, data image URLs,
// {url}/{image_url} objects, {b64_json}/{base64} objects and arrays of those.
function normalizeImageOutput(value: unknown): AdapterImageOutput | undefined {
  if (typeof value === 'string') return urlOutput(value)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const item = value as Record<string, unknown>
  const url =
    typeof item.url === 'string'
      ? item.url
      : typeof item.image_url === 'string'
        ? item.image_url
        : undefined
  if (url) {
    const output = urlOutput(url)
    if (output) return output
  }
  const base64 =
    typeof item.b64_json === 'string'
      ? item.b64_json
      : typeof item.base64 === 'string'
        ? item.base64
        : undefined
  return base64 ? { base64 } : undefined
}

function outputsFromCandidate(
  candidate: unknown,
  budget: { remaining: number }
): AdapterImageOutput[] {
  const values = Array.isArray(candidate) ? candidate : [candidate]
  const outputs: AdapterImageOutput[] = []
  for (const value of values) {
    if (budget.remaining <= 0) return outputs
    budget.remaining -= 1
    const output = normalizeImageOutput(value)
    if (output) outputs.push(output)
  }
  if (outputs.length > 0) return outputs
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return []
  }
  const nested = candidate as Record<string, unknown>
  for (const key of NESTED_OUTPUT_KEYS) {
    const child = nested[key]
    const childValues = Array.isArray(child) ? child : [child]
    for (const value of childValues) {
      if (budget.remaining <= 0) return outputs
      budget.remaining -= 1
      const output = normalizeImageOutput(value)
      if (output) outputs.push(output)
    }
    if (outputs.length > 0) return outputs
  }
  return []
}

function extractOutputs(
  body: unknown,
  profile: AiImageProviderProfile
): AdapterImageOutput[] {
  const paths = profile.response.outputsPaths?.length
    ? profile.response.outputsPaths
    : DEFAULT_OUTPUTS_PATHS
  const budget = { remaining: MAX_OUTPUT_CANDIDATE_NODES }
  for (const path of paths) {
    const outputs = outputsFromCandidate(readPath(body, path), budget)
    if (outputs.length > 0) return outputs
  }
  return []
}

function expectedOutputsPaths(profile: AiImageProviderProfile): string[] {
  return profile.response.outputsPaths?.length
    ? profile.response.outputsPaths
    : DEFAULT_OUTPUTS_PATHS
}

function templateHandleUrl(template: string, providerTaskId: string): string {
  const encoded = encodeURIComponent(providerTaskId)
  if (template.includes('{providerTaskId}')) {
    return template.replaceAll('{providerTaskId}', encoded)
  }
  if (template.includes('{taskId}')) {
    return template.replaceAll('{taskId}', encoded)
  }
  throw new Error(
    'Image task endpoint template must include {providerTaskId}'
  )
}

function resolveHandleUrl(
  baseURL: string | undefined,
  endpoint: string
): string {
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

function buildAsyncHandle(
  input: DeclarativeSubmitExtractInput
): ProviderTaskHandle {
  const { profile, body } = input
  const taskIdPath = profile.response.taskIdPath
  const providerTaskId = readPath(body, taskIdPath)
  if (typeof providerTaskId !== 'string' || !providerTaskId) {
    throw mismatch(input, [taskIdPath || 'taskIdPath'])
  }
  const returnedStatusUrl = readPath(body, profile.response.statusUrlPath)
  let statusUrl: string | undefined =
    typeof returnedStatusUrl === 'string' && returnedStatusUrl
      ? returnedStatusUrl
      : undefined
  if (!statusUrl && profile.endpoints.poll) {
    statusUrl = resolveHandleUrl(
      input.providerBaseURL,
      templateHandleUrl(profile.endpoints.poll, providerTaskId)
    )
  }
  if (!statusUrl) {
    throw mismatch(
      input,
      [profile.response.statusUrlPath, profile.endpoints.poll].filter(
        (path): path is string => Boolean(path)
      )
    )
  }
  const returnedResultUrl = readPath(body, profile.response.resultUrlPath)
  const returnedCancelUrl = readPath(body, profile.response.cancelUrlPath)
  const handle: ProviderTaskHandle = { providerTaskId, statusUrl }
  if (typeof returnedResultUrl === 'string' && returnedResultUrl) {
    handle.resultUrl = returnedResultUrl
  }
  if (typeof returnedCancelUrl === 'string' && returnedCancelUrl) {
    handle.cancelUrl = returnedCancelUrl
  } else if (profile.endpoints.cancel) {
    handle.cancelUrl = resolveHandleUrl(
      input.providerBaseURL,
      templateHandleUrl(profile.endpoints.cancel, providerTaskId)
    )
  }
  return handle
}

export function extractDeclarativeSubmit(
  input: DeclarativeSubmitExtractInput
): AdapterSubmitResult {
  ensureSuccessStatus(input.status, 'Image provider submit')
  if (input.profile.response.lifecycle === 'async') {
    return { kind: 'async', handle: buildAsyncHandle(input) }
  }
  const outputs = extractOutputs(input.body, input.profile)
  if (outputs.length === 0) {
    throw mismatch(input, expectedOutputsPaths(input.profile))
  }
  return { kind: 'completed', outputs }
}

export function extractDeclarativePoll(
  input: DeclarativePollExtractInput
): AdapterPollResult {
  ensureSuccessStatus(input.status, 'Image provider poll')
  const { profile, body, handle } = input
  const statusPath = profile.response.statusPath
  const statusValue = readPath(body, statusPath)
  const state =
    typeof statusValue === 'string'
      ? profile.statusMapping?.[statusValue.toLowerCase()]
      : undefined
  if (state === 'failed') {
    const providerMessage = declaredText(
      body,
      profile.response.errorMessagePath,
      2_048
    )
    const providerCode = declaredText(
      body,
      profile.response.errorCodePath,
      256
    )
    return {
      kind: 'failed',
      error: {
        code: 'provider_rejected',
        phase: 'poll',
        message: providerMessage || 'Image provider task failed',
        retryable: false,
        billed: 'unknown',
        ...(providerCode ? { providerCode } : {})
      }
    }
  }
  if (state === 'cancelled') return { kind: 'cancelled' }

  const outputs = extractOutputs(body, profile)
  if (outputs.length > 0) return { kind: 'completed', outputs }
  if (state === 'downloading' || state === 'completed') {
    if (handle.resultUrl) {
      return { kind: 'completed', outputs: [{ url: handle.resultUrl }] }
    }
    throw mismatch(input, expectedOutputsPaths(profile))
  }
  // A 2xx poll body that carries neither the declared status nor any output
  // cannot be told apart from a shape change: fail closed, never pending.
  if (statusPath && (typeof statusValue !== 'string' || !statusValue)) {
    throw mismatch(input, [statusPath])
  }
  const progressValue = readPath(body, profile.response.progressPath)
  return {
    kind: 'pending',
    state: state === 'cancelling' || state === 'running' ? state : 'submitted',
    ...(typeof progressValue === 'number' ? { progress: progressValue } : {})
  }
}

function recoveryFailure(
  status: number,
  retryable: boolean
): AdapterRecoveryResult {
  return {
    kind: 'failed',
    error: {
      code: 'reconcile_failed',
      phase: 'poll',
      message: 'Image task reconciliation failed',
      retryable,
      billed: 'unknown',
      httpStatus: status
    }
  }
}

export function extractDeclarativeRecover(
  input: DeclarativeRecoverExtractInput
): AdapterRecoveryResult {
  const safety = input.profile.submissionSafety
  if (!safety || safety.mode !== 'lookup') {
    return recoveryFailure(input.status, false)
  }
  if (input.status === 404) {
    if (input.elapsedMs < safety.consistencyWindowMs) {
      return { kind: 'pending', retryAfterMs: 1_000 }
    }
    return safety.authoritativeNotFound
      ? { kind: 'not_found_authoritative' }
      : recoveryFailure(input.status, false)
  }
  if (input.status < 200 || input.status >= 300) {
    return recoveryFailure(
      input.status,
      input.status === 429 || input.status >= 500
    )
  }
  try {
    return {
      kind: 'found',
      result: extractDeclarativeSubmit({
        status: input.status,
        body: input.body,
        profile: input.profile,
        providerBaseURL: input.context.provider.baseURL,
        bindingId: input.bindingId
      })
    }
  } catch (error) {
    return {
      kind: 'failed',
      error: classifyImageError(error, { phase: 'poll' })
    }
  }
}

function uploadExpiresAt(value: unknown, now: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  if (typeof value === 'string' && value) {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) return numeric
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return now + UPLOAD_URL_TTL_MS
}

export function extractDeclarativeUpload(
  input: DeclarativeUploadExtractInput
): DeclarativeUploadResult {
  ensureSuccessStatus(input.status, 'Image input upload')
  const { mapping, body } = input
  const fileId = readPath(body, mapping.fileIdPath)
  const uri = readPath(body, mapping.urlPath)
  const expectedPaths: string[] = []
  if (typeof fileId !== 'string' || !fileId) {
    expectedPaths.push(mapping.fileIdPath)
  }
  if (typeof uri !== 'string' || !uri) {
    expectedPaths.push(mapping.urlPath)
  }
  if (expectedPaths.length > 0) {
    throw protocolResponseMismatch({
      httpStatus: input.status,
      lifecycle: 'sync',
      expectedPaths,
      body,
      profileId: input.profileId || 'unknown',
      bindingId: input.bindingId
    })
  }
  return {
    fileId: fileId as string,
    uri: uri as string,
    expiresAt: uploadExpiresAt(readPath(body, mapping.expiresAtPath), input.now)
  }
}
