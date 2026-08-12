import { useState } from 'react'
import type {
  AiModel,
  AiModelParameters,
  AiModelType,
  AiProviderConfig,
  AiSettings
} from '../../../shared/types/ai'
import type { ProviderValidationResult } from '../../../shared/ai/providerValidation'
import { classNames, type ProviderListEntry } from './shared'
import ProviderSidebar from './ProviderSidebar'
import ProviderConfigPanel from './ProviderConfigPanel'
import ProviderModelsPanel from './ProviderModelsPanel'

type ProviderWorkspace = 'connection' | 'models' | 'images' | 'parameters'

interface ProviderSettingsSectionProps {
  aiDraft: AiSettings | null
  sortedProviderEntries: ProviderListEntry[]
  selectedProvider: AiProviderConfig | null
  selectedProviderIndex: number
  selectedProviderValidation: ProviderValidationResult
  selectedProviderIsSystemDefault: boolean
  selectedProviderType: string
  selectedProviderSupportsEndpointRouting: boolean
  selectedProviderDefaultBaseURL?: string
  selectedProviderDefaultAnthropicBaseURL?: string
  filteredModels: AiModel[]
  isFetchingModels: boolean
  setSelectedProviderIndex: (index: number) => void
  onToggleProviderEnabled: (index: number) => void
  onOpenAddProviderModal: () => void
  onUpdateSelectedProvider: (patch: Partial<AiProviderConfig>) => void
  onRemoveSelectedProvider: () => void
  onSelectedProviderTypeChange: (nextType: string) => void
  openApiKeyManager: () => void
  onUpdateSelectedProviderParams: (patch: Partial<AiModelParameters>) => void
  onToggleSelectedProviderParam: (key: 'temperatureEnabled' | 'topPEnabled') => void
  onToggleSelectedProviderMaxTokens: () => void
  onFetchModelsForSelectedProvider: () => void
  openAddModelModal: () => void
  handleRemoveModel: (index: number) => void
  handleUpdateModel: (index: number, patch: Partial<AiModel>) => void
  resolveProviderIdFromModel: (model: AiModel) => string
  getProviderKey: (provider: AiProviderConfig) => string
  getProviderTypeLabel: (provider: AiProviderConfig) => string
  getModelCapabilityState: (model: AiModel, type: AiModelType) => boolean
  isCapabilityAuto: (model: AiModel, type: AiModelType) => boolean
  updateModelCapabilities: (modelId: string, type: AiModelType, enabled: boolean) => void
  handleUpdateModelParams: (modelId: string, patch: Partial<AiModelParameters>) => void
  onToggleModelParam: (modelId: string, key: 'temperatureEnabled' | 'topPEnabled') => void
  onToggleModelMaxTokens: (modelId: string) => void
}

export function ProviderSettingsSection({
  aiDraft,
  sortedProviderEntries,
  selectedProvider,
  selectedProviderIndex,
  selectedProviderValidation,
  selectedProviderIsSystemDefault,
  selectedProviderType,
  selectedProviderSupportsEndpointRouting,
  selectedProviderDefaultBaseURL,
  selectedProviderDefaultAnthropicBaseURL,
  filteredModels,
  isFetchingModels,
  setSelectedProviderIndex,
  onToggleProviderEnabled,
  onOpenAddProviderModal,
  onUpdateSelectedProvider,
  onRemoveSelectedProvider,
  onSelectedProviderTypeChange,
  openApiKeyManager,
  onUpdateSelectedProviderParams,
  onToggleSelectedProviderParam,
  onToggleSelectedProviderMaxTokens,
  onFetchModelsForSelectedProvider,
  openAddModelModal,
  handleRemoveModel,
  handleUpdateModel,
  resolveProviderIdFromModel,
  getProviderKey,
  getProviderTypeLabel,
  getModelCapabilityState,
  isCapabilityAuto,
  updateModelCapabilities,
  handleUpdateModelParams,
  onToggleModelParam,
  onToggleModelMaxTokens
}: ProviderSettingsSectionProps) {
  const {
    pillClass,
    primaryPillClass,
    actionButtonClass,
    inputClass,
    miniInputClass,
    tipWrapClass,
    tipBubbleClass
  } = classNames
  const [activeWorkspace, setActiveWorkspace] = useState<ProviderWorkspace>('connection')
  const workspaceTabs: Array<{ id: ProviderWorkspace; label: string; meta: string }> = [
    {
      id: 'connection',
      label: '连接',
      meta: selectedProviderValidation.issues.length > 0
        ? `${selectedProviderValidation.issues.length} 项待处理`
        : '协议与凭据'
    },
    { id: 'models', label: '模型', meta: `${filteredModels.length} 个` },
    { id: 'images', label: '图片', meta: '协议与能力' },
    { id: 'parameters', label: '参数', meta: '供应商默认值' }
  ]

  return (
    <section className="h-full min-h-0 overflow-hidden rounded-[20px] border border-slate-200/80 bg-white shadow-sm shadow-slate-200/30 dark:border-slate-800/80 dark:bg-slate-900 dark:shadow-black/10">
      <div className="flex h-full min-h-0 min-w-0 flex-row">
        <ProviderSidebar
          aiDraft={aiDraft}
          sortedProviderEntries={sortedProviderEntries}
          selectedProviderIndex={selectedProviderIndex}
          setSelectedProviderIndex={setSelectedProviderIndex}
          onToggleProviderEnabled={onToggleProviderEnabled}
          onOpenAddProviderModal={onOpenAddProviderModal}
          getProviderKey={getProviderKey}
        />

        <main className="min-h-0 flex-1 overflow-y-auto">
          {selectedProvider ? (
            <div className="sticky top-0 z-10 border-b border-slate-200/70 bg-white/95 px-5 pt-5 backdrop-blur md:px-6 dark:border-slate-800/80 dark:bg-slate-900/95">
              <div className="flex flex-wrap items-start justify-between gap-3 pb-4">
                <div className="min-w-0">
                  <h2 className="truncate text-lg font-semibold text-slate-950 dark:text-white">
                    {getProviderKey(selectedProvider)}
                  </h2>
                  <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                    {getProviderTypeLabel(selectedProvider)} / {selectedProvider.id}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className={selectedProvider.enabled !== false ? primaryPillClass : pillClass}
                    onClick={() => onUpdateSelectedProvider({ enabled: selectedProvider.enabled === false })}
                    aria-pressed={selectedProvider.enabled !== false}
                  >
                    {selectedProvider.enabled !== false ? '已启用' : '已停用'}
                  </button>
                  <button
                    type="button"
                    className={actionButtonClass}
                    onClick={onRemoveSelectedProvider}
                    disabled={selectedProviderIsSystemDefault}
                    title={selectedProviderIsSystemDefault ? '系统默认供应商不可删除，可改为停用' : '删除供应商'}
                  >
                    删除
                  </button>
                </div>
              </div>
              <nav className="flex min-w-max items-stretch gap-1" aria-label="供应商设置分类">
                {workspaceTabs.map((tab) => {
                  const active = activeWorkspace === tab.id
                  const hasIssue = tab.id === 'connection' && selectedProviderValidation.issues.length > 0
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      className={`relative min-w-[88px] px-3 pb-3 pt-1 text-left transition no-drag ${active ? 'text-slate-950 dark:text-white' : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100'}`}
                      onClick={() => setActiveWorkspace(tab.id)}
                      aria-current={active ? 'page' : undefined}
                    >
                      <span className="block text-sm font-medium">{tab.label}</span>
                      <span className={`mt-0.5 block text-[10px] ${hasIssue ? 'text-amber-600 dark:text-amber-300' : 'text-slate-400 dark:text-slate-500'}`}>
                        {tab.meta}
                      </span>
                      {active ? (
                        <span className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-slate-900 dark:bg-white" />
                      ) : null}
                    </button>
                  )
                })}
              </nav>
            </div>
          ) : null}

          <div className="mx-auto w-full max-w-4xl p-5 md:p-6">
            {!selectedProvider ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-5 py-10 text-center text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400">
                从左侧选择供应商，或新增一个供应商开始配置。
              </div>
            ) : null}

            {selectedProvider && activeWorkspace !== 'models' ? (
              <ProviderConfigPanel
                section={activeWorkspace}
                aiDraft={aiDraft}
                selectedProvider={selectedProvider}
                selectedProviderValidation={selectedProviderValidation}
                selectedProviderType={selectedProviderType}
                selectedProviderSupportsEndpointRouting={selectedProviderSupportsEndpointRouting}
                selectedProviderDefaultBaseURL={selectedProviderDefaultBaseURL}
                selectedProviderDefaultAnthropicBaseURL={selectedProviderDefaultAnthropicBaseURL}
                inputClass={inputClass}
                miniInputClass={miniInputClass}
                tipWrapClass={tipWrapClass}
                tipBubbleClass={tipBubbleClass}
                onUpdateSelectedProvider={onUpdateSelectedProvider}
                onSelectedProviderTypeChange={onSelectedProviderTypeChange}
                openApiKeyManager={openApiKeyManager}
                onUpdateSelectedProviderParams={onUpdateSelectedProviderParams}
                onToggleSelectedProviderParam={onToggleSelectedProviderParam}
                onToggleSelectedProviderMaxTokens={onToggleSelectedProviderMaxTokens}
                getProviderTypeLabel={getProviderTypeLabel}
              />
            ) : null}

            {selectedProvider && activeWorkspace === 'models' ? (
              <ProviderModelsPanel
                aiDraft={aiDraft}
                selectedProvider={selectedProvider}
                selectedProviderSupportsEndpointRouting={selectedProviderSupportsEndpointRouting}
                selectedProviderValidation={selectedProviderValidation}
                filteredModels={filteredModels}
                isFetchingModels={isFetchingModels}
                pillClass={pillClass}
                primaryPillClass={primaryPillClass}
                actionButtonClass={actionButtonClass}
                inputClass={inputClass}
                miniInputClass={miniInputClass}
                tipWrapClass={tipWrapClass}
                tipBubbleClass={tipBubbleClass}
                onFetchModelsForSelectedProvider={onFetchModelsForSelectedProvider}
                openAddModelModal={openAddModelModal}
                onUpdateSelectedProvider={onUpdateSelectedProvider}
                handleRemoveModel={handleRemoveModel}
                handleUpdateModel={handleUpdateModel}
                resolveProviderIdFromModel={resolveProviderIdFromModel}
                getProviderKey={getProviderKey}
                getModelCapabilityState={getModelCapabilityState}
                isCapabilityAuto={isCapabilityAuto}
                updateModelCapabilities={updateModelCapabilities}
                handleUpdateModelParams={handleUpdateModelParams}
                onToggleModelParam={onToggleModelParam}
                onToggleModelMaxTokens={onToggleModelMaxTokens}
              />
            ) : null}
          </div>
        </main>
      </div>
    </section>
  )
}
