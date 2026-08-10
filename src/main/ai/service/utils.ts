import { Output } from 'ai'
import { jsonSchema } from '@ai-sdk/provider-utils'
import type { AiModelParameters, AiTokenBreakdown } from '../../../shared/types/ai'

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' ? value as UnknownRecord : undefined
}

const DEFAULT_MAX_TOOL_STEPS = 20
const MAX_TOOL_STEPS_LIMIT = 300

export function resolveMaxToolSteps(maxToolSteps?: number): number {
  return Math.min(Math.max(Math.floor(maxToolSteps ?? DEFAULT_MAX_TOOL_STEPS), 1), MAX_TOOL_STEPS_LIMIT)
}

export function buildApiKeyScope(input: { providerId?: string; providerType?: string; baseURL?: string }): string {
  const providerToken = String(input.providerId || input.providerType || 'default').trim() || 'default'
  const baseURL = String(input.baseURL || '').trim()
  return `provider:${providerToken}:${baseURL}`
}

/**
 * Replace literal control characters (LF, CR, TAB) that appear **inside JSON
 * string values** with their JSON escape equivalents (`\n`, `\t`).
 *
 * Structural whitespace between JSON tokens (e.g., in pretty-printed output)
 * is left untouched so that valid formatted JSON remains parseable.
 *
 * Returns `null` when no in-string control characters were found (nothing to fix).
 */
export function sanitizeControlCharsInJsonStrings(source: string): string | null {
  let changed = false
  let inString = false
  const out: string[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (inString) {
      if (ch === '\\') {
        // Escaped character – copy backslash + next char verbatim
        out.push(ch)
        i++
        if (i < source.length) {
          out.push(source[i])
        }
        i++
        continue
      }
      if (ch === '"') {
        inString = false
        out.push(ch)
        i++
        continue
      }
      const code = ch.charCodeAt(0)
      if (code === 0x0D) { // CR
        // Handle CRLF as a single unit
        if (i + 1 < source.length && source.charCodeAt(i + 1) === 0x0A) {
          i++ // skip the LF half
        }
        out.push('\\', 'n')
        changed = true
      } else if (code === 0x0A) { // LF
        out.push('\\', 'n')
        changed = true
      } else if (code === 0x09) { // TAB
        out.push('\\', 't')
        changed = true
      } else {
        out.push(ch)
      }
      i++
      continue
    }
    // Outside a string literal
    if (ch === '"') {
      inString = true
    }
    out.push(ch)
    i++
  }
  return changed ? out.join('') : null
}

export function parseCompatToolCallArgs(rawArgs: unknown): unknown {
  if (typeof rawArgs !== 'string') return rawArgs ?? {}
  const source = rawArgs.trim()
  if (!source) return {}
  try {
    const parsed = JSON.parse(source)
    if (typeof parsed !== 'string') return parsed
    const nested = parsed.trim()
    if (!nested) return {}
    try {
      return JSON.parse(nested)
    } catch {
      return parsed
    }
  } catch {
    // Most common cause: LLM produces literal newline/tab/CR chars inside JSON
    // string values. Use context-aware sanitizer that only escapes control chars
    // inside string literals, preserving structural whitespace in pretty-printed JSON.
    const controlFixed = sanitizeControlCharsInJsonStrings(source)
    if (controlFixed) {
      try {
        return JSON.parse(controlFixed)
      } catch {
        // fall through
      }
    }
    // Try sanitizing non-standard backslash escapes (e.g. "\|" from some providers)
    const base = controlFixed ?? source
    const escapeSanitized = base.replace(/\\(?!["\\/bfnrtu])/g, '\\\\')
    if (escapeSanitized !== base) {
      try {
        return JSON.parse(escapeSanitized)
      } catch {
        // fall through
      }
    }
    // Try extracting an embedded JSON object from within the string
    const extractBase = controlFixed ?? source
    const firstBrace = extractBase.indexOf('{')
    const lastBrace = extractBase.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const slice = extractBase.slice(firstBrace, lastBrace + 1)
      try {
        return JSON.parse(slice)
      } catch {
        // fall through
      }
    }
    return rawArgs
  }
}

export function mergeModelParams(...params: Array<AiModelParameters | undefined>) {
  const result: AiModelParameters = {}
  const resultRecord = result as Record<string, unknown>
  for (const item of params) {
    if (!item) continue
    for (const [key, value] of Object.entries(item)) {
      if (value === undefined || value === null) continue
      if (Array.isArray(value) && value.length === 0) continue
      resultRecord[key] = value
    }
  }
  return result
}

function clampNumber(value: number, min: number, max: number) {
  if (Number.isNaN(value)) return undefined
  return Math.min(Math.max(value, min), max)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

export function normalizeModelParams(params: AiModelParameters): AiModelParameters {
  const normalized: AiModelParameters = {}
  if (params.contextWindow !== undefined) {
    const value = Math.max(0, Math.floor(params.contextWindow))
    if (value >= 0) normalized.contextWindow = value
  }
  if (params.temperatureEnabled !== undefined) normalized.temperatureEnabled = params.temperatureEnabled
  if (params.topPEnabled !== undefined) normalized.topPEnabled = params.topPEnabled
  if (params.maxOutputTokensEnabled !== undefined) normalized.maxOutputTokensEnabled = params.maxOutputTokensEnabled
  if (params.temperatureEnabled !== false && params.temperature !== undefined) {
    normalized.temperature = clampNumber(params.temperature, 0, 2)
  }
  if (params.topPEnabled !== false && params.topP !== undefined) {
    normalized.topP = clampNumber(params.topP, 0, 1)
  }
  if (params.topK !== undefined) normalized.topK = Math.max(0, params.topK)
  if (params.maxOutputTokensEnabled !== false && params.maxOutputTokens !== undefined) {
    normalized.maxOutputTokens = Math.max(1, params.maxOutputTokens)
  }
  if (params.presencePenalty !== undefined) normalized.presencePenalty = clampNumber(params.presencePenalty, -2, 2)
  if (params.frequencyPenalty !== undefined) normalized.frequencyPenalty = clampNumber(params.frequencyPenalty, -2, 2)
  if (params.stopSequences) normalized.stopSequences = params.stopSequences.filter((item) => item && item.trim().length > 0)
  if (params.seed !== undefined) normalized.seed = Math.floor(params.seed)
  if (params.reasoningEffort && ['minimal', 'low', 'medium', 'high', 'max'].includes(params.reasoningEffort)) {
    normalized.reasoningEffort = params.reasoningEffort
  }
  if (params.thinking === 'enabled' || params.thinking === 'disabled') {
    normalized.thinking = params.thinking
  }
  if (params.responseFormat === 'json_object' || params.responseFormat === 'json_schema') {
    normalized.responseFormat = params.responseFormat
  }
  if (params.jsonSchema && typeof params.jsonSchema === 'object') {
    normalized.jsonSchema = params.jsonSchema
  }
  if (typeof params.jsonSchemaName === 'string' && params.jsonSchemaName.trim()) {
    normalized.jsonSchemaName = params.jsonSchemaName.trim()
  }
  if (typeof params.strict === 'boolean') {
    normalized.strict = params.strict
  }
  return normalized
}

/**
 * OpenAI-compatible reasoning controls to merge into a /chat/completions body.
 * `reasoning_effort` (string) and `thinking:{type}` cover OpenAI o-series, gpt-5,
 * deepseek-v4 and most compatible providers. Returns {} when neither is set, so
 * spreading it is a no-op for everyone else (zero regression).
 */
export function openAiCompatReasoningBody(params: AiModelParameters): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (params.reasoningEffort) out.reasoning_effort = params.reasoningEffort
  if (params.thinking) out.thinking = { type: params.thinking }
  return out
}

/**
 * AI SDK `providerOptions` for reasoning control. `providerOptions` is keyed by
 * provider, and the SDK only applies the key matching the active provider — so we
 * can safely emit openai / anthropic / google together without detecting which one
 * is in use. Returns undefined when no control is requested (omit the option).
 */
export function buildSdkReasoningProviderOptions(
  params: AiModelParameters
): Record<string, Record<string, unknown>> | undefined {
  const openai: Record<string, unknown> = {}
  const anthropic: Record<string, unknown> = {}
  const google: Record<string, unknown> = {}
  if (params.reasoningEffort) openai.reasoningEffort = params.reasoningEffort
  if (params.thinking === 'disabled') {
    anthropic.thinking = { type: 'disabled' }
    google.thinkingConfig = { thinkingBudget: 0, includeThoughts: false }
  } else if (params.thinking === 'enabled') {
    anthropic.thinking = { type: 'enabled', budgetTokens: 2048 }
    google.thinkingConfig = { includeThoughts: true }
  }
  const out: Record<string, Record<string, unknown>> = {}
  if (Object.keys(openai).length) out.openai = openai
  if (Object.keys(anthropic).length) out.anthropic = anthropic
  if (Object.keys(google).length) out.google = google
  return Object.keys(out).length ? out : undefined
}

/**
 * AiModelParameters minus fields that go via other channels (providerOptions /
 * SDK `output` / direct request body), not as top-level generateText/streamText params.
 * Covers reasoning controls and structured-output controls — spreading the rest is safe.
 */
export function stripReasoningParams(params: AiModelParameters): AiModelParameters {
  const rest = { ...params }
  delete rest.reasoningEffort
  delete rest.thinking
  delete rest.responseFormat
  delete rest.jsonSchema
  delete rest.jsonSchemaName
  delete rest.strict
  return rest
}

/**
 * OpenAI-compatible 结构化输出 `response_format`（合并进 /chat/completions body）。
 * 未设置时返回 {}，spread 后对所有人零回归（OpenAI / 兼容端点 / ollama 等）。
 */
export function openAiCompatJsonBody(params: AiModelParameters): Record<string, unknown> {
  if (params.responseFormat === 'json_schema' && params.jsonSchema) {
    return {
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: params.jsonSchemaName || 'output',
          schema: params.jsonSchema,
          strict: params.strict !== false
        }
      }
    }
  }
  if (params.responseFormat === 'json_object') {
    return { response_format: { type: 'json_object' } }
  }
  return {}
}

/**
 * AI SDK `output` 结构化输出（generateText/streamText）。仅在请求 json_schema 且无工具时启用
 * （工具调用与 output 同用不被支持）。SDK 会按 provider 自动适配（OpenAI response_format /
 * Anthropic structuredOutputMode / Google responseSchema）。未启用时返回 {}（零回归）。
 */
export function buildSdkStructuredOutput(params: AiModelParameters, hasTools: boolean): Record<string, unknown> {
  if (hasTools) return {}
  if (params.responseFormat === 'json_schema' && params.jsonSchema) {
    return {
      output: Output.object({
        schema: jsonSchema(params.jsonSchema as unknown as Parameters<typeof jsonSchema>[0]),
        name: params.jsonSchemaName || 'output'
      })
    }
  }
  if (params.responseFormat === 'json_object') {
    return { output: Output.json({ name: params.jsonSchemaName || 'output' }) }
  }
  return {}
}

export function stringifyToolResult(result: unknown): string {
  if (typeof result === 'string') return result
  if (result === undefined) return 'null'
  try {
    return JSON.stringify(result)
  } catch {
    return String(result)
  }
}

type OpenAICompatContentSource = {
  content?: unknown
  reasoning_content?: unknown
  reasoning?: unknown
  tool_calls?: unknown[]
}

export function pickOpenAICompatContentSource(choice: unknown):
  | {
      content?: unknown
      reasoning_content?: unknown
      reasoning?: unknown
      tool_calls?: unknown[]
    }
  | undefined {
  const hasUsefulData = (source: unknown): source is OpenAICompatContentSource => {
    const sourceRecord = asRecord(source)
    if (!sourceRecord) return false
    if (typeof sourceRecord.content === 'string' && sourceRecord.content.length > 0) return true
    if (Array.isArray(sourceRecord.content) && sourceRecord.content.length > 0) return true
    if (typeof sourceRecord.reasoning_content === 'string' && sourceRecord.reasoning_content.length > 0) return true
    if (typeof sourceRecord.reasoning === 'string' && sourceRecord.reasoning.length > 0) return true
    if (Array.isArray(sourceRecord.tool_calls) && sourceRecord.tool_calls.length > 0) return true
    return false
  }

  const choiceRecord = asRecord(choice)
  if (hasUsefulData(choiceRecord?.delta)) return choiceRecord.delta
  if (hasUsefulData(choiceRecord?.message)) return choiceRecord.message
  return undefined
}

export function extractOpenAICompatContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        const partRecord = asRecord(part)
        if (typeof partRecord?.text === 'string') {
          return partRecord.text
        }
        return ''
      })
      .join('')
  }
  return ''
}

export function extractUsage(result: unknown): { inputTokens?: number; outputTokens?: number } | undefined {
  const resultRecord = asRecord(result)
  const responseRecord = asRecord(resultRecord?.response)
  const metadataRecord = asRecord(resultRecord?.metadata)
  const usage = resultRecord?.totalUsage ?? resultRecord?.usage ?? responseRecord?.usage ?? metadataRecord?.usage
  const usageRecord = asRecord(usage)
  if (!usageRecord) return undefined
  const inputTokens =
    usageRecord.inputTokens ??
    usageRecord.promptTokens ??
    usageRecord.prompt_tokens ??
    usageRecord.input_tokens ??
    usageRecord.totalTokens ??
    usageRecord.total_tokens
  const outputTokens =
    usageRecord.outputTokens ??
    usageRecord.completionTokens ??
    usageRecord.completion_tokens ??
    usageRecord.output_tokens
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return {
    inputTokens: inputTokens !== undefined ? Number(inputTokens) : undefined,
    outputTokens: outputTokens !== undefined ? Number(outputTokens) : undefined
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return !!value && typeof value === 'object' && typeof (value as { then?: unknown }).then === 'function'
}

async function resolveOptionalPromise(value: unknown): Promise<unknown> {
  return isPromiseLike(value) ? await value : value
}

export async function extractUsageAsync(result: unknown): Promise<{ inputTokens?: number; outputTokens?: number } | undefined> {
  const resultRecord = asRecord(result)
  if (!resultRecord) return undefined

  const sources = [
    resultRecord.totalUsage,
    resultRecord.usage,
    asRecord(resultRecord.response)?.usage,
    asRecord(resultRecord.metadata)?.usage
  ]

  for (const source of sources) {
    const usage = extractUsage({ usage: await resolveOptionalPromise(source) })
    if (usage) return usage
  }

  return undefined
}

export function normalizeUsage(
  usage: { inputTokens?: number; outputTokens?: number } | undefined,
  fallbackInput: number,
  fallbackOutput: number
): AiTokenBreakdown {
  return {
    inputTokens: usage?.inputTokens !== undefined ? usage.inputTokens : fallbackInput,
    outputTokens: usage?.outputTokens !== undefined ? usage.outputTokens : fallbackOutput
  }
}
