import { generateText, streamText } from 'ai'
import type {
  AiModel,
  AiModelParameters,
  AiOption,
  AiProviderConfig,
  AiTestConnectionInput
} from '../../../shared/types/ai'
import { supportsReasoning } from '../modelCapabilities'
import { getAiSettings } from '../config'
import { buildProviderIdCounts } from '../../../shared/ai/providerValidation'
import { getProviderProtocolCapabilityRule } from '../../../shared/ai/providerCapabilityGovernance'
import { isOpenAICompatibleProvider, shouldUseChatCompletions } from '../providerAdapterCatalog'
import { createProviderRuntime, resolveLanguageModelKey } from '../providerRuntime'
import { buildEndpointRoutedProviderConfig } from '../../../shared/ai/providerEndpointRouting'
import { splitThinkTaggedText } from '../thinkTagParser'
import { aggregateSdkStreamResult } from './reply-aggregation'
import {
  resolveTestModelId,
  resolveTestProviderType
} from './test-connection-routing'
import log from 'electron-log'

export type TestConnectionInput = AiTestConnectionInput

type TestConnectionStreamChunk = { type: 'content' | 'reasoning'; text: string }

interface TestConnectionSharedDeps {
  resolveProviderById: (providerId?: string) => AiProviderConfig | undefined
  resolveModelConfig: (modelId?: string) => AiModel | undefined
  resolveProviderConfig: (modelId?: string, providerIdOverride?: string) => AiProviderConfig | undefined
  resolveLanguageModel: (modelId?: string) => { model: string; modelKey: unknown }
}

interface ExecuteTestConnectionDeps {
  resolveGenerationParams: (option: AiOption, modelId?: string) => AiModelParameters
  shared: TestConnectionSharedDeps
}

interface ExecuteTestConnectionStreamDeps {
  resolveGenerationParams: (option: AiOption, modelId?: string) => AiModelParameters
  streamOpenAICompat: (
    input: TestConnectionInput & { providerType?: string },
    onChunk: (chunk: TestConnectionStreamChunk) => void
  ) => Promise<{ content: string; reasoning: string }>
  shared: TestConnectionSharedDeps
}

export function resolveTestInput(
  input: TestConnectionInput | undefined,
  deps: Pick<TestConnectionSharedDeps, 'resolveProviderConfig'>
): TestConnectionInput | undefined {
  if (!input?.model || input.providerId) return input
  const providerConfig = deps.resolveProviderConfig(input.model)
  if (!providerConfig?.id) return input
  return {
    ...input,
    providerId: providerConfig.id,
    apiKey: input.apiKey ?? providerConfig.apiKey,
    baseURL: input.baseURL ?? providerConfig.baseURL
  }
}

export function resolveTestModel(
  input: TestConnectionInput | undefined,
  deps: TestConnectionSharedDeps
): { modelKey: unknown } {
  if (!input?.providerId) {
    return deps.resolveLanguageModel(input?.model)
  }

  const modelId = resolveTestModelId(input.model, input.providerId)
  if (!modelId) {
    throw new Error('Model is required for provider test')
  }

  const configured = deps.resolveProviderById(input.providerId)
  const declaredProvider: AiProviderConfig = {
    id: input.providerId,
    type: input.providerType || configured?.type || String(input.providerId),
    enabled: true,
    apiKey: input.apiKey ?? configured?.apiKey,
    baseURL: input.baseURL ?? configured?.baseURL,
    apiVersion: input.apiVersion ?? configured?.apiVersion,
    anthropicBaseURL: input.anthropicBaseURL ?? configured?.anthropicBaseURL,
    headers: input.headers ?? configured?.headers
  }
  const configuredModel = deps.resolveModelConfig(input.model)
  const resolvedModelConfig = input.endpointType
    ? {
        ...(configuredModel || {
          id: modelId,
          label: modelId,
          description: ''
        }),
        endpointType: input.endpointType
      }
    : configuredModel
  const routedType = resolveTestProviderType({
    testInput: input,
    configuredProvider: configured,
    declaredProvider,
    model: resolvedModelConfig
  })
  const providerConfig = buildEndpointRoutedProviderConfig(declaredProvider, routedType)
  const runtime = createProviderRuntime(providerConfig, routedType)
  if (!runtime.provider) {
    throw new Error(`Provider not supported: ${input.providerId}`)
  }
  const modelKey = resolveLanguageModelKey(runtime, modelId)
  if (!modelKey) {
    throw new Error(`Provider model resolver failed: ${input.providerId}`)
  }
  return { modelKey }
}

export async function executeTestConnection(
  input: TestConnectionInput | undefined,
  deps: ExecuteTestConnectionDeps
): Promise<{ success: boolean; message?: string }> {
  try {
    if (input?.providerId) {
      const provider = deps.shared.resolveProviderById(input.providerId)
      const routedProviderType = resolveTestProviderType({
        testInput: input,
        configuredProvider: provider,
        declaredProvider: {
          ...provider,
          id: input.providerId,
          type: input.providerType || provider?.type || String(input.providerId),
          enabled: true,
          apiKey: input.apiKey ?? provider?.apiKey,
          baseURL: input.baseURL ?? provider?.baseURL,
          anthropicBaseURL: input.anthropicBaseURL ?? provider?.anthropicBaseURL,
          apiVersion: input.apiVersion ?? provider?.apiVersion,
          headers: input.headers ?? provider?.headers
        },
        model: input.endpointType
          ? {
              ...(deps.shared.resolveModelConfig(input.model) || {
                id: input.model || '',
                label: input.model || '',
                description: ''
              }),
              endpointType: input.endpointType
            }
          : deps.shared.resolveModelConfig(input.model)
      })
      const mergedProvider: AiProviderConfig = {
        id: String(input.providerId),
        type: routedProviderType,
        enabled: true,
        apiKey: input.apiKey ?? provider?.apiKey,
        baseURL: input.baseURL ?? provider?.baseURL,
        anthropicBaseURL: input.anthropicBaseURL ?? provider?.anthropicBaseURL,
        apiVersion: input.apiVersion ?? provider?.apiVersion,
        headers: input.headers ?? provider?.headers
      }
      const providerIdCounts = buildProviderIdCounts(getAiSettings().providers)
      const chatCapability = getProviderProtocolCapabilityRule(mergedProvider, 'chat', providerIdCounts)
      console.info('[AI] capability:protocol', {
        stage: 'testConnection',
        providerId: input.providerId,
        providerType: routedProviderType,
        capability: chatCapability.capability,
        enabled: chatCapability.enabled,
        source: chatCapability.source,
        reason: chatCapability.reason
      })
      if (!chatCapability.enabled) {
        return { success: false, message: chatCapability.reason }
      }
    }

    const { modelKey } = resolveTestModel(input, deps.shared)
    const params = deps.resolveGenerationParams({ model: input?.model, messages: [] }, input?.model)
    console.info('[AI] testConnection:start', {
      providerId: input?.providerId,
      model: input?.model,
      baseURL: input?.baseURL
    })
    const result = await generateText({
      model: modelKey,
      messages: [{ role: 'user', content: 'ping' }],
      ...params,
      maxOutputTokens: Math.min(params.maxOutputTokens ?? 8, 32)
    } as Parameters<typeof generateText>[0])
    const allowReasoning = supportsReasoning(input?.model)
    const parsed = allowReasoning && typeof result.text === 'string'
      ? splitThinkTaggedText(result.text, input?.model)
      : undefined
    console.info('[AI] testConnection:success', {
      providerId: input?.providerId,
      model: input?.model
    })
    return { success: true, message: parsed ? (parsed.content || 'ok') : (result.text || 'ok') }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'AI connection failed'
    log.error('[AI] testConnection:fail', {
      providerId: input?.providerId,
      model: input?.model,
      baseURL: input?.baseURL,
      error: message
    })
    return { success: false, message }
  }
}

export async function executeTestConnectionStream(
  input: TestConnectionInput,
  onChunk: (chunk: TestConnectionStreamChunk) => void,
  deps: ExecuteTestConnectionStreamDeps
): Promise<{ success: boolean; message?: string; reasoning?: string }> {
  try {
    const allowReasoning = supportsReasoning(input?.model)
    const resolvedInput = resolveTestInput(input, deps.shared) || {}
    const resolvedProvider = deps.shared.resolveProviderById(resolvedInput?.providerId)
    const declaredProvider: AiProviderConfig = {
      ...resolvedProvider,
      id: String(resolvedInput?.providerId || resolvedProvider?.id || ''),
      type: resolvedInput.providerType || resolvedProvider?.type || String(resolvedInput?.providerId || ''),
      enabled: true,
      baseURL: resolvedInput?.baseURL ?? resolvedProvider?.baseURL,
      anthropicBaseURL: resolvedInput?.anthropicBaseURL ?? resolvedProvider?.anthropicBaseURL,
      apiVersion: resolvedInput?.apiVersion ?? resolvedProvider?.apiVersion,
      apiKey: resolvedInput?.apiKey ?? resolvedProvider?.apiKey,
      headers: resolvedInput?.headers ?? resolvedProvider?.headers
    }
    const resolvedProviderType = resolveTestProviderType({
      testInput: resolvedInput,
      configuredProvider: resolvedProvider,
      declaredProvider,
      model: resolvedInput.endpointType
        ? {
            ...(deps.shared.resolveModelConfig(resolvedInput?.model) || {
              id: resolvedInput.model || '',
              label: resolvedInput.model || '',
              description: ''
            }),
            endpointType: resolvedInput.endpointType
          }
        : deps.shared.resolveModelConfig(resolvedInput?.model)
    })
    if (resolvedInput?.providerId) {
      const mergedProvider: AiProviderConfig = {
        id: String(resolvedInput.providerId),
        type: resolvedProviderType,
        enabled: true,
        apiKey: resolvedInput.apiKey ?? resolvedProvider?.apiKey,
        baseURL: resolvedInput.baseURL ?? resolvedProvider?.baseURL,
        anthropicBaseURL: resolvedInput.anthropicBaseURL ?? resolvedProvider?.anthropicBaseURL,
        apiVersion: resolvedInput.apiVersion ?? resolvedProvider?.apiVersion,
        headers: resolvedInput.headers ?? resolvedProvider?.headers
      }
      const providerIdCounts = buildProviderIdCounts(getAiSettings().providers)
      const chatCapability = getProviderProtocolCapabilityRule(mergedProvider, 'chat', providerIdCounts)
      console.info('[AI] capability:protocol', {
        stage: 'testConnectionStream',
        providerId: resolvedInput.providerId,
        providerType: resolvedProviderType,
        capability: chatCapability.capability,
        enabled: chatCapability.enabled,
        source: chatCapability.source,
        reason: chatCapability.reason
      })
      if (!chatCapability.enabled) {
        return { success: false, message: chatCapability.reason }
      }
    }
    console.info('[AI] testConnectionStream:start', {
      providerId: resolvedInput?.providerId,
      model: resolvedInput?.model,
      baseURL: resolvedInput?.baseURL
    })

    if (isOpenAICompatibleProvider(resolvedProviderType) && shouldUseChatCompletions(resolvedProviderType, resolvedInput?.baseURL)) {
      const { content, reasoning } = await deps.streamOpenAICompat(
        { ...resolvedInput, providerType: resolvedProviderType },
        (chunk) => {
          if (chunk.type === 'reasoning' && !allowReasoning) return
          onChunk(chunk)
        }
      )
      console.info('[AI] testConnectionStream:success', {
        providerId: resolvedInput?.providerId,
        model: resolvedInput?.model
      })
      return { success: true, message: content || 'ok', reasoning: allowReasoning ? reasoning : '' }
    }

    const { modelKey } = resolveTestModel(resolvedInput, deps.shared)
    const params = deps.resolveGenerationParams({ model: resolvedInput?.model, messages: [] }, resolvedInput?.model)
    const result = await streamText({
      model: modelKey,
      messages: [{ role: 'user', content: 'ping' }],
      ...params,
      maxOutputTokens: Math.min(params.maxOutputTokens ?? 128, 256)
    } as Parameters<typeof streamText>[0])
    const { content: fullText, reasoning } = await aggregateSdkStreamResult({
      result,
      allowReasoning,
      modelId: resolvedInput?.model,
      onPart: (part) => {
        console.info('[AI] testConnectionStream:chunk', {
          type: part?.type,
          delta: typeof part?.delta === 'string' ? part.delta.slice(0, 120) : undefined,
          hasDelta: typeof part?.delta === 'string' ? part.delta.length : 0
        })
      },
      onText: (text) => onChunk({ type: 'content', text }),
      onReasoning: (text) => onChunk({ type: 'reasoning', text })
    })

    console.info('[AI] testConnectionStream:success', {
      providerId: resolvedInput?.providerId,
      model: resolvedInput?.model
    })
    return {
      success: true,
      message: fullText || reasoning,
      reasoning: allowReasoning ? reasoning : ''
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'AI connection failed'
    log.error('[AI] testConnectionStream:fail', {
      providerId: input?.providerId,
      model: input?.model,
      baseURL: input?.baseURL,
      error: message
    })
    return { success: false, message }
  }
}
