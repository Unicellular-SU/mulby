import type {
  AiModel,
  AiProviderConfig,
  AiTestConnectionInput
} from '../../../shared/types/ai'
import { resolveEndpointRoutedProviderType } from '../../../shared/ai/providerEndpointRouting'
import { inferProviderType } from '../../../shared/ai/providerType'

function normalize(value?: string): string {
  return String(value || '').trim().toLowerCase()
}

export function resolveTestModelId(
  model: string | undefined,
  providerId?: string
): string | undefined {
  const raw = String(model || '').trim()
  if (!raw) return undefined

  const exactPrefix = providerId ? `${providerId}:` : ''
  if (exactPrefix && raw.startsWith(exactPrefix)) {
    return raw.slice(exactPrefix.length) || undefined
  }

  const separatorIndex = raw.indexOf(':')
  return separatorIndex >= 0
    ? raw.slice(separatorIndex + 1) || undefined
    : raw
}

export function resolveTestProviderType(input: {
  testInput: AiTestConnectionInput | undefined
  configuredProvider?: AiProviderConfig
  declaredProvider?: AiProviderConfig
  model?: AiModel
}): string {
  const provider = input.configuredProvider || input.declaredProvider
  const declaredType =
    normalize(input.testInput?.providerType) ||
    (provider ? inferProviderType(provider) : '') ||
    normalize(input.testInput?.providerId) ||
    'openai-compatible'

  switch (input.testInput?.endpointType) {
    case 'openai-response':
      return 'openai-response'
    case 'anthropic':
      return 'anthropic'
    case 'gemini':
      return 'gemini'
    case 'openai':
      return 'openai-compatible'
    default:
      if (normalize(input.testInput?.providerType) && !input.model?.endpointType) {
        return declaredType
      }
      return resolveEndpointRoutedProviderType({
        providerType: declaredType,
        provider: input.declaredProvider || input.configuredProvider,
        model: input.model
      })
  }
}
