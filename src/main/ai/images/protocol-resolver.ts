/**
 * 确定性图片协议 binding 匹配与冲突诊断（设计文档 §3.3）。
 *
 * 规则（全部为结构化比较，不做 contains/fuzzy）：
 *   - Origin 用 `URL.origin` 规范化比较；`*.example.com` 通配只在标签边界匹配；
 *     basePathPrefixes 按路径 segment 边界比较。
 *   - providerModelIds 只做 trim/lowercase、路径末段和 `-<6~8 位日期>` 后缀候选的相等比较；
 *     exactProviderModelIds 只与原始 providerModelId 的 trim/lowercase 完整相等。
 *   - canonical/family/models.dev provider/模态条件仅在 models.dev 身份确定性命中
 *     （exact-provider-model / unique-alias）时参与匹配；ambiguous/none 一律不满足。
 *   - 每个 binding 声明的全部条件必须同时满足（AND）；specificity 为结构化 tuple，
 *     分数相同但 profile/override 不同即目录冲突，绝不静默选择。
 */
import type { AiProviderConfig } from '../../../shared/types/ai'
import type { AiImageProtocolBinding } from './provider-profile'

export type BindingScore = readonly [
  origin: 0 | 1 | 2,
  model: 0 | 1 | 2,
  identity: 0 | 1 | 2,
  modality: 0 | 1,
  conditionCount: number
]

export function compareScore(left: BindingScore, right: BindingScore): number {
  for (let index = 0; index < left.length; index += 1) {
    const delta = left[index] - right[index]
    if (delta !== 0) return delta
  }
  return 0
}

export interface ImageProtocolIdentityInput {
  match?: 'exact-provider-model' | 'unique-alias' | 'ambiguous' | 'none'
  providerModelId?: string
  modelsDevProviderId?: string
  canonicalModelId?: string
  family?: string
  modalities?: { input?: string[]; output?: string[] }
  candidates?: string[]
}

export interface ResolveImageProtocolBindingInput {
  provider: AiProviderConfig
  providerModelId?: string
  identity?: ImageProtocolIdentityInput
  bindings: AiImageProtocolBinding[]
}

export interface ImageProtocolBindingCandidate {
  bindingId: string
  profileId: string
  matched: boolean
  score: BindingScore
  reason: string
}

export interface ImageProtocolResolutionDiagnostic {
  providerId: string
  configuredOrigin: string
  providerModelId: string
  canonicalModelId?: string
  modelsDevProviderId?: string
  matchedBindingId?: string
  profileId?: string
  profileVersion?: string
  capabilitySources: Record<string, string>
  candidates: ImageProtocolBindingCandidate[]
  unresolvedReasons: string[]
}

export interface ImageProtocolBindingResolution {
  binding?: AiImageProtocolBinding
  diagnostic: ImageProtocolResolutionDiagnostic
}

const DATE_SUFFIX = /-\d{6,8}$/

function normalizeId(value: string): string {
  return value.trim().toLowerCase()
}

/** 模型 ID 候选形态：规范化全名、路径末段、去日期后缀。仅相等比较，不做包含匹配。 */
function modelIdCandidates(value: string): string[] {
  const normalized = normalizeId(value)
  if (!normalized) return []
  const bare = normalized.slice(normalized.lastIndexOf('/') + 1)
  const candidates = [
    normalized,
    bare,
    normalized.replace(DATE_SUFFIX, ''),
    bare.replace(DATE_SUFFIX, '')
  ]
  return candidates.filter(
    (candidate, index) =>
      candidate && candidates.indexOf(candidate) === index
  )
}

/** binding 声明值（trim/lowercase）与任一实际值的候选形态相等即命中。 */
function modelIdListMatches(
  patterns: string[],
  values: string[]
): boolean {
  const candidates = new Set(values.flatMap(modelIdCandidates))
  if (!candidates.size) return false
  return patterns.some((pattern) => candidates.has(normalizeId(pattern)))
}

function parseUrl(value?: string): URL | undefined {
  if (!value) return undefined
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/**
 * Origin 模式匹配：完整 Origin 经 `URL.origin` 规范化后比较；
 * `*.example.com` 只在标签边界匹配（必须至少多一个 label）。
 */
export function originPatternMatches(
  pattern: string,
  url: string
): boolean {
  const parsed = parseUrl(url)
  if (!parsed) return false
  const trimmed = pattern.trim()
  if (trimmed.startsWith('*.')) {
    const suffix = trimmed.slice(2).toLowerCase()
    if (!suffix) return false
    return parsed.hostname.toLowerCase().endsWith(`.${suffix}`)
  }
  const patternOrigin = parseUrl(trimmed)?.origin
  return patternOrigin !== undefined && patternOrigin === parsed.origin
}

/** 路径前缀按 segment 边界比较：`/v1` 匹配 `/v1`、`/v1/...`，不匹配 `/v1beta`。 */
function basePathPrefixMatches(prefix: string, pathname: string): boolean {
  const trimmed = prefix.trim()
  const normalized =
    trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
  if (!normalized.startsWith('/')) return false
  if (normalized === '/') return true
  return pathname === normalized || pathname.startsWith(`${normalized}/`)
}

interface EvaluatedBinding {
  binding: AiImageProtocolBinding
  matched: boolean
  score: BindingScore
  reason: string
}

interface MatchContext {
  providerType: string
  baseURL?: string
  pathname?: string
  providerModelId?: string
  identity?: ImageProtocolIdentityInput
}

function evaluateBinding(
  binding: AiImageProtocolBinding,
  context: MatchContext
): EvaluatedBinding {
  const match = binding.match
  const failures: string[] = []
  let conditionCount = 0
  let originScore: 0 | 1 | 2 = 0
  let modelScore: 0 | 1 | 2 = 0
  let identityScore: 0 | 1 | 2 = 0
  let modalityScore: 0 | 1 = 0

  if (match.origins?.length) {
    conditionCount += 1
    let exact = false
    let wildcard = false
    for (const pattern of match.origins) {
      if (
        !context.baseURL ||
        !originPatternMatches(pattern, context.baseURL)
      ) {
        continue
      }
      if (pattern.trim().startsWith('*.')) wildcard = true
      else exact = true
    }
    if (exact) originScore = 2
    else if (wildcard) originScore = 1
    else failures.push('origin_mismatch')
  }

  if (match.basePathPrefixes?.length) {
    conditionCount += 1
    const pathname = context.pathname
    if (
      pathname &&
      match.basePathPrefixes.some((prefix) =>
        basePathPrefixMatches(prefix, pathname)
      )
    ) {
      if (originScore === 0) originScore = 1
    } else {
      failures.push('path_mismatch')
    }
  }

  if (match.modelsDevProviderIds?.length) {
    conditionCount += 1
    const modelsDevProviderId = context.identity?.modelsDevProviderId
    if (
      modelsDevProviderId &&
      match.modelsDevProviderIds.some(
        (candidate) => normalizeId(candidate) === normalizeId(modelsDevProviderId)
      )
    ) {
      identityScore = 2
    } else {
      failures.push('modelsdev_provider_mismatch')
    }
  }

  if (match.providerTypes?.length) {
    conditionCount += 1
    if (
      match.providerTypes.some(
        (candidate) => normalizeId(candidate) === context.providerType
      )
    ) {
      if (identityScore < 1) identityScore = 1
    } else {
      failures.push('provider_type_mismatch')
    }
  }

  if (match.providerModelIds?.length) {
    conditionCount += 1
    if (
      context.providerModelId &&
      modelIdListMatches(match.providerModelIds, [context.providerModelId])
    ) {
      modelScore = 2
    } else {
      failures.push('model_mismatch')
    }
  }

  if (match.exactProviderModelIds?.length) {
    conditionCount += 1
    const providerModelId = context.providerModelId
      ? normalizeId(context.providerModelId)
      : undefined
    if (
      providerModelId &&
      match.exactProviderModelIds.some(
        (candidate) => normalizeId(candidate) === providerModelId
      )
    ) {
      modelScore = 2
    } else {
      failures.push('exact_model_mismatch')
    }
  }

  if (match.canonicalModelIds?.length) {
    conditionCount += 1
    const values = [
      context.identity?.canonicalModelId,
      ...(context.identity?.candidates ?? [])
    ].filter((value): value is string => Boolean(value))
    if (modelIdListMatches(match.canonicalModelIds, values)) {
      if (modelScore < 1) modelScore = 1
    } else {
      failures.push('canonical_mismatch')
    }
  }

  if (match.modelAliases?.length) {
    conditionCount += 1
    if (
      context.providerModelId &&
      modelIdListMatches(match.modelAliases, [context.providerModelId])
    ) {
      if (modelScore < 1) modelScore = 1
    } else {
      failures.push('alias_mismatch')
    }
  }

  if (match.families?.length) {
    conditionCount += 1
    const family = context.identity?.family
    if (
      family &&
      match.families.some(
        (candidate) => normalizeId(candidate) === normalizeId(family)
      )
    ) {
      if (modelScore < 1) modelScore = 1
    } else {
      failures.push('family_mismatch')
    }
  }

  if (
    match.requiresInputModalities?.length ||
    match.requiresOutputModalities?.length
  ) {
    const inputModalities = new Set(
      (context.identity?.modalities?.input ?? []).map(normalizeId)
    )
    const outputModalities = new Set(
      (context.identity?.modalities?.output ?? []).map(normalizeId)
    )
    let satisfied = true
    if (match.requiresInputModalities?.length) {
      conditionCount += 1
      satisfied =
        satisfied &&
        match.requiresInputModalities.every((modality) =>
          inputModalities.has(normalizeId(modality))
        )
    }
    if (match.requiresOutputModalities?.length) {
      conditionCount += 1
      satisfied =
        satisfied &&
        match.requiresOutputModalities.every((modality) =>
          outputModalities.has(normalizeId(modality))
        )
    }
    if (satisfied) modalityScore = 1
    else failures.push('modality_mismatch')
  }

  const matched = failures.length === 0 && conditionCount > 0
  return {
    binding,
    matched,
    score: [
      originScore,
      modelScore,
      identityScore,
      modalityScore,
      matched ? conditionCount : 0
    ],
    reason: matched ? 'matched' : failures[0] ?? 'no_conditions'
  }
}

/** 递归按 key 排序，用于确定性比较两个 binding 的结果是否等价。 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalize(record[key])])
    )
  }
  return value
}

function outcomeKey(binding: AiImageProtocolBinding): string {
  return JSON.stringify(
    canonicalize({
      profileId: binding.profileId,
      profileVersion: binding.profileVersion,
      canonicalModelId: binding.canonicalModelId,
      endpointOverrides: binding.endpointOverrides,
      capabilityOverrides: binding.capabilityOverrides,
      requestOverrides: binding.requestOverrides,
      responseOverrides: binding.responseOverrides
    })
  )
}

/**
 * 在所有声明条件满足的 binding 中按 specificity tuple 选优。
 * 无匹配返回 'no_matching_binding'；同分且结果不同返回 'binding_conflict'；
 * 同分但结果等价时按 binding id 确定性取第一个（不算冲突）。
 */
export function resolveImageProtocolBinding(
  input: ResolveImageProtocolBindingInput
): ImageProtocolBindingResolution {
  const { provider } = input
  const parsed = parseUrl(provider.baseURL)
  const identity =
    input.identity &&
    (input.identity.match === 'exact-provider-model' ||
      input.identity.match === 'unique-alias')
      ? input.identity
      : undefined
  const context: MatchContext = {
    providerType: normalizeId(provider.type || provider.id),
    baseURL: provider.baseURL,
    pathname: parsed?.pathname,
    providerModelId: input.providerModelId,
    identity
  }

  const evaluated = input.bindings.map((binding) =>
    evaluateBinding(binding, context)
  )
  evaluated.sort((left, right) => {
    if (left.matched !== right.matched) return left.matched ? -1 : 1
    const delta = compareScore(right.score, left.score)
    if (delta !== 0) return delta
    if (left.binding.id < right.binding.id) return -1
    if (left.binding.id > right.binding.id) return 1
    return 0
  })

  const unresolvedReasons: string[] = []
  let resolved: AiImageProtocolBinding | undefined
  const winners = evaluated.filter((candidate) => candidate.matched)
  const top = winners[0]
  if (!top) {
    unresolvedReasons.push('no_matching_binding')
  } else {
    const tied = winners.filter(
      (candidate) => compareScore(candidate.score, top.score) === 0
    )
    const outcomes = new Set(
      tied.map((candidate) => outcomeKey(candidate.binding))
    )
    if (outcomes.size > 1) {
      unresolvedReasons.push('binding_conflict')
    } else {
      resolved = tied[0]?.binding
    }
  }

  const diagnostic: ImageProtocolResolutionDiagnostic = {
    providerId: provider.id,
    configuredOrigin: parsed?.origin ?? '',
    providerModelId: input.providerModelId ?? '',
    canonicalModelId: identity?.canonicalModelId,
    modelsDevProviderId: identity?.modelsDevProviderId,
    matchedBindingId: resolved?.id,
    profileId: resolved?.profileId,
    profileVersion: resolved?.profileVersion,
    capabilitySources: {},
    candidates: evaluated.map((candidate) => ({
      bindingId: candidate.binding.id,
      profileId: candidate.binding.profileId,
      matched: candidate.matched,
      score: candidate.score,
      reason: candidate.reason
    })),
    unresolvedReasons
  }
  return { binding: resolved, diagnostic }
}
