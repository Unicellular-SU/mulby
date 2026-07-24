import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  getImageProfileSummary,
  modelImageProfileOptions
} from '../components/ai-settings/shared'
import * as imageSettings from '../components/ai-settings/shared'

const rendererRoot = join(process.cwd(), 'src/renderer/components/ai-settings')

function source(file: string): string {
  return readFileSync(join(rendererRoot, file), 'utf8')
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

  it('shows capability source and an explicit confirmation warning', () => {
    const provider = source('ProviderConfigPanel.tsx')
    assert.match(provider, /支持操作/)
    assert.match(provider, /尺寸模式/)
    assert.match(provider, /输出格式/)
    assert.match(provider, /最大张数/)
    assert.match(provider, /生命周期/)
    assert.match(provider, /原生预览/)
    assert.match(provider, /可取消/)
    assert.match(provider, /能力来源/)
    assert.match(provider, /requiresConfirmation/)
    assert.match(provider, /需要确认/)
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

  it('labels the real provider test action as potentially billable', () => {
    const provider = source('ProviderConfigPanel.tsx')
    assert.match(provider, /测试连接（可能计费）/)
  })

  it('lets model settings select an image profile override', () => {
    const models = source('ProviderModelsPanel.tsx')
    const modals = source('AiSettingsModals.tsx')
    assert.match(models, /图片协议覆盖/)
    assert.match(modals, /图片协议覆盖/)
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
