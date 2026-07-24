import { useEffect, useState } from 'react'
import type {
  AiEndpointType,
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
): AiImageProfileOption | 'legacy-openai-compatible' {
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
  return profileId ? 'custom' : defaultImageProfileId(provider)
}

export function imageProfilePatch(
  provider: Partial<AiProviderConfig>,
  option: AiImageProfileOption
): Partial<AiProviderConfig> {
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
  const selected = resolveImageProfileOption(provider)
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

export interface ProviderModelOption {
  id: string
  label: string
}

export interface ApiKeyTestStatus {
  state: 'success' | 'error' | 'testing'
  message: string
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

export function Switch({ checked, onChange }: { checked: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      className={`relative h-6 w-11 rounded-full transition-colors ${checked ? 'bg-blue-500' : 'bg-gray-300 dark:bg-gray-600'}`}
      onClick={onChange}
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
