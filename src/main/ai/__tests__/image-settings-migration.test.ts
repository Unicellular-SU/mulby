import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  normalizeImageModelSettings,
  normalizeImageProviderSettings,
  withLegacyImageFields,
  withLegacyImageModelFields
} from '../config'
import { resolveImageProfile } from '../images/profile-registry'

describe('image settings migration', () => {
  it('maps legacy task gateway fields to the legacy profile', () => {
    const provider = normalizeImageProviderSettings({
      id: 'gateway',
      enabled: true,
      type: 'openai-compatible',
      imageSizeFormat: 'ratio',
      imageEditTransport: 'uploads',
      imageUploadsURL: 'https://upload.example'
    })
    assert.equal(
      provider.images?.profileId,
      'legacy-openai-compatible'
    )
    assert.equal(
      provider.images?.endpointOverrides?.upload,
      'https://upload.example'
    )
    assert.equal(
      provider.images?.capabilityOverrides?.output?.sizeMode,
      'ratio'
    )
  })

  it('preserves explicit image settings instead of re-migrating legacy fields', () => {
    const provider = normalizeImageProviderSettings({
      id: 'gateway',
      enabled: true,
      imageSizeFormat: 'ratio',
      images: {
        profileId: 'async-job-images',
        profileVersion: '1'
      }
    })
    assert.deepEqual(provider.images, {
      profileId: 'async-job-images',
      profileVersion: '1'
    })
  })

  it('dual-writes new profile settings to legacy fields', () => {
    const provider = withLegacyImageFields({
      id: 'openai',
      enabled: true,
      images: { profileId: 'openai-images' }
    })
    assert.equal(provider.imageSizeFormat, 'pixels')
    assert.equal(provider.imageEditTransport, 'multipart')
  })

  it('does not let dual-written legacy fields override an explicit profile', () => {
    const provider = withLegacyImageFields({
      id: 'gemini',
      type: 'gemini',
      enabled: true,
      images: {
        profileId: 'gemini-images',
        capabilityOverrides: {
          output: { maxCount: 2 }
        }
      }
    })
    const resolved = resolveImageProfile({ provider })
    assert.equal(resolved.profile.id, 'gemini-images')
    assert.equal(resolved.capabilitySources.output, 'provider')
  })

  it('migrates and dual-writes model size overrides', () => {
    const migrated = normalizeImageModelSettings({
      id: 'gateway:image-model',
      label: 'image-model',
      description: '',
      imageSizeFormat: 'omit'
    })
    assert.equal(
      migrated.images?.capabilityOverrides?.output?.sizeMode,
      'omit'
    )

    const saved = withLegacyImageModelFields({
      ...migrated,
      images: {
        capabilityOverrides: {
          output: { sizeMode: 'ratio' }
        }
      }
    })
    assert.equal(saved.imageSizeFormat, 'ratio')
  })

  it('keeps a migrated model-level upload transport effective', () => {
    const model = normalizeImageModelSettings({
      id: 'gateway:image-model',
      label: 'image-model',
      description: '',
      imageEditTransport: 'uploads'
    })
    const resolved = resolveImageProfile({
      provider: {
        id: 'gateway',
        type: 'openai-compatible',
        enabled: true
      },
      model
    })
    assert.equal(
      resolved.profile.id,
      'legacy-openai-compatible'
    )
    assert.equal(resolved.profile.request.editTransport, 'uploads')
  })
})
