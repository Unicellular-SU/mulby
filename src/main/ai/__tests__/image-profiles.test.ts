import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { validateImageRequest } from '../images/capability-validator'
import {
  getBuiltinImageProfile,
  replaceImageCatalogProfiles,
  resolveImageProfile
} from '../images/profile-registry'
import * as imageProfiles from '../images/profile-registry'

describe('image profile resolution', () => {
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
