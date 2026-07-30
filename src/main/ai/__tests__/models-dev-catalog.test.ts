import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  normalizeModelsDevCatalog,
  resolveModelsDevIdentity
} from '../../../shared/ai/modelsDevCatalog'

describe('models.dev v2 catalog', () => {
  it('preserves provider, image output, capabilities, limits, cost and lifecycle metadata', () => {
    const snapshot = normalizeModelsDevCatalog({
      api: {
        aggregator: {
          id: 'aggregator',
          name: 'Aggregator',
          npm: '@ai-sdk/openai-compatible',
          api: 'https://gateway.example/v1',
          doc: 'https://gateway.example/docs',
          env: ['AGGREGATOR_API_KEY'],
          models: {
            'org/gemini-3.1-flash-image-preview-20260701': {
              name: 'Gemini Image',
              family: 'gemini-image',
              modalities: {
                input: ['text', 'image'],
                output: ['image']
              },
              attachment: true,
              reasoning: false,
              tool_call: false,
              structured_output: true,
              temperature: true,
              limit: { context: 131072, input: 65536, output: 32768 },
              cost: { input: 0.2, output: 1.2 },
              status: 'beta',
              experimental: true,
              release_date: '2026-07-01',
              last_updated: '2026-07-20'
            }
          }
        }
      },
      models: {
        'google/gemini-3.1-flash-image-preview': {
          id: 'google/gemini-3.1-flash-image-preview',
          name: 'Gemini 3.1 Flash Image',
          family: 'gemini-image',
          open_weights: false
        }
      },
      generatedAt: '2026-07-30T00:00:00.000Z'
    })

    assert.equal(snapshot.schemaVersion, 2)
    assert.deepEqual(snapshot.providers.aggregator.env, [
      'AGGREGATOR_API_KEY'
    ])
    const model =
      snapshot.models[
        'aggregator/org/gemini-3.1-flash-image-preview-20260701'
      ]
    assert.deepEqual(model.modalities.output, ['image'])
    assert.equal(model.capabilities.attachment, true)
    assert.equal(model.limits?.context, 131072)
    assert.equal(model.cost?.output, 1.2)
    assert.equal(model.status, 'beta')
  })

  it('resolves provider-prefixed, path, case and dated aliases deterministically', () => {
    const snapshot = normalizeModelsDevCatalog({
      api: {
        aggregator: {
          id: 'aggregator',
          name: 'Aggregator',
          models: {
            'org/Gemini-3.1-Flash-Image-Preview-20260701': {
              name: 'Gemini Image',
              family: 'gemini-image',
              modalities: { input: ['text', 'image'], output: ['image'] }
            }
          }
        }
      },
      models: {},
      generatedAt: '2026-07-30T00:00:00.000Z'
    })

    const identity = resolveModelsDevIdentity(snapshot, {
      mulbyModelId:
        'aggregator:org/gemini-3.1-flash-image-preview-20260701',
      providerInstanceId: 'aggregator',
      providerType: 'new-api'
    })
    assert.equal(identity.match, 'exact-provider-model')
    assert.equal(identity.modelsDevProviderId, 'aggregator')
    assert.equal(identity.providerModelId.includes('org/'), true)
    assert.equal(identity.family, 'gemini-image')
    assert.deepEqual(identity.modalities?.output, ['image'])
  })
})
