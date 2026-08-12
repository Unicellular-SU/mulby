import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const settingsRoot = join(process.cwd(), 'src/renderer/components/ai-settings')

function source(file: string): string {
  return readFileSync(join(settingsRoot, file), 'utf8')
}

describe('AI model connection test UI contract', () => {
  it('places model tests in model management', () => {
    const panel = source('ProviderModelsPanel.tsx')
    const modal = source('ModelConnectionTestModal.tsx')

    assert.match(panel, /ModelConnectionTestModal/)
    assert.match(panel, />\s*测试\s*</)
    assert.match(modal, /测试模型连接/)
    assert.match(modal, /端点类型/)
    assert.match(modal, /流式模式/)
    assert.match(modal, /筛选模型/)
    assert.match(modal, /testConnectionStream/)
    assert.match(modal, /testConnection\(input\)/)
  })

  it('keeps API key management focused on adding and removing masked keys', () => {
    const modal = source('AiSettingsModals.tsx')
    const hook = source('useProviderApiKeys.ts')

    assert.match(modal, /maskApiKey/)
    assert.match(modal, /添加密钥/)
    assert.doesNotMatch(modal, /apiKeyTestModel/)
    assert.doesNotMatch(modal, /onTestSingleApiKey/)
    assert.doesNotMatch(hook, /testConnection/)
  })

  it('sends draft provider and endpoint routing to the host test API', () => {
    const modal = source('ModelConnectionTestModal.tsx')

    assert.match(modal, /providerType: inferProviderType\(provider\)/)
    assert.match(modal, /endpointType,/)
    assert.match(modal, /anthropicBaseURL: provider\.anthropicBaseURL/)
    assert.match(modal, /headers: provider\.headers/)
  })
})
