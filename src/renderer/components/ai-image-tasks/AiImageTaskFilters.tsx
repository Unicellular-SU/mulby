import type { AiImageSystemTaskGroup } from '../../../shared/types/ai'
import { IMAGE_TASK_GROUP_OPTIONS } from './state'

export interface AiImageTaskFiltersProps {
  group: AiImageSystemTaskGroup
  query: string
  onGroupChange: (group: AiImageSystemTaskGroup) => void
  onQueryChange: (query: string) => void
}

export function AiImageTaskFilters({
  group,
  query,
  onGroupChange,
  onQueryChange
}: AiImageTaskFiltersProps) {
  return (
    <div className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800">
      <label className="block">
        <span className="sr-only">搜索图片任务</span>
        <input
          type="search"
          aria-label="搜索图片任务"
          value={query}
          onChange={(event) => onQueryChange(event.currentTarget.value)}
          placeholder="搜索任务 ID、标签、模型…"
          className="h-9 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
        />
      </label>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="任务分组">
        {IMAGE_TASK_GROUP_OPTIONS.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={group === option.id}
            onClick={() => onGroupChange(option.id)}
            className={`min-h-8 rounded-full border px-3 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
              group === option.id
                ? 'border-blue-600 bg-blue-600 text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  )
}
