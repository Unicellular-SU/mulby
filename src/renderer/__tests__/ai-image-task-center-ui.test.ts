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
import { AiImageTaskExportDialog } from '../components/ai-image-tasks/AiImageTaskExportDialog'
import { AiImageTaskFilters } from '../components/ai-image-tasks/AiImageTaskFilters'
import { AiImageTaskList } from '../components/ai-image-tasks/AiImageTaskList'
import {
  cancelImageTask,
  exportImageTasks,
  retryImageTask
} from '../components/ai-image-tasks/useAiImageTasksViewModel'
import {
  imageTaskCancelConfirmation,
  imageTaskRetryConfirmation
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

describe('AI image task center presentational UI', () => {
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
  })

  it('distinguishes the two list empty states', () => {
    const common = {
      tasks: [],
      selectedTaskId: null,
      selectedTaskIds: new Set<string>(),
      loading: false,
      error: null,
      degraded: false,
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

    assert.match(unfiltered, /暂无图片任务/)
    assert.match(filtered, /当前筛选条件下没有任务/)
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
      '解密失败',
      '重试任务'
    ]) {
      assert.match(html, new RegExp(label))
    }
    assert.match(html, /src="data:image\/webp;base64,preview-only"/)
    assert.doesNotMatch(html, /file:\/\//)
    assert.doesNotMatch(html, />取消任务</)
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
  it('builds lifecycle-aware cancel and billable retry confirmation copy', () => {
    assert.deepEqual(
      imageTaskCancelConfirmation({ ...detail, state: 'running', lifecycle: {
        mode: 'async',
        nativePreview: false,
        cancellable: true
      } }),
      { message: '取消后将向供应商发送取消请求。' }
    )
    assert.deepEqual(
      imageTaskCancelConfirmation({ ...detail, state: 'submitting' }),
      {
        message: '取消后仅停止 Mulby 本地跟踪，远端可能继续执行并计费。',
        detail: '请求可能已经到达供应商。'
      }
    )
    assert.deepEqual(imageTaskRetryConfirmation(detail), {
      highRisk: true,
      title: '确认高风险重试',
      message: '当前任务存在计费不确定性，重试可能产生新的图片费用。',
      detail: 'State: unknown\nBilled: unknown\nError code: submit_ambiguous'
    })
    assert.deepEqual(imageTaskRetryConfirmation({
      ...detail,
      state: 'failed',
      billed: 'no',
      error: { ...detail.error!, code: 'provider_unavailable', billed: 'no' }
    }), {
      highRisk: false,
      title: '确认重试图片任务',
      message: '重试会创建一个新任务，并可能产生新的图片费用。'
    })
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
