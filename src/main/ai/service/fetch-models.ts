import type { AiModel, AiProviderConfig } from '../../../shared/types/ai'
import { getAiSettings } from '../config'
import { getProviderType } from '../providers'
import { getProviderMethodAdapter } from '../providerMethodAdapters'
import { getModelDevIdentity } from '../modelSpecs'
import { buildProviderIdCounts } from '../../../shared/ai/providerValidation'
import { getProviderProtocolCapabilityRule } from '../../../shared/ai/providerCapabilityGovernance'
import { getSystemDefaultModels } from '../../../shared/ai/systemModels'
import { getRotatedApiKey } from '../../../shared/ai/apiKeyPool'
import { buildApiKeyScope } from './utils'
import log from 'electron-log'

export type FetchModelsInput = { providerId: string; baseURL?: string; apiKey?: string }

interface FetchModelsDeps {
  resolveProviderById: (providerId?: string) => AiProviderConfig | undefined
  resolveCompatBaseURL: (explicitBaseURL?: string, providerType?: string) => string
}

function resolveModelDiscoveryBaseURL(
  explicitBaseURL: string | undefined,
  providerType: string | undefined,
  resolveCompatBaseURL: (explicitBaseURL?: string, providerType?: string) => string
): string {
  const baseURL = resolveCompatBaseURL(explicitBaseURL, providerType)
  const normalizedType = String(providerType || '').trim().toLowerCase()
  if (normalizedType === 'ollama') {
    return baseURL.replace(/\/v1$/i, '')
  }
  return baseURL
}

function getSystemFallbackModels(providerId: string): AiModel[] {
  const normalizedProviderId = String(providerId || '').trim()
  if (!normalizedProviderId) return []
  return getSystemDefaultModels().filter((model) => String(model.providerRef || '') === normalizedProviderId)
}

/**
 * 非计费 /models 发现结果附加 models.dev 目录元数据（catalogIdentity + modalities）。
 * 只在确定性命中（exact-provider-model / unique-alias）时附加；ambiguous 的诊断
 * 候选留在 identity.candidates，不附加到模型，也绝不自动写入 images.profileId
 * （output 含 image 只是图片模型候选信号，Profile 绑定由后续 resolver 决定）。
 */
function withModelsDevCatalogMetadata(
  model: AiModel,
  hints: { providerInstanceId?: string; providerType?: string }
): AiModel {
  const identity = getModelDevIdentity(model.id, hints)
  if (!identity) return model
  if (identity.match !== 'exact-provider-model' && identity.match !== 'unique-alias') {
    return model
  }
  const catalogIdentity: NonNullable<AiModel['catalogIdentity']> = {
    source: 'models.dev',
    providerModelId: identity.providerModelId,
    match: identity.match
  }
  if (identity.modelsDevProviderId) catalogIdentity.providerId = identity.modelsDevProviderId
  if (identity.canonicalModelId) catalogIdentity.canonicalModelId = identity.canonicalModelId
  if (identity.family) catalogIdentity.family = identity.family
  return {
    ...model,
    catalogIdentity,
    ...(identity.modalities
      ? {
          modalities: {
            input: [...identity.modalities.input],
            output: [...identity.modalities.output]
          }
        }
      : {})
  }
}

export async function executeFetchModels(
  input: FetchModelsInput,
  deps: FetchModelsDeps
): Promise<{ models: AiModel[]; message?: string }> {
  const configuredProvider = deps.resolveProviderById(input.providerId)
  const providerType = getProviderType(
    configuredProvider || {
      id: input.providerId,
      type: input.providerId,
      enabled: true,
      baseURL: input.baseURL,
      apiKey: input.apiKey
    }
  )
  const mergedProvider: AiProviderConfig = {
    id: String(configuredProvider?.id || input.providerId),
    type: providerType,
    enabled: true,
    apiKey: input.apiKey || configuredProvider?.apiKey,
    baseURL: input.baseURL || configuredProvider?.baseURL,
    headers: configuredProvider?.headers
  }
  const providerIdCounts = buildProviderIdCounts(getAiSettings().providers)
  const fetchCapability = getProviderProtocolCapabilityRule(mergedProvider, 'models-fetch', providerIdCounts)
  console.info('[AI] capability:protocol', {
    stage: 'fetchModels',
    providerId: input.providerId,
    providerType,
    capability: fetchCapability.capability,
    enabled: fetchCapability.enabled,
    source: fetchCapability.source,
    reason: fetchCapability.reason
  })
  if (!fetchCapability.enabled) {
    return { models: [], message: fetchCapability.reason }
  }
  const methodAdapter = getProviderMethodAdapter(providerType)
  const providerId = String(configuredProvider?.id || input.providerId)
  const baseURL = resolveModelDiscoveryBaseURL(
    input.baseURL || configuredProvider?.baseURL,
    providerType,
    deps.resolveCompatBaseURL
  )
  const result = await methodAdapter.fetchModels({
    executeModelDiscovery: async ({ endpoint, parseModelIds }) => {
      const url = `${baseURL.replace(/\/$/, '')}${endpoint}`
      try {
        const apiKey = getRotatedApiKey(
          input.apiKey || configuredProvider?.apiKey,
          buildApiKeyScope({
            providerId,
            providerType,
            baseURL
          })
        )
        console.info('[AI] fetchModels:start', { providerId, providerType, url })
        const res = await fetch(url, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined
        })
        if (!res.ok) {
          const body = await res.text().catch(() => '')
          log.warn('[AI] fetchModels:fail', { status: res.status, statusText: res.statusText, body })
          return { models: [], message: `拉取失败：${res.status} ${res.statusText}${body ? ` - ${body}` : ''}` }
        }
        const payload = await res.json()
        const modelIds = parseModelIds(payload)
        const models = modelIds.map((id) =>
          withModelsDevCatalogMetadata(
            {
              id: `${providerId}:${id}`,
              label: id,
              description: '',
              providerRef: providerId
            },
            { providerInstanceId: providerId, providerType }
          )
        )
        console.info('[AI] fetchModels:success', { count: models.length })
        return { models }
      } catch (err) {
        const message = err instanceof Error ? err.message : '拉取模型失败'
        log.error('[AI] fetchModels:error', { error: message })
        return { models: [], message }
      }
    }
  })
  if (result.models.length > 0) {
    return result
  }

  const fallbackModels = getSystemFallbackModels(providerId)
  if (fallbackModels.length === 0) {
    return result
  }

  console.info('[AI] fetchModels:fallback', { providerId, providerType, count: fallbackModels.length })
  const fallbackMessage = `自动发现失败，已回退到内置模型（${fallbackModels.length} 个）`
  return {
    models: fallbackModels,
    message: result.message ? `${result.message}；${fallbackMessage}` : fallbackMessage
  }
}
