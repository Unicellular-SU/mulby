import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  getImageProtocolSummary,
  getImageProfileSummary,
  imageProfilePatch,
  modelImageProfileOptions
} from '../components/ai-settings/shared'
import * as imageSettings from '../components/ai-settings/shared'

const rendererRoot = join(process.cwd(), 'src/renderer/components/ai-settings')

function source(file: string): string {
  return readFileSync(join(rendererRoot, file), 'utf8')
}

function defaultSection(contents: string): string {
  const advancedMarker = contents.indexOf(
    '{/* Advanced image protocol settings */}'
  )
  return advancedMarker >= 0
    ? contents.slice(0, advancedMarker)
    : contents
}

describe('AI image settings UI contract', () => {
  it('offers protocol profiles instead of heuristic engine presets', () => {
    const shared = source('shared.tsx')
    const provider = source('ProviderConfigPanel.tsx')
    assert.match(shared, /IMAGE_PROFILE_OPTIONS/)
    assert.match(shared, /openai-images/)
    assert.match(shared, /azure-openai-images/)
    assert.match(shared, /gemini-images/)
    assert.match(shared, /async-job-images/)
    assert.match(provider, /图片协议/)
    assert.doesNotMatch(provider, /图像引擎预设/)
  })

  it('shows capability details without requiring a protocol confirmation', () => {
    const provider = source('ProviderConfigPanel.tsx')
    assert.match(provider, /支持操作/)
    assert.match(provider, /尺寸模式/)
    assert.match(provider, /输出格式/)
    assert.match(provider, /最大张数/)
    assert.match(provider, /生命周期/)
    assert.match(provider, /原生预览/)
    assert.match(provider, /可取消/)
    assert.match(provider, /能力来源/)
    assert.doesNotMatch(provider, /需要确认/)
  })

  it('summarizes a deterministic catalog binding without persisting it', () => {
    const provider = {
      id: 'gateway',
      type: 'openai-compatible',
      enabled: true,
      baseURL: 'https://gateway.example/v1'
    }
    const summary = getImageProtocolSummary(
      provider,
      {
        id: 'gateway:image-model',
        label: 'Image model',
        description: '',
        modalities: {
          input: ['text', 'image'],
          output: ['image']
        }
      },
      {
        providerId: 'gateway',
        model: 'gateway:image-model',
        profile: {
          id: 'async-upload-reference-image-task-v1',
          version: '1',
          adapter: 'declarative-http-images'
        },
        capabilities: {
          operations: ['generate', 'edit'],
          input: {
            maxSourceImages: 1,
            maxReferenceImages: 16,
            supportsMask: false,
            acceptedMimeTypes: ['image/png']
          },
          output: {
            sizeMode: 'ratio',
            maxCount: 4
          },
          lifecycle: {
            mode: 'async',
            nativePreview: false,
            cancellable: false
          }
        },
        capabilitySources: {},
        warnings: [],
        requiresConfirmation: false,
        resolution: {
          providerId: 'gateway',
          configuredOrigin: 'https://gateway.example',
          providerModelId: 'image-model',
          matchedBindingId: 'catalog-gateway-image',
          profileId: 'async-upload-reference-image-task-v1',
          profileVersion: '1',
          capabilitySources: {},
          candidates: [],
          unresolvedReasons: []
        }
      }
    )
    assert.equal(summary.status, 'matched')
    assert.equal(
      summary.matchedBindingId,
      'catalog-gateway-image'
    )
    assert.equal('images' in provider, false)
  })

  it('clears dual-written legacy fields when returning to automatic recognition', () => {
    assert.deepEqual(
      imageProfilePatch(
        {
          id: 'gateway',
          enabled: true,
          imageSizeFormat: 'ratio',
          imageEditTransport: 'uploads',
          imageUploadsURL: 'https://upload.example',
          images: { profileId: 'legacy-openai-compatible' }
        },
        'auto'
      ),
      {
        images: undefined,
        imageSizeFormat: undefined,
        imageEditTransport: undefined,
        imageUploadsURL: undefined
      }
    )
  })

  it('summarizes provider capability overrides instead of only the base profile', () => {
    const summary = getImageProfileSummary({
      id: 'gateway',
      enabled: true,
      images: {
        profileId: 'openai-compatible-images',
        capabilityOverrides: {
          operations: ['generate'],
          output: {
            sizeMode: 'ratio',
            formats: ['webp'],
            maxCount: 2
          },
          lifecycle: {
            mode: 'async',
            nativePreview: true,
            cancellable: true
          }
        }
      }
    })
    assert.deepEqual(summary, {
      operations: '生成',
      sizeMode: '宽高比',
      formats: 'WebP',
      maxCount: '2',
      lifecycle: '异步任务',
      nativePreview: '是',
      cancellable: '是',
      capabilitySource: 'Provider 覆盖',
      requiresConfirmation: false
    })
  })

  it('keeps protocol controls out of the default provider form', () => {
    const provider = source('ProviderConfigPanel.tsx')
    assert.match(provider, /Base URL/)
    assert.match(provider, /API Key/)
    assert.match(provider, /自动识别/)
    assert.match(provider, /matchedBindingId/)
    assert.match(provider, /高级图片协议设置/)
    assert.doesNotMatch(
      defaultSection(provider),
      /自定义 Profile ID|生成端点覆盖|轮询端点覆盖/
    )
  })

  it('does not label non-billable model discovery as a paid image test', () => {
    const provider = source('ProviderConfigPanel.tsx')
    const models = source('ProviderModelsHeader.tsx')
    assert.match(`${provider}\n${models}`, /获取模型|刷新模型/)
    assert.doesNotMatch(provider, /测试连接（可能计费）/)
  })

  it('lets model settings select an image profile override', () => {
    const models = source('ProviderModelsPanel.tsx')
    const modals = source('AiSettingsModals.tsx')
    assert.match(models, /图片协议覆盖/)
    assert.match(modals, /图片协议覆盖/)
    assert.match(models, /高级图片协议/)
    assert.match(modals, /高级图片协议/)
  })

  it('uses actual catalog profile IDs for model-level custom overrides', () => {
    const options = modelImageProfileOptions(
      {
        id: 'gateway',
        enabled: true,
        images: { profileId: 'catalog-manga-profile' }
      },
      'catalog-model-profile'
    )
    assert.equal(options.includes('custom'), false)
    assert.equal(options.includes('catalog-manga-profile'), true)
    assert.equal(options.includes('catalog-model-profile'), true)
    assert.match(source('ProviderModelsPanel.tsx'), /modelImageProfileOptions/)
    assert.match(source('AiSettingsModals.tsx'), /modelImageProfileOptions/)
  })

  it('creates, reloads, and edits an arbitrary real model Profile ID', () => {
    const normalizeModelImageProfileId = (
      imageSettings as unknown as {
        normalizeModelImageProfileId?: (
          value: string
        ) => string | undefined
      }
    ).normalizeModelImageProfileId
    assert.equal(typeof normalizeModelImageProfileId, 'function')

    const saved = {
      images: {
        profileId: normalizeModelImageProfileId?.(
          ' catalog-manga-v2 '
        )
      }
    }
    const reloaded = JSON.parse(JSON.stringify(saved)) as typeof saved
    assert.equal(reloaded.images.profileId, 'catalog-manga-v2')
    reloaded.images.profileId =
      normalizeModelImageProfileId?.('catalog-manga-v3')
    assert.equal(reloaded.images.profileId, 'catalog-manga-v3')
    assert.equal(normalizeModelImageProfileId?.('custom'), undefined)

    const models = source('ProviderModelsPanel.tsx')
    const modals = source('AiSettingsModals.tsx')
    assert.match(models, /listAvailable/)
    assert.match(modals, /listAvailable/)
    assert.match(models, /<input/)
    assert.match(modals, /<input/)
  })

  it('preserves every incremental character while typing a Profile ID through the custom prefix', () => {
    const updateModelImageProfileDraft = (
      imageSettings as unknown as {
        updateModelImageProfileDraft?: (
          currentValue: string,
          rawInput: string
        ) => string
      }
    ).updateModelImageProfileDraft
    assert.equal(typeof updateModelImageProfileDraft, 'function')

    let controlledValue = ''
    for (const character of 'custom-manga-v2') {
      const browserValue = `${controlledValue}${character}`
      controlledValue =
        updateModelImageProfileDraft?.(
          controlledValue,
          browserValue
        ) || ''
    }

    assert.equal(controlledValue, 'custom-manga-v2')
    assert.equal(
      imageSettings.normalizeModelImageProfileId(controlledValue),
      'custom-manga-v2'
    )
    assert.equal(
      imageSettings.normalizeModelImageProfileId('custom'),
      undefined
    )
    assert.match(
      source('ProviderModelsPanel.tsx'),
      /updateModelImageProfileDraft/
    )
    assert.match(
      source('AiSettingsModals.tsx'),
      /updateModelImageProfileDraft/
    )
  })
})
