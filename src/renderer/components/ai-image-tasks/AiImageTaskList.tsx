import type {
  AiImageSystemTaskGroup,
  AiImageSystemTaskSummary
} from '../../../shared/types/ai'
import {
  formatTaskTime,
  taskBilledLabel,
  taskButtonClass,
  taskOperationLabel,
  TaskStateBadge
} from './shared'

export interface AiImageTaskListProps {
  tasks: AiImageSystemTaskSummary[]
  selectedTaskId: string | null
  selectedTaskIds: ReadonlySet<string>
  loading: boolean
  error: string | null
  degraded: boolean
  nextCursor?: string
  group: AiImageSystemTaskGroup
  query: string
  onSelectTask: (taskId: string) => void
  onToggleTask: (taskId: string) => void
  onTogglePage: () => void
  onRefresh: () => void
  onLoadMore: () => void
}

export function AiImageTaskList({
  tasks,
  selectedTaskId,
  selectedTaskIds,
  loading,
  error,
  degraded,
  nextCursor,
  group,
  query,
  onSelectTask,
  onToggleTask,
  onTogglePage,
  onRefresh,
  onLoadMore
}: AiImageTaskListProps) {
  const pageSelected = tasks.length > 0 && tasks.every((task) => selectedTaskIds.has(task.taskId))
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {degraded ? (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200" role="status">
          实时连接已降级，正在每 15 秒刷新
        </div>
      ) : null}
      {error ? (
        <div className="flex items-center gap-3 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200" role="alert">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" className={taskButtonClass} onClick={onRefresh}>重试</button>
        </div>
      ) : null}
      <div className="flex items-center gap-2 border-b border-slate-200 px-4 py-2 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
        <input
          type="checkbox"
          aria-label="选择当前页任务"
          checked={pageSelected}
          onChange={onTogglePage}
          disabled={tasks.length === 0}
          className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
        />
        <span>{tasks.length} 个任务</span>
        {loading ? <span className="ml-auto" role="status">加载中…</span> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tasks.length === 0 && !loading ? (
          <div className="grid h-full min-h-40 place-items-center px-6 text-center text-sm text-slate-500 dark:text-slate-400">
            {group === 'all' && query.trim() === ''
              ? '暂无图片任务'
              : '当前筛选条件下没有任务'}
          </div>
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {tasks.map((task) => {
              const progress = Math.max(0, Math.min(100, Math.round((task.progress ?? 0) * 100)))
              return (
                <li key={task.taskId} className={selectedTaskId === task.taskId ? 'bg-blue-50/70 dark:bg-blue-950/20' : ''}>
                  <div className="flex gap-2 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label={`选择任务 ${task.taskId}`}
                      checked={selectedTaskIds.has(task.taskId)}
                      onChange={() => onToggleTask(task.taskId)}
                      className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <button
                      type="button"
                      onClick={() => onSelectTask(task.taskId)}
                      className="min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                    >
                      <span className="flex items-start gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {task.clientTag || task.taskId}
                        </span>
                        <TaskStateBadge state={task.state} />
                      </span>
                      <span className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 sm:grid-cols-3">
                        <span className="truncate" title={task.ownerPluginId}>{task.ownerPluginId}</span>
                        <span>{taskOperationLabel(task.request.operation)}</span>
                        <span className="truncate" title={task.request.model}>{task.request.model}</span>
                        <span>{task.artifacts.length} 个制品</span>
                        <span>{taskBilledLabel(task.billed)}</span>
                        <span>更新 {formatTaskTime(task.updatedAt)}</span>
                      </span>
                      <span className="mt-2 flex items-center gap-2">
                        <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800" aria-label={`进度 ${progress}%`}>
                          <span className="block h-full rounded-full bg-blue-500" style={{ width: `${progress}%` }} />
                        </span>
                        <span className="w-8 text-right text-[11px] tabular-nums text-slate-500">{progress}%</span>
                      </span>
                      <span className="mt-1 block text-[10px] text-slate-400">创建 {formatTaskTime(task.createdAt)}</span>
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {nextCursor ? (
        <div className="border-t border-slate-200 p-3 text-center dark:border-slate-800">
          <button type="button" className={taskButtonClass} onClick={onLoadMore} disabled={loading}>加载更多</button>
        </div>
      ) : null}
    </div>
  )
}
