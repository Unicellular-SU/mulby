/**
 * 模型规格（上下文窗口 / 最大输出 token）与 models.dev 身份/能力查询。
 *
 * 数据为 models.dev v2 规范化目录（schemaVersion 2，见 shared/ai/modelsDevCatalog.ts），
 * 来源优先级（抄 opencode 的 models.dev 管线）：
 *   ① 用户在模型配置里显式覆盖的 `contextTokens`（仅覆盖上下文规格，绝不伪造 models.dev 身份）
 *   ② 新鲜磁盘缓存（userData/model-specs.cache.json，后台从 models.dev 双端点定时刷新）
 *   ③ 打包快照（src/shared/ai/data/model-specs.json，由 scripts/sync-modelsdev.mjs 生成）
 * 三者都查不到 → 返回 undefined，调用方应保守处理（不要按错的固定值激进压缩，避免误伤大窗口模型）。
 *
 * models.dev 只提供模型身份/能力元数据：不决定 sync/async、编辑通道或重试策略。
 * 仅主进程使用（依赖 electron app 路径与 fetch）。
 */
import { app } from 'electron'
import log from 'electron-log'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import bundledSnapshot from '../../shared/ai/data/model-specs.json'
import {
  normalizeModelsDevCatalog,
  resolveModelsDevIdentity
} from '../../shared/ai/modelsDevCatalog'
import type {
  ModelsDevCatalogSnapshotV2,
  ModelsDevIdentity,
  ModelsDevModality,
  ModelsDevModelDescriptor
} from '../../shared/ai/modelsDevCatalog'
import { getAiSettings } from './config'

export interface ModelSpec {
  contextTokens: number
  maxOutputTokens: number
}

/** Authoritative per-model capabilities from models.dev (undefined when unknown). */
export interface ModelDevCaps {
  reasoning: boolean
  toolCall: boolean
  vision: boolean
  imageOutput: boolean
  inputModalities: ModelsDevModality[]
  outputModalities: ModelsDevModality[]
}

const API_SOURCE_URL = process.env.MODELS_DEV_API_URL || 'https://models.dev/api.json'
const MODELS_SOURCE_URL = process.env.MODELS_DEV_MODELS_URL || 'https://models.dev/models.json'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 一天刷新一次

const EMPTY_CATALOG: ModelsDevCatalogSnapshotV2 = {
  schemaVersion: 2,
  source: { api: API_SOURCE_URL, models: MODELS_SOURCE_URL },
  generatedAt: '',
  providers: {},
  models: {},
  aliases: {}
}

/** 仅接受结构完整的 v2 目录；v1 元组表、损坏数据一律返回 undefined。 */
function asV2Catalog(value: unknown): ModelsDevCatalogSnapshotV2 | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const catalog = value as ModelsDevCatalogSnapshotV2
  if (catalog.schemaVersion !== 2) return undefined
  if (!catalog.models || typeof catalog.models !== 'object') return undefined
  if (!catalog.aliases || typeof catalog.aliases !== 'object') return undefined
  if (!catalog.providers || typeof catalog.providers !== 'object') return undefined
  return catalog
}

const bundled = asV2Catalog(bundledSnapshot as unknown) ?? EMPTY_CATALOG

let diskCatalog: ModelsDevCatalogSnapshotV2 | null = null
let diskGeneratedAt: string | undefined
let diskLoaded = false
let refreshStarted = false

export interface SelectModelsDevCatalogInput {
  bundled: ModelsDevCatalogSnapshotV2
  /** 磁盘缓存解析出的原始数据（未知结构，内部校验 v2） */
  disk?: unknown
  /** 缓存文件记录的生成时间（缺省回退到目录自身的 generatedAt） */
  diskGeneratedAt?: string
  now?: number
}

/**
 * 快照选择（纯函数，可测试）：新鲜且合法的 v2 磁盘缓存优先，否则回退打包快照。
 * v1 数据、损坏数据、过期（>24h）缓存一律视为不可用。
 */
export function selectModelsDevCatalog(
  input: SelectModelsDevCatalogInput
): ModelsDevCatalogSnapshotV2 {
  const disk = asV2Catalog(input.disk)
  if (disk) {
    const ts = Date.parse(input.diskGeneratedAt ?? disk.generatedAt ?? '')
    const now = input.now ?? Date.now()
    if (Number.isFinite(ts) && now - ts <= CACHE_TTL_MS) return disk
  }
  return input.bundled
}

/** 从 v2 descriptor 计算完整能力形态（纯函数）。 */
export function modelDevCapabilities(descriptor: ModelsDevModelDescriptor): ModelDevCaps {
  return {
    reasoning: descriptor.capabilities.reasoning === true,
    toolCall: descriptor.capabilities.toolCall === true,
    vision: descriptor.modalities.input.includes('image'),
    imageOutput: descriptor.modalities.output.includes('image'),
    inputModalities: [...descriptor.modalities.input],
    outputModalities: [...descriptor.modalities.output]
  }
}

function activeCatalog(): ModelsDevCatalogSnapshotV2 {
  return selectModelsDevCatalog({
    bundled,
    disk: diskCatalog ?? undefined,
    diskGeneratedAt,
    now: Date.now()
  })
}

function resolveIdentity(
  catalog: ModelsDevCatalogSnapshotV2,
  modelId: string,
  input: { providerInstanceId?: string; providerType?: string } = {}
): ModelsDevIdentity {
  return resolveModelsDevIdentity(catalog, {
    mulbyModelId: modelId,
    providerInstanceId: input.providerInstanceId,
    providerType: input.providerType
  })
}

/**
 * models.dev 身份解析。命中（exact / unique-alias）返回身份，否则返回 undefined；
 * ambiguous 绝不自行选择，也不伪造身份。
 */
export function getModelDevIdentity(
  modelId?: string,
  input: {
    providerInstanceId?: string
    providerType?: string
  } = {}
): ModelsDevIdentity | undefined {
  if (!modelId) return undefined
  void ensureFreshCache()
  const catalog = activeCatalog()
  const identity = resolveModelsDevIdentity(catalog, {
    mulbyModelId: modelId,
    providerInstanceId: input.providerInstanceId,
    providerType: input.providerType
  })
  return identity.match === 'none' ? undefined : identity
}

/**
 * models.dev per-model capabilities（reasoning / tool_call / vision / imageOutput +
 * 输入输出模态）。仅在确定性命中（exact / unique-alias）时返回；
 * 未收录或多候选（ambiguous）返回 undefined，调用方回退到名称/目录推断。
 */
export function getModelDevCaps(modelId?: string): ModelDevCaps | undefined {
  if (!modelId) return undefined
  void ensureFreshCache()
  const catalog = activeCatalog()
  const identity = resolveIdentity(catalog, modelId)
  if (identity.match !== 'exact-provider-model' && identity.match !== 'unique-alias') {
    return undefined
  }
  const descriptor = catalog.models[identity.candidates[0]]
  return descriptor ? modelDevCapabilities(descriptor) : undefined
}

function userOverride(modelId: string): ModelSpec | undefined {
  try {
    const settings = getAiSettings()
    const model = settings.models?.find((item) => item.id === modelId)
    const ctx = model?.contextTokens
    if (typeof ctx === 'number' && ctx > 0) {
      return { contextTokens: ctx, maxOutputTokens: model?.params?.maxOutputTokens || 0 }
    }
  } catch {
    /* settings 不可用时忽略 */
  }
  return undefined
}

/**
 * 为兼容查询选择规格 descriptor：确定性命中直接用；ambiguous 时沿用 v1 byModel
 * 的"取最大上下文"语义（聚合商代理同一上游模型，取最大值更贴近真实）——
 * 只用于上下文规格，绝不用于身份或能力判定。
 */
function findSpecDescriptor(
  catalog: ModelsDevCatalogSnapshotV2,
  identity: ModelsDevIdentity
): ModelsDevModelDescriptor | undefined {
  if (identity.match === 'exact-provider-model' || identity.match === 'unique-alias') {
    return catalog.models[identity.candidates[0]]
  }
  if (identity.match === 'ambiguous') {
    let best: ModelsDevModelDescriptor | undefined
    for (const key of identity.candidates) {
      const descriptor = catalog.models[key]
      const context = descriptor?.limits?.context
      if (context && context > (best?.limits?.context ?? 0)) best = descriptor
    }
    return best
  }
  return undefined
}

/**
 * 查询模型规格。未知返回 undefined（调用方保守处理）。
 */
export function getModelSpec(modelId?: string): ModelSpec | undefined {
  if (!modelId) return undefined
  const override = userOverride(modelId)
  if (override) return override
  void ensureFreshCache() // 非阻塞后台刷新
  const catalog = activeCatalog()
  const descriptor = findSpecDescriptor(catalog, resolveIdentity(catalog, modelId))
  const context = descriptor?.limits?.context
  if (!context) return undefined
  return { contextTokens: context, maxOutputTokens: descriptor?.limits?.output || 0 }
}

/** 模型上下文窗口（token）。未知返回 undefined。 */
export function getModelContextWindow(modelId?: string): number | undefined {
  return getModelSpec(modelId)?.contextTokens
}

/** 模型最大输出 token。未知返回 undefined。 */
export function getModelMaxOutputTokens(modelId?: string): number | undefined {
  const output = getModelSpec(modelId)?.maxOutputTokens
  return output && output > 0 ? output : undefined
}

function cachePath(): string | null {
  try {
    return join(app.getPath('userData'), 'model-specs.cache.json')
  } catch {
    return null // app 未就绪 / 非 electron 环境
  }
}

async function loadDiskCacheOnce(): Promise<void> {
  if (diskLoaded) return
  diskLoaded = true
  const path = cachePath()
  if (!path) return
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    const catalog = asV2Catalog(parsed)
    if (catalog) {
      diskCatalog = catalog
      diskGeneratedAt =
        typeof parsed?.generatedAt === 'string' ? parsed.generatedAt : catalog.generatedAt
    }
  } catch {
    /* 尚无缓存或缓存损坏 */
  }
}

/** 后台刷新 models.dev 双端点 → 原子写磁盘缓存。每个进程生命周期内最多触发一次。 */
async function ensureFreshCache(): Promise<void> {
  if (refreshStarted) return
  refreshStarted = true
  await loadDiskCacheOnce()
  const path = cachePath()
  if (!path) return
  let stale = !diskCatalog
  if (diskCatalog) {
    const ts = diskGeneratedAt ? Date.parse(diskGeneratedAt) : NaN
    stale = !Number.isFinite(ts) || Date.now() - ts > CACHE_TTL_MS
  }
  if (!stale) return
  void (async () => {
    try {
      const [apiRes, modelsRes] = await Promise.all([
        fetch(API_SOURCE_URL),
        fetch(MODELS_SOURCE_URL)
      ])
      if (!apiRes.ok || !modelsRes.ok) return
      const [api, models] = await Promise.all([apiRes.json(), modelsRes.json()])
      const snapshot = normalizeModelsDevCatalog({
        api,
        models,
        generatedAt: new Date().toISOString(),
        source: { api: API_SOURCE_URL, models: MODELS_SOURCE_URL }
      })
      if (!Object.keys(snapshot.models).length) return
      // 原子替换：临时文件 + rename；任一请求/解析/写盘失败都保留原 diskCatalog
      await mkdir(dirname(path), { recursive: true })
      const tmpPath = `${path}.tmp-${process.pid}`
      await writeFile(tmpPath, JSON.stringify(snapshot), 'utf8')
      await rename(tmpPath, path)
      diskCatalog = snapshot
      diskGeneratedAt = snapshot.generatedAt
      log.info('[AI] model-specs 缓存已从 models.dev 刷新', {
        models: Object.keys(snapshot.models).length
      })
    } catch (error) {
      log.warn('[AI] model-specs 刷新失败（使用打包快照）', {
        error: error instanceof Error ? error.message : String(error)
      })
    }
  })()
}
