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
import type { AiImageProviderProfile } from './provider-profile'
import {
  getBuiltinImageProfile,
  replaceImageCatalogProfiles
} from './profile-registry'

export interface SignedImageProfileCatalogUpdate {
  payload: string
  signature: string
}

export interface ImageProfileCatalog {
  version: string
  minMulbyVersion: string
  maxMulbyVersion?: string
  profiles: AiImageProviderProfile[]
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
  activate?: (profiles: AiImageProviderProfile[]) => void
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
  'cancel'
])
const REQUEST_FIELDS = new Set([
  'sizeMode',
  'editTransport',
  'responseMode'
])
const RESPONSE_FIELDS = new Set([
  'lifecycle',
  'outputsPaths',
  'taskIdPath',
  'statusPath',
  'statusUrlPath',
  'resultUrlPath',
  'cancelUrlPath'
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

const ADAPTERS = new Set(['openai-images', 'gemini-images'])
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
  'unknown'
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
  for (const key of [
    'taskIdPath',
    'statusPath',
    'statusUrlPath',
    'resultUrlPath',
    'cancelUrlPath'
  ]) {
    optionalString(response[key], `response ${key}`)
  }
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

function validateProfile(value: unknown): JsonObject {
  const profile = object(value, 'profile')
  allowedKeys(profile, PROFILE_FIELDS, 'profile')
  requiredString(profile.id, 'profile id')
  requiredString(profile.version, 'profile version')
  const adapter = requiredString(profile.adapter, 'profile adapter')
  if (!ADAPTERS.has(adapter)) {
    throw new Error(`unsupported image adapter: ${adapter}`)
  }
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
  return {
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
        : undefined
  }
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
      'profiles'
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
  const profiles = catalog.profiles.map((value) => {
    const raw = validateProfile(value)
    const id = raw.id as string
    if (ids.has(id)) {
      throw new Error(`duplicate image profile id: ${id}`)
    }
    ids.add(id)
    return normalizeProfile(raw)
  })
  return {
    version,
    minMulbyVersion,
    maxMulbyVersion,
    profiles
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
    profiles: AiImageProviderProfile[]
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
    this.activate = options.activate || replaceImageCatalogProfiles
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
      this.activate(catalog.profiles)
      this.lastKnownGood = catalog
      return cloneCatalog(catalog)
    } catch {
      return this.getLastKnownGood()
    }
  }

  async installSignedUpdate(
    update: SignedImageProfileCatalogUpdate
  ): Promise<ImageProfileCatalog> {
    const catalog = this.verifyAndParse(update)
    await this.writeCached(update)
    this.activate(catalog.profiles)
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
