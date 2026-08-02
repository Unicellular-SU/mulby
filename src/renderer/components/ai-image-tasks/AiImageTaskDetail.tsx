import type {
  AiImageSystemTaskDetail,
  AiImageSystemTaskEvent
} from '../../../shared/types/ai'
import type { AiImageTaskArtifactPreviewState } from './useAiImageTasksViewModel'
import { imageTaskRecoveryLabel, IMAGE_TASK_ACTIVE_STATES } from './state'
import {
  DetailRow,
  formatBytes,
  formatTaskTime,
  SectionTitle,
  taskBilledLabel,
  taskButtonClass,
  taskDangerButtonClass,
  taskOperationLabel,
  TaskStateBadge,
  unavailableReasonLabel
} from './shared'

export interface AiImageTaskDetailProps {
  task: AiImageSystemTaskDetail | null
  events: AiImageSystemTaskEvent[]
  previews: Record<string, AiImageTaskArtifactPreviewState>
  loading: boolean
  error: string | null
  nextCursor?: string
  pendingAction: 'cancel' | 'retry' | null
  onCancel: (task: AiImageSystemTaskDetail) => void
  onRetry: (task: AiImageSystemTaskDetail) => void
  onLoadMoreEvents: () => void
}

function outputSummary(task: AiImageSystemTaskDetail): string {
  const output = task.fullRequest?.output ?? task.request.output
  if (!output) return '默认'
  const parts = [
    output.aspectRatio && `宽高比 ${output.aspectRatio}`,
    output.exactSize && `${output.exactSize.width}×${output.exactSize.height}`,
    output.resolution && `分辨率 ${output.resolution}`,
    output.quality && `质量 ${output.quality}`,
    output.format && `格式 ${output.format.toUpperCase()}`,
    output.background && `背景 ${output.background}`,
    output.count !== undefined && `数量 ${output.count}`
  ].filter(Boolean)
  return parts.join(' · ') || '默认'
}

export function AiImageTaskDetail({
  task,
  events,
  previews,
  loading,
  error,
  nextCursor,
  pendingAction,
  onCancel,
  onRetry,
  onLoadMoreEvents
}: AiImageTaskDetailProps) {
  if (!task) {
    return (
      <aside className="grid h-full min-h-48 place-items-center px-6 text-center text-sm text-slate-500 dark:text-slate-400" aria-label="任务详情">
        {loading ? '正在加载任务详情…' : error || '选择一个任务查看详情'}
      </aside>
    )
  }

  const canCancel = IMAGE_TASK_ACTIVE_STATES.has(task.state) && task.state !== 'cancelling'
  const recoveryLabel = imageTaskRecoveryLabel(task.recoveryAction)

  return (
    <aside className="flex h-full min-h-0 flex-col" aria-label="任务详情">
      <div className="flex items-start gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100" title={task.taskId}>{task.taskId}</h2>
            <TaskStateBadge state={task.state} />
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            revision {task.revision} · {taskBilledLabel(task.billed)}
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          {recoveryLabel ? (
            <button
              type="button"
              className={taskButtonClass}
              disabled={pendingAction !== null}
              onClick={() => onRetry(task)}
            >
              {pendingAction === 'retry' ? '处理中…' : recoveryLabel}
            </button>
          ) : null}
          {canCancel ? (
            <button
              type="button"
              className={taskDangerButtonClass}
              disabled={pendingAction !== null}
              onClick={() => onCancel(task)}
            >
              {pendingAction === 'cancel' ? '取消中…' : '取消任务'}
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div role="alert" className="border-b border-red-200 bg-red-50 px-5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
          {error}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
        <section>
          <SectionTitle>任务来源</SectionTitle>
          <dl className="mt-2">
            <DetailRow label="Task ID">{task.taskId}</DetailRow>
            <DetailRow label="Owner">{task.ownerPluginId}</DetailRow>
            <DetailRow label="Provider">{task.providerId}</DetailRow>
            <DetailRow label="模型">{task.request.model}</DetailRow>
            <DetailRow label="Profile / version">{task.profileId} / {task.profileVersion}</DetailRow>
            <DetailRow label="Lifecycle">
              {task.lifecycle
                ? `${task.lifecycle.mode} · ${task.lifecycle.cancellable ? 'Profile 声明支持取消' : 'Profile 未声明远端取消'}`
                : task.lifecycleUnavailableReason === 'historical_profile_not_retained'
                  ? '生命周期不可用：历史 Profile 快照未保留'
                  : task.lifecycleUnavailableReason === 'decrypt_failed'
                    ? '生命周期不可用：Profile 快照解密或验证失败'
                    : '—'}
            </DetailRow>
            <DetailRow label="当前取消方式">
              {task.cancelExpectation.scope === 'provider'
                ? '向供应商发送取消请求'
                : task.cancelExpectation.remoteMayContinue
                  ? '仅停止 Mulby 本地跟踪，远端可能继续执行或计费'
                  : '仅停止 Mulby 本地跟踪'}
            </DetailRow>
            <DetailRow label="Binding">{task.bindingId || '—'}</DetailRow>
            <DetailRow label="Adapter / version">{task.adapter.id} / {task.adapter.version}</DetailRow>
          </dl>
        </section>

        <section>
          <SectionTitle>执行状态</SectionTitle>
          <dl className="mt-2">
            <DetailRow label="State"><TaskStateBadge state={task.state} /></DetailRow>
            <DetailRow label="Progress">{Math.round((task.progress ?? 0) * 100)}%</DetailRow>
            <DetailRow label="Billed">{taskBilledLabel(task.billed)}</DetailRow>
            <DetailRow label="下载尝试">{task.downloadAttempt}</DetailRow>
            <DetailRow label="恢复动作">
              {imageTaskRecoveryLabel(task.recoveryAction) || '无'}
            </DetailRow>
            <DetailRow label="创建时间">{formatTaskTime(task.createdAt)}</DetailRow>
            <DetailRow label="更新时间">{formatTaskTime(task.updatedAt)}</DetailRow>
            <DetailRow label="完成时间">{formatTaskTime(task.completedAt)}</DetailRow>
          </dl>
        </section>

        <section>
          <SectionTitle>请求摘要</SectionTitle>
          <dl className="mt-2">
            <DetailRow label="Operation">{taskOperationLabel(task.request.operation)}</DetailRow>
            <DetailRow label="输出参数">{outputSummary(task)}</DetailRow>
            <DetailRow label="输入数量">{task.request.inputCount}</DetailRow>
          </dl>
          <details className="mt-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-950">
            <summary className="cursor-pointer font-medium text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-slate-200">完整 Prompt</summary>
            {task.fullRequest ? (
              <p className="mt-3 whitespace-pre-wrap break-words text-slate-700 dark:text-slate-300">{task.fullRequest.prompt}</p>
            ) : (
              <p className="mt-3 text-amber-700 dark:text-amber-300">
                完整请求不可用{task.fullRequestUnavailableReason ? `：${unavailableReasonLabel(task.fullRequestUnavailableReason)}` : ''}
              </p>
            )}
          </details>
        </section>

        <section>
          <SectionTitle>图片制品</SectionTitle>
          {task.artifacts.length === 0 ? (
            <p className="mt-2 text-xs text-slate-500">暂无图片制品</p>
          ) : (
            <div className="mt-2 space-y-3">
              {task.artifacts.map((artifact) => {
                const preview = previews[artifact.artifactId]?.preview
                return (
                  <article key={artifact.artifactId} className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">
                    {preview?.dataUrl ? (
                      <img
                        src={preview.dataUrl}
                        alt={`任务 ${task.taskId} 的图片制品预览`}
                        className="mb-3 aspect-video w-full rounded-lg bg-slate-100 object-contain dark:bg-slate-950"
                      />
                    ) : (
                      <div className="mb-3 grid aspect-video place-items-center rounded-lg bg-slate-100 text-xs text-slate-500 dark:bg-slate-950">预览不可用</div>
                    )}
                    <dl>
                      <DetailRow label="MIME">{artifact.mimeType}</DetailRow>
                      <DetailRow label="尺寸">{artifact.width && artifact.height ? `${artifact.width} × ${artifact.height}` : '—'}</DetailRow>
                      <DetailRow label="字节数">{formatBytes(artifact.size)}（{artifact.size} bytes）</DetailRow>
                      <DetailRow label="SHA-256"><span className="font-mono text-[11px]">{artifact.sha256}</span></DetailRow>
                    </dl>
                  </article>
                )
              })}
            </div>
          )}
          {!task.sourceExport.available ? (
            <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
              来源 URL 不可用{task.sourceExport.unavailableReason ? `：${unavailableReasonLabel(task.sourceExport.unavailableReason)}` : ''}
            </p>
          ) : (
            <p className="mt-2 text-xs text-slate-500">可导出 {task.sourceExport.urlCount} 个来源 URL</p>
          )}
        </section>

        {task.error ? (
          <section>
            <SectionTitle>错误诊断</SectionTitle>
            <dl className="mt-2">
              <DetailRow label="Error code">{task.error.code}</DetailRow>
              <DetailRow label="Phase">{task.error.phase}</DetailRow>
              <DetailRow label="HTTP status">{task.error.httpStatus ?? '—'}</DetailRow>
              <DetailRow label="Provider code">{task.error.providerCode ?? '—'}</DetailRow>
              <DetailRow label="Retryable">{task.error.retryable ? '是' : '否'}</DetailRow>
              <DetailRow label="Billed">{taskBilledLabel(task.error.billed)}</DetailRow>
              <DetailRow label="说明">{task.error.message}</DetailRow>
            </dl>
          </section>
        ) : null}

        <section>
          <SectionTitle>事件时间线</SectionTitle>
          {events.length === 0 ? (
            <p className="mt-2 text-xs text-slate-500">暂无事件</p>
          ) : (
            <ol className="mt-3 space-y-3 border-l border-slate-200 pl-4 dark:border-slate-700">
              {events.map((event) => (
                <li key={event.eventId} className="relative text-xs">
                  <span className="absolute -left-[1.17rem] top-1 h-2 w-2 rounded-full bg-blue-500" />
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium text-slate-800 dark:text-slate-200">{event.type} · revision {event.revision}</span>
                    <time className="shrink-0 text-slate-400">{formatTaskTime(event.timestamp)}</time>
                  </div>
                  <p className="mt-1 text-slate-500 dark:text-slate-400">{event.state}{event.progress !== undefined ? ` · ${Math.round(event.progress * 100)}%` : ''}</p>
                </li>
              ))}
            </ol>
          )}
          {nextCursor ? (
            <button type="button" className={`${taskButtonClass} mt-3`} onClick={onLoadMoreEvents} disabled={loading}>加载更多事件</button>
          ) : null}
        </section>
      </div>
    </aside>
  )
}
