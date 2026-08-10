/**
 * models.dev v2 规范化目录（纯函数模块，shared 层可用）。
 *
 * 输入 models.dev 的 api.json（provider → models 树）与 models.json（规范模型表）
 * 原始对象，输出白名单规范化后的 ModelsDevCatalogSnapshotV2：
 *   - 只复制下方类型声明的字段，weights / benchmarks / 未知字段与函数形态一律忽略；
 *   - 模型键统一为 `${providerId}/${providerModelId}`（小写规范化）；
 *   - aliases 索引把"provider 前缀 / 路径段 / 大小写 / 日期后缀"等写法映射到模型键。
 *
 * 身份解析 resolveModelsDevIdentity() 是确定性的：
 *   先查 providerInstanceId/providerModelId 精确键，再查唯一 alias；
 *   多个候选返回 ambiguous，绝不自行选择，也不做模糊匹配。
 *
 * 不变量：模型别名只能生成候选身份，不能凭别名输出图片协议 Profile。
 */

export type ModelsDevModality =
  | 'text'
  | 'image'
  | 'audio'
  | 'video'
  | 'pdf'

export interface ModelsDevProviderDescriptor {
  id: string
  name: string
  npm?: string
  api?: string
  doc?: string
  env?: string[]
}

export interface ModelsDevModelDescriptor {
  providerId: string
  providerModelId: string
  canonicalModelId?: string
  name: string
  description?: string
  family?: string
  modalities: {
    input: ModelsDevModality[]
    output: ModelsDevModality[]
  }
  capabilities: {
    attachment?: boolean
    reasoning?: boolean
    reasoningOptions?: unknown[]
    toolCall?: boolean
    structuredOutput?: boolean
    temperature?: boolean
    interleaved?: boolean | { field?: string }
  }
  limits?: {
    context?: number
    input?: number
    output?: number
  }
  cost?: {
    input?: number
    output?: number
    reasoning?: number
    cacheRead?: number
    cacheWrite?: number
    inputAudio?: number
    outputAudio?: number
    contextOver200k?: unknown
    tiers?: unknown
  }
  status?: 'alpha' | 'beta' | 'deprecated'
  experimental?: boolean
  knowledge?: string
  releaseDate?: string
  lastUpdated?: string
  openWeights?: boolean
}

export interface ModelsDevCatalogSnapshotV2 {
  schemaVersion: 2
  source: {
    api: string
    models: string
  }
  generatedAt: string
  providers: Record<string, ModelsDevProviderDescriptor>
  models: Record<string, ModelsDevModelDescriptor>
  aliases: Record<string, string[]>
}

export interface ModelsDevIdentity {
  match: 'exact-provider-model' | 'unique-alias' | 'none' | 'ambiguous'
  providerModelId: string
  modelsDevProviderId?: string
  canonicalModelId?: string
  family?: string
  modalities?: ModelsDevModelDescriptor['modalities']
  candidates: string[]
}

export interface NormalizeModelsDevCatalogInput {
  /** models.dev api.json 解析后的原始对象（providerId → provider） */
  api: unknown
  /** models.dev models.json 解析后的原始对象（canonicalModelId → model） */
  models: unknown
  /** 快照生成时间（ISO 字符串），由调用方提供 */
  generatedAt: string
  /** 数据来源 URL，缺省为 models.dev 官方地址 */
  source?: {
    api?: string
    models?: string
  }
}

export interface ModelsDevIdentityQuery {
  /** Mulby 模型 ID，形如 `providerInstanceId:provider/model-id`（前缀可缺省） */
  mulbyModelId: string
  providerInstanceId?: string
  providerType?: string
}

const DEFAULT_SOURCE_API = 'https://models.dev/api.json'
const DEFAULT_SOURCE_MODELS = 'https://models.dev/models.json'

const KNOWN_MODALITIES = new Set<ModelsDevModality>([
  'text',
  'image',
  'audio',
  'video',
  'pdf'
])

const KNOWN_STATUSES = new Set(['alpha', 'beta', 'deprecated'])

function normalizeId(value: string): string {
  return value.trim().toLowerCase()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0
  )
  return items.length > 0 ? items : undefined
}

function asModalities(value: unknown): ModelsDevModality[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is ModelsDevModality =>
    KNOWN_MODALITIES.has(item as ModelsDevModality)
  )
}

function asStatus(
  value: unknown
): ModelsDevModelDescriptor['status'] | undefined {
  return typeof value === 'string' && KNOWN_STATUSES.has(value)
    ? (value as ModelsDevModelDescriptor['status'])
    : undefined
}

function asInterleaved(
  value: unknown
): boolean | { field?: string } | undefined {
  if (typeof value === 'boolean') return value
  if (isRecord(value)) {
    const field = asString(value.field)
    return field ? { field } : {}
  }
  return undefined
}

/** 规范化后用于别名索引与精确键的模型 ID 形态集合。 */
function modelAliases(providerId: string, modelId: string): string[] {
  const normalized = normalizeId(modelId)
  const bare = normalized.slice(normalized.lastIndexOf('/') + 1)
  const withoutDate = normalized.replace(/-\d{6,8}$/, '')
  const bareWithoutDate = bare.replace(/-\d{6,8}$/, '')
  return [
    `${normalizeId(providerId)}/${normalized}`,
    normalized,
    bare,
    withoutDate,
    bareWithoutDate
  ].filter((value, index, values) => value && values.indexOf(value) === index)
}

function normalizeProvider(
  key: string,
  raw: unknown
): ModelsDevProviderDescriptor | undefined {
  if (!isRecord(raw)) return undefined
  const id = normalizeId(asString(raw.id) ?? key)
  const name = asString(raw.name)
  if (!id || !name) return undefined
  const descriptor: ModelsDevProviderDescriptor = { id, name }
  const npm = asString(raw.npm)
  if (npm) descriptor.npm = npm
  const api = asString(raw.api)
  if (api) descriptor.api = api
  const doc = asString(raw.doc)
  if (doc) descriptor.doc = doc
  const env = asStringArray(raw.env)
  if (env) descriptor.env = env
  return descriptor
}

function normalizeModel(
  providerId: string,
  modelKey: string,
  raw: unknown
): ModelsDevModelDescriptor | undefined {
  if (!isRecord(raw)) return undefined
  const providerModelId = normalizeId(modelKey)
  if (!providerModelId) return undefined

  const modalitiesRaw = isRecord(raw.modalities) ? raw.modalities : {}
  const descriptor: ModelsDevModelDescriptor = {
    providerId,
    providerModelId,
    name: asString(raw.name) ?? providerModelId,
    modalities: {
      input: asModalities(modalitiesRaw.input),
      output: asModalities(modalitiesRaw.output)
    },
    capabilities: {}
  }

  const description = asString(raw.description)
  if (description) descriptor.description = description
  const family = asString(raw.family)
  if (family) descriptor.family = family

  const attachment = asBoolean(raw.attachment)
  if (attachment !== undefined) descriptor.capabilities.attachment = attachment
  const reasoning = asBoolean(raw.reasoning)
  if (reasoning !== undefined) descriptor.capabilities.reasoning = reasoning
  if (Array.isArray(raw.reasoning_options)) {
    descriptor.capabilities.reasoningOptions = [...raw.reasoning_options]
  }
  const toolCall = asBoolean(raw.tool_call)
  if (toolCall !== undefined) descriptor.capabilities.toolCall = toolCall
  const structuredOutput = asBoolean(raw.structured_output)
  if (structuredOutput !== undefined) {
    descriptor.capabilities.structuredOutput = structuredOutput
  }
  const temperature = asBoolean(raw.temperature)
  if (temperature !== undefined) descriptor.capabilities.temperature = temperature
  const interleaved = asInterleaved(raw.interleaved)
  if (interleaved !== undefined) descriptor.capabilities.interleaved = interleaved

  if (isRecord(raw.limit)) {
    const limits: NonNullable<ModelsDevModelDescriptor['limits']> = {}
    const context = asNumber(raw.limit.context)
    if (context !== undefined) limits.context = context
    const input = asNumber(raw.limit.input)
    if (input !== undefined) limits.input = input
    const output = asNumber(raw.limit.output)
    if (output !== undefined) limits.output = output
    if (Object.keys(limits).length > 0) descriptor.limits = limits
  }

  if (isRecord(raw.cost)) {
    const cost: NonNullable<ModelsDevModelDescriptor['cost']> = {}
    const numericFields: Array<[string, keyof typeof cost]> = [
      ['input', 'input'],
      ['output', 'output'],
      ['reasoning', 'reasoning'],
      ['cache_read', 'cacheRead'],
      ['cache_write', 'cacheWrite'],
      ['input_audio', 'inputAudio'],
      ['output_audio', 'outputAudio']
    ]
    for (const [upstreamKey, field] of numericFields) {
      const value = asNumber(raw.cost[upstreamKey])
      if (value !== undefined) cost[field] = value
    }
    if (raw.cost.context_over_200k !== undefined) {
      cost.contextOver200k = raw.cost.context_over_200k
    }
    if (raw.cost.tiers !== undefined) cost.tiers = raw.cost.tiers
    if (Object.keys(cost).length > 0) descriptor.cost = cost
  }

  const status = asStatus(raw.status)
  if (status) descriptor.status = status
  const experimental = asBoolean(raw.experimental)
  if (experimental !== undefined) descriptor.experimental = experimental
  const knowledge = asString(raw.knowledge)
  if (knowledge) descriptor.knowledge = knowledge
  const releaseDate = asString(raw.release_date)
  if (releaseDate) descriptor.releaseDate = releaseDate
  const lastUpdated = asString(raw.last_updated)
  if (lastUpdated) descriptor.lastUpdated = lastUpdated

  return descriptor
}

/**
 * 建立 models.json 规范模型表的别名索引（canonicalModelId 列表），
 * 用于把 api.json 里的 provider 模型确定性地链接到规范模型：
 * 仅当别名恰好唯一命中时设置 canonicalModelId / openWeights，多命中不链接。
 */
function buildCanonicalAliasIndex(models: unknown): {
  byAlias: Map<string, string[]>
  records: Map<string, Record<string, unknown>>
} {
  const byAlias = new Map<string, string[]>()
  const records = new Map<string, Record<string, unknown>>()
  if (!isRecord(models)) return { byAlias, records }
  for (const [key, raw] of Object.entries(models)) {
    if (!isRecord(raw)) continue
    const canonicalId = normalizeId(asString(raw.id) ?? key)
    if (!canonicalId) continue
    records.set(canonicalId, raw)
    for (const alias of modelAliases('', canonicalId)) {
      if (alias.startsWith('/')) continue
      const existing = byAlias.get(alias)
      if (existing) {
        if (!existing.includes(canonicalId)) existing.push(canonicalId)
      } else {
        byAlias.set(alias, [canonicalId])
      }
    }
  }
  return { byAlias, records }
}

export function normalizeModelsDevCatalog(
  input: NormalizeModelsDevCatalogInput
): ModelsDevCatalogSnapshotV2 {
  const providers: Record<string, ModelsDevProviderDescriptor> = {}
  const models: Record<string, ModelsDevModelDescriptor> = {}
  const aliases: Record<string, string[]> = {}
  const canonicalIndex = buildCanonicalAliasIndex(input.models)

  if (isRecord(input.api)) {
    for (const [providerKey, rawProvider] of Object.entries(input.api)) {
      if (!isRecord(rawProvider)) continue
      const provider = normalizeProvider(providerKey, rawProvider)
      if (!provider) continue
      providers[provider.id] = provider
      if (!isRecord(rawProvider.models)) continue

      for (const [modelKey, rawModel] of Object.entries(rawProvider.models)) {
        const model = normalizeModel(provider.id, modelKey, rawModel)
        if (!model) continue

        const canonicalMatches = new Set<string>()
        for (const alias of modelAliases(provider.id, model.providerModelId)) {
          if (alias.startsWith('/')) continue
          for (const canonicalId of canonicalIndex.byAlias.get(alias) ?? []) {
            canonicalMatches.add(canonicalId)
          }
        }
        if (canonicalMatches.size === 1) {
          const canonicalId = [...canonicalMatches][0]
          model.canonicalModelId = canonicalId
          const canonicalRaw = canonicalIndex.records.get(canonicalId)
          const openWeights = canonicalRaw
            ? asBoolean(canonicalRaw.open_weights)
            : undefined
          if (openWeights !== undefined) model.openWeights = openWeights
        }

        const key = `${provider.id}/${model.providerModelId}`
        models[key] = model
        for (const alias of modelAliases(provider.id, model.providerModelId)) {
          if (alias.startsWith('/')) continue
          const existing = aliases[alias]
          if (existing) {
            if (!existing.includes(key)) existing.push(key)
          } else {
            aliases[alias] = [key]
          }
        }
      }
    }
  }

  return {
    schemaVersion: 2,
    source: {
      api: asString(input.source?.api) ?? DEFAULT_SOURCE_API,
      models: asString(input.source?.models) ?? DEFAULT_SOURCE_MODELS
    },
    generatedAt: input.generatedAt,
    providers,
    models,
    aliases
  }
}

/**
 * 确定性身份解析：
 * 1. `providerInstanceId/providerModelId` 精确键命中 → exact-provider-model；
 * 2. 否则查别名索引，唯一命中 → unique-alias，多命中 → ambiguous，零命中 → none。
 */
export function resolveModelsDevIdentity(
  snapshot: ModelsDevCatalogSnapshotV2,
  query: ModelsDevIdentityQuery
): ModelsDevIdentity {
  const raw = query.mulbyModelId.trim()
  const colon = raw.indexOf(':')
  const prefix = colon > 0 ? raw.slice(0, colon) : undefined
  const modelPart = colon > 0 ? raw.slice(colon + 1) : raw
  const providerModelId = normalizeId(modelPart)
  const providerId = normalizeId(query.providerInstanceId ?? prefix ?? '')

  const toIdentity = (
    match: ModelsDevIdentity['match'],
    candidates: string[]
  ): ModelsDevIdentity => {
    const identity: ModelsDevIdentity = { match, providerModelId, candidates }
    if (candidates.length === 1) {
      const model = snapshot.models[candidates[0]]
      if (model) {
        identity.modelsDevProviderId = model.providerId
        if (model.canonicalModelId) {
          identity.canonicalModelId = model.canonicalModelId
        }
        if (model.family) identity.family = model.family
        identity.modalities = model.modalities
      }
    }
    return identity
  }

  if (providerId && providerModelId) {
    const exactKey = `${providerId}/${providerModelId}`
    if (snapshot.models[exactKey]) {
      return toIdentity('exact-provider-model', [exactKey])
    }
  }

  if (!providerModelId) return toIdentity('none', [])

  const candidates: string[] = []
  for (const alias of modelAliases(providerId, providerModelId)) {
    if (alias.startsWith('/')) continue
    for (const key of snapshot.aliases[alias] ?? []) {
      if (!candidates.includes(key)) candidates.push(key)
    }
  }

  if (candidates.length === 1) return toIdentity('unique-alias', candidates)
  if (candidates.length > 1) return toIdentity('ambiguous', candidates)
  return toIdentity('none', [])
}
