import {
  randomUUID,
  verify,
  type KeyObject
} from 'node:crypto'
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile
} from 'node:fs/promises'
import { dirname } from 'node:path'
import type {
  AiImageCapabilities,
  AiImageTaskErrorCode,
  AiImageTaskState
} from '../../../shared/types/ai'
import type {
  AiImageProtocolBinding,
  AiImageProviderProfile,
  AiImageProviderProfileV2
} from './provider-profile'
import {
  BUILTIN_IMAGE_PROFILES,
  getBuiltinImageProfile,
  replaceImageProtocolCatalog
} from './profile-registry'

export interface SignedImageProfileCatalogUpdate {
  payload: string
  signature: string
}

export interface ImageProtocolCatalogV2 {
  version: string
  minMulbyVersion: string
  maxMulbyVersion?: string
  profiles: AiImageProviderProfileV2[]
  bindings: AiImageProtocolBinding[]
}

export interface ImageProfileCatalog {
  version: string
  minMulbyVersion: string
  maxMulbyVersion?: string
  profiles: AiImageProviderProfile[]
  protocolProfiles: AiImageProviderProfileV2[]
  bindings: AiImageProtocolBinding[]
}

interface ImageProfileCatalogServiceOptions {
  publicKey: KeyObject | string | Buffer
  appVersion: string
  cachePath?: string
  readCached?: () => Promise<
    SignedImageProfileCatalogUpdate | string | undefined
  >
  writeCached?: (
    update: SignedImageProfileCatalogUpdate
  ) => Promise<void>
  activate?: (catalog: ImageProfileCatalog) => void
}

type JsonObject = Record<string, unknown>

const PROFILE_FIELDS = new Set([
  'id',
  'version',
  'adapter',
  'capabilities',
  'endpoints',
  'request',
  'response',
  'submissionSafety',
  'statusMapping',
  'errorRules',
  'allowedControlOrigins'
])
const ENDPOINT_FIELDS = new Set([
  'generate',
  'edit',
  'variation',
  'upload',
  'poll',
  'recover',
  'cancel'
])
const REQUEST_FIELDS = new Set([
  'sizeMode',
  'editTransport',
  'responseMode'
])
const REQUEST_V2_FIELDS = new Set([
  'encoding',
  'responseMode',
  'fieldMappings',
  'referenceImages',
  'upload'
])
const FIELD_MAPPING_FIELDS = new Set([
  'source',
  'constant',
  'target',
  'transport',
  'transform',
  'omitIfEmpty'
])
const REFERENCE_IMAGE_FIELDS = new Set([
  'mode',
  'target',
  'maxCount'
])
const UPLOAD_MAPPING_FIELDS = new Set([
  'encoding',
  'fileField',
  'fieldMappings',
  'response'
])
const UPLOAD_RESPONSE_FIELDS = new Set([
  'fileIdPath',
  'urlPath',
  'expiresAtPath'
])
const RESPONSE_FIELDS = new Set([
  'lifecycle',
  'outputsPaths',
  'taskIdPath',
  'statusPath',
  'progressPath',
  'statusUrlPath',
  'resultUrlPath',
  'cancelUrlPath',
  'errorCodePath',
  'errorMessagePath'
])
const RESPONSE_PATH_FIELDS = [
  'taskIdPath',
  'statusPath',
  'progressPath',
  'statusUrlPath',
  'resultUrlPath',
  'cancelUrlPath',
  'errorCodePath',
  'errorMessagePath'
]
const BINDING_FIELDS = new Set([
  'id',
  'profileId',
  'profileVersion',
  'match',
  'canonicalModelId',
  'endpointOverrides',
  'capabilityOverrides',
  'requestOverrides',
  'responseOverrides'
])
const BINDING_RESPONSE_OVERRIDE_FIELDS = new Set([
  'errorCodePath',
  'errorMessagePath'
])
const BINDING_MATCH_FIELDS = new Set([
  'origins',
  'basePathPrefixes',
  'modelsDevProviderIds',
  'providerTypes',
  'providerModelIds',
  'exactProviderModelIds',
  'canonicalModelIds',
  'modelAliases',
  'families',
  'requiresInputModalities',
  'requiresOutputModalities'
])
const CAPABILITY_FIELDS = new Set([
  'operations',
  'input',
  'output',
  'lifecycle',
  'providerOptions'
])
const INPUT_FIELDS = new Set([
  'maxSourceImages',
  'maxReferenceImages',
  'supportsMask',
  'acceptedMimeTypes',
  'maxBytesPerImage'
])
const OUTPUT_FIELDS = new Set([
  'sizeMode',
  'exactSizes',
  'aspectRatios',
  'resolutions',
  'formats',
  'qualities',
  'backgrounds',
  'maxCount'
])
const LIFECYCLE_FIELDS = new Set([
  'mode',
  'nativePreview',
  'cancellable'
])
const PROVIDER_OPTION_FIELDS = new Set([
  'type',
  'description',
  'enum',
  'minimum',
  'maximum'
])
const ERROR_RULE_FIELDS = new Set([
  'status',
  'providerCode',
  'code',
  'retryable'
])

const ADAPTERS = new Set([
  'openai-images',
  'gemini-images',
  'declarative-http-images'
])
const MAPPING_SOURCES = new Set([
  'model',
  'prompt',
  'output.count',
  'output.exactSize',
  'output.aspectRatio',
  'output.resolution',
  'output.format',
  'output.quality',
  'output.background',
  'preparedInputs.urls',
  'task.id',
  'request.clientTag'
])
const MAPPING_TRANSFORMS = new Set([
  'identity',
  'string',
  'number',
  'boolean',
  'array',
  'size-wxh',
  'aspect-ratio'
])
const IDEMPOTENCY_HEADERS = new Set([
  'idempotency-key',
  'x-idempotency-key',
  'x-request-id',
  'x-correlation-id'
])
const SAFE_DOT_PATH =
  /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z][A-Za-z0-9_-]*)*$/
const FORBIDDEN_PATH_SEGMENTS = new Set([
  '__proto__',
  'prototype',
  'constructor'
])
const WILDCARD_ORIGIN = /^\*\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/
const OPERATIONS = new Set([
  'generate',
  'edit',
  'inpaint',
  'variation'
])
const SIZE_MODES = new Set([
  'exact',
  'ratio',
  'resolution',
  'omit'
])
const LIFECYCLES = new Set(['sync', 'stream', 'async'])
const TASK_STATES = new Set<AiImageTaskState>([
  'queued',
  'preparing',
  'submitting',
  'submitted',
  'running',
  'cancelling',
  'downloading',
  'completed',
  'failed',
  'cancelled',
  'blocked',
  'unknown',
  'reconciling',
  'safe_to_retry'
])
const ERROR_CODES = new Set<AiImageTaskErrorCode>([
  'invalid_request',
  'unsupported_operation',
  'unsupported_parameter',
  'auth_failed',
  'permission_denied',
  'rate_limited',
  'quota_exceeded',
  'content_policy',
  'input_upload_failed',
  'provider_rejected',
  'provider_unavailable',
  'network_policy',
  'submit_ambiguous',
  'provider_task_not_found',
  'poll_failed',
  'download_failed',
  'cancelled',
  'timeout',
  'internal_error'
])

function object(value: unknown, label: string): JsonObject {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    throw new Error(`${label} must be an object`)
  }
  return value as JsonObject
}

function allowedKeys(
  value: JsonObject,
  allowed: Set<string>,
  label: string
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`unknown ${label} field: ${key}`)
    }
  }
}

function requiredString(
  value: unknown,
  label: string
): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`)
  }
  return value
}

function optionalString(
  value: unknown,
  label: string
): void {
  if (value !== undefined && typeof value !== 'string') {
    throw new Error(`${label} must be a string`)
  }
}

function optionalBoolean(
  value: unknown,
  label: string
): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`${label} must be a boolean`)
  }
}

function optionalNumber(
  value: unknown,
  label: string
): void {
  if (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isFinite(value))
  ) {
    throw new Error(`${label} must be a finite number`)
  }
}

function stringArray(value: unknown, label: string): void {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string')
  ) {
    throw new Error(`${label} must be a string array`)
  }
}

function validateEndpoints(value: unknown): void {
  const endpoints = object(value, 'profile endpoints')
  allowedKeys(endpoints, ENDPOINT_FIELDS, 'endpoint')
  for (const [key, endpoint] of Object.entries(endpoints)) {
    optionalString(endpoint, `endpoint ${key}`)
  }
}

function validateRequest(value: unknown): void {
  const request = object(value, 'profile request')
  allowedKeys(request, REQUEST_FIELDS, 'request')
  if (
    request.sizeMode !== undefined &&
    !SIZE_MODES.has(String(request.sizeMode))
  ) {
    throw new Error('invalid request sizeMode')
  }
  if (
    request.editTransport !== undefined &&
    request.editTransport !== 'multipart' &&
    request.editTransport !== 'uploads'
  ) {
    throw new Error('invalid request editTransport')
  }
  if (
    request.responseMode !== undefined &&
    request.responseMode !== 'json' &&
    request.responseMode !== 'sse'
  ) {
    throw new Error('invalid request responseMode')
  }
}

function validateResponse(value: unknown): void {
  const response = object(value, 'profile response')
  allowedKeys(response, RESPONSE_FIELDS, 'response')
  if (
    response.lifecycle !== undefined &&
    !LIFECYCLES.has(String(response.lifecycle))
  ) {
    throw new Error('invalid response lifecycle')
  }
  if (response.outputsPaths !== undefined) {
    stringArray(response.outputsPaths, 'response outputsPaths')
  }
  for (const key of RESPONSE_PATH_FIELDS) {
    optionalString(response[key], `response ${key}`)
  }
}

function safeDotPath(value: string, label: string): void {
  if (!SAFE_DOT_PATH.test(value)) {
    throw new Error(`${label} must be a safe dot path`)
  }
  for (const segment of value.split('.')) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new Error(
        `${label} contains forbidden path segment: ${segment}`
      )
    }
  }
}

function validateBindingResponseOverrides(value: unknown): void {
  const response = object(value, 'binding response overrides')
  allowedKeys(
    response,
    BINDING_RESPONSE_OVERRIDE_FIELDS,
    'binding response overrides'
  )
  for (const key of BINDING_RESPONSE_OVERRIDE_FIELDS) {
    if (response[key] !== undefined) {
      safeDotPath(
        requiredString(response[key], `binding response override ${key}`),
        `binding response override ${key}`
      )
    }
  }
}

function validateFieldMappings(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new Error('request fieldMappings must be an array')
  }
  for (const item of value) {
    const mapping = object(item, 'field mapping')
    allowedKeys(mapping, FIELD_MAPPING_FIELDS, 'field mapping')
    if (
      (mapping.source === undefined) ===
      (mapping.constant === undefined)
    ) {
      throw new Error(
        'field mapping requires exactly one of source or constant'
      )
    }
    if (
      mapping.source !== undefined &&
      !MAPPING_SOURCES.has(String(mapping.source))
    ) {
      throw new Error(
        `unsupported mapping source: ${String(mapping.source)}`
      )
    }
    if (
      mapping.constant !== undefined &&
      !['string', 'number', 'boolean'].includes(
        typeof mapping.constant
      )
    ) {
      throw new Error(
        'field mapping constant must be a string, number or boolean'
      )
    }
    safeDotPath(
      requiredString(mapping.target, 'mapping target'),
      'mapping target'
    )
    if (
      mapping.transport !== 'json' &&
      mapping.transport !== 'multipart'
    ) {
      throw new Error('invalid mapping transport')
    }
    if (
      mapping.transform !== undefined &&
      !MAPPING_TRANSFORMS.has(String(mapping.transform))
    ) {
      throw new Error(
        `unsupported mapping transform: ${String(mapping.transform)}`
      )
    }
    optionalBoolean(mapping.omitIfEmpty, 'mapping omitIfEmpty')
  }
}

function validateReferenceImages(value: unknown): void {
  const referenceImages = object(value, 'referenceImages')
  allowedKeys(
    referenceImages,
    REFERENCE_IMAGE_FIELDS,
    'referenceImages'
  )
  if (
    referenceImages.mode !== 'inline-multipart' &&
    referenceImages.mode !== 'uploaded-urls'
  ) {
    throw new Error('invalid referenceImages mode')
  }
  safeDotPath(
    requiredString(referenceImages.target, 'referenceImages target'),
    'referenceImages target'
  )
  optionalNumber(
    referenceImages.maxCount,
    'referenceImages maxCount'
  )
}

function validateUploadMapping(value: unknown): void {
  const upload = object(value, 'upload mapping')
  allowedKeys(upload, UPLOAD_MAPPING_FIELDS, 'upload mapping')
  if (upload.encoding !== 'multipart') {
    throw new Error('upload mapping encoding must be multipart')
  }
  safeDotPath(
    requiredString(upload.fileField, 'upload fileField'),
    'upload fileField'
  )
  if (upload.fieldMappings !== undefined) {
    validateFieldMappings(upload.fieldMappings)
  }
  const response = object(upload.response, 'upload response')
  allowedKeys(response, UPLOAD_RESPONSE_FIELDS, 'upload response')
  safeDotPath(
    requiredString(
      response.fileIdPath,
      'upload response fileIdPath'
    ),
    'upload response fileIdPath'
  )
  safeDotPath(
    requiredString(response.urlPath, 'upload response urlPath'),
    'upload response urlPath'
  )
  if (response.expiresAtPath !== undefined) {
    safeDotPath(
      requiredString(
        response.expiresAtPath,
        'upload response expiresAtPath'
      ),
      'upload response expiresAtPath'
    )
  }
}

function validateRequestV2(
  value: unknown,
  partial: boolean
): void {
  const request = object(value, 'profile request')
  allowedKeys(request, REQUEST_V2_FIELDS, 'request')
  if (
    (!partial || request.encoding !== undefined) &&
    request.encoding !== 'json' &&
    request.encoding !== 'multipart'
  ) {
    throw new Error('invalid request encoding')
  }
  if (
    (!partial || request.responseMode !== undefined) &&
    request.responseMode !== 'json' &&
    request.responseMode !== 'sse'
  ) {
    throw new Error('invalid request responseMode')
  }
  if (!partial || request.fieldMappings !== undefined) {
    validateFieldMappings(request.fieldMappings)
  }
  if (request.referenceImages !== undefined) {
    validateReferenceImages(request.referenceImages)
  }
  if (request.upload !== undefined) {
    validateUploadMapping(request.upload)
  }
}

function validateResponseV2(value: unknown): void {
  const response = object(value, 'profile response')
  allowedKeys(response, RESPONSE_FIELDS, 'response')
  if (!LIFECYCLES.has(String(response.lifecycle))) {
    throw new Error('invalid response lifecycle')
  }
  stringArray(response.outputsPaths, 'response outputsPaths')
  for (const outputPath of response.outputsPaths as string[]) {
    safeDotPath(outputPath, 'response outputsPaths')
  }
  for (const key of RESPONSE_PATH_FIELDS) {
    if (response[key] !== undefined) {
      safeDotPath(
        requiredString(response[key], `response ${key}`),
        `response ${key}`
      )
    }
  }
}

function validateSubmissionSafety(value: unknown): void {
  const safety = object(value, 'submission safety')
  const mode = requiredString(
    safety.mode,
    'submission safety mode'
  )
  if (mode === 'none') {
    allowedKeys(safety, new Set(['mode']), 'submission safety')
    return
  }
  if (mode === 'idempotency') {
    allowedKeys(
      safety,
      new Set(['mode', 'location', 'target']),
      'submission safety'
    )
    const location = requiredString(
      safety.location,
      'submission safety location'
    )
    if (location !== 'header' && location !== 'json') {
      throw new Error('invalid submission safety location')
    }
    const target = requiredString(
      safety.target,
      'submission safety target'
    )
    if (location === 'header') {
      if (!IDEMPOTENCY_HEADERS.has(target.toLowerCase())) {
        throw new Error(
          `protected header not allowed for submission safety: ${target}`
        )
      }
    } else {
      safeDotPath(target, 'submission safety target')
    }
    return
  }
  if (mode === 'lookup') {
    allowedKeys(
      safety,
      new Set([
        'mode',
        'requestTarget',
        'recoverEndpoint',
        'recoverIdSource',
        'consistencyWindowMs',
        'authoritativeNotFound'
      ]),
      'submission safety'
    )
    safeDotPath(
      requiredString(
        safety.requestTarget,
        'submission safety requestTarget'
      ),
      'submission safety requestTarget'
    )
    const recoverEndpoint = requiredString(
      safety.recoverEndpoint,
      'submission safety recoverEndpoint'
    )
    if (!recoverEndpoint.includes('{recoveryId}')) {
      throw new Error(
        'submission safety recoverEndpoint must contain {recoveryId}'
      )
    }
    if (
      safety.recoverIdSource !== 'task.id' &&
      safety.recoverIdSource !== 'request.clientTag'
    ) {
      throw new Error('invalid submission safety recoverIdSource')
    }
    if (
      typeof safety.consistencyWindowMs !== 'number' ||
      !Number.isFinite(safety.consistencyWindowMs)
    ) {
      throw new Error(
        'submission safety consistencyWindowMs must be a finite number'
      )
    }
    if (typeof safety.authoritativeNotFound !== 'boolean') {
      throw new Error(
        'submission safety authoritativeNotFound must be a boolean'
      )
    }
    return
  }
  throw new Error(`unsupported submission safety mode: ${mode}`)
}

function validateOriginPattern(value: string): void {
  if (value.startsWith('*.')) {
    if (!WILDCARD_ORIGIN.test(value)) {
      throw new Error(`invalid binding origin pattern: ${value}`)
    }
    return
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`invalid binding origin: ${value}`)
  }
  if (
    parsed.origin !== value.replace(/\/$/, '') ||
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
  ) {
    throw new Error('binding origins must be HTTP(S) origins')
  }
}

function validateBinding(value: unknown): JsonObject {
  const binding = object(value, 'binding')
  allowedKeys(binding, BINDING_FIELDS, 'binding')
  requiredString(binding.id, 'binding id')
  requiredString(binding.profileId, 'binding profileId')
  requiredString(
    binding.profileVersion,
    'binding profileVersion'
  )
  const match = object(binding.match, 'binding match')
  allowedKeys(match, BINDING_MATCH_FIELDS, 'binding match')
  for (const key of BINDING_MATCH_FIELDS) {
    if (match[key] !== undefined) {
      stringArray(match[key], `binding match ${key}`)
    }
  }
  for (const origin of (match.origins || []) as string[]) {
    validateOriginPattern(origin)
  }
  for (const prefix of (match.basePathPrefixes ||
    []) as string[]) {
    if (!prefix.startsWith('/')) {
      throw new Error(
        'binding match basePathPrefixes must start with /'
      )
    }
  }
  optionalString(
    binding.canonicalModelId,
    'binding canonicalModelId'
  )
  if (binding.endpointOverrides !== undefined) {
    validateEndpoints(binding.endpointOverrides)
  }
  if (binding.capabilityOverrides !== undefined) {
    validateCapabilities(binding.capabilityOverrides)
  }
  if (binding.requestOverrides !== undefined) {
    validateRequestV2(binding.requestOverrides, true)
  }
  if (binding.responseOverrides !== undefined) {
    validateBindingResponseOverrides(binding.responseOverrides)
  }
  return binding
}

function validateInputCapabilities(value: unknown): void {
  const input = object(value, 'image input capabilities')
  allowedKeys(input, INPUT_FIELDS, 'input capability')
  optionalNumber(input.maxSourceImages, 'maxSourceImages')
  optionalNumber(input.maxReferenceImages, 'maxReferenceImages')
  optionalBoolean(input.supportsMask, 'supportsMask')
  optionalNumber(input.maxBytesPerImage, 'maxBytesPerImage')
  if (input.acceptedMimeTypes !== undefined) {
    stringArray(input.acceptedMimeTypes, 'acceptedMimeTypes')
  }
}

function validateOutputCapabilities(value: unknown): void {
  const output = object(value, 'image output capabilities')
  allowedKeys(output, OUTPUT_FIELDS, 'output capability')
  if (
    output.sizeMode !== undefined &&
    !SIZE_MODES.has(String(output.sizeMode))
  ) {
    throw new Error('invalid output sizeMode')
  }
  optionalNumber(output.maxCount, 'maxCount')
  for (const key of [
    'aspectRatios',
    'resolutions',
    'formats',
    'qualities',
    'backgrounds'
  ]) {
    if (output[key] !== undefined) {
      stringArray(output[key], key)
    }
  }
  if (output.exactSizes !== undefined) {
    if (!Array.isArray(output.exactSizes)) {
      throw new Error('exactSizes must be an array')
    }
    for (const size of output.exactSizes) {
      const item = object(size, 'exact size')
      allowedKeys(item, new Set(['width', 'height']), 'exact size')
      optionalNumber(item.width, 'exact size width')
      optionalNumber(item.height, 'exact size height')
    }
  }
}

function validateLifecycleCapabilities(value: unknown): void {
  const lifecycle = object(value, 'image lifecycle capabilities')
  allowedKeys(lifecycle, LIFECYCLE_FIELDS, 'lifecycle capability')
  if (
    lifecycle.mode !== undefined &&
    !LIFECYCLES.has(String(lifecycle.mode))
  ) {
    throw new Error('invalid lifecycle mode')
  }
  optionalBoolean(lifecycle.nativePreview, 'nativePreview')
  optionalBoolean(lifecycle.cancellable, 'cancellable')
}

function validateProviderOptions(value: unknown): void {
  const options = object(value, 'provider options')
  for (const [name, schemaValue] of Object.entries(options)) {
    const schema = object(schemaValue, `provider option ${name}`)
    allowedKeys(schema, PROVIDER_OPTION_FIELDS, 'provider option')
    if (
      schema.type !== 'string' &&
      schema.type !== 'number' &&
      schema.type !== 'boolean'
    ) {
      throw new Error(`invalid provider option type: ${name}`)
    }
    optionalString(schema.description, `provider option ${name} description`)
    optionalNumber(schema.minimum, `provider option ${name} minimum`)
    optionalNumber(schema.maximum, `provider option ${name} maximum`)
    if (
      schema.enum !== undefined &&
      (!Array.isArray(schema.enum) ||
        schema.enum.some(
          (item) =>
            !['string', 'number', 'boolean'].includes(typeof item)
        ))
    ) {
      throw new Error(`invalid provider option enum: ${name}`)
    }
  }
}

function validateCapabilities(value: unknown): void {
  const capabilities = object(value, 'image capabilities')
  allowedKeys(capabilities, CAPABILITY_FIELDS, 'capability')
  if (capabilities.operations !== undefined) {
    stringArray(capabilities.operations, 'operations')
    for (const operation of capabilities.operations as string[]) {
      if (!OPERATIONS.has(operation)) {
        throw new Error(`invalid image operation: ${operation}`)
      }
    }
  }
  if (capabilities.input !== undefined) {
    validateInputCapabilities(capabilities.input)
  }
  if (capabilities.output !== undefined) {
    validateOutputCapabilities(capabilities.output)
  }
  if (capabilities.lifecycle !== undefined) {
    validateLifecycleCapabilities(capabilities.lifecycle)
  }
  if (capabilities.providerOptions !== undefined) {
    validateProviderOptions(capabilities.providerOptions)
  }
}

function validateStatusMapping(value: unknown): void {
  const mapping = object(value, 'status mapping')
  for (const [providerState, taskState] of Object.entries(mapping)) {
    if (
      typeof taskState !== 'string' ||
      !TASK_STATES.has(taskState as AiImageTaskState)
    ) {
      throw new Error(
        `invalid task state for provider status ${providerState}`
      )
    }
  }
}

function validateErrorRules(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new Error('errorRules must be an array')
  }
  for (const ruleValue of value) {
    const rule = object(ruleValue, 'error rule')
    allowedKeys(rule, ERROR_RULE_FIELDS, 'error rule')
    optionalNumber(rule.status, 'error rule status')
    optionalString(rule.providerCode, 'error rule providerCode')
    optionalBoolean(rule.retryable, 'error rule retryable')
    if (
      typeof rule.code !== 'string' ||
      !ERROR_CODES.has(rule.code as AiImageTaskErrorCode)
    ) {
      throw new Error('invalid error rule code')
    }
  }
}

function isProtocolProfileV2(profile: JsonObject): boolean {
  if (profile.adapter === 'declarative-http-images') return true
  const request = profile.request
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return false
  }
  return (
    (request as JsonObject).encoding !== undefined ||
    (request as JsonObject).fieldMappings !== undefined ||
    (request as JsonObject).referenceImages !== undefined ||
    (request as JsonObject).upload !== undefined
  )
}

function validateProfileV2(profile: JsonObject): void {
  const capabilities = object(
    profile.capabilities,
    'profile capabilities'
  )
  validateCapabilities(capabilities)
  for (const section of [
    'operations',
    'input',
    'output',
    'lifecycle'
  ]) {
    if (capabilities[section] === undefined) {
      throw new Error(
        `profile capabilities ${section} is required`
      )
    }
  }
  const input = capabilities.input as JsonObject
  for (const key of [
    'maxSourceImages',
    'maxReferenceImages',
    'supportsMask',
    'acceptedMimeTypes'
  ]) {
    if (input[key] === undefined) {
      throw new Error(
        `profile capabilities input ${key} is required`
      )
    }
  }
  const output = capabilities.output as JsonObject
  for (const key of ['sizeMode', 'maxCount']) {
    if (output[key] === undefined) {
      throw new Error(
        `profile capabilities output ${key} is required`
      )
    }
  }
  const lifecycle = capabilities.lifecycle as JsonObject
  for (const key of ['mode', 'nativePreview', 'cancellable']) {
    if (lifecycle[key] === undefined) {
      throw new Error(
        `profile capabilities lifecycle ${key} is required`
      )
    }
  }
  const endpoints = object(
    profile.endpoints,
    'profile endpoints'
  )
  validateEndpoints(endpoints)
  if (profile.request === undefined) {
    throw new Error('profile request is required')
  }
  validateRequestV2(profile.request, false)
  if (profile.response === undefined) {
    throw new Error('profile response is required')
  }
  validateResponseV2(profile.response)
  const request = profile.request as JsonObject
  const response = profile.response as JsonObject
  if (
    response.lifecycle === 'async' &&
    response.statusUrlPath === undefined &&
    !String(endpoints.poll || '').includes('{providerTaskId}')
  ) {
    throw new Error(
      'async image profile requires a response statusUrlPath or a poll endpoint containing {providerTaskId}'
    )
  }
  const referenceImages = request.referenceImages as
    | JsonObject
    | undefined
  if (
    referenceImages?.mode === 'uploaded-urls' &&
    (endpoints.upload === undefined ||
      request.upload === undefined)
  ) {
    throw new Error(
      "referenceImages mode 'uploaded-urls' requires an upload endpoint and an upload mapping"
    )
  }
}

function validateProfile(value: unknown): JsonObject {
  const profile = object(value, 'profile')
  allowedKeys(profile, PROFILE_FIELDS, 'profile')
  requiredString(profile.id, 'profile id')
  requiredString(profile.version, 'profile version')
  const adapter = requiredString(profile.adapter, 'profile adapter')
  if (!ADAPTERS.has(adapter)) {
    throw new Error(`unsupported image adapter: ${adapter}`)
  }
  if (isProtocolProfileV2(profile)) {
    validateProfileV2(profile)
  } else {
    if (profile.capabilities !== undefined) {
      validateCapabilities(profile.capabilities)
    }
    if (profile.endpoints !== undefined) {
      validateEndpoints(profile.endpoints)
    }
    if (profile.request !== undefined) {
      validateRequest(profile.request)
    }
    if (profile.response !== undefined) {
      validateResponse(profile.response)
    }
  }
  if (profile.submissionSafety !== undefined) {
    validateSubmissionSafety(profile.submissionSafety)
  }
  if (profile.statusMapping !== undefined) {
    validateStatusMapping(profile.statusMapping)
  }
  if (profile.errorRules !== undefined) {
    validateErrorRules(profile.errorRules)
  }
  if (profile.allowedControlOrigins !== undefined) {
    stringArray(
      profile.allowedControlOrigins,
      'allowedControlOrigins'
    )
    for (const origin of profile.allowedControlOrigins as string[]) {
      let parsed: URL
      try {
        parsed = new URL(origin)
      } catch {
        throw new Error('allowedControlOrigins must contain valid origins')
      }
      if (
        parsed.origin !== origin.replace(/\/$/, '') ||
        (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      ) {
        throw new Error('allowedControlOrigins must contain HTTP(S) origins')
      }
    }
  }
  return profile
}

function baseProfile(id: string, adapter: string): AiImageProviderProfile {
  try {
    const existing = getBuiltinImageProfile(id)
    if (existing.adapter === adapter) return existing
  } catch {
    // New catalog profile: use the selected adapter's declarative baseline.
  }
  return getBuiltinImageProfile(
    adapter === 'gemini-images'
      ? 'gemini-images'
      : 'openai-compatible-images'
  )
}

function normalizeProfile(raw: JsonObject): AiImageProviderProfile {
  const id = raw.id as string
  const version = raw.version as string
  const adapter = raw.adapter as string
  const base = baseProfile(id, adapter)
  const capabilityPatch = (raw.capabilities || {}) as {
    operations?: AiImageCapabilities['operations']
    input?: Partial<AiImageCapabilities['input']>
    output?: Partial<AiImageCapabilities['output']>
    lifecycle?: Partial<AiImageCapabilities['lifecycle']>
    providerOptions?: AiImageCapabilities['providerOptions']
  }
  const normalized: AiImageProviderProfile = {
    ...base,
    id,
    version,
    adapter,
    capabilities: {
      operations: capabilityPatch.operations
        ? [...capabilityPatch.operations]
        : [...base.capabilities.operations],
      input: {
        ...base.capabilities.input,
        ...capabilityPatch.input,
        acceptedMimeTypes: capabilityPatch.input?.acceptedMimeTypes
          ? [...capabilityPatch.input.acceptedMimeTypes]
          : [...base.capabilities.input.acceptedMimeTypes]
      },
      output: {
        ...base.capabilities.output,
        ...capabilityPatch.output,
        exactSizes: capabilityPatch.output?.exactSizes
          ? capabilityPatch.output.exactSizes.map((size) => ({ ...size }))
          : base.capabilities.output.exactSizes?.map((size) => ({
              ...size
            })),
        aspectRatios: capabilityPatch.output?.aspectRatios
          ? [...capabilityPatch.output.aspectRatios]
          : base.capabilities.output.aspectRatios
            ? [...base.capabilities.output.aspectRatios]
            : undefined,
        resolutions: capabilityPatch.output?.resolutions
          ? [...capabilityPatch.output.resolutions]
          : base.capabilities.output.resolutions
            ? [...base.capabilities.output.resolutions]
            : undefined,
        formats: capabilityPatch.output?.formats
          ? [...capabilityPatch.output.formats]
          : base.capabilities.output.formats
            ? [...base.capabilities.output.formats]
            : undefined,
        qualities: capabilityPatch.output?.qualities
          ? [...capabilityPatch.output.qualities]
          : base.capabilities.output.qualities
            ? [...base.capabilities.output.qualities]
            : undefined,
        backgrounds: capabilityPatch.output?.backgrounds
          ? [...capabilityPatch.output.backgrounds]
          : base.capabilities.output.backgrounds
            ? [...base.capabilities.output.backgrounds]
            : undefined
      },
      lifecycle: {
        ...base.capabilities.lifecycle,
        ...capabilityPatch.lifecycle
      },
      providerOptions: capabilityPatch.providerOptions
        ? {
            ...base.capabilities.providerOptions,
            ...capabilityPatch.providerOptions
          }
        : base.capabilities.providerOptions
          ? { ...base.capabilities.providerOptions }
          : undefined
    },
    endpoints: {
      ...base.endpoints,
      ...(raw.endpoints as AiImageProviderProfile['endpoints'] | undefined)
    },
    request: {
      ...base.request,
      ...(raw.request as AiImageProviderProfile['request'] | undefined)
    },
    response: {
      ...base.response,
      ...(raw.response as AiImageProviderProfile['response'] | undefined)
    },
    statusMapping: raw.statusMapping
      ? {
          ...base.statusMapping,
          ...(raw.statusMapping as Record<string, AiImageTaskState>)
        }
      : base.statusMapping
        ? { ...base.statusMapping }
        : undefined,
    errorRules: raw.errorRules
      ? (
          raw.errorRules as NonNullable<
            AiImageProviderProfile['errorRules']
          >
        ).map((rule) => ({ ...rule }))
      : base.errorRules?.map((rule) => ({ ...rule })),
    allowedControlOrigins: raw.allowedControlOrigins
      ? [...(raw.allowedControlOrigins as string[])]
      : base.allowedControlOrigins
        ? [...base.allowedControlOrigins]
        : undefined,
    submissionSafety: raw.submissionSafety
      ? (JSON.parse(
          JSON.stringify(raw.submissionSafety)
        ) as AiImageProviderProfile['submissionSafety'])
      : base.submissionSafety
  }
  if (
    normalized.response.lifecycle === 'async' &&
    !normalized.response.statusUrlPath &&
    !normalized.endpoints.poll?.includes('{providerTaskId}')
  ) {
    throw new Error(
      'async image profile requires a response statusUrlPath or a poll endpoint containing {providerTaskId}'
    )
  }
  return normalized
}

function normalizeProfileV2(raw: JsonObject): AiImageProviderProfileV2 {
  return JSON.parse(
    JSON.stringify(raw)
  ) as AiImageProviderProfileV2
}

function parseVersion(value: string): [number, number, number] {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(
    value.trim()
  )
  if (!match) throw new Error(`invalid Mulby version: ${value}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

function parseCatalog(payload: string, appVersion: string): ImageProfileCatalog {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    throw new Error('image profile catalog payload is not valid JSON')
  }
  const catalog = object(parsed, 'catalog')
  allowedKeys(
    catalog,
    new Set([
      'version',
      'minMulbyVersion',
      'maxMulbyVersion',
      'profiles',
      'bindings'
    ]),
    'catalog'
  )
  const version = requiredString(catalog.version, 'catalog version')
  const minMulbyVersion = requiredString(
    catalog.minMulbyVersion,
    'minMulbyVersion'
  )
  optionalString(catalog.maxMulbyVersion, 'maxMulbyVersion')
  if (!Array.isArray(catalog.profiles)) {
    throw new Error('catalog profiles must be an array')
  }
  if (compareVersions(appVersion, minMulbyVersion) < 0) {
    throw new Error(
      `Mulby version ${appVersion} is below catalog minimum ${minMulbyVersion}`
    )
  }
  const maxMulbyVersion = catalog.maxMulbyVersion as string | undefined
  if (
    maxMulbyVersion &&
    compareVersions(appVersion, maxMulbyVersion) > 0
  ) {
    throw new Error(
      `Mulby version ${appVersion} is above catalog maximum ${maxMulbyVersion}`
    )
  }
  if (
    maxMulbyVersion &&
    compareVersions(minMulbyVersion, maxMulbyVersion) > 0
  ) {
    throw new Error('catalog Mulby version range is invalid')
  }
  const ids = new Set<string>()
  const profiles: AiImageProviderProfile[] = []
  const protocolProfiles: AiImageProviderProfileV2[] = []
  for (const value of catalog.profiles as unknown[]) {
    const raw = validateProfile(value)
    const id = raw.id as string
    if (ids.has(id)) {
      throw new Error(`duplicate image profile id: ${id}`)
    }
    ids.add(id)
    if (isProtocolProfileV2(raw)) {
      protocolProfiles.push(normalizeProfileV2(raw))
    } else {
      profiles.push(normalizeProfile(raw))
    }
  }
  const bindings: AiImageProtocolBinding[] = []
  if (catalog.bindings !== undefined) {
    if (!Array.isArray(catalog.bindings)) {
      throw new Error('catalog bindings must be an array')
    }
    const bindingIds = new Set<string>()
    for (const value of catalog.bindings as unknown[]) {
      const raw = validateBinding(value)
      const id = raw.id as string
      if (bindingIds.has(id)) {
        throw new Error(`duplicate image binding id: ${id}`)
      }
      bindingIds.add(id)
      bindings.push(
        JSON.parse(JSON.stringify(raw)) as AiImageProtocolBinding
      )
    }
  }
  const availableProfiles = new Map<string, Set<string>>()
  const addProfileReference = (id: string, profileVersion: string) => {
    const versions = availableProfiles.get(id) || new Set<string>()
    versions.add(profileVersion)
    availableProfiles.set(id, versions)
  }
  for (const profile of profiles) {
    addProfileReference(profile.id, profile.version)
  }
  for (const profile of protocolProfiles) {
    addProfileReference(profile.id, profile.version)
  }
  for (const profile of Object.values(BUILTIN_IMAGE_PROFILES)) {
    addProfileReference(profile.id, profile.version)
  }
  for (const binding of bindings) {
    if (
      !availableProfiles
        .get(binding.profileId)
        ?.has(binding.profileVersion)
    ) {
      throw new Error(
        `image binding ${binding.id} references unavailable profile: ${binding.profileId}@${binding.profileVersion}`
      )
    }
  }
  return {
    version,
    minMulbyVersion,
    maxMulbyVersion,
    profiles,
    protocolProfiles,
    bindings
  }
}

function cloneCatalog(
  catalog: ImageProfileCatalog
): ImageProfileCatalog {
  return JSON.parse(JSON.stringify(catalog)) as ImageProfileCatalog
}

export class ImageProfileCatalogService {
  private lastKnownGood?: ImageProfileCatalog
  private readonly activate: (
    catalog: ImageProfileCatalog
  ) => void

  constructor(
    private readonly options: ImageProfileCatalogServiceOptions
  ) {
    if (
      !options.cachePath &&
      (!options.readCached || !options.writeCached)
    ) {
      throw new Error(
        'Image profile catalog requires cachePath or cache callbacks'
      )
    }
    this.activate =
      options.activate ||
      ((catalog) => {
        replaceImageProtocolCatalog({
          version: catalog.version,
          profiles: [
            ...catalog.profiles,
            ...(catalog.protocolProfiles as unknown as AiImageProviderProfile[])
          ],
          bindings: catalog.bindings
        })
      })
  }

  getLastKnownGood(): ImageProfileCatalog | undefined {
    return this.lastKnownGood
      ? cloneCatalog(this.lastKnownGood)
      : undefined
  }

  async load(): Promise<ImageProfileCatalog | undefined> {
    try {
      const cached = await this.readCached()
      if (!cached) return this.getLastKnownGood()
      const catalog = this.verifyAndParse(cached)
      this.activate(catalog)
      this.lastKnownGood = catalog
      return cloneCatalog(catalog)
    } catch {
      return this.getLastKnownGood()
    }
  }

  async installSignedUpdate(
    update: SignedImageProfileCatalogUpdate
  ): Promise<ImageProfileCatalog> {
    // 只有验签、版本、schema 与引用完整性全部通过后，才按
    // 写临时缓存 → rename → 原子激活 registry → 更新内存 last-known-good 的顺序提交；
    // 任何一步失败都保留已有 catalog。
    const catalog = this.verifyAndParse(update)
    await this.writeCached(update)
    this.activate(catalog)
    this.lastKnownGood = catalog
    return cloneCatalog(catalog)
  }

  private verifyAndParse(
    update: SignedImageProfileCatalogUpdate
  ): ImageProfileCatalog {
    if (
      typeof update.payload !== 'string' ||
      typeof update.signature !== 'string'
    ) {
      throw new Error('invalid signed image profile catalog envelope')
    }
    let valid = false
    try {
      valid = verify(
        null,
        Buffer.from(update.payload),
        this.options.publicKey,
        Buffer.from(update.signature, 'base64')
      )
    } catch {
      valid = false
    }
    if (!valid) {
      throw new Error('image profile catalog signature verification failed')
    }
    return parseCatalog(update.payload, this.options.appVersion)
  }

  private async readCached(): Promise<
    SignedImageProfileCatalogUpdate | undefined
  > {
    if (this.options.readCached) {
      const cached = await this.options.readCached()
      if (!cached) return undefined
      if (typeof cached === 'string') {
        return JSON.parse(cached) as SignedImageProfileCatalogUpdate
      }
      return cached
    }
    try {
      const raw = await readFile(
        this.options.cachePath as string,
        'utf8'
      )
      return JSON.parse(raw) as SignedImageProfileCatalogUpdate
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return undefined
      throw error
    }
  }

  private async writeCached(
    update: SignedImageProfileCatalogUpdate
  ): Promise<void> {
    if (this.options.writeCached) {
      await this.options.writeCached(update)
      return
    }
    const cachePath = this.options.cachePath as string
    await mkdir(dirname(cachePath), { recursive: true })
    const temporaryPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(
        temporaryPath,
        JSON.stringify(update),
        { encoding: 'utf8', mode: 0o600 }
      )
      await rename(temporaryPath, cachePath)
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined)
      throw error
    }
  }
}
