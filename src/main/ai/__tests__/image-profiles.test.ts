import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AiProviderConfig } from '../../../shared/types/ai'
import { validateImageRequest } from '../images/capability-validator'
import type { AiImageProtocolBinding } from '../images/provider-profile'
import {
  getBuiltinImageProfile,
  getImageProfile,
  replaceImageCatalogBindings,
  replaceImageCatalogProfiles,
  replaceImageProtocolCatalog,
  resolveImageProfile,
  toPublicImageProtocolDiagnostic
} from '../images/profile-registry'
import * as imageProfiles from '../images/profile-registry'

describe('image profile resolution', () => {
  it('lets compatible gateways validate extended exact sizes without weakening OpenAI', () => {
    const request = {
      operation: 'generate' as const,
      model: 'image-model',
      prompt: 'wide scene',
      output: {
        exactSize: { width: 1280, height: 704 },
        count: 1
      }
    }

    const compatible = validateImageRequest(
      request,
      getBuiltinImageProfile('openai-compatible-images').capabilities
    )
    assert.equal(compatible.valid, true)

    const official = validateImageRequest(
      request,
      getBuiltinImageProfile('openai-images').capabilities
    )
    assert.equal(official.valid, false)
    assert.equal(
      official.errors[0]?.message,
      'The requested exact image size is not supported'
    )
  })

  it('lists built-in and verified catalog profile IDs for the system UI', () => {
    const listAvailableImageProfileIds = (
      imageProfiles as unknown as {
        listAvailableImageProfileIds?: () => string[]
      }
    ).listAvailableImageProfileIds
    assert.equal(typeof listAvailableImageProfileIds, 'function')
    replaceImageCatalogProfiles([
      {
        ...getBuiltinImageProfile('gemini-images'),
        id: 'catalog-manga-v2'
      }
    ])
    try {
      const ids = listAvailableImageProfileIds?.() || []
      assert.equal(ids.includes('gemini-images'), true)
      assert.equal(ids.includes('catalog-manga-v2'), true)
      assert.equal(ids.includes('custom'), false)
    } finally {
      replaceImageCatalogProfiles([])
    }
  })

  it('migrates legacy upload transport without probing', () => {
    const resolved = resolveImageProfile({
      provider: {
        id: 'gateway',
        type: 'openai-compatible',
        enabled: true,
        baseURL: 'https://gateway.example/v1',
        imageSizeFormat: 'ratio',
        imageEditTransport: 'uploads',
        imageUploadsURL: 'https://uploads.example/images'
      },
      model: { id: 'gateway:image', label: 'Image', description: '' }
    })
    assert.equal(resolved.profile.id, 'legacy-openai-compatible')
    assert.equal(resolved.profile.request.editTransport, 'uploads')
    assert.equal(
      resolved.profile.endpoints.upload,
      'https://uploads.example/images'
    )
    assert.equal(resolved.capabilitySources.output, 'legacy')
  })

  it('applies model capability overrides before provider defaults', () => {
    const resolved = resolveImageProfile({
      provider: {
        id: 'openai',
        type: 'openai',
        enabled: true,
        images: { profileId: 'openai-images' }
      },
      model: {
        id: 'openai:gpt-image-1',
        label: 'Image',
        description: '',
        images: { capabilityOverrides: { output: { maxCount: 1 } } }
      }
    })
    assert.equal(resolved.capabilities.output.maxCount, 1)
  })

  it('rejects mask input when the profile does not support inpaint', () => {
    const result = validateImageRequest(
      {
        operation: 'inpaint',
        model: 'm',
        prompt: 'p',
        inputs: [
          { attachmentId: 'source', role: 'source' },
          { attachmentId: 'mask', role: 'mask' }
        ]
      },
      {
        operations: ['generate'],
        input: {
          maxSourceImages: 0,
          maxReferenceImages: 0,
          supportsMask: false,
          acceptedMimeTypes: ['image/png']
        },
        output: { sizeMode: 'omit', maxCount: 1 },
        lifecycle: {
          mode: 'sync',
          nativePreview: false,
          cancellable: false
        }
      }
    )
    assert.equal(result.valid, false)
    assert.equal(result.errors[0]?.code, 'unsupported_operation')
  })
})

describe('image protocol binding integration', () => {
  const gatewayProvider: AiProviderConfig = {
    id: 'gateway',
    type: 'new-api',
    enabled: true,
    baseURL: 'https://image.gateway.example/v1'
  }
  const gatewayBinding: AiImageProtocolBinding = {
    id: 'gateway-async',
    profileId: 'async-job-images',
    profileVersion: '1',
    match: {
      origins: ['https://image.gateway.example'],
      providerModelIds: ['nano-banana-2']
    },
    endpointOverrides: { poll: '/v1/tasks/{providerTaskId}' },
    capabilityOverrides: { output: { maxCount: 2 } }
  }
  const gatewayModel = {
    id: 'gateway:nano-banana-2',
    label: 'Image',
    description: ''
  }

  it('resolves a verified catalog binding when nothing is explicitly configured', () => {
    replaceImageCatalogBindings([gatewayBinding])
    try {
      const resolved = resolveImageProfile({
        provider: gatewayProvider,
        model: gatewayModel
      })
      assert.equal(resolved.profile.id, 'async-job-images')
      assert.equal(resolved.profile.endpoints.poll, '/v1/tasks/{providerTaskId}')
      assert.equal(resolved.capabilities.output.maxCount, 2)
      assert.equal(resolved.requiresConfirmation, false)
      assert.equal(resolved.diagnostic?.matchedBindingId, 'gateway-async')
      assert.deepEqual(resolved.diagnostic?.unresolvedReasons, [])
    } finally {
      replaceImageCatalogBindings([])
    }
  })

  it('exposes the matched binding in a sanitized public diagnostic', () => {
    replaceImageCatalogBindings([gatewayBinding])
    try {
      const resolved = resolveImageProfile({
        provider: gatewayProvider,
        model: gatewayModel
      })
      assert.ok(resolved.diagnostic)
      const resolution = toPublicImageProtocolDiagnostic(resolved.diagnostic)
      assert.equal(resolution.matchedBindingId, 'gateway-async')
      assert.equal(resolution.profileId, 'async-job-images')
      assert.equal(resolution.providerId, 'gateway')
      assert.equal(
        resolution.configuredOrigin,
        'https://image.gateway.example'
      )
      assert.equal(resolution.providerModelId, 'nano-banana-2')
      assert.deepEqual(resolution.unresolvedReasons, [])
      const matched = resolution.candidates.find(
        (candidate) => candidate.bindingId === 'gateway-async'
      )
      assert.deepEqual(matched, {
        bindingId: 'gateway-async',
        matched: true,
        reason: 'matched'
      })
      // 公共诊断不携带内部评分/密钥/完整 URL。
      assert.equal('score' in resolution.candidates[0], false)
      assert.equal('profileId' in resolution.candidates[0], false)
    } finally {
      replaceImageCatalogBindings([])
    }
  })

  it('prefers an explicit model profile over catalog bindings', () => {
    replaceImageCatalogBindings([gatewayBinding])
    try {
      const resolved = resolveImageProfile({
        provider: gatewayProvider,
        model: {
          ...gatewayModel,
          images: { profileId: 'openai-compatible-images' }
        }
      })
      assert.equal(resolved.profile.id, 'openai-compatible-images')
      assert.equal(resolved.profile.endpoints.poll, undefined)
      assert.equal(resolved.diagnostic, undefined)
    } finally {
      replaceImageCatalogBindings([])
    }
  })

  it('prefers an explicit provider profile over catalog bindings', () => {
    replaceImageCatalogBindings([gatewayBinding])
    try {
      const resolved = resolveImageProfile({
        provider: {
          ...gatewayProvider,
          images: { profileId: 'multipart-images' }
        },
        model: gatewayModel
      })
      assert.equal(resolved.profile.id, 'multipart-images')
      assert.equal(resolved.diagnostic, undefined)
    } finally {
      replaceImageCatalogBindings([])
    }
  })

  it('requires confirmation and diagnostics for unknown new-api gateways', () => {
    const resolved = resolveImageProfile({
      provider: gatewayProvider,
      model: { id: 'gateway:unknown-model', label: 'Image', description: '' }
    })
    assert.equal(resolved.profile.id, 'openai-compatible-images')
    assert.equal(resolved.requiresConfirmation, true)
    assert.equal(
      resolved.diagnostic?.unresolvedReasons.includes('no_matching_binding'),
      true
    )
  })

  it('keeps verified built-in defaults for unmatched official providers', () => {
    const resolved = resolveImageProfile({
      provider: { id: 'openai', type: 'openai', enabled: true },
      model: { id: 'openai:gpt-image-1', label: 'Image', description: '' }
    })
    assert.equal(resolved.profile.id, 'openai-images')
    assert.equal(resolved.requiresConfirmation, false)
  })

  it('applies declarative request overrides from the matched binding', () => {
    const profile = {
      ...getBuiltinImageProfile('openai-compatible-images'),
      id: 'binding-request-override-profile',
      adapter: 'declarative-http-images',
      request: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'prompt', target: 'original', transport: 'json' }
        ]
      }
    }
    replaceImageProtocolCatalog({
      version: 'request-override-test',
      profiles: [profile as never],
      bindings: [
        {
          id: 'request-override-binding',
          profileId: profile.id,
          profileVersion: profile.version,
          match: { origins: ['https://image.gateway.example'] },
          requestOverrides: {
            fieldMappings: [
              {
                source: 'prompt',
                target: 'overridden',
                transport: 'json'
              }
            ]
          }
        }
      ]
    })
    try {
      const resolved = resolveImageProfile({ provider: gatewayProvider })
      const request = resolved.profile.request as unknown as {
        fieldMappings: Array<{ target: string }>
      }
      assert.equal(resolved.diagnostic?.matchedBindingId, 'request-override-binding')
      assert.equal(request.fieldMappings[0]?.target, 'overridden')
    } finally {
      replaceImageProtocolCatalog({ version: '', profiles: [], bindings: [] })
    }
  })

  it('does not expose mutable nested catalog profile state', () => {
    const profile = {
      ...getBuiltinImageProfile('openai-compatible-images'),
      id: 'immutable-v2-profile',
      adapter: 'declarative-http-images',
      request: {
        encoding: 'json',
        responseMode: 'json',
        fieldMappings: [
          { source: 'prompt', target: 'prompt', transport: 'json' }
        ]
      },
      submissionSafety: {
        mode: 'idempotency',
        location: 'json',
        target: 'metadata.request_id'
      }
    }
    replaceImageProtocolCatalog({
      version: 'immutable-test',
      profiles: [profile as never],
      bindings: []
    })
    try {
      const first = getImageProfile(profile.id) as unknown as {
        request: { fieldMappings: Array<{ target: string }> }
        submissionSafety: { target: string }
      }
      first.request.fieldMappings[0].target = 'tampered'
      first.submissionSafety.target = 'tampered'

      const second = getImageProfile(profile.id) as unknown as {
        request: { fieldMappings: Array<{ target: string }> }
        submissionSafety: { target: string }
      }
      assert.equal(second.request.fieldMappings[0]?.target, 'prompt')
      assert.equal(second.submissionSafety.target, 'metadata.request_id')
    } finally {
      replaceImageProtocolCatalog({ version: '', profiles: [], bindings: [] })
    }
  })
})
