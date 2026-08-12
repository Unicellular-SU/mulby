import type { AiProviderConfig } from '../types/ai'
import { inferProviderType } from './providerType'
import { getProviderPreset } from './providerPresets'

function normalizeExplicitBaseURL(baseURL: string, providerType?: string): string {
  const normalized = baseURL.replace(/\/+$/, '')
  const type = String(providerType || '').trim().toLowerCase()

  // OpenAI SDKs append `/responses`, `/chat/completions`, etc. directly to
  // baseURL.  Most OpenAI-compatible gateways expose those routes below /v1,
  // while users naturally enter only the site origin.  Normalize only a bare
  // origin so explicit path prefixes (for example `/api/openai`) stay intact.
  if (type !== 'openai' && type !== 'openai-response') return normalized

  try {
    const parsed = new URL(normalized)
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash
    ) {
      return `${normalized}/v1`
    }
  } catch {
    // Validation reports malformed URLs elsewhere; keep the original value so
    // this resolver does not hide or rewrite that error.
  }

  return normalized
}

export function getProviderDefaultBaseURL(input?: string | Partial<AiProviderConfig>): string | undefined {
  const providerType = typeof input === 'string' ? String(input || '').trim().toLowerCase() : inferProviderType(input)
  return getProviderPreset(providerType).defaultBaseURL
}

export function resolveProviderBaseURL(input?: {
  providerType?: string
  provider?: Partial<AiProviderConfig>
  baseURL?: string
}): string | undefined {
  const explicit = String(input?.baseURL || input?.provider?.baseURL || '').trim()
  if (explicit) {
    return normalizeExplicitBaseURL(
      explicit,
      input?.providerType || inferProviderType(input?.provider)
    )
  }
  if (input?.providerType) {
    const fromType = getProviderDefaultBaseURL(input.providerType)
    if (fromType) return fromType
  }
  return getProviderDefaultBaseURL(input?.provider)
}
