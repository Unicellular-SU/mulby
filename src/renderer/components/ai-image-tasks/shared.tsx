import type { ReactNode } from 'react'
import type {
  AiImageOperation,
  AiImageSystemTaskUnavailableReason,
  AiImageTaskState
} from '../../../shared/types/ai'

export const taskPanelClass =
  'rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'

export const taskButtonClass =
  'inline-flex min-h-8 items-center justify-center rounded-full border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800'

export const taskPrimaryButtonClass =
  'inline-flex min-h-8 items-center justify-center rounded-full border border-blue-600 bg-blue-600 px-3 text-xs font-semibold text-white transition hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 dark:ring-offset-slate-900'

export const taskDangerButtonClass =
  'inline-flex min-h-8 items-center justify-center rounded-full border border-red-200 bg-red-50 px-3 text-xs font-semibold text-red-700 transition hover:border-red-300 hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300'

const stateLabels: Record<AiImageTaskState, string> = {
  queued: '排队中',
  preparing: '准备中',
  submitting: '提交中',
  submitted: '已提交',
  running: '运行中',
  cancelling: '取消中',
  downloading: '下载中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  blocked: '受阻',
  unknown: '状态未知',
  reconciling: '核对中',
  safe_to_retry: '可安全重试'
}

const operationLabels: Record<AiImageOperation, string> = {
  generate: '生成',
  edit: '编辑',
  inpaint: '局部重绘',
  variation: '变体'
}

const unavailableReasonLabels: Record<AiImageSystemTaskUnavailableReason, string> = {
  historical_source_not_retained: '历史来源未保留',
  provider_returned_no_urls: '供应商未返回来源 URL',
  task_not_completed: '任务尚未完成',
  decrypt_failed: '解密失败'
}

export function taskStateLabel(state: AiImageTaskState): string {
  return stateLabels[state]
}

export function taskOperationLabel(operation: AiImageOperation): string {
  return operationLabels[operation]
}

export function taskBilledLabel(billed: 'yes' | 'no' | 'unknown'): string {
  if (billed === 'yes') return '已计费'
  if (billed === 'no') return '未计费'
  return '计费未知'
}

export function unavailableReasonLabel(
  reason: AiImageSystemTaskUnavailableReason | 'decrypt_failed'
): string {
  return unavailableReasonLabels[reason]
}

export function formatTaskTime(value?: string | number): string {
  if (value === undefined) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString('zh-CN', { hour12: false })
}

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

export function TaskStateBadge({ state }: { state: AiImageTaskState }) {
  const tone = state === 'completed'
    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
    : state === 'failed' || state === 'blocked' || state === 'unknown'
      ? 'bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300'
      : state === 'safe_to_retry'
        ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300'
        : 'bg-blue-100 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300'
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${tone}`}>
      {taskStateLabel(state)}
    </span>
  )
}

export function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-3 border-b border-slate-100 py-2 text-xs last:border-b-0 dark:border-slate-800/80">
      <dt className="text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className="min-w-0 break-words text-slate-800 dark:text-slate-200">{children}</dd>
    </div>
  )
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">{children}</h3>
}
