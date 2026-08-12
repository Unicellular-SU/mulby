import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Children,
  isValidElement,
  type ButtonHTMLAttributes,
  type ReactElement,
  type ReactNode
} from 'react'
import type { BrowserWindow, IpcRenderer } from 'electron'
import {
  SYSTEM_PAGE_IDS,
  isSystemPageId,
  systemPageOpenEvents,
  systemPageTitle
} from '../../../shared/system-page-route'
import { createAppPluginApi } from '../../../preload/apis/app-plugin-api'
import AiSettingsHeader from '../../../renderer/components/ai-settings/AiSettingsHeader'
import {
  createAiImageTasksViewNavigation,
  navigateToAiImageTasks,
  subscribeToOpenAiImageTasks
} from '../../../renderer/ai-image-tasks-route'
import { parseSystemWindowBootstrap } from '../../../renderer/App'
import { normalizeOpenPayload } from '../../ipc/system-page'
import { SystemPageWindowManager } from '../system-page-window-manager'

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

function collectButtons(node: ReactNode): ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>[] {
  const buttons: ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>[] = []
  Children.forEach(node, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return
    if (child.type === 'button') {
      buttons.push(child as ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>)
      return
    }
    buttons.push(...collectButtons(child.props.children))
  })
  return buttons
}

function collectText(node: ReactNode): string {
  let text = ''
  Children.forEach(node, (child) => {
    if (typeof child === 'string' || typeof child === 'number') {
      text += String(child)
      return
    }
    if (isValidElement<{ children?: ReactNode }>(child)) {
      text += collectText(child.props.children)
    }
  })
  return text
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

test('system page IPC accepts the ai image tasks route payload', () => {
  assert.deepEqual(normalizeOpenPayload({ page: 'ai-image-tasks' }), {
    page: 'ai-image-tasks'
  })
})

test('system page manager dispatches the shared ai image tasks event', async () => {
  const targetMessages: Array<[string, ...unknown[]]> = []
  const mainMessages: Array<[string, ...unknown[]]> = []
  let title = ''
  const detachedWindow = {
    id: 2,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    focus: () => undefined,
    setTitle: (value: string) => {
      title = value
    },
    webContents: {
      isDestroyed: () => false,
      send: (channel: string, ...args: unknown[]) => {
        targetMessages.push([channel, ...args])
      }
    }
  } as unknown as BrowserWindow
  const mainWindow = {
    id: 1,
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel: string, ...args: unknown[]) => {
        mainMessages.push([channel, ...args])
      }
    }
  } as unknown as BrowserWindow
  const manager = new SystemPageWindowManager()
  Object.assign(manager as unknown as Record<string, unknown>, {
    mainWindow,
    detachedWindow
  })

  assert.equal(await manager.openAttached({ page: 'ai-image-tasks' }), true)
  assert.deepEqual(targetMessages, [['app:openAiImageTasks']])
  assert.equal(title, 'AI 图片任务')
  assert.equal(mainMessages.at(-1)?.[0], 'systemPage:state')
  assert.deepEqual(mainMessages.at(-1)?.[1], {
    open: true,
    mode: 'detached',
    page: 'ai-image-tasks',
    title: 'AI 图片任务'
  })
})

test('ai image tasks navigation uses a local view for system windows', () => {
  const opened: unknown[] = []
  const viewModes: string[] = []

  navigateToAiImageTasks({
    isSystemWindow: true,
    openSystemPage: (payload) => opened.push(payload),
    setViewMode: (viewMode) => viewModes.push(viewMode)
  })

  assert.deepEqual(opened, [])
  assert.deepEqual(viewModes, ['ai-image-tasks'])
})

test('ai image tasks navigation opens an exact system page payload outside system windows', () => {
  const opened: unknown[] = []
  const viewModes: string[] = []

  navigateToAiImageTasks({
    isSystemWindow: false,
    openSystemPage: (payload) => opened.push(payload),
    setViewMode: (viewMode) => viewModes.push(viewMode)
  })

  assert.deepEqual(opened, [{ page: 'ai-image-tasks' }])
  assert.deepEqual(viewModes, [])
})

test('system window bootstrap accepts the ai image tasks page', () => {
  const bootstrap = parseSystemWindowBootstrap(
    '?mulbySystemWindow=1&mulbySystemPage=ai-image-tasks'
  )

  assert.equal(bootstrap.isSystemWindow, true)
  assert.equal(bootstrap.initialViewMode, 'ai-image-tasks')
})

test('app event subscription invokes image task navigation and unsubscribes', () => {
  let listener: (() => void) | undefined
  let unsubscribed = 0
  const opened: unknown[] = []

  const off = subscribeToOpenAiImageTasks({
    onOpenAiImageTasks: (callback) => {
      listener = callback
      return () => {
        listener = undefined
        unsubscribed += 1
      }
    }
  }, () => {
    navigateToAiImageTasks({
      isSystemWindow: false,
      openSystemPage: (payload) => opened.push(payload),
      setViewMode: () => assert.fail('non-system event must not set a local view')
    })
  })

  listener?.()
  assert.deepEqual(opened, [{ page: 'ai-image-tasks' }])
  off()
  assert.equal(listener, undefined)
  assert.equal(unsubscribed, 1)
})

test('ai image tasks child navigation returns exactly to ai settings', () => {
  const viewModes: string[] = []
  const props = createAiImageTasksViewNavigation((viewMode) => viewModes.push(viewMode))

  props.onBack()

  assert.deepEqual(viewModes, ['ai-settings'])
})

test('AI settings binds the image tasks click to the cross-page settings menu', () => {
  const calls = {
    defaultModel: 0,
    defaultParams: 0,
    imageTasks: 0,
    toolSettings: 0
  }
  const header = AiSettingsHeader({
    onBack: () => undefined,
    onOpenGlobalDefaultModelModal: () => {
      calls.defaultModel += 1
    },
    onOpenDefaultParamsModal: () => {
      calls.defaultParams += 1
    },
    onOpenImageTasks: () => {
      calls.imageTasks += 1
    },
    onOpenToolSettings: () => {
      calls.toolSettings += 1
    }
  })

  assert.ok(isValidElement<{ actions?: ReactNode }>(header))
  const buttons = collectButtons(header.props.actions)
  const imageTasksButton = buttons.find((button) => (
    collectText(button.props.children).includes('图片任务')
  ))

  assert.ok(imageTasksButton)
  imageTasksButton.props.onClick?.({
    currentTarget: { closest: () => null }
  } as never)
  assert.deepEqual(calls, {
    defaultModel: 0,
    defaultParams: 0,
    imageTasks: 1,
    toolSettings: 0
  })
})
