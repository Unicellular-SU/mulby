import type { AiProviderConfig, AiModelParameters, AiSettings } from '../../../shared/types/ai'
import type { ProviderValidationResult } from '../../../shared/ai/providerValidation'
import SliderWithTicks from '../SliderWithTicks'
import UnifiedSelect from '../UnifiedSelect'
import { modelBelongsToProvider } from './providerUtils'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_TEMPERATURE,
  DEFAULT_TOP_P,
  IMAGE_PROFILE_LABELS,
  IMAGE_PROFILE_OPTIONS,
  PROVIDER_TYPE_LABELS,
  Switch,
  formatNumber,
  formatStopSequences,
  getImageProfileSummary,
  getProviderTypeOptions,
  imageProfilePatch,
  parseOptionalNumber,
  parseStopSequences,
  resolveImageProfileOption,
  useImageProtocolSummary,
  type AiImageProfileOption
} from './shared'

interface ProviderConfigPanelProps {
  aiDraft: AiSettings | null
  selectedProvider: AiProviderConfig | null
  selectedProviderValidation: ProviderValidationResult
  selectedProviderIsSystemDefault: boolean
  selectedProviderType: string
  selectedProviderSupportsEndpointRouting: boolean
  selectedProviderDefaultBaseURL?: string
  selectedProviderDefaultAnthropicBaseURL?: string
  isTestingConnection: boolean
  pillClass: string
  primaryPillClass: string
  actionButtonClass: string
  inputClass: string
  miniInputClass: string
  tipWrapClass: string
  tipBubbleClass: string
  onTestConnection: () => void
  onUpdateSelectedProvider: (patch: Partial<AiProviderConfig>) => void
  onRemoveSelectedProvider: () => void
  onSelectedProviderTypeChange: (nextType: string) => void
  openApiKeyManager: () => void
  onUpdateSelectedProviderParams: (patch: Partial<AiModelParameters>) => void
  onToggleSelectedProviderParam: (key: 'temperatureEnabled' | 'topPEnabled') => void
  onToggleSelectedProviderMaxTokens: () => void
  getProviderKey: (provider: AiProviderConfig) => string
  getProviderTypeLabel: (provider: AiProviderConfig) => string
}

export default function ProviderConfigPanel({
  aiDraft,
  selectedProvider,
  selectedProviderValidation,
  selectedProviderIsSystemDefault,
  selectedProviderType,
  selectedProviderSupportsEndpointRouting,
  selectedProviderDefaultBaseURL,
  selectedProviderDefaultAnthropicBaseURL,
  pillClass,
  primaryPillClass,
  actionButtonClass,
  inputClass,
  miniInputClass,
  tipWrapClass,
  tipBubbleClass,
  onUpdateSelectedProvider,
  onRemoveSelectedProvider,
  onSelectedProviderTypeChange,
  openApiKeyManager,
  onUpdateSelectedProviderParams,
  onToggleSelectedProviderParam,
  onToggleSelectedProviderMaxTokens,
  getProviderKey,
  getProviderTypeLabel
}: ProviderConfigPanelProps) {
  const selectedImageModel = selectedProvider
    ? (aiDraft?.models || []).find(
        (model) =>
          model.id === selectedProvider.defaultModel &&
          modelBelongsToProvider(model, selectedProvider)
      ) ||
      (aiDraft?.models || []).find((model) =>
        modelBelongsToProvider(model, selectedProvider)
      )
    : undefined
  const imageProtocolSummary = useImageProtocolSummary(
    selectedProvider,
    selectedImageModel
  )

  if (!selectedProvider) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-200/80 bg-slate-50 px-4 py-6 text-center text-sm text-slate-500 dark:border-slate-800/80 dark:bg-slate-900/40 dark:text-slate-400">
        请选择一个 Provider 查看详情
      </div>
    )
  }

  const selectedImageProfile =
    resolveImageProfileOption(selectedProvider)
  const imageProfileSummary =
    getImageProfileSummary(selectedProvider)
  const customImageProfile =
    selectedImageProfile === 'custom'
  const imageProtocolStatusLabel = {
    matched: '已匹配',
    explicit: '手动覆盖',
    unresolved: '未识别',
    conflict: '存在冲突'
  }[imageProtocolSummary.status]
  const autoOpenAdvancedImageSettings =
    imageProtocolSummary.status === 'conflict' ||
    (imageProtocolSummary.status === 'unresolved' &&
      !imageProtocolSummary.reasons.includes(
        'no_runtime_description'
      ))

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-[160px]">
          <div className="text-sm font-medium text-slate-900 dark:text-white">{getProviderKey(selectedProvider)}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {getProviderTypeLabel(selectedProvider)} · {selectedProvider.id}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            className={selectedProvider.enabled ? primaryPillClass : pillClass}
            onClick={() => onUpdateSelectedProvider({ enabled: !selectedProvider.enabled })}
          >
            {selectedProvider.enabled ? '已启用' : '已停用'}
          </button>
          <button
            className={actionButtonClass}
            onClick={() => onRemoveSelectedProvider()}
            disabled={selectedProviderIsSystemDefault}
            title={selectedProviderIsSystemDefault ? '系统默认供应商不可删除，可改为停用' : '删除'}
          >
            删除
          </button>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <UnifiedSelect
          value={getProviderTypeLabel(selectedProvider)}
          onChange={(e) => onSelectedProviderTypeChange(e.target.value)}
        >
          {getProviderTypeOptions(getProviderTypeLabel(selectedProvider)).map((type) => (
            <option key={type} value={type}>
              {PROVIDER_TYPE_LABELS[type] || type}
            </option>
          ))}
        </UnifiedSelect>
        <input
          className={inputClass}
          placeholder="Provider 实例 ID（如 v3-openai）"
          value={selectedProvider.id}
          onChange={(e) => onUpdateSelectedProvider({ id: e.target.value })}
        />
        <input
          className={inputClass}
          placeholder="显示名称（可选）"
          value={selectedProvider.label || ''}
          onChange={(e) => onUpdateSelectedProvider({ label: e.target.value })}
        />
        <div className="flex items-center gap-2">
          <input
            className={`${inputClass} flex-1`}
            placeholder="API Key（支持多个，逗号分隔）"
            value={selectedProvider.apiKey || ''}
            onChange={(e) => onUpdateSelectedProvider({ apiKey: e.target.value })}
          />
          <button
            className={`${pillClass} shrink-0 no-drag`}
            onClick={openApiKeyManager}
            title="管理 API Key"
            aria-label="管理 API Key"
          >
            管理
          </button>
        </div>
        <input
          className={inputClass}
          placeholder="Base URL（可选）"
          value={selectedProvider.baseURL || ''}
          onChange={(e) => onUpdateSelectedProvider({ baseURL: e.target.value })}
        />
        <div className="text-[11px] text-slate-500 dark:text-slate-400">
          默认 Base URL：{selectedProviderDefaultBaseURL || '无（需手动填写）'}
        </div>
        {selectedProviderSupportsEndpointRouting && (
          <>
            <input
              className={inputClass}
              placeholder="Anthropic Base URL（可选）"
              value={selectedProvider.anthropicBaseURL || selectedProviderDefaultAnthropicBaseURL || ''}
              onChange={(e) => onUpdateSelectedProvider({ anthropicBaseURL: e.target.value })}
            />
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              默认 Anthropic Base URL：{selectedProviderDefaultAnthropicBaseURL || '无（将使用 Base URL）'}
            </div>
          </>
        )}
        {(selectedProviderType === 'azure-openai' || selectedProviderType === 'azure') && (
          <input
            className={inputClass}
            placeholder="API Version（Azure OpenAI）"
            value={selectedProvider.apiVersion || ''}
            onChange={(e) => onUpdateSelectedProvider({ apiVersion: e.target.value })}
          />
        )}
      </div>
      {selectedProviderValidation.issues.length > 0 && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:border-amber-900/60 dark:bg-amber-900/20 dark:text-amber-200">
          {selectedProviderValidation.issues.join('；')}
        </div>
      )}
      {/* Default image protocol summary */}
      <div className="rounded-2xl border border-slate-200/80 bg-slate-50 px-4 py-3 text-sm text-slate-700 dark:border-slate-800/80 dark:bg-slate-900/50 dark:text-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-medium">图片协议自动识别</div>
          <span className="rounded-full bg-white px-2.5 py-1 text-[11px] text-slate-600 shadow-sm dark:bg-slate-950 dark:text-slate-300">
            {imageProtocolStatusLabel}
          </span>
        </div>
        <div className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
          <div>
            <span className="text-slate-400">模型：</span>
            {imageProtocolSummary.modelName}（可在下方获取模型）
          </div>
          <div>
            <span className="text-slate-400">模态：</span>
            {imageProtocolSummary.modalities}
          </div>
          <div>
            <span className="text-slate-400">Profile：</span>
            {imageProtocolSummary.profile}
          </div>
          <div>
            <span className="text-slate-400">来源：</span>
            {imageProtocolSummary.source}
          </div>
          <div>
            <span className="text-slate-400">支持操作：</span>
            {imageProtocolSummary.operations}
          </div>
          <div>
            <span className="text-slate-400">生命周期：</span>
            {imageProtocolSummary.lifecycle}
          </div>
          {imageProtocolSummary.matchedBindingId && (
            <div className="sm:col-span-2">
              <span className="text-slate-400">Binding：</span>
              {imageProtocolSummary.matchedBindingId}
            </div>
          )}
        </div>
        {imageProtocolSummary.reasons.length > 0 &&
          !imageProtocolSummary.reasons.includes(
            'no_runtime_description'
          ) && (
            <div className="mt-2 text-xs text-amber-700 dark:text-amber-300">
              识别原因：{imageProtocolSummary.reasons.join('、')}
            </div>
          )}
        <div className="mt-2 text-[11px] text-slate-400">
          识别只读取本地目录与已保存配置，不会生成图片或产生图片费用。
        </div>
      </div>
      {/* Advanced image protocol settings */}
      <details
        open={autoOpenAdvancedImageSettings}
        className="rounded-2xl border border-slate-200/80 bg-slate-50 px-4 py-3 text-sm text-slate-700 dark:border-slate-800/80 dark:bg-slate-900/50 dark:text-slate-200"
      >
        <summary className="cursor-pointer text-sm font-medium text-slate-700 dark:text-slate-200">
          高级图片协议设置
        </summary>
        <div className="mt-3 flex flex-col gap-1">
          <label className="text-[11px] text-slate-500 dark:text-slate-400">
            图片协议
          </label>
          <UnifiedSelect
            value={selectedImageProfile}
            onChange={(e) =>
              onUpdateSelectedProvider(
                imageProfilePatch(
                  selectedProvider,
                  e.target.value as
                    | AiImageProfileOption
                    | 'auto'
                )
              )
            }
          >
            <option value="auto">自动识别（推荐）</option>
            {selectedImageProfile ===
              'legacy-openai-compatible' && (
              <option value="legacy-openai-compatible">
                旧配置迁移（兼容模式）
              </option>
            )}
            {IMAGE_PROFILE_OPTIONS.map((profileId) => (
              <option key={profileId} value={profileId}>
                {IMAGE_PROFILE_LABELS[profileId]}
              </option>
            ))}
          </UnifiedSelect>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 rounded-2xl border border-slate-200/80 bg-white p-3 text-xs dark:border-slate-800/80 dark:bg-slate-950">
          <div>
            <span className="text-slate-400">支持操作：</span>
            {imageProfileSummary.operations}
          </div>
          <div>
            <span className="text-slate-400">尺寸模式：</span>
            {imageProfileSummary.sizeMode}
          </div>
          <div>
            <span className="text-slate-400">输出格式：</span>
            {imageProfileSummary.formats}
          </div>
          <div>
            <span className="text-slate-400">最大张数：</span>
            {imageProfileSummary.maxCount}
          </div>
          <div>
            <span className="text-slate-400">生命周期：</span>
            {imageProfileSummary.lifecycle}
          </div>
          <div>
            <span className="text-slate-400">原生预览：</span>
            {imageProfileSummary.nativePreview}
          </div>
          <div>
            <span className="text-slate-400">可取消：</span>
            {imageProfileSummary.cancellable}
          </div>
          <div>
            <span className="text-slate-400">能力来源：</span>
            {imageProfileSummary.capabilitySource}
          </div>
        </div>
        {customImageProfile && (
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <input
              className={inputClass}
              placeholder="自定义 Profile ID"
              value={selectedProvider.images?.profileId || ''}
              onChange={(e) =>
                onUpdateSelectedProvider({
                  images: {
                    ...selectedProvider.images,
                    profileId: e.target.value
                  }
                })
              }
            />
            {(
              [
                ['generate', '生成端点覆盖'],
                ['edit', '编辑端点覆盖'],
                ['upload', '上传端点覆盖'],
                ['poll', '轮询端点覆盖'],
                ['cancel', '取消端点覆盖']
              ] as const
            ).map(([key, placeholder]) => (
              <input
                key={key}
                className={inputClass}
                placeholder={placeholder}
                value={
                  selectedProvider.images?.endpointOverrides?.[
                    key
                  ] || ''
                }
                onChange={(e) =>
                  onUpdateSelectedProvider({
                    images: {
                      ...selectedProvider.images,
                      profileId:
                        selectedProvider.images?.profileId ||
                        'custom',
                      endpointOverrides: {
                        ...selectedProvider.images
                          ?.endpointOverrides,
                        [key]: e.target.value || undefined
                      }
                    }
                  })
                }
              />
            ))}
          </div>
        )}
      </details>
      <details className="rounded-2xl border border-slate-200/80 bg-slate-50 px-4 py-3 text-sm text-slate-700 dark:border-slate-800/80 dark:bg-slate-900/50 dark:text-slate-200">
        <summary className="cursor-pointer text-sm font-medium text-slate-700 dark:text-slate-200">供应商默认参数</summary>
        <div className="mt-3 space-y-4">
          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 dark:border-slate-800/80 dark:bg-slate-950">
            <div className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-slate-400">上下文条数</div>
            <SliderWithTicks
              value={selectedProvider.defaultParams?.contextWindow ?? aiDraft?.defaultParams?.contextWindow ?? DEFAULT_CONTEXT_WINDOW}
              min={0}
              max={100}
              step={1}
              ticks={[
                { value: 0 },
                { value: 5 },
                { value: 10 },
                { value: 20 },
                { value: 50 },
                { value: 100, label: '∞' }
              ]}
              snapToTicks
              onChange={(next) => onUpdateSelectedProviderParams({ contextWindow: next })}
            />
            <div className="mt-2 flex items-center justify-between">
              <span className="text-xs text-slate-500 dark:text-slate-400">100 表示不限</span>
              <input
                className={miniInputClass}
                type="number"
                min="0"
                step="1"
                value={formatNumber(selectedProvider.defaultParams?.contextWindow)}
                onChange={(e) => onUpdateSelectedProviderParams({ contextWindow: parseOptionalNumber(e.target.value) })}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-2xl border border-slate-200/80 bg-white p-3 dark:border-slate-800/80 dark:bg-slate-950">
              <div className="flex items-center justify-between">
                <span className="text-xs text-slate-600 dark:text-slate-300">温度</span>
                <Switch
                  checked={selectedProvider.defaultParams?.temperatureEnabled ?? false}
                  onChange={() => onToggleSelectedProviderParam('temperatureEnabled')}
                />
              </div>
              <div className="mt-2 flex flex-col gap-2">
                <SliderWithTicks
                  value={selectedProvider.defaultParams?.temperature ?? DEFAULT_TEMPERATURE}
                  min={0}
                  max={2}
                  step={0.05}
                  ticks={[
                    { value: 0 },
                    { value: 0.5 },
                    { value: 1 },
                    { value: 1.5 },
                    { value: 2 }
                  ]}
                  snapToTicks
                  disabled={!(selectedProvider.defaultParams?.temperatureEnabled ?? false)}
                  onChange={(next) => onUpdateSelectedProviderParams({ temperature: next })}
                />
                <input
                  className={miniInputClass}
                  type="number"
                  min="0"
                  max="2"
                  step="0.05"
                  value={formatNumber(selectedProvider.defaultParams?.temperature)}
                  onChange={(e) => onUpdateSelectedProviderParams({ temperature: parseOptionalNumber(e.target.value) })}
                  disabled={!(selectedProvider.defaultParams?.temperatureEnabled ?? false)}
                />
              </div>
            </div>
            <div className="rounded-2xl border border-slate-200/80 bg-white p-3 dark:border-slate-800/80 dark:bg-slate-950">
              <div className="flex items-center justify-between">
                <span className="text-xs text-slate-600 dark:text-slate-300">Top-P</span>
                <Switch
                  checked={selectedProvider.defaultParams?.topPEnabled ?? false}
                  onChange={() => onToggleSelectedProviderParam('topPEnabled')}
                />
              </div>
              <div className="mt-2 flex flex-col gap-2">
                <SliderWithTicks
                  value={selectedProvider.defaultParams?.topP ?? DEFAULT_TOP_P}
                  min={0}
                  max={1}
                  step={0.05}
                  ticks={[
                    { value: 0 },
                    { value: 0.25 },
                    { value: 0.5 },
                    { value: 0.75 },
                    { value: 1 }
                  ]}
                  snapToTicks
                  disabled={!(selectedProvider.defaultParams?.topPEnabled ?? false)}
                  onChange={(next) => onUpdateSelectedProviderParams({ topP: next })}
                />
                <input
                  className={miniInputClass}
                  type="number"
                  min="0"
                  max="1"
                  step="0.05"
                  value={formatNumber(selectedProvider.defaultParams?.topP)}
                  onChange={(e) => onUpdateSelectedProviderParams({ topP: parseOptionalNumber(e.target.value) })}
                  disabled={!(selectedProvider.defaultParams?.topPEnabled ?? false)}
                />
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200/80 bg-white p-4 dark:border-slate-800/80 dark:bg-slate-950">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-600 dark:text-slate-300">最大输出 tokens</span>
                <span className={tipWrapClass}>
                  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 8h.01M11 12h1v4h-1" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <span className={tipBubbleClass}>单次最大输出 token，过大可能报错。关闭表示不限制。</span>
                </span>
              </div>
              <Switch
                checked={selectedProvider.defaultParams?.maxOutputTokensEnabled ?? false}
                onChange={() => onToggleSelectedProviderMaxTokens()}
              />
            </div>
            <div className="mt-3 flex items-center justify-between">
              <span className="text-xs text-slate-500 dark:text-slate-400">关闭表示不限制</span>
              <input
                className={miniInputClass}
                type="number"
                min="1"
                step="1"
                value={formatNumber(selectedProvider.defaultParams?.maxOutputTokens)}
                onChange={(e) => onUpdateSelectedProviderParams({ maxOutputTokens: parseOptionalNumber(e.target.value) })}
                disabled={!(selectedProvider.defaultParams?.maxOutputTokensEnabled ?? false)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input
              className={inputClass}
              placeholder="Presence Penalty (-2~2)"
              value={formatNumber(selectedProvider.defaultParams?.presencePenalty)}
              onChange={(e) => onUpdateSelectedProviderParams({ presencePenalty: parseOptionalNumber(e.target.value) })}
            />
            <input
              className={inputClass}
              placeholder="Frequency Penalty (-2~2)"
              value={formatNumber(selectedProvider.defaultParams?.frequencyPenalty)}
              onChange={(e) => onUpdateSelectedProviderParams({ frequencyPenalty: parseOptionalNumber(e.target.value) })}
            />
            <input
              className={inputClass}
              placeholder="Seed"
              value={formatNumber(selectedProvider.defaultParams?.seed)}
              onChange={(e) => onUpdateSelectedProviderParams({ seed: parseOptionalNumber(e.target.value) })}
            />
            <textarea
              className={`${inputClass} min-h-[72px] sm:col-span-3`}
              placeholder="Stop sequences (换行或逗号分隔)"
              value={formatStopSequences(selectedProvider.defaultParams?.stopSequences)}
              onChange={(e) => onUpdateSelectedProviderParams({ stopSequences: parseStopSequences(e.target.value) })}
            />
          </div>
        </div>
      </details>
    </>
  )
}
