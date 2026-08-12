import {
  SettingsLikePageHeader,
  settingsLikeHeaderGhostButtonClass
} from '../SettingsLikePageChrome'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { MouseEvent } from 'react'

interface AiSettingsHeaderProps {
  onBack: () => void
  onOpenGlobalDefaultModelModal: () => void
  onOpenDefaultParamsModal: () => void
  onOpenImageTasks: () => void
  onOpenToolSettings?: () => void
  onOpenSkillsSettings?: () => void
  onOpenMcpSettings?: () => void
}

export default function AiSettingsHeader({
  onBack,
  onOpenGlobalDefaultModelModal,
  onOpenDefaultParamsModal,
  onOpenImageTasks,
  onOpenToolSettings,
  onOpenSkillsSettings,
  onOpenMcpSettings
}: AiSettingsHeaderProps) {
  const closeMenuAndRun = (
    event: MouseEvent<HTMLButtonElement>,
    action: () => void
  ) => {
    const details = event.currentTarget.closest('details')
    if (details) details.open = false
    action()
  }

  const relatedSettings = [
    {
      label: '工具与联网',
      description: '配置搜索、网页读取和内置工具',
      onClick: onOpenToolSettings
    },
    {
      label: 'Skills',
      description: '管理 AI 可使用的技能',
      onClick: onOpenSkillsSettings
    },
    {
      label: 'MCP',
      description: '管理外部工具和服务连接',
      onClick: onOpenMcpSettings
    },
    {
      label: '图片任务',
      description: '查看图片生成任务和结果',
      onClick: onOpenImageTasks
    }
  ].filter((item): item is { label: string; description: string; onClick: () => void } => (
    typeof item.onClick === 'function'
  ))

  return (
    <SettingsLikePageHeader
      eyebrow="AI 设置"
      title="供应商与模型"
      onBack={onBack}
      actions={(
        <>
          <details className="group relative no-drag">
            <summary
              className={`${settingsLikeHeaderGhostButtonClass} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}
              title="前往其他 AI 设置页面"
            >
              其他 AI 设置
              <ChevronDown
                aria-hidden="true"
                className="ml-1 h-3.5 w-3.5 text-slate-400 transition group-open:rotate-180"
              />
            </summary>
            <div className="absolute right-0 top-full z-20 mt-2 w-64 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl shadow-slate-200/60 dark:border-slate-700 dark:bg-slate-900 dark:shadow-black/30">
              <div className="px-3 pb-1.5 pt-1 text-[11px] font-medium text-slate-400 dark:text-slate-500">
                进入独立设置页面
              </div>
              {relatedSettings.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition hover:bg-slate-100 active:scale-[0.99] dark:hover:bg-slate-800"
                  onClick={(event) => closeMenuAndRun(event, item.onClick)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-medium text-slate-800 dark:text-slate-100">
                      {item.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] text-slate-500 dark:text-slate-400">
                      {item.description}
                    </span>
                  </span>
                  <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400" />
                </button>
              ))}
            </div>
          </details>

          <details className="group relative no-drag">
            <summary
              className={`${settingsLikeHeaderGhostButtonClass} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}
              title="配置全局默认模型和生成参数"
            >
              全局默认
              <ChevronDown
                aria-hidden="true"
                className="ml-1 h-3.5 w-3.5 text-slate-400 transition group-open:rotate-180"
              />
            </summary>
            <div className="absolute right-0 top-full z-20 mt-2 w-44 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl shadow-slate-200/60 dark:border-slate-700 dark:bg-slate-900 dark:shadow-black/30">
              <button
                type="button"
                className="flex w-full flex-col rounded-lg px-3 py-2 text-left transition hover:bg-slate-100 active:scale-[0.99] dark:hover:bg-slate-800"
                onClick={(event) => closeMenuAndRun(event, onOpenGlobalDefaultModelModal)}
              >
                <span className="text-xs font-medium text-slate-800 dark:text-slate-100">默认模型</span>
                <span className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">未指定模型时使用</span>
              </button>
              <button
                type="button"
                className="flex w-full flex-col rounded-lg px-3 py-2 text-left transition hover:bg-slate-100 active:scale-[0.99] dark:hover:bg-slate-800"
                onClick={(event) => closeMenuAndRun(event, onOpenDefaultParamsModal)}
              >
                <span className="text-xs font-medium text-slate-800 dark:text-slate-100">默认参数</span>
                <span className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">全局生成参数</span>
              </button>
            </div>
          </details>
        </>
      )}
    />
  )
}
