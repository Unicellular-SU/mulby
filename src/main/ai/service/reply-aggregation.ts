import {
  createThinkTagStreamState,
  finalizeThinkTagStream,
  parseThinkTaggedChunk,
  splitThinkTaggedText
} from '../thinkTagParser'

/**
 * 将 AsyncIterator 的 next() 与 AbortSignal 竞争：
 * abort 触发时立刻 reject 并调用 iterator.return() 清理，不等下一个 chunk 到来。
 */
function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  abortSignal?: AbortSignal
): Promise<IteratorResult<T>> {
  if (!abortSignal) return iterator.next()
  if (abortSignal.aborted) {
    iterator.return?.().catch(() => {})
    return Promise.reject(new Error('AI stream aborted by user'))
  }
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => {
      iterator.return?.().catch(() => {})
      reject(new Error('AI stream aborted by user'))
    }
    abortSignal.addEventListener('abort', onAbort, { once: true })
    iterator.next().then(
      (result) => {
        abortSignal.removeEventListener('abort', onAbort)
        // 检查：即使 then() 抢在 onAbort 之前执行，abort 已经发生也要 reject
        if (abortSignal.aborted) {
          iterator.return?.().catch(() => {})
          reject(new Error('AI stream aborted by user'))
          return
        }
        resolve(result)
      },
      (err) => {
        abortSignal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

type SdkStreamPart = {
  type?: unknown
  delta?: unknown
  text?: unknown
  error?: unknown
  finishReason?: unknown
  rawFinishReason?: unknown
  toolCallId?: unknown
  toolName?: unknown
  input?: unknown
  args?: unknown
  result?: unknown
  output?: unknown
  usage?: unknown
}

type SdkStreamResultLike = {
  fullStream?: AsyncIterable<SdkStreamPart>
  textStream?: AsyncIterable<unknown>
  text?: unknown
  reasoningText?: unknown
}

interface AggregateSdkStreamResultInput {
  result: SdkStreamResultLike
  allowReasoning: boolean
  modelId?: string
  abortSignal?: AbortSignal
  assertNotAborted?: (abortSignal?: AbortSignal) => void
  onPart?: (part: SdkStreamPart) => void
  onText: (text: string) => void
  onReasoning: (text: string) => void
  onToolCall?: (toolCall: { id: string; name: string; args?: unknown }) => void
  onToolResult?: (toolResult: { id: string; name: string; result?: unknown }) => void
  /** 每步（单次 LLM 往返）结束时回调该步真实用量（finish-step 事件，工具多步时逐步触发） */
  onFinishStep?: (usage: { inputTokens?: number; outputTokens?: number }) => void
}

function toTextDelta(part: SdkStreamPart): string {
  if (typeof part.delta === 'string') return part.delta
  if (typeof part.text === 'string') return part.text
  return ''
}

function toToolCallPart(part: SdkStreamPart): { id: string; name: string; args?: unknown } | null {
  const id = typeof part.toolCallId === 'string' ? part.toolCallId : ''
  const name = typeof part.toolName === 'string' ? part.toolName : ''
  if (!id || !name) return null
  return { id, name, args: part.input ?? part.args }
}

function toToolResultPart(part: SdkStreamPart): { id: string; name: string; result?: unknown } | null {
  const id = typeof part.toolCallId === 'string' ? part.toolCallId : ''
  const name = typeof part.toolName === 'string' ? part.toolName : ''
  if (!id || !name) return null
  return { id, name, result: part.result ?? part.output }
}

/** finish-step 事件的本步用量（AI SDK LanguageModelUsage：inputTokens/outputTokens 可能为 undefined） */
function toStepUsage(part: SdkStreamPart): { inputTokens?: number; outputTokens?: number } | null {
  const usage = part.usage as { inputTokens?: unknown; outputTokens?: unknown } | undefined
  if (!usage || typeof usage !== 'object') return null
  const inputTokens = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : undefined
  const outputTokens = typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) ? usage.outputTokens : undefined
  if (inputTokens === undefined && outputTokens === undefined) return null
  return { inputTokens, outputTokens }
}

async function resolveAsyncField(value: unknown): Promise<unknown> {
  if (!value || typeof value !== 'object') return value
  const thenable = value as { then?: (onfulfilled?: (value: unknown) => unknown) => unknown }
  if (typeof thenable.then !== 'function') return value
  return await (value as Promise<unknown>)
}

function streamError(value: unknown): Error {
  if (value instanceof Error) return value
  if (typeof value === 'string' && value.trim()) return new Error(value)
  try {
    const serialized = JSON.stringify(value)
    if (serialized && serialized !== '{}') return new Error(serialized)
  } catch {
    // Fall through to the stable user-facing message below.
  }
  return new Error('AI stream failed')
}

export async function aggregateSdkStreamResult(
  input: AggregateSdkStreamResultInput
): Promise<{ content: string; reasoning: string }> {
  let fullText = ''
  let reasoning = ''
  const thinkTagState = input.allowReasoning ? createThinkTagStreamState(input.modelId) : undefined
  let hasStructuredReasoningSignal = false
  let hasToolActivity = false
  let finishReason = ''
  let rawFinishReason = ''

  if (input.result.fullStream) {
    const iterator = input.result.fullStream[Symbol.asyncIterator]()
    // 用于打断微任务链，让 IPC abort 任务得以在 chunk 之间执行
    const yieldToTaskQueue = () => new Promise<void>(resolve => setImmediate(resolve))
    try {
      while (true) {
        await yieldToTaskQueue()
        if (input.abortSignal?.aborted) throw new Error('AI stream aborted by user')
        const { done, value: part } = await nextWithAbort(iterator, input.abortSignal)
        if (done) break
        input.onPart?.(part)
        if (part?.type === 'error') {
          throw streamError(part.error)
        } else if (part?.type === 'finish') {
          finishReason = typeof part.finishReason === 'string' ? part.finishReason : ''
          rawFinishReason = typeof part.rawFinishReason === 'string' ? part.rawFinishReason : ''
        } else if (part?.type === 'text-delta') {
          const textDelta = toTextDelta(part)
          if (!textDelta) continue
          if (input.allowReasoning && thinkTagState) {
            const parsed = parseThinkTaggedChunk(textDelta, thinkTagState)
            if (parsed.reasoning && !hasStructuredReasoningSignal) {
              reasoning += parsed.reasoning
              input.onReasoning(parsed.reasoning)
            }
            if (parsed.content) {
              fullText += parsed.content
              input.onText(parsed.content)
            }
            continue
          }
          fullText += textDelta
          input.onText(textDelta)
        } else if (part?.type === 'reasoning-delta') {
          const reasoningDelta = toTextDelta(part)
          if (reasoningDelta && input.allowReasoning) {
            hasStructuredReasoningSignal = true
            reasoning += reasoningDelta
            input.onReasoning(reasoningDelta)
          }
        } else if (part?.type === 'tool-call') {
          const toolCall = toToolCallPart(part)
          if (toolCall) {
            hasToolActivity = true
            input.onToolCall?.(toolCall)
          }
        } else if (part?.type === 'tool-result') {
          const toolResult = toToolResultPart(part)
          if (toolResult) {
            hasToolActivity = true
            input.onToolResult?.(toolResult)
          }
        } else if (part?.type === 'finish-step') {
          const stepUsage = toStepUsage(part)
          if (stepUsage) input.onFinishStep?.(stepUsage)
        }
      }
    } finally {
      iterator.return?.().catch(() => {})
    }
  } else if (input.result.textStream) {
    const iterator = input.result.textStream[Symbol.asyncIterator]()
    try {
      while (true) {
        const { done, value: chunk } = await nextWithAbort(iterator, input.abortSignal)
        if (done) break
        if (!chunk) continue
        const text = String(chunk)
        if (input.allowReasoning && thinkTagState) {
          const parsed = parseThinkTaggedChunk(text, thinkTagState)
          if (parsed.reasoning) {
            reasoning += parsed.reasoning
            input.onReasoning(parsed.reasoning)
          }
          if (parsed.content) {
            fullText += parsed.content
            input.onText(parsed.content)
          }
        } else {
          fullText += text
          input.onText(text)
        }
      }
    } finally {
      iterator.return?.().catch(() => {})
    }
  }

  input.assertNotAborted?.(input.abortSignal)

  if (input.allowReasoning && thinkTagState) {
    const tail = finalizeThinkTagStream(thinkTagState)
    if (tail.reasoning) {
      reasoning += tail.reasoning
      input.onReasoning(tail.reasoning)
    }
    if (tail.content) {
      fullText += tail.content
      input.onText(tail.content)
    }
  }

  const rawText = await resolveAsyncField(input.result.text)
  if (!fullText && rawText) {
    const fallbackText = String(rawText || '')
    if (input.allowReasoning) {
      const parsed = splitThinkTaggedText(fallbackText, input.modelId)
      fullText = parsed.content
      if (!reasoning && parsed.reasoning) {
        reasoning = parsed.reasoning
      }
    } else {
      fullText = fallbackText
    }
  }
  const rawReasoning = await resolveAsyncField(input.result.reasoningText)
  if (!reasoning && rawReasoning && input.allowReasoning) {
    reasoning = String(rawReasoning)
  }

  if (!fullText && !reasoning && !hasToolActivity) {
    const reason = rawFinishReason || finishReason
    throw new Error(
      reason
        ? `AI returned an empty response (finish reason: ${reason})`
        : 'AI returned an empty response'
    )
  }

  return { content: fullText || '', reasoning }
}
