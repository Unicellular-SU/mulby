import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { aggregateSdkStreamResult } from '../service/reply-aggregation'

async function* stream(parts: Array<Record<string, unknown>>) {
  for (const part of parts) yield part
}

describe('AI SDK reply aggregation', () => {
  it('propagates SDK stream errors instead of completing with an empty reply', async () => {
    await assert.rejects(
      aggregateSdkStreamResult({
        result: {
          fullStream: stream([
            { type: 'start' },
            { type: 'error', error: new Error('upstream rejected the request') }
          ])
        },
        allowReasoning: false,
        onText: () => {},
        onReasoning: () => {}
      }),
      /upstream rejected the request/
    )
  })

  it('rejects a silent empty completion', async () => {
    await assert.rejects(
      aggregateSdkStreamResult({
        result: {
          fullStream: stream([
            { type: 'start' },
            { type: 'finish', finishReason: 'other' }
          ])
        },
        allowReasoning: false,
        onText: () => {},
        onReasoning: () => {}
      }),
      /empty response.*other/i
    )
  })

  it('still accepts a tool-only step while the SDK continues its tool loop', async () => {
    const toolCalls: string[] = []
    const result = await aggregateSdkStreamResult({
      result: {
        fullStream: stream([
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'lookup',
            input: { query: 'Mulby' }
          },
          { type: 'finish', finishReason: 'tool-calls' }
        ])
      },
      allowReasoning: false,
      onText: () => {},
      onReasoning: () => {},
      onToolCall: (toolCall) => toolCalls.push(toolCall.name)
    })

    assert.deepEqual(result, { content: '', reasoning: '' })
    assert.deepEqual(toolCalls, ['lookup'])
  })
})
