import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AiImageProtocolBinding } from '../images/provider-profile'
import {
  originPatternMatches,
  resolveImageProtocolBinding,
  type ResolveImageProtocolBindingInput
} from '../images/protocol-resolver'

function familyBinding(
  id: string,
  profileId: string
): AiImageProtocolBinding {
  return {
    id,
    profileId,
    profileVersion: '1',
    match: { families: ['gemini-image'] }
  }
}

function exactBinding(
  id: string,
  profileId: string
): AiImageProtocolBinding {
  return {
    id,
    profileId,
    profileVersion: '1',
    match: {
      origins: ['https://image.gateway.example'],
      providerModelIds: ['nano-banana-2']
    }
  }
}

function conflictingInput(): ResolveImageProtocolBindingInput {
  return {
    provider: {
      id: 'gateway',
      type: 'new-api',
      enabled: true,
      baseURL: 'https://image.gateway.example/v1'
    },
    providerModelId: 'nano-banana-2',
    bindings: [
      {
        id: 'binding-a',
        profileId: 'profile-a',
        profileVersion: '1',
        match: { providerTypes: ['new-api'] }
      },
      {
        id: 'binding-b',
        profileId: 'profile-b',
        profileVersion: '1',
        match: { providerTypes: ['new-api'] }
      }
    ]
  }
}

describe('image protocol binding resolution', () => {
  it('prefers exact origin and provider model over family', () => {
    const result = resolveImageProtocolBinding({
      provider: {
        id: 'gateway',
        type: 'new-api',
        enabled: true,
        baseURL: 'https://image.gateway.example/v1'
      },
      providerModelId: 'nano-banana-2',
      identity: {
        match: 'unique-alias',
        providerModelId: 'nano-banana-2',
        canonicalModelId: 'google/gemini-image',
        family: 'gemini-image',
        modalities: { input: ['text', 'image'], output: ['image'] },
        candidates: ['google/gemini-image']
      },
      bindings: [
        familyBinding('family', 'family-profile'),
        exactBinding('exact', 'exact-profile')
      ]
    })
    assert.equal(result.binding?.id, 'exact')
    assert.equal(result.diagnostic.candidates[0]?.matched, true)
  })

  it('matches wildcard domains only at a label boundary', () => {
    assert.equal(originPatternMatches('*.example.com', 'https://a.example.com'), true)
    assert.equal(originPatternMatches('*.example.com', 'https://badexample.com'), false)
    assert.equal(originPatternMatches('*.example.com', 'https://example.com'), false)
  })

  it('returns a conflict instead of silently choosing equal bindings', () => {
    const result = resolveImageProtocolBinding(conflictingInput())
    assert.equal(result.binding, undefined)
    assert.equal(result.diagnostic.unresolvedReasons.includes('binding_conflict'), true)
  })

  it('reports a conflict when equal bindings differ only by response overrides', () => {
    const result = resolveImageProtocolBinding({
      provider: {
        id: 'gateway',
        type: 'new-api',
        enabled: true,
        baseURL: 'https://image.gateway.example/v1'
      },
      bindings: [
        {
          id: 'binding-response-a',
          profileId: 'profile-a',
          profileVersion: '1',
          match: { providerTypes: ['new-api'] },
          responseOverrides: { errorMessagePath: 'error.message' }
        },
        {
          id: 'binding-response-b',
          profileId: 'profile-a',
          profileVersion: '1',
          match: { providerTypes: ['new-api'] },
          responseOverrides: { errorMessagePath: 'message' }
        }
      ]
    })
    assert.equal(result.binding, undefined)
    assert.equal(
      result.diagnostic.unresolvedReasons.includes('binding_conflict'),
      true
    )
  })

  it('matches base path prefixes only at a segment boundary', () => {
    const binding: AiImageProtocolBinding = {
      id: 'path',
      profileId: 'p',
      profileVersion: '1',
      match: { basePathPrefixes: ['/v1'] }
    }
    const resolve = (baseURL: string) =>
      resolveImageProtocolBinding({
        provider: { id: 'gw', type: 'custom', enabled: true, baseURL },
        bindings: [binding]
      })
    assert.equal(resolve('https://gw.example/v1').binding?.id, 'path')
    assert.equal(resolve('https://gw.example/v1/models').binding?.id, 'path')
    assert.equal(resolve('https://gw.example/v1beta').binding, undefined)
  })

  it('matches model ids only via deterministic candidates', () => {
    const resolve = (providerModelId: string, patterns: string[]) =>
      resolveImageProtocolBinding({
        provider: {
          id: 'gw',
          type: 'custom',
          enabled: true,
          baseURL: 'https://gw.example/v1'
        },
        providerModelId,
        bindings: [
          {
            id: 'model',
            profileId: 'p',
            profileVersion: '1',
            match: { providerModelIds: patterns }
          }
        ]
      })
    // trim/lowercase
    assert.equal(resolve(' Nano-Banana-2 ', ['nano-banana-2']).binding?.id, 'model')
    // 路径末段候选
    assert.equal(resolve('google/nano-banana-2', ['nano-banana-2']).binding?.id, 'model')
    // 日期后缀候选
    assert.equal(resolve('gpt-image-1-20250801', ['gpt-image-1']).binding?.id, 'model')
    // 不做 contains/fuzzy 匹配
    assert.equal(resolve('nano-banana-2', ['banana']).binding, undefined)
    assert.equal(resolve('nano-banana-2-pro', ['nano-banana-2']).binding, undefined)
  })

  it('matches exact provider model ids without path or date candidates', () => {
    const resolve = (providerModelId: string) =>
      resolveImageProtocolBinding({
        provider: {
          id: 'gw',
          type: 'custom',
          enabled: true,
          baseURL: 'https://gw.example/v1'
        },
        providerModelId,
        bindings: [
          {
            id: 'exact-model',
            profileId: 'p',
            profileVersion: '1',
            match: { exactProviderModelIds: ['gpt-image-2'] }
          }
        ]
      })

    assert.equal(resolve(' GPT-IMAGE-2 ').binding?.id, 'exact-model')
    assert.equal(resolve('openai/gpt-image-2').binding, undefined)
    assert.equal(resolve('gpt-image-2-20260803').binding, undefined)
  })

  it('ignores catalog identity dimensions when the identity is ambiguous', () => {
    const result = resolveImageProtocolBinding({
      provider: {
        id: 'gateway',
        type: 'new-api',
        enabled: true,
        baseURL: 'https://image.gateway.example/v1'
      },
      providerModelId: 'nano-banana-2',
      identity: {
        match: 'ambiguous',
        providerModelId: 'nano-banana-2',
        canonicalModelId: 'google/gemini-image',
        family: 'gemini-image',
        candidates: ['google/gemini-image', 'other/gemini-image']
      },
      bindings: [familyBinding('family', 'family-profile')]
    })
    assert.equal(result.binding, undefined)
    assert.equal(
      result.diagnostic.unresolvedReasons.includes('no_matching_binding'),
      true
    )
  })

  it('requires declared modalities to be present in the identity', () => {
    const resolve = (output: string[]) =>
      resolveImageProtocolBinding({
        provider: {
          id: 'gateway',
          type: 'new-api',
          enabled: true,
          baseURL: 'https://image.gateway.example/v1'
        },
        providerModelId: 'nano-banana-2',
        identity: {
          match: 'unique-alias',
          providerModelId: 'nano-banana-2',
          modalities: { input: ['text'], output },
          candidates: []
        },
        bindings: [
          {
            id: 'modality',
            profileId: 'p',
            profileVersion: '1',
            match: {
              providerModelIds: ['nano-banana-2'],
              requiresOutputModalities: ['image']
            }
          }
        ]
      })
    assert.equal(resolve(['image']).binding?.id, 'modality')
    assert.equal(resolve(['text']).binding, undefined)
  })

  it('scores wildcard origins below exact origins', () => {
    const result = resolveImageProtocolBinding({
      provider: {
        id: 'gateway',
        type: 'new-api',
        enabled: true,
        baseURL: 'https://image.gateway.example/v1'
      },
      bindings: [
        {
          id: 'wild',
          profileId: 'p1',
          profileVersion: '1',
          match: { origins: ['*.gateway.example'] }
        },
        {
          id: 'exact',
          profileId: 'p2',
          profileVersion: '1',
          match: { origins: ['https://image.gateway.example'] }
        }
      ]
    })
    assert.equal(result.binding?.id, 'exact')
  })

  it('breaks equal scores by richer condition sets', () => {
    const result = resolveImageProtocolBinding({
      provider: {
        id: 'gateway',
        type: 'new-api',
        enabled: true,
        baseURL: 'https://image.gateway.example/v1'
      },
      bindings: [
        {
          id: 'plain',
          profileId: 'p1',
          profileVersion: '1',
          match: { origins: ['https://image.gateway.example'] }
        },
        {
          id: 'rich',
          profileId: 'p2',
          profileVersion: '1',
          match: {
            origins: ['https://image.gateway.example'],
            basePathPrefixes: ['/v1']
          }
        }
      ]
    })
    assert.equal(result.binding?.id, 'rich')
  })

  it('resolves identical outcomes deterministically without a conflict', () => {
    const result = resolveImageProtocolBinding({
      provider: {
        id: 'gateway',
        type: 'new-api',
        enabled: true,
        baseURL: 'https://image.gateway.example/v1'
      },
      bindings: [
        {
          id: 'b-dup',
          profileId: 'same',
          profileVersion: '1',
          match: { providerTypes: ['new-api'] }
        },
        {
          id: 'a-dup',
          profileId: 'same',
          profileVersion: '1',
          match: { providerTypes: ['new-api'] }
        }
      ]
    })
    assert.equal(result.binding?.id, 'a-dup')
    assert.deepEqual(result.diagnostic.unresolvedReasons, [])
  })
})
