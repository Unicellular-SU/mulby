import { useEffect, useState } from 'react'
import type {
  AiEndpointType,
  AiImageProviderDescription,
  AiModel,
  AiModelCapability,
  AiModelType,
  AiProviderConfig
} from '../../../shared/types/ai'
import { BUILTIN_PROVIDER_TYPES } from '../../../shared/ai/providerType'

export const PROVIDER_TYPE_OPTIONS = [...BUILTIN_PROVIDER_TYPES] as string[]

export const PROVIDER_TYPE_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  'openai-response': 'OpenAI-Response',
  gemini: 'Gemini',
  anthropic: 'Anthropic',
  'azure-openai': 'Azure OpenAI',
  'new-api': 'New API',
  cherryin: 'CherryIN',
  ollama: 'Ollama',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  'openai-compatible': 'OpenAI Compatible'
}

export const ENDPOINT_TYPE_OPTIONS: AiEndpointType[] = [
  'openai',
  'openai-response',
  'anthropic',
  'gemini',
  'image-generation',
  'jina-rerank'
]

export const IMAGE_PROFILE_OPTIONS = [
  'openai-images',
  'azure-openai-images',
  'gemini-images',
  'openai-compatible-images',
  'async-job-images',
  'multipart-images',
  'sync-openai-images-v1',
  'async-json-image-task-v1',
  'async-upload-reference-image-task-v1',
  'multipart-image-edit-v1',
  'gemini-native-images-v1',
  'custom'
] as const

export type AiImageProfileOption =
  (typeof IMAGE_PROFILE_OPTIONS)[number]

export function modelImageProfileOptions(
  provider: Partial<AiProviderConfig> | undefined,
  currentProfileId?: string,
  suggestedProfileIds: readonly string[] = []
): string[] {
  const options: string[] = IMAGE_PROFILE_OPTIONS.filter(
    (profileId) => profileId !== 'custom'
  )
  for (const profileId of [
    provider?.images?.profileId,
    currentProfileId,
    ...suggestedProfileIds
  ]) {
    if (
      profileId &&
      profileId !== 'custom' &&
      !options.includes(profileId)
    ) {
      options.push(profileId)
    }
  }
  return options
}

export function normalizeModelImageProfileId(
  value: string
): string | undefined {
  const profileId = value.trim()
  return profileId && profileId !== 'custom'
    ? profileId
    : undefined
}

export function updateModelImageProfileDraft(
  _currentValue: string,
  rawInput: string
): string {
  return rawInput
}

export function useAvailableImageProfileIds(): string[] {
  const [profileIds, setProfileIds] = useState<string[]>([])
  useEffect(() => {
    let active = true
    void window.mulby?.ai?.images?.profiles
      ?.listAvailable()
      .then((next) => {
        if (active && Array.isArray(next)) setProfileIds(next)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])
  return profileIds
}

export function imageProfileOptionLabel(profileId: string): string {
  return (
    IMAGE_PROFILE_LABELS[
      profileId as keyof typeof IMAGE_PROFILE_LABELS
    ] || profileId
  )
}

export const IMAGE_PROFILE_LABELS: Record<
  AiImageProfileOption,
  string
> = {
  'openai-images': 'OpenAI Images',
  'azure-openai-images': 'Azure OpenAI Images',
  'gemini-images': 'Gemini Images',
  'openai-compatible-images': 'OpenAI 兼容（同步 JSON）',
  'async-job-images': '异步任务制',
  'multipart-images': 'Multipart 图片编辑',
  'sync-openai-images-v1': '通用同步 JSON 图片生成',
  'async-json-image-task-v1': '通用异步 JSON 图片任务',
  'async-upload-reference-image-task-v1':
    '通用异步上传参考图任务',
  'multipart-image-edit-v1': '通用 Multipart 图片编辑',
  'gemini-native-images-v1': 'Gemini 原生图片',
  custom: '自定义'
}

export interface AiImageProfileSummary {
  operations: string
  sizeMode: string
  formats: string
  maxCount: string
  lifecycle: string
  nativePreview: string
  cancellable: string
  capabilitySource: string
  requiresConfirmation: boolean
}

const IMAGE_PROFILE_SUMMARIES: Record<
  Exclude<AiImageProfileOption, 'custom'>,
  Omit<AiImageProfileSummary, 'capabilitySource' | 'requiresConfirmation'>
> = {
  'openai-images': {
    operations: '生成、编辑、局部重绘、变体',
    sizeMode: '精确像素',
    formats: 'PNG、JPEG、WebP',
    maxCount: '10',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  },
  'azure-openai-images': {
    operations: '生成、编辑、局部重绘',
    sizeMode: '精确像素',
    formats: 'PNG、JPEG、WebP',
    maxCount: '10',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  },
  'gemini-images': {
    operations: '生成、编辑',
    sizeMode: '宽高比 / 分辨率',
    formats: 'PNG、JPEG',
    maxCount: '4',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  },
  'openai-compatible-images': {
    operations: '生成、编辑',
    sizeMode: '精确像素',
    formats: 'PNG、JPEG、WebP',
    maxCount: '10',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  },
  'async-job-images': {
    operations: '生成、编辑',
    sizeMode: '精确像素',
    formats: 'PNG、JPEG、WebP',
    maxCount: '10',
    lifecycle: '异步任务',
    nativePreview: '否',
    cancellable: '按 Profile 声明'
  },
  'multipart-images': {
    operations: '生成、编辑、局部重绘',
    sizeMode: '精确像素',
    formats: 'PNG、JPEG、WebP',
    maxCount: '10',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  },
  'sync-openai-images-v1': {
    operations: '生成',
    sizeMode: '精确像素',
    formats: 'PNG、JPEG、WebP',
    maxCount: '10',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  },
  'async-json-image-task-v1': {
    operations: '生成',
    sizeMode: '宽高比 / 分辨率',
    formats: 'PNG、JPEG、WebP',
    maxCount: '4',
    lifecycle: '异步任务',
    nativePreview: '否',
    cancellable: '否'
  },
  'async-upload-reference-image-task-v1': {
    operations: '生成、编辑',
    sizeMode: '宽高比 / 分辨率',
    formats: 'PNG、JPEG、WebP',
    maxCount: '4',
    lifecycle: '异步任务',
    nativePreview: '否',
    cancellable: '否'
  },
  'multipart-image-edit-v1': {
    operations: '编辑',
    sizeMode: '精确像素',
    formats: 'PNG、JPEG、WebP',
    maxCount: '10',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  },
  'gemini-native-images-v1': {
    operations: '生成、编辑',
    sizeMode: '宽高比 / 分辨率',
    formats: 'PNG、JPEG',
    maxCount: '4',
    lifecycle: '同步',
    nativePreview: '否',
    cancellable: '否'
  }
}

const IMAGE_OPERATION_LABELS: Record<string, string> = {
  generate: '生成',
  edit: '编辑',
  inpaint: '局部重绘',
  variation: '变体'
}

const IMAGE_FORMAT_LABELS: Record<string, string> = {
  png: 'PNG',
  jpeg: 'JPEG',
  webp: 'WebP'
}

function imageSizeModeLabel(mode: string): string {
  if (mode === 'exact') return '精确像素'
  if (mode === 'ratio') return '宽高比'
  if (mode === 'resolution') return '分辨率'
  return '省略'
}

function imageLifecycleLabel(mode: string): string {
  if (mode === 'async') return '异步任务'
  if (mode === 'stream') return '流式'
  return '同步'
}

export function defaultImageProfileId(
  provider: Partial<AiProviderConfig>
): Exclude<AiImageProfileOption, 'custom'> | 'custom' {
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
      return provider.type === 'custom' || provider.id === 'custom'
        ? 'custom'
        : 'openai-compatible-images'
  }
}

export function resolveImageProfileOption(
  provider: Partial<AiProviderConfig>
): AiImageProfileOption | 'legacy-openai-compatible' | 'auto' {
  const profileId = provider.images?.profileId
  if (profileId === 'legacy-openai-compatible') return profileId
  if (
    profileId &&
    IMAGE_PROFILE_OPTIONS.includes(
      profileId as AiImageProfileOption
    )
  ) {
    return profileId as AiImageProfileOption
  }
  return profileId ? 'custom' : 'auto'
}

export function imageProfilePatch(
  provider: Partial<AiProviderConfig>,
  option: AiImageProfileOption | 'auto'
): Partial<AiProviderConfig> {
  if (option === 'auto') {
    return {
      images: undefined,
      imageSizeFormat: undefined,
      imageEditTransport: undefined,
      imageUploadsURL: undefined
    }
  }
  return {
    images: {
      ...provider.images,
      profileId: option
    }
  }
}

export function getImageProfileSummary(
  provider: Partial<AiProviderConfig>
): AiImageProfileSummary {
  const selectedOption = resolveImageProfileOption(provider)
  const selected =
    selectedOption === 'auto'
      ? defaultImageProfileId(provider)
      : selectedOption
  const hasOverrides = Boolean(
    provider.images?.capabilityOverrides
  )
  if (
    selected === 'custom' ||
    selected === 'legacy-openai-compatible'
  ) {
    const legacy = selected === 'legacy-openai-compatible'
    return {
      operations: legacy ? '生成、编辑' : '由自定义 Profile 声明',
      sizeMode:
        provider.imageSizeFormat === 'ratio'
          ? '宽高比'
          : provider.imageSizeFormat === 'omit'
            ? '省略'
            : legacy
              ? '精确像素'
              : '由自定义 Profile 声明',
      formats: legacy
        ? '由服务响应决定'
        : '由自定义 Profile 声明',
      maxCount: legacy ? '按旧配置' : '由自定义 Profile 声明',
      lifecycle: legacy ? '按旧网关配置' : '由自定义 Profile 声明',
      nativePreview: '按 Profile 声明',
      cancellable: '按 Profile 声明',
      capabilitySource: legacy ? '旧配置迁移' : '自定义 Profile',
      requiresConfirmation: true
    }
  }
  const base = IMAGE_PROFILE_SUMMARIES[selected]
  const overrides = provider.images?.capabilityOverrides
  return {
    operations: overrides?.operations
      ? overrides.operations
          .map((operation) => IMAGE_OPERATION_LABELS[operation] || operation)
          .join('、')
      : base.operations,
    sizeMode: overrides?.output?.sizeMode
      ? imageSizeModeLabel(overrides.output.sizeMode)
      : base.sizeMode,
    formats: overrides?.output?.formats
      ? overrides.output.formats
          .map((format) => IMAGE_FORMAT_LABELS[format] || format)
          .join('、')
      : base.formats,
    maxCount:
      overrides?.output?.maxCount === undefined
        ? base.maxCount
        : String(overrides.output.maxCount),
    lifecycle: overrides?.lifecycle?.mode
      ? imageLifecycleLabel(overrides.lifecycle.mode)
      : base.lifecycle,
    nativePreview:
      overrides?.lifecycle?.nativePreview === undefined
        ? base.nativePreview
        : overrides.lifecycle.nativePreview
          ? '是'
          : '否',
    cancellable:
      overrides?.lifecycle?.cancellable === undefined
        ? base.cancellable
        : overrides.lifecycle.cancellable
          ? '是'
          : '否',
    capabilitySource: hasOverrides ? 'Provider 覆盖' : '内置 Profile',
    requiresConfirmation: false
  }
}

export interface AiImageProtocolSummary {
  status: 'matched' | 'explicit' | 'unresolved' | 'conflict'
  modelName: string
  modalities: string
  lifecycle: string
  operations: string
  profile: string
  source: string
  matchedBindingId?: string
  reasons: string[]
}

const DETERMINISTIC_BUILTIN_PROVIDER_TYPES = new Set([
  'openai',
  'azure',
  'azure-openai',
  'google',
  'gemini'
])

function imageModalitiesLabel(model?: AiModel): string {
  const input = model?.modalities?.input || []
  const output = model?.modalities?.output || []
  if (input.length === 0 && output.length === 0) {
    return '模型目录未声明'
  }
  return `输入 ${input.join('、') || '未声明'} / 输出 ${output.join('、') || '未声明'}`
}

export function getImageProtocolSummary(
  provider: Partial<AiProviderConfig> | null,
  model?: AiModel,
  description?: AiImageProviderDescription,
  describeError?: string
): AiImageProtocolSummary {
  if (!provider) {
    return {
      status: 'unresolved',
      modelName: '未选择',
      modalities: '模型目录未声明',
      lifecycle: '等待识别',
      operations: '等待识别',
      profile: '等待识别',
      source: '运行时协议目录',
      reasons: ['provider_not_selected']
    }
  }

  const explicitProfileId = provider.images?.profileId
  const resolution = description?.resolution
  const reasons = [
    ...(resolution?.unresolvedReasons || []),
    ...(describeError ? [describeError] : [])
  ]
  const providerType = String(provider.type || provider.id).toLowerCase()
  const status: AiImageProtocolSummary['status'] = explicitProfileId
    ? 'explicit'
    : reasons.includes('binding_conflict')
      ? 'conflict'
      : resolution?.matchedBindingId ||
          (description &&
            DETERMINISTIC_BUILTIN_PROVIDER_TYPES.has(providerType))
        ? 'matched'
        : 'unresolved'
  const fallback = getImageProfileSummary(provider)
  const operations = description
    ? description.capabilities.operations
        .map(
          (operation) =>
            IMAGE_OPERATION_LABELS[operation] || operation
        )
        .join('、')
    : fallback.operations
  const lifecycle = description
    ? imageLifecycleLabel(description.capabilities.lifecycle.mode)
    : fallback.lifecycle
  const profile = description
    ? `${description.profile.id}@${description.profile.version}`
    : explicitProfileId || '等待自动识别'
  const source = explicitProfileId
    ? '用户显式配置'
    : resolution?.matchedBindingId
      ? '签名协议目录'
      : status === 'matched'
        ? '内置供应商协议'
        : '运行时协议目录'

  return {
    status,
    modelName:
      model?.label || model?.id || description?.model ||
      provider.defaultModel || '未选择图片模型',
    modalities: imageModalitiesLabel(model),
    lifecycle,
    operations: operations || '未声明',
    profile,
    source,
    ...(resolution?.matchedBindingId
      ? { matchedBindingId: resolution.matchedBindingId }
      : {}),
    reasons:
      reasons.length > 0
        ? reasons
        : status === 'unresolved'
          ? ['no_runtime_description']
          : []
  }
}

export function useImageProtocolSummary(
  provider: Partial<AiProviderConfig> | null,
  model?: AiModel
): AiImageProtocolSummary {
  const [description, setDescription] =
    useState<AiImageProviderDescription>()
  const [describeError, setDescribeError] = useState<string>()

  useEffect(() => {
    setDescription(undefined)
    setDescribeError(undefined)
    if (!provider) return

    let active = true
    const timer = window.setTimeout(() => {
      const describe =
        window.mulby?.ai?.images?.providers?.describe
      if (!describe) {
        if (active) setDescribeError('describe_api_unavailable')
        return
      }
      void describe({
        providerId: String(provider.id),
        ...(model?.id ? { model: model.id } : {})
      })
        .then((next) => {
          if (active) setDescription(next)
        })
        .catch(() => {
          if (active) setDescribeError('runtime_description_failed')
        })
    }, 900)

    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [
    provider?.id,
    provider?.type,
    provider?.baseURL,
    provider?.images?.profileId,
    provider?.images?.profileVersion,
    model?.id
  ])

  return getImageProtocolSummary(
    provider,
    model,
    description,
    describeError
  )
}

export const DEFAULT_TEMPERATURE = 0.7
export const DEFAULT_TOP_P = 1
export const DEFAULT_CONTEXT_WINDOW = 8

export const MODEL_CAPABILITIES: Array<{ type: AiModelType; label: string }> = [
  { type: 'vision', label: '视觉' },
  { type: 'reasoning', label: '推理' },
  { type: 'function_calling', label: '工具' },
  { type: 'web_search', label: '联网' },
  { type: 'embedding', label: '嵌入' },
  { type: 'rerank', label: '重排' }
]

export const classNames = {
  cardClass: 'rounded-[24px] border border-slate-200/80 bg-white p-6 dark:border-slate-800/80 dark:bg-slate-900',
  cardClassTight: 'rounded-[24px] border border-slate-200/80 bg-white p-5 dark:border-slate-800/80 dark:bg-slate-900',
  pillClass: 'rounded-full border border-slate-200 bg-white px-3 py-1 text-xs text-slate-600 shadow-sm transition hover:border-slate-300 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300 dark:hover:text-white disabled:cursor-not-allowed disabled:opacity-50',
  primaryPillClass: 'rounded-full border border-slate-900 bg-slate-900 px-3 py-1 text-xs text-white shadow-sm transition dark:border-white dark:bg-white dark:text-slate-900 disabled:cursor-not-allowed disabled:opacity-60',
  actionButtonClass: 'rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-700 transition hover:border-slate-300 hover:text-slate-900 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200 disabled:cursor-not-allowed disabled:opacity-50',
  inputClass: 'w-full rounded-2xl border border-slate-200 bg-white px-4 py-2 text-sm text-slate-700 shadow-sm outline-none transition focus:border-slate-300 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200',
  miniInputClass: 'w-24 rounded-2xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 shadow-sm outline-none transition focus:border-slate-300 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200',
  tipWrapClass: 'relative inline-flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400 group',
  tipBubbleClass: 'pointer-events-none absolute left-1/2 top-full z-10 mt-2 w-56 -translate-x-1/2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-[11px] text-slate-600 opacity-0 shadow-lg transition group-hover:opacity-100 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300'
} as const

export interface ProviderListEntry {
  provider: AiProviderConfig
  index: number
}

export function getProviderTypeOptions(currentType?: string): string[] {
  const normalized = String(currentType || '').trim().toLowerCase()
  const base = [...PROVIDER_TYPE_OPTIONS]
  if (!normalized || base.includes(normalized)) return base
  return [normalized, ...base]
}

export function serializeApiKeys(keys: string[]): string {
  return keys
    .map((key) => key.trim())
    .filter(Boolean)
    .map((key) => key.replace(/,/g, '\\,'))
    .join(',')
}

export function formatNumber(value?: number): string {
  return value === undefined || Number.isNaN(value) ? '' : String(value)
}

export function parseOptionalNumber(value: string): number | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : undefined
}

export function formatStopSequences(value?: string[]): string {
  return value && value.length > 0 ? value.join('\n') : ''
}

export function parseStopSequences(value: string): string[] | undefined {
  const items = value
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  return items.length > 0 ? items : undefined
}

export function formatEndpointTypes(value?: AiEndpointType[]): string {
  return value && value.length > 0 ? value.join(', ') : ''
}

export function parseEndpointTypes(value: string): AiEndpointType[] | undefined {
  const allowed = new Set<AiEndpointType>(ENDPOINT_TYPE_OPTIONS)
  const items = value
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter((item): item is AiEndpointType => allowed.has(item as AiEndpointType))
  return items.length > 0 ? Array.from(new Set(items)) : undefined
}

export function Switch({
  checked,
  onChange,
  disabled = false,
  ariaLabel = '切换开关'
}: {
  checked: boolean
  onChange: () => void
  disabled?: boolean
  ariaLabel?: string
}) {
  return (
    <button
      type="button"
      className={`relative h-6 w-11 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 ${checked ? 'bg-blue-500' : 'bg-gray-300 dark:bg-gray-600'}`}
      onClick={onChange}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-pressed={checked}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5' : ''}`}
      />
    </button>
  )
}

export function getModelCapabilityState(
  model: { id: string; capabilities?: AiModelCapability[] },
  type: AiModelType,
  inferredCapabilities: Record<string, Set<AiModelType>>
): boolean {
  const caps = model.capabilities || []
  const item = caps.find((cap) => cap.type === type)
  if (item) {
    return item.isUserSelected !== false
  }
  const inferred = inferredCapabilities[model.id]
  if (inferred) {
    return inferred.has(type)
  }
  return false
}

export function isCapabilityAuto(model: { capabilities?: AiModelCapability[] }, type: AiModelType): boolean {
  const caps = model.capabilities || []
  const item = caps.find((cap) => cap.type === type)
  return !item
}
