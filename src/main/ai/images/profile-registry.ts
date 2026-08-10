import type {
  AiImageCapabilities,
  AiImageCapabilityOverrides,
  AiImageProviderConfig,
  AiModel,
  AiProviderConfig,
  ImageProtocolResolutionDiagnostic as PublicImageProtocolResolutionDiagnostic
} from '../../../shared/types/ai'
import builtinImageProtocolBindings from '../../../shared/ai/data/image-protocol-bindings.json'
import type {
  AiImageProtocolBinding,
  AiImageProviderProfile,
  AiImageRequestMappingV2,
  ResolvedImageProfile
} from './provider-profile'
import {
  resolveImageProtocolBinding,
  type ImageProtocolIdentityInput,
  type ImageProtocolResolutionDiagnostic
} from './protocol-resolver'

const OPENAI_INPUT: AiImageCapabilities['input'] = {
  maxSourceImages: 1,
  maxReferenceImages: 16,
  supportsMask: true,
  acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp']
}

const OPENAI_OUTPUT: AiImageCapabilities['output'] = {
  sizeMode: 'exact',
  exactSizes: [
    { width: 1024, height: 1024 },
    { width: 1024, height: 1536 },
    { width: 1536, height: 1024 }
  ],
  formats: ['png', 'jpeg', 'webp'],
  backgrounds: ['auto', 'opaque', 'transparent'],
  maxCount: 10
}

// OpenAI-compatible gateways frequently extend the official Images API with
// additional exact pixel sizes. Keep the transport shape (`WIDTHxHEIGHT`) but
// let the configured gateway validate its own size set. The official OpenAI
// profile continues to use OPENAI_OUTPUT and its three documented sizes.
const OPENAI_COMPATIBLE_OUTPUT: AiImageCapabilities['output'] = {
  ...OPENAI_OUTPUT,
  exactSizes: undefined
}

const RATIO_IMAGE_OUTPUT: AiImageCapabilities['output'] = {
  sizeMode: 'ratio',
  aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9'],
  resolutions: ['auto', '1K', '2K', '4K'],
  formats: ['png', 'jpeg', 'webp'],
  maxCount: 4
}

function capabilities(
  operations: AiImageCapabilities['operations'],
  output: AiImageCapabilities['output'] = OPENAI_OUTPUT,
  lifecycle: AiImageCapabilities['lifecycle'] = {
    mode: 'sync',
    nativePreview: false,
    cancellable: false
  },
  input: AiImageCapabilities['input'] = OPENAI_INPUT
): AiImageCapabilities {
  return {
    operations: [...operations],
    input: { ...input, acceptedMimeTypes: [...input.acceptedMimeTypes] },
    output: {
      ...output,
      exactSizes: output.exactSizes?.map((size) => ({ ...size })),
      aspectRatios: output.aspectRatios ? [...output.aspectRatios] : undefined,
      resolutions: output.resolutions ? [...output.resolutions] : undefined,
      formats: output.formats ? [...output.formats] : undefined,
      qualities: output.qualities ? [...output.qualities] : undefined,
      backgrounds: output.backgrounds ? [...output.backgrounds] : undefined
    },
    lifecycle: { ...lifecycle }
  }
}

export const BUILTIN_IMAGE_PROFILES: Record<string, AiImageProviderProfile> = {
  'sync-openai-images-v1': {
    id: 'sync-openai-images-v1',
    version: '1',
    adapter: 'declarative-http-images',
    capabilities: capabilities(['generate']),
    endpoints: { generate: '/images/generations' },
    request: {
      encoding: 'json',
      responseMode: 'json',
      fieldMappings: [
        { source: 'model', target: 'model', transport: 'json' },
        { source: 'prompt', target: 'prompt', transport: 'json' },
        {
          source: 'output.count',
          target: 'n',
          transport: 'json',
          transform: 'number',
          omitIfEmpty: true
        },
        {
          source: 'output.exactSize',
          target: 'size',
          transport: 'json',
          transform: 'size-wxh',
          omitIfEmpty: true
        },
        {
          source: 'output.format',
          target: 'output_format',
          transport: 'json',
          transform: 'string',
          omitIfEmpty: true
        }
      ]
    } as unknown as AiImageProviderProfile['request'],
    response: {
      lifecycle: 'sync',
      outputsPaths: ['data', 'output', 'result']
    },
    submissionSafety: { mode: 'none' }
  },
  'async-json-image-task-v1': {
    id: 'async-json-image-task-v1',
    version: '1',
    adapter: 'declarative-http-images',
    capabilities: capabilities(
      ['generate'],
      RATIO_IMAGE_OUTPUT,
      { mode: 'async', nativePreview: false, cancellable: false }
    ),
    endpoints: {
      generate: '/images/generations',
      poll: '/images/generations/{providerTaskId}'
    },
    request: {
      encoding: 'json',
      responseMode: 'json',
      fieldMappings: [
        { source: 'model', target: 'model', transport: 'json' },
        { source: 'prompt', target: 'prompt', transport: 'json' },
        {
          source: 'output.aspectRatio',
          target: 'size',
          transport: 'json',
          transform: 'aspect-ratio',
          omitIfEmpty: true
        },
        {
          source: 'output.count',
          target: 'n',
          transport: 'json',
          transform: 'number',
          omitIfEmpty: true
        },
        {
          source: 'output.resolution',
          target: 'metadata.resolution',
          transport: 'json',
          transform: 'string',
          omitIfEmpty: true
        }
      ]
    } as unknown as AiImageProviderProfile['request'],
    response: {
      lifecycle: 'async',
      taskIdPath: 'id',
      statusPath: 'status',
      progressPath: 'progress',
      outputsPaths: ['result.data']
    },
    submissionSafety: { mode: 'none' },
    statusMapping: {
      queued: 'submitted',
      pending: 'submitted',
      running: 'running',
      in_progress: 'running',
      completed: 'downloading',
      failed: 'failed',
      cancelled: 'cancelled'
    }
  },
  'async-upload-reference-image-task-v1': {
    id: 'async-upload-reference-image-task-v1',
    version: '1',
    adapter: 'declarative-http-images',
    capabilities: capabilities(
      ['generate', 'edit'],
      RATIO_IMAGE_OUTPUT,
      { mode: 'async', nativePreview: false, cancellable: false },
      {
        maxSourceImages: 1,
        maxReferenceImages: 16,
        supportsMask: false,
        acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp']
      }
    ),
    endpoints: {
      generate: '/images/generations',
      edit: '/images/generations',
      upload: '/uploads/images',
      poll: '/images/generations/{providerTaskId}',
      recover: '/images/generations/{recoveryId}'
    },
    request: {
      encoding: 'json',
      responseMode: 'json',
      fieldMappings: [
        { source: 'model', target: 'model', transport: 'json' },
        { source: 'prompt', target: 'prompt', transport: 'json' },
        {
          source: 'output.aspectRatio',
          target: 'size',
          transport: 'json',
          transform: 'aspect-ratio',
          omitIfEmpty: true
        },
        {
          source: 'output.count',
          target: 'n',
          transport: 'json',
          transform: 'number'
        },
        {
          source: 'output.resolution',
          target: 'metadata.resolution',
          transport: 'json',
          transform: 'string',
          omitIfEmpty: true
        },
        {
          source: 'preparedInputs.urls',
          target: 'image_urls',
          transport: 'json',
          transform: 'array',
          omitIfEmpty: true
        },
        {
          source: 'task.id',
          target: 'client_business_id',
          transport: 'json'
        }
      ],
      referenceImages: {
        mode: 'uploaded-urls',
        target: 'image_urls'
      },
      upload: {
        encoding: 'multipart',
        fileField: 'file',
        fieldMappings: [
          {
            constant: 'generation',
            target: 'purpose',
            transport: 'multipart'
          }
        ],
        response: {
          fileIdPath: 'data.id',
          urlPath: 'data.url'
        }
      }
    } as unknown as AiImageProviderProfile['request'],
    response: {
      lifecycle: 'async',
      taskIdPath: 'id',
      statusPath: 'status',
      progressPath: 'progress',
      outputsPaths: ['result.data']
    },
    submissionSafety: {
      mode: 'lookup',
      requestTarget: 'client_business_id',
      recoverEndpoint: '/images/generations/{recoveryId}',
      recoverIdSource: 'task.id',
      consistencyWindowMs: 30_000,
      authoritativeNotFound: true
    },
    statusMapping: {
      queued: 'submitted',
      in_progress: 'running',
      completed: 'downloading',
      failed: 'failed'
    }
  },
  'multipart-image-edit-v1': {
    id: 'multipart-image-edit-v1',
    version: '1',
    adapter: 'declarative-http-images',
    capabilities: capabilities(
      ['edit'],
      OPENAI_OUTPUT,
      { mode: 'sync', nativePreview: false, cancellable: false },
      {
        maxSourceImages: 1,
        maxReferenceImages: 16,
        supportsMask: false,
        acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp']
      }
    ),
    endpoints: { edit: '/images/edits' },
    request: {
      encoding: 'multipart',
      responseMode: 'json',
      fieldMappings: [
        { source: 'model', target: 'model', transport: 'multipart' },
        { source: 'prompt', target: 'prompt', transport: 'multipart' },
        {
          source: 'output.count',
          target: 'n',
          transport: 'multipart',
          transform: 'number',
          omitIfEmpty: true
        },
        {
          source: 'output.exactSize',
          target: 'size',
          transport: 'multipart',
          transform: 'size-wxh',
          omitIfEmpty: true
        }
      ],
      referenceImages: {
        mode: 'inline-multipart',
        target: 'image',
        maxCount: 16
      }
    } as unknown as AiImageProviderProfile['request'],
    response: {
      lifecycle: 'sync',
      outputsPaths: ['data', 'output', 'result']
    },
    submissionSafety: { mode: 'none' }
  },
  'gemini-native-images-v1': {
    id: 'gemini-native-images-v1',
    version: '1',
    adapter: 'gemini-images',
    capabilities: capabilities(
      ['generate', 'edit'],
      {
        ...RATIO_IMAGE_OUTPUT,
        formats: ['png', 'jpeg']
      },
      { mode: 'sync', nativePreview: false, cancellable: false },
      {
        maxSourceImages: 1,
        maxReferenceImages: 15,
        supportsMask: false,
        acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp']
      }
    ),
    endpoints: {},
    request: {
      sizeMode: 'ratio',
      editTransport: 'multipart'
    },
    response: { lifecycle: 'sync', outputsPaths: ['images'] },
    submissionSafety: { mode: 'none' }
  },
  'openai-images': {
    id: 'openai-images',
    version: '1',
    adapter: 'openai-images',
    capabilities: capabilities(['generate', 'edit', 'inpaint', 'variation']),
    endpoints: {
      generate: '/images/generations',
      edit: '/images/edits',
      variation: '/images/variations'
    },
    request: {
      sizeMode: 'exact',
      editTransport: 'multipart',
      responseMode: 'json'
    },
    response: {
      lifecycle: 'sync',
      outputsPaths: ['data', 'output', 'result']
    }
  },
  'azure-openai-images': {
    id: 'azure-openai-images',
    version: '1',
    adapter: 'openai-images',
    capabilities: capabilities(['generate', 'edit', 'inpaint']),
    endpoints: {
      generate: '/images/generations',
      edit: '/images/edits'
    },
    request: {
      sizeMode: 'exact',
      editTransport: 'multipart',
      responseMode: 'json'
    },
    response: {
      lifecycle: 'sync',
      outputsPaths: ['data', 'output', 'result']
    }
  },
  'gemini-images': {
    id: 'gemini-images',
    version: '1',
    adapter: 'gemini-images',
    capabilities: capabilities(
      ['generate', 'edit'],
      {
        sizeMode: 'ratio',
        aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9'],
        resolutions: ['auto', '1K', '2K', '4K'],
        formats: ['png', 'jpeg'],
        maxCount: 4
      },
      { mode: 'sync', nativePreview: false, cancellable: false },
      {
        maxSourceImages: 1,
        maxReferenceImages: 15,
        supportsMask: false,
        acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp']
      }
    ),
    endpoints: {},
    request: {
      sizeMode: 'ratio',
      editTransport: 'multipart'
    },
    response: {
      lifecycle: 'sync',
      outputsPaths: ['images']
    }
  },
  'openai-compatible-images': {
    id: 'openai-compatible-images',
    version: '1',
    adapter: 'openai-images',
    capabilities: capabilities(
      ['generate', 'edit'],
      OPENAI_COMPATIBLE_OUTPUT
    ),
    endpoints: {
      generate: '/images/generations',
      edit: '/images/edits'
    },
    request: {
      sizeMode: 'exact',
      editTransport: 'multipart',
      responseMode: 'json'
    },
    response: {
      lifecycle: 'sync',
      outputsPaths: ['data', 'output', 'result']
    }
  },
  'async-job-images': {
    id: 'async-job-images',
    version: '1',
    adapter: 'openai-images',
    capabilities: capabilities(
      ['generate', 'edit'],
      OPENAI_OUTPUT,
      { mode: 'async', nativePreview: false, cancellable: false }
    ),
    endpoints: {
      generate: '/images/generations',
      edit: '/images/edits'
    },
    request: {
      sizeMode: 'exact',
      editTransport: 'multipart',
      responseMode: 'json'
    },
    response: {
      lifecycle: 'async',
      taskIdPath: 'id',
      statusPath: 'status',
      progressPath: 'progress',
      statusUrlPath: 'status_url',
      resultUrlPath: 'result_url',
      cancelUrlPath: 'cancel_url'
    },
    statusMapping: {
      queued: 'submitted',
      pending: 'submitted',
      running: 'running',
      processing: 'running',
      succeeded: 'downloading',
      completed: 'downloading',
      failed: 'failed',
      cancelled: 'cancelled'
    }
  },
  'multipart-images': {
    id: 'multipart-images',
    version: '1',
    adapter: 'openai-images',
    capabilities: capabilities(['generate', 'edit', 'inpaint']),
    endpoints: {
      generate: '/images/generations',
      edit: '/images/edits'
    },
    request: {
      sizeMode: 'exact',
      editTransport: 'multipart',
      responseMode: 'json'
    },
    response: {
      lifecycle: 'sync',
      outputsPaths: ['data', 'output', 'result']
    }
  },
  'legacy-openai-compatible': {
    id: 'legacy-openai-compatible',
    version: '1',
    adapter: 'openai-images',
    capabilities: capabilities(['generate', 'edit']),
    endpoints: {
      generate: '/images/generations',
      edit: '/images/edits',
      upload: '/uploads/images'
    },
    request: {
      sizeMode: 'exact',
      editTransport: 'multipart',
      responseMode: 'json'
    },
    response: {
      lifecycle: 'sync',
      outputsPaths: ['data', 'output', 'result']
    }
  }
}

export const BUILTIN_IMAGE_PROTOCOL_BINDINGS: readonly AiImageProtocolBinding[] =
  builtinImageProtocolBindings as AiImageProtocolBinding[]

/**
 * 已验签目录的原子快照：profiles 与 bindings 作为同一个已验证版本一起切换。
 * 替换时先完整 clone 出 next 快照，再一次赋值换掉引用，读侧永远只看到完整的一代。
 */
interface ActiveImageProtocolCatalog {
  version: string
  profiles: ReadonlyMap<string, AiImageProviderProfile>
  bindings: readonly AiImageProtocolBinding[]
}

const EMPTY_ACTIVE_IMAGE_PROTOCOL_CATALOG: ActiveImageProtocolCatalog = {
  version: '',
  profiles: new Map(),
  bindings: []
}

let activeImageProtocolCatalog: ActiveImageProtocolCatalog =
  EMPTY_ACTIVE_IMAGE_PROTOCOL_CATALOG

function cloneBinding(
  binding: AiImageProtocolBinding
): AiImageProtocolBinding {
  return JSON.parse(JSON.stringify(binding)) as AiImageProtocolBinding
}

function effectiveImageProtocolBindings(): AiImageProtocolBinding[] {
  const activeIds = new Set(
    activeImageProtocolCatalog.bindings.map((binding) => binding.id)
  )
  return [
    ...activeImageProtocolCatalog.bindings,
    ...BUILTIN_IMAGE_PROTOCOL_BINDINGS.filter(
      (binding) => !activeIds.has(binding.id)
    )
  ].map(cloneBinding)
}

export function replaceImageProtocolCatalog(input: {
  version: string
  profiles: AiImageProviderProfile[]
  bindings: AiImageProtocolBinding[]
}): void {
  const profiles = new Map<string, AiImageProviderProfile>()
  for (const profile of input.profiles) {
    profiles.set(profile.id, cloneProfile(profile))
  }
  const next: ActiveImageProtocolCatalog = {
    version: input.version,
    profiles,
    bindings: input.bindings.map(cloneBinding)
  }
  activeImageProtocolCatalog = next
}

export function replaceImageCatalogProfiles(
  profiles: AiImageProviderProfile[]
): void {
  replaceImageProtocolCatalog({
    version: activeImageProtocolCatalog.version,
    profiles,
    bindings: [...activeImageProtocolCatalog.bindings]
  })
}

export function replaceImageCatalogBindings(
  bindings: AiImageProtocolBinding[]
): void {
  replaceImageProtocolCatalog({
    version: activeImageProtocolCatalog.version,
    profiles: [...activeImageProtocolCatalog.profiles.values()],
    bindings
  })
}

export function getImageProtocolBindings(): AiImageProtocolBinding[] {
  return activeImageProtocolCatalog.bindings.map(cloneBinding)
}

function cloneCapabilities(source: AiImageCapabilities): AiImageCapabilities {
  return capabilities(
    source.operations,
    source.output,
    source.lifecycle,
    source.input
  )
}

function cloneProfile(source: AiImageProviderProfile): AiImageProviderProfile {
  return JSON.parse(JSON.stringify(source)) as AiImageProviderProfile
}

function applyBindingRequestOverrides(
  profile: AiImageProviderProfile,
  overrides: NonNullable<AiImageProtocolBinding['requestOverrides']>
): void {
  const request = profile.request as unknown as Partial<AiImageRequestMappingV2>
  if (
    (request.encoding !== 'json' && request.encoding !== 'multipart') ||
    !Array.isArray(request.fieldMappings)
  ) {
    throw new Error(
      `Image binding request overrides require a declarative profile: ${profile.id}`
    )
  }
  profile.request = JSON.parse(
    JSON.stringify({ ...request, ...overrides })
  ) as AiImageProviderProfile['request']
}

export function getBuiltinImageProfile(id: string): AiImageProviderProfile {
  const profile = BUILTIN_IMAGE_PROFILES[id]
  if (!profile) throw new Error(`Unknown image provider profile: ${id}`)
  return cloneProfile(profile)
}

export function listAvailableImageProfileIds(): string[] {
  return [
    ...Object.keys(BUILTIN_IMAGE_PROFILES),
    ...activeImageProtocolCatalog.profiles.keys()
  ].filter(
    (profileId, index, profileIds) =>
      profileId !== 'custom' &&
      profileIds.indexOf(profileId) === index
  )
}

export function getImageProfile(id: string): AiImageProviderProfile {
  const catalogProfile = activeImageProtocolCatalog.profiles.get(id)
  if (catalogProfile) return cloneProfile(catalogProfile)
  return getBuiltinImageProfile(id)
}

function defaultProfileId(provider: AiProviderConfig): string {
  switch (provider.type || provider.id) {
    case 'openai':
      return 'openai-images'
    case 'azure':
    case 'azure-openai':
      return 'azure-openai-images'
    case 'google':
    case 'gemini':
      return 'gemini-images'
    default:
      return 'openai-compatible-images'
  }
}

function mergeCapabilities(
  base: AiImageCapabilities,
  override?: AiImageCapabilityOverrides
): AiImageCapabilities {
  if (!override) return cloneCapabilities(base)
  return {
    operations: override.operations
      ? [...override.operations]
      : [...base.operations],
    input: {
      ...base.input,
      ...override.input,
      acceptedMimeTypes: override.input?.acceptedMimeTypes
        ? [...override.input.acceptedMimeTypes]
        : [...base.input.acceptedMimeTypes]
    },
    output: {
      ...base.output,
      ...override.output,
      exactSizes: override.output?.exactSizes
        ? override.output.exactSizes.map((size) => ({ ...size }))
        : base.output.exactSizes?.map((size) => ({ ...size })),
      aspectRatios: override.output?.aspectRatios
        ? [...override.output.aspectRatios]
        : base.output.aspectRatios
          ? [...base.output.aspectRatios]
          : undefined,
      resolutions: override.output?.resolutions
        ? [...override.output.resolutions]
        : base.output.resolutions
          ? [...base.output.resolutions]
          : undefined,
      formats: override.output?.formats
        ? [...override.output.formats]
        : base.output.formats
          ? [...base.output.formats]
          : undefined,
      qualities: override.output?.qualities
        ? [...override.output.qualities]
        : base.output.qualities
          ? [...base.output.qualities]
          : undefined,
      backgrounds: override.output?.backgrounds
        ? [...override.output.backgrounds]
        : base.output.backgrounds
          ? [...base.output.backgrounds]
          : undefined
    },
    lifecycle: { ...base.lifecycle, ...override.lifecycle },
    providerOptions: override.providerOptions
      ? { ...base.providerOptions, ...override.providerOptions }
      : base.providerOptions
        ? { ...base.providerOptions }
        : undefined
  }
}

export function migrateLegacyImageConfig(input: {
  provider: AiProviderConfig
  model?: AiModel
}): {
  providerImages: AiImageProviderConfig
  modelImages?: AiModel['images']
} {
  const { provider, model } = input
  const sizeMode =
    model?.imageSizeFormat || provider.imageSizeFormat || 'pixels'
  return {
    providerImages: {
      profileId: 'legacy-openai-compatible',
      endpointOverrides: provider.imageUploadsURL
        ? { upload: provider.imageUploadsURL }
        : undefined,
      capabilityOverrides: {
        output: {
          sizeMode:
            sizeMode === 'pixels'
              ? 'exact'
              : sizeMode === 'ratio'
                ? 'ratio'
                : 'omit'
        }
      }
    },
    modelImages: model?.imageSizeFormat
      ? {
          capabilityOverrides: {
            output: {
              sizeMode:
                model.imageSizeFormat === 'pixels'
                  ? 'exact'
                  : model.imageSizeFormat === 'ratio'
                    ? 'ratio'
                    : 'omit'
            }
          }
        }
      : undefined
  }
}

/** 实际发给 provider 的模型 ID：优先 models.dev 身份，否则剥掉 `instanceId:` 前缀。 */
function providerModelIdOf(model?: AiModel): string | undefined {
  const catalogId = model?.catalogIdentity?.providerModelId
  if (catalogId) return catalogId
  const id = model?.id
  if (!id) return undefined
  const colon = id.indexOf(':')
  const raw = colon > 0 ? id.slice(colon + 1) : id
  return raw || undefined
}

/** Task 3 附加的 models.dev 目录身份（确定性命中才有 canonical/family）。 */
function catalogIdentityOf(
  model?: AiModel
): ImageProtocolIdentityInput | undefined {
  const identity = model?.catalogIdentity
  if (!identity) return undefined
  return {
    match: identity.match,
    providerModelId: identity.providerModelId,
    modelsDevProviderId: identity.providerId,
    canonicalModelId: identity.canonicalModelId,
    family: identity.family,
    modalities: model?.modalities,
    candidates: identity.canonicalModelId ? [identity.canonicalModelId] : []
  }
}

export interface ImageProfileResolution extends ResolvedImageProfile {
  diagnostic?: ImageProtocolResolutionDiagnostic
}

/**
 * 内部 binding 诊断（含 specificity 评分等匹配细节）→ 跨进程公共诊断。
 * 只保留共享类型声明的结构化字段（ID / 规范化 Origin / 原因码），
 * 丢弃内部评分与中间值，可安全序列化到 IPC 与日志。
 */
export function toPublicImageProtocolDiagnostic(
  diagnostic: ImageProtocolResolutionDiagnostic
): PublicImageProtocolResolutionDiagnostic {
  return {
    providerId: diagnostic.providerId,
    configuredOrigin: diagnostic.configuredOrigin,
    providerModelId: diagnostic.providerModelId,
    ...(diagnostic.canonicalModelId
      ? { canonicalModelId: diagnostic.canonicalModelId }
      : {}),
    ...(diagnostic.modelsDevProviderId
      ? { modelsDevProviderId: diagnostic.modelsDevProviderId }
      : {}),
    ...(diagnostic.matchedBindingId
      ? { matchedBindingId: diagnostic.matchedBindingId }
      : {}),
    ...(diagnostic.profileId ? { profileId: diagnostic.profileId } : {}),
    ...(diagnostic.profileVersion
      ? { profileVersion: diagnostic.profileVersion }
      : {}),
    capabilitySources: { ...diagnostic.capabilitySources },
    candidates: diagnostic.candidates.map((candidate) => ({
      bindingId: candidate.bindingId,
      matched: candidate.matched,
      reason: candidate.reason
    })),
    unresolvedReasons: [...diagnostic.unresolvedReasons]
  }
}

export function resolveImageProfile(input: {
  provider: AiProviderConfig
  model?: AiModel
}): ImageProfileResolution {
  const { provider, model } = input
  const providerLegacy = Boolean(
    provider.images?.profileId === 'legacy-openai-compatible' ||
      (!provider.images &&
        (provider.imageSizeFormat ||
          provider.imageEditTransport ||
          provider.imageUploadsURL))
  )
  const modelLegacy = Boolean(
    model?.images?.profileId === 'legacy-openai-compatible' ||
      (!model?.images &&
        (model?.imageSizeFormat || model?.imageEditTransport))
  )
  const legacy = providerLegacy || modelLegacy
  const migrated = legacy ? migrateLegacyImageConfig(input) : undefined
  const providerImages = provider.images || migrated?.providerImages
  const modelImages = model?.images || migrated?.modelImages
  const explicitProfileId =
    modelImages?.profileId || providerImages?.profileId

  // 显式 model/provider 配置（含 legacy 迁移）优先；都未配置时才做目录 binding 匹配。
  let binding: AiImageProtocolBinding | undefined
  let diagnostic: ImageProtocolResolutionDiagnostic | undefined
  if (!explicitProfileId) {
    const resolution = resolveImageProtocolBinding({
      provider,
      providerModelId: providerModelIdOf(model),
      identity: catalogIdentityOf(model),
      bindings: effectiveImageProtocolBindings()
    })
    diagnostic = resolution.diagnostic
    if (resolution.binding) {
      let available = false
      try {
        available =
          getImageProfile(resolution.binding.profileId).version ===
          resolution.binding.profileVersion
      } catch {
        available = false
      }
      if (available) {
        binding = resolution.binding
      } else {
        diagnostic = {
          ...resolution.diagnostic,
          matchedBindingId: undefined,
          profileId: undefined,
          profileVersion: undefined,
          unresolvedReasons: [
            ...resolution.diagnostic.unresolvedReasons,
            'profile_version_unavailable'
          ]
        }
      }
    }
  }

  const profileId =
    explicitProfileId || binding?.profileId || defaultProfileId(provider)
  const profile = getImageProfile(profileId)

  const pinnedVersion =
    provider.images?.profileVersion || providerImages?.profileVersion
  if (pinnedVersion && pinnedVersion !== profile.version) {
    throw new Error(
      `Image profile ${profile.id} version ${pinnedVersion} is not available`
    )
  }

  if (binding?.endpointOverrides) {
    profile.endpoints = {
      ...profile.endpoints,
      ...binding.endpointOverrides
    }
  }

  if (binding?.requestOverrides) {
    applyBindingRequestOverrides(profile, binding.requestOverrides)
  }

  if (binding?.responseOverrides) {
    profile.response = {
      ...profile.response,
      ...binding.responseOverrides
    }
  }

  if (providerImages?.endpointOverrides) {
    profile.endpoints = {
      ...profile.endpoints,
      ...providerImages.endpointOverrides
    }
  }

  if (providerLegacy) {
    profile.request.sizeMode =
      migrated?.providerImages.capabilityOverrides?.output?.sizeMode ||
      profile.request.sizeMode
    profile.request.editTransport =
      provider.imageEditTransport ||
      profile.request.editTransport
  }
  if (modelLegacy) {
    profile.request.sizeMode =
      migrated?.modelImages?.capabilityOverrides?.output?.sizeMode ||
      profile.request.sizeMode
    profile.request.editTransport =
      model?.imageEditTransport ||
      profile.request.editTransport
  }

  let resolvedCapabilities = mergeCapabilities(
    profile.capabilities,
    binding?.capabilityOverrides
  )
  resolvedCapabilities = mergeCapabilities(
    resolvedCapabilities,
    providerImages?.capabilityOverrides
  )
  resolvedCapabilities = mergeCapabilities(
    resolvedCapabilities,
    modelImages?.capabilityOverrides
  )
  profile.capabilities = cloneCapabilities(resolvedCapabilities)

  const capabilitySources: ResolvedImageProfile['capabilitySources'] = {
    operations: modelImages?.capabilityOverrides?.operations
      ? modelLegacy
        ? 'legacy'
        : 'model'
      : providerImages?.capabilityOverrides?.operations
        ? providerLegacy
          ? 'legacy'
          : 'provider'
        : 'profile',
    input: modelImages?.capabilityOverrides?.input
      ? modelLegacy
        ? 'legacy'
        : 'model'
      : providerImages?.capabilityOverrides?.input
        ? providerLegacy
          ? 'legacy'
          : 'provider'
        : 'profile',
    output: modelImages?.capabilityOverrides?.output
      ? modelLegacy
        ? 'legacy'
        : 'model'
      : providerImages?.capabilityOverrides?.output
        ? providerLegacy
          ? 'legacy'
          : 'provider'
        : 'profile',
    lifecycle: modelImages?.capabilityOverrides?.lifecycle
      ? modelLegacy
        ? 'legacy'
        : 'model'
      : providerImages?.capabilityOverrides?.lifecycle
        ? providerLegacy
          ? 'legacy'
          : 'provider'
        : 'profile'
  }

  const providerType = provider.type || provider.id
  // 未匹配到已验证 binding 的 custom/new-api 网关保守回退，要求显式确认，不做生成探测。
  const requiresConfirmation =
    !provider.images &&
    !legacy &&
    !binding &&
    (providerType === 'custom' || providerType === 'new-api')

  return {
    profile,
    capabilities: resolvedCapabilities,
    capabilitySources,
    requiresConfirmation,
    warnings: requiresConfirmation
      ? [
          providerType === 'new-api'
            ? 'New-api image gateways require an explicit protocol profile'
            : 'Custom image gateways require an explicit protocol profile'
        ]
      : [],
    ...(diagnostic
      ? { diagnostic: { ...diagnostic, capabilitySources } }
      : {})
  }
}
