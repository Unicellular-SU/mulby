import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  resolveTestModelId,
  resolveTestProviderType
} from '../service/test-connection-routing'

describe('model connection test routing', () => {
  it('lets an explicit Responses endpoint override the saved provider protocol', () => {
    const providerType = resolveTestProviderType({
      testInput: {
        providerId: 'gateway',
        providerType: 'openai-compatible',
        endpointType: 'openai-response'
      },
      configuredProvider: {
        id: 'gateway',
        type: 'openai-compatible',
        enabled: true,
        baseURL: 'https://gateway.example/v1'
      }
    })

    assert.equal(providerType, 'openai-response')
  })

  it('maps an explicit OpenAI endpoint to Chat Completions compatibility mode', () => {
    const providerType = resolveTestProviderType({
      testInput: {
        providerId: 'gateway',
        providerType: 'openai-response',
        endpointType: 'openai'
      }
    })

    assert.equal(providerType, 'openai-compatible')
  })

  it('uses the model endpoint when automatic detection is selected', () => {
    const providerType = resolveTestProviderType({
      testInput: {
        providerId: 'gateway',
        providerType: 'openai-compatible'
      },
      declaredProvider: {
        id: 'gateway',
        type: 'openai-compatible',
        enabled: true,
        baseURL: 'https://gateway.example/v1'
      },
      model: {
        id: 'gateway:gpt-5.6-sol',
        label: 'gpt-5.6-sol',
        description: '',
        endpointType: 'openai-response'
      }
    })

    assert.equal(providerType, 'openai-response')
  })

  it('preserves an explicitly selected provider protocol in automatic mode', () => {
    const providerType = resolveTestProviderType({
      testInput: {
        providerId: 'gateway',
        providerType: 'openai-response'
      },
      configuredProvider: {
        id: 'gateway',
        type: 'openai-compatible',
        enabled: true
      }
    })

    assert.equal(providerType, 'openai-response')
  })

  it('removes only the selected provider prefix from model IDs', () => {
    assert.equal(
      resolveTestModelId('gateway:qwen:latest', 'gateway'),
      'qwen:latest'
    )
    assert.equal(
      resolveTestModelId('gateway:gpt-5.6-sol', 'other-provider'),
      'gpt-5.6-sol'
    )
  })
})
