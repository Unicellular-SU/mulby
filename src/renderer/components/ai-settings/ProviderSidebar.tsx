import type { AiProviderConfig, AiSettings } from '../../../shared/types/ai'
import type { ProviderListEntry } from './shared'

interface ProviderSidebarProps {
  aiDraft: AiSettings | null
  sortedProviderEntries: ProviderListEntry[]
  selectedProviderIndex: number
  setSelectedProviderIndex: (index: number) => void
  onToggleProviderEnabled: (index: number) => void
  onOpenAddProviderModal: () => void
  getProviderKey: (provider: AiProviderConfig) => string
}

export default function ProviderSidebar({
  aiDraft,
  sortedProviderEntries,
  selectedProviderIndex,
  setSelectedProviderIndex,
  onToggleProviderEnabled,
  onOpenAddProviderModal,
  getProviderKey
}: ProviderSidebarProps) {
  return (
    <aside className="flex min-h-0 w-[252px] shrink-0 flex-col border-r border-slate-200/70 bg-slate-50/70 p-3 dark:border-slate-800/80 dark:bg-slate-950/35">
      <div className="mb-3 flex items-center justify-between gap-2 px-1">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">供应商</h3>
          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            {sortedProviderEntries.length} 个配置
          </p>
        </div>
        <button
          type="button"
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 transition hover:border-slate-400 hover:bg-slate-100 active:scale-[0.98] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:border-slate-600 dark:hover:bg-slate-800 no-drag"
          onClick={() => onOpenAddProviderModal()}
        >
          新增
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
        {(aiDraft?.providers || []).length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-white/70 p-4 text-xs leading-relaxed text-slate-500 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-400">
            还没有供应商。新增后即可配置密钥和模型。
          </div>
        ) : (
          sortedProviderEntries.map(({ provider, index }) => {
            const isSelected = index === selectedProviderIndex
            const isEnabled = provider.enabled !== false

            return (
              <div
                key={`${provider.id}-${index}`}
                className={`group flex items-center gap-1 rounded-xl p-1 transition ${isSelected ? 'bg-white shadow-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700' : 'hover:bg-white/80 dark:hover:bg-slate-900/70'}`}
              >
                <button
                  type="button"
                  className="min-w-0 flex-1 rounded-lg px-2.5 py-2 text-left no-drag"
                  onClick={() => setSelectedProviderIndex(index)}
                >
                  <span className="block truncate text-sm font-medium text-slate-800 dark:text-slate-100">
                    {getProviderKey(provider)}
                  </span>
                  <span className="mt-0.5 block truncate text-[10px] text-slate-500 dark:text-slate-400">
                    {provider.type || provider.id}
                  </span>
                </button>
                <button
                  type="button"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition hover:bg-slate-100 active:scale-[0.96] dark:hover:bg-slate-800 no-drag"
                  onClick={() => onToggleProviderEnabled(index)}
                  title={isEnabled ? '停用供应商' : '启用供应商'}
                  aria-label={isEnabled ? '停用供应商' : '启用供应商'}
                  aria-pressed={isEnabled}
                >
                  <span className={`h-2.5 w-2.5 rounded-full ${isEnabled ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'}`} />
                </button>
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}
