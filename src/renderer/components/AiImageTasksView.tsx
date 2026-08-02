import { useCallback, useMemo, useRef, useState } from 'react'
import type {
  AiImageRecoveryAction,
  AiImageSystemTaskDetail,
  AiImageTask,
  AiImageTaskExportSelection
} from '../../shared/types/ai'
import {
  SettingsLikePageHeader,
  SettingsLikePageShell,
  settingsLikeHeaderGhostButtonClass,
  settingsLikeHeaderPrimaryButtonClass
} from './SettingsLikePageChrome'
import { AiImageTaskDetail } from './ai-image-tasks/AiImageTaskDetail'
import {
  AiImageTaskExportDialog,
  hasSensitiveContents
} from './ai-image-tasks/AiImageTaskExportDialog'
import { AiImageTaskFilters } from './ai-image-tasks/AiImageTaskFilters'
import { AiImageTaskList } from './ai-image-tasks/AiImageTaskList'
import { imageTaskRecoveryLabel, IMAGE_TASK_ACTIVE_STATES } from './ai-image-tasks/state'
import {
  useAiImageTasksViewModel,
  type AiImageTasksViewModel
} from './ai-image-tasks/useAiImageTasksViewModel'

export interface AiImageTasksViewProps {
  onBack: () => void
  useViewModel?: () => AiImageTasksViewModel
}

export function imageTaskCancelConfirmation(
  task: AiImageSystemTaskDetail
): { message: string; detail?: string } {
  const message = task.cancelExpectation.scope === 'provider' &&
    !task.cancelExpectation.remoteMayContinue
    ? '取消后将向供应商发送取消请求。'
    : '取消后仅停止 Mulby 本地跟踪，远端可能继续执行并计费。'
  const submitRisk = task.state === 'submitting' || task.state === 'reconciling'
    ? '请求可能已经到达供应商。'
    : undefined
  return { message, ...(submitRisk ? { detail: submitRisk } : {}) }
}

export function imageTaskRecoverySuccessMessage(
  action: AiImageRecoveryAction,
  result: {
  task: AiImageTask
  createdNewTask: boolean
}): string {
  if (action === 'confirm_regenerate' && result.createdNewTask) {
    return '已创建重新生成任务'
  }
  switch (action) {
    case 'retry_pre_dispatch':
      return '已继续提交原任务'
    case 'resume_poll':
      return '已继续查询原任务'
    case 'resume_download':
      return '已重新下载原任务'
    case 'confirm_regenerate':
      return '已重新生成原任务'
    case 'none':
      return '已恢复任务'
  }
}

export async function executeImageTaskRecovery({
  task,
  actions,
  dialog,
  notify
}: {
  task: AiImageSystemTaskDetail
  actions: Pick<AiImageTasksViewModel['actions'], 'retryTask'>
  dialog: {
    showMessageBox: (options: {
      type: 'warning'
      title: string
      message: string
      detail: string
      buttons: string[]
      defaultId: number
      cancelId: number
    }) => Promise<{ response: number }>
  }
  notify: (message: string, type?: string) => void | Promise<void>
}): Promise<void> {
  if (task.recoveryAction === 'none') return

  const confirmBillableRisk = task.recoveryAction === 'confirm_regenerate'
  if (confirmBillableRisk) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: '确认重新生成',
      message: '重新生成会创建新的供应商图片任务，可能产生新的图片费用。',
      detail: `State: ${task.state}\nBilled: ${task.billed}\nError code: ${task.error?.code || '—'}`,
      buttons: ['取消', '确认重新生成'],
      defaultId: 0,
      cancelId: 0
    })
    if (response !== 1) return
  }

  const result = await actions.retryTask(task.taskId, confirmBillableRisk)
  await notify(imageTaskRecoverySuccessMessage(task.recoveryAction, result), 'success')
}

export function imageTaskCancelSuccessMessage(task: AiImageTask): string {
  if (task.cancellation?.scope === 'provider') {
    return '已向供应商发送取消请求'
  }
  if (task.cancellation?.scope === 'local') {
    return task.cancellation.remoteMayContinue
      ? '已停止 Mulby 本地跟踪，远端任务可能继续执行'
      : '已停止 Mulby 本地跟踪'
  }
  return '已更新任务取消状态'
}

export async function handleImageTaskRetryFailure(
  actions: Pick<AiImageTasksViewModel['actions'], 'refresh' | 'selectTask'>,
  taskId: string,
  notify: (message: string, type?: string) => void | Promise<void>
): Promise<void> {
  let refresh: Promise<void>
  try {
    refresh = actions.refresh()
  } catch {
    refresh = Promise.resolve()
  }
  try {
    actions.selectTask(taskId)
  } catch {}
  await Promise.allSettled([refresh])
  await notify('重试图片任务失败，已尝试刷新任务状态', 'error')
}

export default function AiImageTasksView({
  onBack,
  useViewModel = useAiImageTasksViewModel
}: AiImageTasksViewProps) {
  const viewModel = useViewModel()
  const { list, selection, detail, exportState, actions } = viewModel
  const [pendingAction, setPendingAction] = useState<'cancel' | 'retry' | null>(null)
  const exportTriggerRef = useRef<HTMLButtonElement>(null)
  const selectedTaskIds = useMemo(() => [...selection.taskIds], [selection.taskIds])

  const handleCancel = useCallback(async (task: AiImageSystemTaskDetail) => {
    if (!IMAGE_TASK_ACTIVE_STATES.has(task.state) || task.state === 'cancelling') return
    const copy = imageTaskCancelConfirmation(task)
    const { response } = await window.mulby.dialog.showMessageBox({
      type: 'warning',
      title: '取消图片任务',
      message: copy.message,
      ...(copy.detail ? { detail: copy.detail } : {}),
      buttons: ['保留任务', '确认取消'],
      defaultId: 0,
      cancelId: 0
    })
    if (response !== 1) return

    setPendingAction('cancel')
    try {
      const result = await actions.cancelTask(task.taskId)
      window.mulby.notification.show(
        imageTaskCancelSuccessMessage(result),
        'success'
      )
    } catch {
      await actions.refresh()
      window.mulby.notification.show('取消图片任务失败，已刷新任务状态', 'error')
    } finally {
      setPendingAction(null)
    }
  }, [actions])

  const handleRetry = useCallback(async (task: AiImageSystemTaskDetail) => {
    if (!imageTaskRecoveryLabel(task.recoveryAction)) return

    setPendingAction('retry')
    try {
      await executeImageTaskRecovery({
        task,
        actions,
        dialog: window.mulby.dialog,
        notify: (message, type) => window.mulby.notification.show(message, type)
      })
    } catch {
      await handleImageTaskRetryFailure(
        actions,
        task.taskId,
        (message, type) => window.mulby.notification.show(message, type)
      )
    } finally {
      setPendingAction(null)
    }
  }, [actions])

  const handlePreviewExport = useCallback(async (next: AiImageTaskExportSelection) => {
    await actions.previewExport(next)
  }, [actions])

  const handleExport = useCallback(async (next: AiImageTaskExportSelection) => {
    const sensitive = hasSensitiveContents(next.contents)
    if (sensitive) {
      const { response } = await window.mulby.dialog.showMessageBox({
        type: 'warning',
        title: '确认导出敏感内容',
        message: '导出内容可能包含创作 Prompt、可直接还原的图片数据或带临时签名参数的来源 URL。请仅保存到可信位置。',
        buttons: ['取消', '继续导出'],
        defaultId: 0,
        cancelId: 0
      })
      if (response !== 1) return
    }

    try {
      const result = await actions.exportArchive({
        ...next,
        confirmSensitive: sensitive
      })
      if (result.cancelled) return
      window.mulby.notification.show(
        `已导出 ${result.fileName}：${result.taskCount} 个任务，${result.artifactCount} 个制品`,
        'success'
      )
      actions.closeExport()
    } catch {
      window.mulby.notification.show('导出图片任务记录失败', 'error')
    }
  }, [actions])

  return (
    <SettingsLikePageShell>
      <SettingsLikePageHeader
        eyebrow="AI Image Tasks"
        title="AI 图片任务"
        onBack={onBack}
        actions={(
          <>
            <button
              type="button"
              className={settingsLikeHeaderGhostButtonClass}
              onClick={() => void actions.refresh()}
              disabled={list.loading}
            >
              {list.loading ? '刷新中…' : '刷新'}
            </button>
            <button
              ref={exportTriggerRef}
              type="button"
              className={settingsLikeHeaderPrimaryButtonClass}
              onClick={() => actions.openExport('all')}
            >
              导出记录
            </button>
          </>
        )}
      />

      <main className="no-drag flex min-h-0 flex-1 flex-col gap-3 p-3 md:flex-row" aria-label="AI 图片任务中心">
        <section className="flex min-h-[18rem] min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" aria-label="任务列表">
          <AiImageTaskFilters
            group={list.group}
            query={list.query}
            onGroupChange={actions.setGroup}
            onQueryChange={actions.setQuery}
          />
          <AiImageTaskList
            tasks={list.tasks}
            selectedTaskId={detail.task?.taskId ?? null}
            selectedTaskIds={selection.taskIds}
            loading={list.loading}
            error={list.error}
            degraded={list.degraded}
            nextCursor={list.nextCursor}
            group={list.group}
            query={list.query}
            onSelectTask={(taskId) => actions.selectTask(taskId)}
            onToggleTask={selection.toggle}
            onTogglePage={selection.togglePage}
            onRefresh={() => void actions.refresh()}
            onLoadMore={() => void actions.loadMore()}
          />
        </section>

        <section className="min-h-[18rem] min-w-0 overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 md:min-h-0 md:w-[38%] md:min-w-[320px] md:max-w-[420px] md:shrink-0" aria-label="任务详情面板">
          <AiImageTaskDetail
            task={detail.task}
            events={detail.events}
            previews={detail.previews}
            loading={detail.loading}
            error={detail.error}
            nextCursor={detail.nextCursor}
            pendingAction={pendingAction}
            onCancel={(task) => void handleCancel(task)}
            onRetry={(task) => void handleRetry(task)}
            onLoadMoreEvents={() => void actions.loadMoreEvents()}
          />
        </section>
      </main>

      {exportState.open ? (
        <AiImageTaskExportDialog
          open
          initialScope={exportState.initialScope}
          currentTaskId={detail.task?.taskId ?? null}
          selectedTaskIds={selectedTaskIds}
          group={list.group}
          query={list.query}
          preview={exportState.preview}
          loading={exportState.loading}
          error={exportState.error}
          triggerRef={exportTriggerRef}
          onClose={actions.closeExport}
          onPreview={handlePreviewExport}
          onExport={handleExport}
        />
      ) : null}
    </SettingsLikePageShell>
  )
}
