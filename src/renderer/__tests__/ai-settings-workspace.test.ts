import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const componentsRoot = join(process.cwd(), 'src/renderer/components')

function source(file: string): string {
  return readFileSync(join(componentsRoot, file), 'utf8')
}

describe('AI settings workspace information architecture', () => {
  it('separates cross-page navigation from current-page global defaults', () => {
    const header = source('ai-settings/AiSettingsHeader.tsx')

    assert.match(header, /eyebrow="AI 设置"/)
    assert.match(header, /title="供应商与模型"/)
    assert.match(header, /其他 AI 设置/)
    assert.match(header, /进入独立设置页面/)
    assert.match(header, /ChevronRight/)
    assert.match(header, /供应商与模型/)
    assert.match(header, /工具与联网/)
    assert.match(header, /图片任务/)
    assert.match(header, />\s*全局默认/)
    assert.match(header, /默认模型/)
    assert.match(header, /默认参数/)
    assert.doesNotMatch(header, /aria-label="AI 设置分类"/)
  })

  it('splits provider configuration into focused workspaces', () => {
    const workspace = source('ai-settings/ProviderSettingsSection.tsx')

    assert.match(workspace, /type ProviderWorkspace = 'connection' \| 'models' \| 'images' \| 'parameters'/)
    assert.match(workspace, /aria-label="供应商设置分类"/)
    assert.match(workspace, /label: '连接'/)
    assert.match(workspace, /label: '模型'/)
    assert.match(workspace, /label: '图片'/)
    assert.match(workspace, /label: '参数'/)
    assert.match(workspace, /activeWorkspace !== 'models'/)
    assert.match(workspace, /activeWorkspace === 'models'/)
  })

  it('keeps API keys masked behind the dedicated manager', () => {
    const connection = source('ai-settings/ProviderConfigPanel.tsx')

    assert.match(connection, /splitApiKeyString\(selectedProvider\.apiKey\)/)
    assert.match(connection, /已配置.*个密钥/)
    assert.match(connection, /onClick=\{openApiKeyManager\}/)
    assert.doesNotMatch(connection, /value=\{selectedProvider\.apiKey/)
  })
})
