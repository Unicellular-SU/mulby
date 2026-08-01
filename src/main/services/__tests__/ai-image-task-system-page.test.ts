import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { IpcRenderer } from 'electron'
import {
  SYSTEM_PAGE_IDS,
  isSystemPageId,
  systemPageOpenEvents,
  systemPageTitle
} from '../../../shared/system-page-route'
import { createAppPluginApi } from '../../../preload/apis/app-plugin-api'
import AiSettingsHeader from '../../../renderer/components/ai-settings/AiSettingsHeader'

function createFakeIpcRenderer(listeners: Map<string, Set<(...args: unknown[]) => void>>): IpcRenderer {
  return {
    on(channel: string, listener: (...args: unknown[]) => void) {
      const channelListeners = listeners.get(channel) ?? new Set()
      channelListeners.add(listener)
      listeners.set(channel, channelListeners)
      return this
    },
    removeListener(channel: string, listener: (...args: unknown[]) => void) {
      const channelListeners = listeners.get(channel)
      channelListeners?.delete(listener)
      if (channelListeners?.size === 0) listeners.delete(channel)
      return this
    }
  } as IpcRenderer
}

test('ai image tasks route exposes its renderer id, title and open event', () => {
  assert.equal(isSystemPageId('ai-image-tasks'), true)
  assert.equal(SYSTEM_PAGE_IDS.includes('ai-image-tasks'), true)
  assert.equal(systemPageTitle('ai-image-tasks'), 'AI 图片任务')
  assert.deepEqual(systemPageOpenEvents('ai-image-tasks'), ['app:openAiImageTasks'])
})

test('ai image tasks preload subscription forwards once and removes its listener', () => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const api = createAppPluginApi(createFakeIpcRenderer(listeners))
  let opened = 0

  const off = api.app.onOpenAiImageTasks(() => {
    opened += 1
  })

  assert.equal(listeners.get('app:openAiImageTasks')?.size, 1)
  listeners.get('app:openAiImageTasks')?.forEach((listener) => listener({}))
  assert.equal(opened, 1)

  off()
  assert.equal(listeners.has('app:openAiImageTasks'), false)
})

test('AI settings renders the image tasks action immediately after default params', () => {
  const html = renderToStaticMarkup(createElement(AiSettingsHeader, {
    onBack: () => undefined,
    onOpenGlobalDefaultModelModal: () => undefined,
    onOpenDefaultParamsModal: () => undefined,
    onOpenImageTasks: () => undefined
  }))

  const defaultParamsIndex = html.indexOf('默认参数')
  const imageTasksIndex = html.indexOf('图片任务')
  assert.notEqual(defaultParamsIndex, -1)
  assert.notEqual(imageTasksIndex, -1)
  assert.ok(defaultParamsIndex < imageTasksIndex)
})
