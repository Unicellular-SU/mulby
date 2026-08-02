import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AiImageSystemTaskDetail,
  AiImageSystemTaskEvent,
  AiImageSystemTaskSummary,
  AiImageTaskExportRequest
} from '../../shared/types/ai'
import { AiImageTaskDetail } from '../components/ai-image-tasks/AiImageTaskDetail'
import {
  AiImageTaskExportDialog,
  installModalFocusController
} from '../components/ai-image-tasks/AiImageTaskExportDialog'
import { AiImageTaskFilters } from '../components/ai-image-tasks/AiImageTaskFilters'
import { AiImageTaskList } from '../components/ai-image-tasks/AiImageTaskList'
import {
  cancelImageTask,
  exportImageTasks,
  retryImageTask
} from '../components/ai-image-tasks/useAiImageTasksViewModel'
import AiImageTasksView, {
  executeImageTaskRecovery,
  imageTaskCancelConfirmation,
  imageTaskCancelSuccessMessage,
  handleImageTaskRetryFailure,
  imageTaskRecoverySuccessMessage
} from '../components/AiImageTasksView'

const summary: AiImageSystemTaskSummary = {
  taskId: 'task-visible-001',
  clientTag: 'tech-manga',
  request: {
    operation: 'edit',
    model: 'gemini-image',
    inputCount: 2,
    output: {
      aspectRatio: '16:9',
      resolution: '2K',
      format: 'webp',
      count: 2
    }
  },
  state: 'unknown',
  revision: 7,
  progress: 0.64,
  artifacts: [
    {
      artifactId: 'artifact-visible-001',
      attachmentId: 'attachment-private-001',
      mimeType: 'image/webp',
      size: 245_760,
      width: 1536,
      height: 864,
      sha256: 'a1b2c3d4e5f6',
      createdAt: '2026-08-01T09:05:00.000Z'
    }
  ],
  error: {
    code: 'submit_ambiguous',
    phase: 'submit',
    message: '供应商是否接受请求尚不明确',
    retryable: true,
    billed: 'unknown',
    providerCode: 'ASYNC_UNKNOWN',
    httpStatus: 504
  },
  billed: 'unknown',
  downloadAttempt: 0,
  recoveryAction: 'none',
  createdAt: '2026-08-01T09:00:00.000Z',
  updatedAt: '2026-08-01T09:06:00.000Z',
  ownerPluginId: 'plugin.tech-manga',
  providerId: 'provider.gemini',
  profileId: 'async-image-v2',
  profileVersion: '2.4.0',
  bindingId: 'binding.gemini-image',
  adapter: { id: 'declarative-http-images', version: '3.1.0' }
}

const detail: AiImageSystemTaskDetail = {
  ...summary,
  fullRequest: {
    operation: 'edit',
    model: 'gemini-image',
    prompt: '把城市夜景改成技术漫画封面',
    clientTag: 'tech-manga',
    inputs: [
      { attachmentId: 'input-1', role: 'source' },
      { attachmentId: 'input-2', role: 'reference' }
    ],
    output: summary.request.output
  },
  lifecycle: {
    mode: 'async',
    nativePreview: true,
    cancellable: false
  },
  cancelExpectation: {
    scope: 'local',
    remoteMayContinue: true
  },
  sourceExport: {
    available: false,
    urlCount: 0,
    unavailableReason: 'decrypt_failed'
  }
}

const events: AiImageSystemTaskEvent[] = [
  {
    eventId: 'event-7',
    taskId: summary.taskId,
    revision: 7,
    type: 'terminal',
    state: 'unknown',
    error: summary.error,
    timestamp: Date.parse('2026-08-01T09:06:00.000Z')
  }
]

function renderImageTasksView(): string {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      mulby: {
        ai: {
          images: {
            tasks: {},
            systemTasks: {}
          }
        }
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval
    }
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {}
  })

  try {
    return renderToStaticMarkup(createElement(AiImageTasksView, {
      onBack: () => {}
    }))
  } finally {
    if (windowDescriptor) {
      Object.defineProperty(globalThis, 'window', windowDescriptor)
    } else {
      delete (globalThis as { window?: unknown }).window
    }
    if (documentDescriptor) {
      Object.defineProperty(globalThis, 'document', documentDescriptor)
    } else {
      delete (globalThis as { document?: unknown }).document
    }
  }
}

class FakeModalDocument {
  activeElement: FakeModalElement | null = null
}

class FakeModalElement {
  parentElement: FakeModalElement | null = null
  children: FakeModalElement[] = []
  inert = false
  disabled = false
  tabIndex = 0

  constructor(readonly documentTarget: FakeModalDocument) {}

  append(...elements: FakeModalElement[]): void {
    for (const element of elements) {
      element.parentElement = this
      this.children.push(element)
    }
  }

  contains(target: unknown): boolean {
    return target === this || this.children.some((child) => child.contains(target))
  }

  focus(): void {
    this.documentTarget.activeElement = this
  }
}

class FakeDialogElement extends FakeModalElement {
  open = false
  focusables: FakeModalElement[] = []
  private keydownListener?: (event: KeyboardEvent) => void

  querySelectorAll(): FakeModalElement[] {
    return this.focusables
  }

  addEventListener(type: string, listener: EventListener): void {
    if (type === 'keydown') {
      this.keydownListener = listener as (event: KeyboardEvent) => void
    }
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (type === 'keydown' && this.keydownListener === listener) {
      this.keydownListener = undefined
    }
  }

  showModal(): void {
    this.open = true
  }

  close(): void {
    this.open = false
  }

  dispatchKey(key: string, shiftKey = false): boolean {
    let prevented = false
    this.keydownListener?.({
      key,
      shiftKey,
      preventDefault: () => {
        prevented = true
      }
    } as KeyboardEvent)
    return prevented
  }
}

describe('AI image task export modal focus controller', () => {
  it('traps keyboard focus, closes on Escape, inerts background, and restores trigger focus', () => {
    const documentTarget = new FakeModalDocument()
    const body = new FakeModalElement(documentTarget)
    const app = new FakeModalElement(documentTarget)
    const background = new FakeModalElement(documentTarget)
    const trigger = new FakeModalElement(documentTarget)
    const dialog = new FakeDialogElement(documentTarget)
    const first = new FakeModalElement(documentTarget)
    const last = new FakeModalElement(documentTarget)
    body.append(app)
    app.append(background, dialog)
    background.append(trigger)
    dialog.append(first, last)
    dialog.focusables = [first, last]
    trigger.focus()
    let closeCalls = 0

    const cleanup = installModalFocusController({
      dialog: dialog as unknown as HTMLDialogElement,
      trigger: trigger as unknown as HTMLElement,
      documentTarget: documentTarget as unknown as Document,
      onClose: () => {
        closeCalls += 1
      }
    })

    assert.equal(dialog.open, true)
    assert.equal(documentTarget.activeElement, first)
    assert.equal(background.inert, true)

    last.focus()
    assert.equal(dialog.dispatchKey('Tab'), true)
    assert.equal(documentTarget.activeElement, first)

    first.focus()
    assert.equal(dialog.dispatchKey('Tab', true), true)
    assert.equal(documentTarget.activeElement, last)

    assert.equal(dialog.dispatchKey('Escape'), true)
    assert.equal(closeCalls, 1)

    cleanup()
    assert.equal(dialog.open, false)
    assert.equal(background.inert, false)
    assert.equal(documentTarget.activeElement, trigger)
  })
})

describe('AI image task center presentational UI', () => {
  it('keeps the task workspace clickable and uses the supported-window master-detail layout', () => {
    const html = renderImageTasksView()

    assert.match(html, /<main class="[^"]*\bno-drag\b[^"]*\bmd:flex-row\b[^"]*"/)
    assert.match(
      html,
      /class="[^"]*md:w-\[38%\][^"]*md:min-w-\[320px\][^"]*md:max-w-\[420px\][^"]*" aria-label="任务详情面板"/
    )
  })

  it('renders all filter groups and an accessible search control', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskFilters, {
      group: 'failed_or_blocked',
      query: 'tech-manga',
      onGroupChange: () => {},
      onQueryChange: () => {}
    }))

    for (const label of ['全部', '进行中', '已完成', '失败/受阻', '计费风险']) {
      assert.match(html, new RegExp(label))
    }
    assert.match(html, /aria-label="搜索图片任务"/)
    assert.match(html, /^<div class="space-y-2 border-b[^"]*p-3/)
  })

  it('renders dense task metadata, selection, progress, and degraded/error states', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskList, {
      tasks: [summary],
      selectedTaskId: summary.taskId,
      selectedTaskIds: new Set([summary.taskId]),
      loading: false,
      error: '列表暂时不可用',
      degraded: true,
      nextCursor: 'next-page',
      group: 'all',
      query: 'tech',
      onSelectTask: () => {},
      onToggleTask: () => {},
      onTogglePage: () => {},
      onRefresh: () => {},
      onLoadMore: () => {}
    }))

    for (const text of [
      'tech-manga',
      'gemini-image',
      'plugin.tech-manga',
      '编辑',
      '1 个制品',
      '计费未知',
      '64%',
      '实时连接已降级，正在每 15 秒刷新',
      '列表暂时不可用',
      '加载更多'
    ]) {
      assert.match(html, new RegExp(text))
    }
    assert.match(html, /aria-label="选择任务 task-visible-001"/)
    assert.match(html, /<div class="flex gap-2 px-3 py-2">/)
  })

  it('distinguishes the two list empty states', () => {
    const common = {
      tasks: [],
      selectedTaskId: null,
      selectedTaskIds: new Set<string>(),
      loading: false,
      error: null,
      degraded: false,
      group: 'all' as const,
      onSelectTask: () => {},
      onToggleTask: () => {},
      onTogglePage: () => {},
      onRefresh: () => {},
      onLoadMore: () => {}
    }
    const unfiltered = renderToStaticMarkup(createElement(AiImageTaskList, {
      ...common,
      query: ''
    }))
    const filtered = renderToStaticMarkup(createElement(AiImageTaskList, {
      ...common,
      query: 'missing'
    }))
    const grouped = renderToStaticMarkup(createElement(AiImageTaskList, {
      ...common,
      group: 'completed',
      query: ''
    }))

    assert.match(unfiltered, /暂无图片任务/)
    assert.match(filtered, /当前筛选条件下没有任务/)
    assert.match(grouped, /当前筛选条件下没有任务/)
    assert.doesNotMatch(grouped, /暂无图片任务/)
  })

  it('renders public detail, data-url preview, error diagnostics, and event revisions', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskDetail, {
      task: detail,
      events,
      previews: {
        'artifact-visible-001': {
          artifactId: 'artifact-visible-001',
          preview: {
            artifactId: 'artifact-visible-001',
            mimeType: 'image/webp',
            width: 512,
            height: 288,
            dataUrl: 'data:image/webp;base64,preview-only'
          }
        }
      },
      loading: false,
      error: null,
      nextCursor: 'older-events',
      pendingAction: null,
      onCancel: () => {},
      onRetry: () => {},
      onLoadMoreEvents: () => {}
    }))

    for (const label of [
      '完整 Prompt',
      '把城市夜景改成技术漫画封面',
      '事件时间线',
      'SHA-256',
      'a1b2c3d4e5f6',
      'ASYNC_UNKNOWN',
      '504',
      'revision 7',
      '来源 URL 不可用',
      '解密失败'
    ]) {
      assert.match(html, new RegExp(label))
    }
    assert.match(html, /src="data:image\/webp;base64,preview-only"/)
    assert.doesNotMatch(html, /file:\/\//)
    assert.doesNotMatch(html, />重试任务</)
    assert.doesNotMatch(html, />取消任务</)
    assert.match(html, /class="flex items-start gap-3 border-b[^"]*px-4 py-3/)
    assert.match(html, /class="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3"/)
  })

  it('renders only the persisted download recovery action and recovery diagnostics', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskDetail, {
      task: {
        ...detail,
        state: 'failed',
        recoveryAction: 'resume_download',
        downloadAttempt: 3
      },
      events: [],
      previews: {},
      loading: false,
      error: null,
      pendingAction: null,
      onCancel: () => {},
      onRetry: () => {},
      onLoadMoreEvents: () => {}
    }))

    assert.match(html, />重新下载</)
    assert.doesNotMatch(html, />重试任务</)
    assert.match(html, /下载尝试[\s\S]*>3</)
    assert.match(html, /恢复动作[\s\S]*重新下载/)
  })

  it('renders no recovery button when the persisted action is none', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskDetail, {
      task: { ...detail, recoveryAction: 'none' },
      events: [],
      previews: {},
      loading: false,
      error: null,
      pendingAction: null,
      onCancel: () => {},
      onRetry: () => {},
      onLoadMoreEvents: () => {}
    }))

    assert.doesNotMatch(html, />重试任务</)
    assert.doesNotMatch(html, />继续提交</)
    assert.doesNotMatch(html, />继续查询</)
    assert.doesNotMatch(html, />重新下载</)
    assert.doesNotMatch(html, />重新生成</)
  })

  it('keeps the public summary visible when the full request cannot be decrypted', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskDetail, {
      task: {
        ...detail,
        fullRequest: undefined,
        fullRequestUnavailableReason: 'decrypt_failed'
      },
      events: [],
      previews: {},
      loading: false,
      error: null,
      pendingAction: null,
      onCancel: () => {},
      onRetry: () => {},
      onLoadMoreEvents: () => {}
    }))

    assert.match(html, /gemini-image/)
    assert.match(html, /完整请求不可用/)
    assert.match(html, /解密失败/)
  })

  it('keeps public profile metadata visible when lifecycle is unavailable', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskDetail, {
      task: {
        ...detail,
        lifecycle: undefined,
        lifecycleUnavailableReason: 'decrypt_failed'
      },
      events: [],
      previews: {},
      loading: false,
      error: null,
      pendingAction: null,
      onCancel: () => {},
      onRetry: () => {},
      onLoadMoreEvents: () => {}
    }))

    assert.match(html, /async-image-v2 \/ 2\.4\.0/)
    assert.match(html, /生命周期不可用：Profile 快照解密或验证失败/)
    assert.doesNotMatch(html, /secret\.example|authorization|endpoint|headers/)

    const historicalHtml = renderToStaticMarkup(createElement(AiImageTaskDetail, {
      task: {
        ...detail,
        lifecycle: undefined,
        lifecycleUnavailableReason: 'historical_profile_not_retained'
      },
      events: [],
      previews: {},
      loading: false,
      error: null,
      pendingAction: null,
      onCancel: () => {},
      onRetry: () => {},
      onLoadMoreEvents: () => {}
    }))
    assert.match(historicalHtml, /生命周期不可用：历史 Profile 快照未保留/)
  })

  it('shows cancel only for active non-cancelling tasks', () => {
    const renderState = (state: AiImageSystemTaskDetail['state']) =>
      renderToStaticMarkup(createElement(AiImageTaskDetail, {
        task: { ...detail, state, error: undefined },
        events: [],
        previews: {},
        loading: false,
        error: null,
        pendingAction: null,
        onCancel: () => {},
        onRetry: () => {},
        onLoadMoreEvents: () => {}
      }))

    assert.match(renderState('running'), />取消任务</)
    assert.doesNotMatch(renderState('cancelling'), />取消任务</)
    assert.doesNotMatch(renderState('completed'), />取消任务</)
  })

  it('renders four export scopes and secure content defaults', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskExportDialog, {
      open: true,
      initialScope: 'all',
      currentTaskId: null,
      selectedTaskIds: [],
      group: 'failed_or_blocked',
      query: 'tech',
      preview: null,
      loading: false,
      error: null,
      onClose: () => {},
      onPreview: async () => {},
      onExport: async () => {}
    }))

    for (const label of [
      '当前任务',
      '当前勾选任务',
      '当前筛选结果',
      '全部历史',
      '元数据',
      '完整 Prompt',
      'Base64',
      '来源 URL',
      '图片二进制'
    ]) {
      assert.match(html, new RegExp(label))
    }
    assert.match(html, /<input(?=[^>]*value="current")(?=[^>]*disabled="")[^>]*>/)
    assert.match(html, /<input(?=[^>]*value="selected")(?=[^>]*disabled="")[^>]*>/)
    assert.match(html, /<input(?=[^>]*aria-label="包含元数据")(?=[^>]*checked="")(?=[^>]*disabled="")[^>]*>/)
    assert.match(html, /aria-label="包含完整 Prompt"/)
    assert.doesNotMatch(html, /aria-label="包含完整 Prompt"[^>]*checked=""/)
    assert.match(html, /disabled=""[^>]*>导出 ZIP</)
  })

  it('shows preview counts and the sensitive-content warning before export', () => {
    const html = renderToStaticMarkup(createElement(AiImageTaskExportDialog, {
      open: true,
      initialScope: 'all',
      initialContents: {
        prompt: true,
        base64: false,
        sourceUrls: true,
        imageBinary: false
      },
      currentTaskId: summary.taskId,
      selectedTaskIds: [summary.taskId],
      group: 'all',
      query: '',
      preview: {
        taskCount: 3,
        artifactCount: 4,
        sourceUrlCount: 2,
        unavailableSourceTaskCount: 1,
        missingTaskIds: [],
        sensitiveKinds: ['prompt', 'sourceUrls']
      },
      loading: false,
      error: null,
      onClose: () => {},
      onPreview: async () => {},
      onExport: async () => {}
    }))

    for (const text of [
      '3 个任务',
      '4 个制品',
      '2 个来源 URL',
      '1 个任务的来源 URL 不可用',
      '导出内容可能包含创作 Prompt、可直接还原的图片数据或带临时签名参数的来源 URL。请仅保存到可信位置。'
    ]) {
      assert.match(html, new RegExp(text))
    }
    assert.doesNotMatch(html, /disabled=""[^>]*>导出 ZIP</)
  })

  it('never offers destructive history or non-image media actions', () => {
    const html = [
      renderToStaticMarkup(createElement(AiImageTaskFilters, {
        group: 'all',
        query: '',
        onGroupChange: () => {},
        onQueryChange: () => {}
      })),
      renderToStaticMarkup(createElement(AiImageTaskList, {
        tasks: [summary],
        selectedTaskId: null,
        selectedTaskIds: new Set<string>(),
        loading: false,
        error: null,
        degraded: false,
        group: 'all',
        query: '',
        onSelectTask: () => {},
        onToggleTask: () => {},
        onTogglePage: () => {},
        onRefresh: () => {},
        onLoadMore: () => {}
      })),
      renderToStaticMarkup(createElement(AiImageTaskDetail, {
        task: detail,
        events,
        previews: {},
        loading: false,
        error: null,
        pendingAction: null,
        onCancel: () => {},
        onRetry: () => {},
        onLoadMoreEvents: () => {}
      }))
    ].join('\n')

    assert.doesNotMatch(html, /删除历史|批量删除|清理记录|视频|音频/)
  })
})

describe('AI image task center production action helpers', () => {
  it('builds lifecycle-aware cancellation confirmation copy', () => {
    assert.deepEqual(
      imageTaskCancelConfirmation({
        ...detail,
        state: 'running',
        cancelExpectation: {
          scope: 'provider',
          remoteMayContinue: false
        }
      }),
      { message: '取消后将向供应商发送取消请求。' }
    )
    assert.deepEqual(
      imageTaskCancelConfirmation({
        ...detail,
        state: 'submitting',
        lifecycle: {
          mode: 'async',
          nativePreview: false,
          cancellable: true
        },
        cancelExpectation: {
          scope: 'local',
          remoteMayContinue: true
        }
      }),
      {
        message: '取消后仅停止 Mulby 本地跟踪，远端可能继续执行并计费。',
        detail: '请求可能已经到达供应商。'
      }
    )
  })

  it('uses original-task semantics without a dialog for safe recovery actions', async () => {
    const retryCalls: Array<{ taskId: string; confirmBillableRisk?: boolean }> = []
    const dialogCalls: unknown[] = []
    const messages: string[] = []
    for (const recoveryAction of [
      'retry_pre_dispatch',
      'resume_poll',
      'resume_download'
    ] as const) {
      await executeImageTaskRecovery({
        task: { ...detail, recoveryAction },
        actions: {
          retryTask: async (taskId, confirmBillableRisk) => {
            retryCalls.push({ taskId, ...(confirmBillableRisk ? { confirmBillableRisk } : {}) })
            return { task: summary, createdNewTask: false }
          }
        },
        dialog: {
          showMessageBox: async (options) => {
            dialogCalls.push(options)
            return { response: 1 }
          }
        },
        notify: (nextMessage) => {
          messages.push(nextMessage)
        }
      })
    }

    assert.deepEqual(dialogCalls, [])
    assert.deepEqual(retryCalls, [
      { taskId: summary.taskId },
      { taskId: summary.taskId },
      { taskId: summary.taskId }
    ])
    assert.deepEqual(messages, [
      '已继续提交原任务',
      '已继续查询原任务',
      '已重新下载原任务'
    ])
  })

  it('requires the exact warning before confirmed regeneration and does nothing when cancelled', async () => {
    const retryCalls: Array<{ taskId: string; confirmBillableRisk?: boolean }> = []
    const warningOptions: unknown[] = []
    const messages: string[] = []
    const task = { ...detail, recoveryAction: 'confirm_regenerate' as const }
    const actions = {
      retryTask: async (taskId: string, confirmBillableRisk?: boolean) => {
        retryCalls.push({ taskId, ...(confirmBillableRisk ? { confirmBillableRisk } : {}) })
        return { task: summary, createdNewTask: true }
      }
    }
    const notify = (message: string): void => {
      messages.push(message)
    }

    await executeImageTaskRecovery({
      task,
      actions,
      dialog: {
        showMessageBox: async (options) => {
          warningOptions.push(options)
          return { response: 0 }
        }
      },
      notify
    })
    assert.deepEqual(retryCalls, [])
    assert.deepEqual(warningOptions, [{
      type: 'warning',
      title: '确认重新生成',
      message: '重新生成会创建新的供应商图片任务，可能产生新的图片费用。',
      detail: 'State: unknown\nBilled: unknown\nError code: submit_ambiguous',
      buttons: ['取消', '确认重新生成'],
      defaultId: 0,
      cancelId: 0
    }])

    await executeImageTaskRecovery({
      task,
      actions,
      dialog: { showMessageBox: async () => ({ response: 1 }) },
      notify
    })
    assert.deepEqual(retryCalls, [{
      taskId: summary.taskId,
      confirmBillableRisk: true
    }])
    assert.deepEqual(messages, ['已创建重新生成任务'])
  })

  it('refreshes list and detail before reporting a retry failure without asserting stale state', async () => {
    const calls: string[] = []
    const notifications: Array<{ message: string; type?: string }> = []

    await handleImageTaskRetryFailure({
      refresh: async () => {
        calls.push('refresh')
        throw new Error('refresh failed')
      },
      selectTask: (taskId) => {
        calls.push(`select:${taskId || ''}`)
      }
    }, summary.taskId, (message, type) => {
      notifications.push({ message, type })
    })

    assert.deepEqual(calls, [
      'refresh',
      `select:${summary.taskId}`
    ])
    assert.deepEqual(notifications, [{
      message: '重试图片任务失败，已尝试刷新任务状态',
      type: 'error'
    }])
    assert.doesNotMatch(notifications[0]?.message || '', /原任务保持不变/)
  })

  it('reports recovery success by action and whether regeneration created a new task', () => {
    assert.equal(imageTaskRecoverySuccessMessage('retry_pre_dispatch', {
      task: summary,
      createdNewTask: false
    }), '已继续提交原任务')
    assert.equal(imageTaskRecoverySuccessMessage('resume_poll', {
      task: summary,
      createdNewTask: false
    }), '已继续查询原任务')
    assert.equal(imageTaskRecoverySuccessMessage('resume_download', {
      task: summary,
      createdNewTask: false
    }), '已重新下载原任务')
    assert.equal(imageTaskRecoverySuccessMessage('confirm_regenerate', {
      task: summary,
      createdNewTask: true
    }), '已创建重新生成任务')
  })

  it('reports provider and local cancellation scopes separately', () => {
    assert.equal(imageTaskCancelSuccessMessage({
      ...summary,
      cancellation: {
        scope: 'provider',
        remoteMayContinue: false,
        requestedAt: '2026-08-01T09:08:00.000Z'
      }
    }), '已向供应商发送取消请求')
    assert.equal(imageTaskCancelSuccessMessage({
      ...summary,
      cancellation: {
        scope: 'local',
        remoteMayContinue: true,
        requestedAt: '2026-08-01T09:08:00.000Z'
      }
    }), '已停止 Mulby 本地跟踪，远端任务可能继续执行')
    const localOnlyMessage = imageTaskCancelSuccessMessage({
      ...summary,
      cancellation: {
        scope: 'local',
        remoteMayContinue: false,
        requestedAt: '2026-08-01T09:09:00.000Z'
      }
    })
    assert.equal(localOnlyMessage, '已停止 Mulby 本地跟踪')
    assert.doesNotMatch(localOnlyMessage, /远端|计费/)
  })

  it('sends only the task id when cancelling', async () => {
    const calls: unknown[] = []
    await cancelImageTask({
      cancel: async (request) => {
        calls.push(request)
        return summary
      }
    }, summary.taskId)

    assert.deepEqual(calls, [{ taskId: 'task-visible-001' }])
  })

  it('marks only high-risk retries as billable-risk confirmed', async () => {
    const calls: unknown[] = []
    const api = {
      retry: async (request: {
        taskId: string
        confirmBillableRisk?: boolean
      }) => {
        calls.push(request)
        return { task: summary, createdNewTask: true }
      }
    }

    await retryImageTask(api, summary.taskId, false)
    await retryImageTask(api, summary.taskId, true)

    assert.deepEqual(calls, [
      { taskId: 'task-visible-001' },
      { taskId: 'task-visible-001', confirmBillableRisk: true }
    ])
  })

  it('builds an app-only export request without renderer path controls', async () => {
    const calls: AiImageTaskExportRequest[] = []
    await exportImageTasks({
      exportArchive: async (request) => {
        calls.push(request)
        return { cancelled: true }
      }
    }, {
      scope: { kind: 'selected', taskIds: ['task-visible-001'] },
      contents: {
        prompt: true,
        base64: false,
        sourceUrls: false,
        imageBinary: true
      }
    }, true)

    assert.deepEqual(calls, [{
      scope: { kind: 'selected', taskIds: ['task-visible-001'] },
      contents: {
        prompt: true,
        base64: false,
        sourceUrls: false,
        imageBinary: true
      },
      confirmSensitive: true
    }])
    assert.equal('destinationPath' in calls[0], false)
    assert.equal('overwrite' in calls[0], false)
  })
})
