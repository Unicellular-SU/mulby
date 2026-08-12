import type { AiProviderConfig, AiModelParameters, AiSettings } from '../../../shared/types/ai'
import type { ProviderValidationResult } from '../../../shared/ai/providerValidation'
import { splitApiKeyString } from '../../../shared/ai/apiKeyPool'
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
  section: 'connection' | 'images' | 'parameters'
  aiDraft: AiSettings | null
  selectedProvider: AiProviderConfig | null
  selectedProviderValidation: ProviderValidationResult
  selectedProviderType: string
  selectedProviderSupportsEndpointRouting: boolean
  selectedProviderDefaultBaseURL?: string
  selectedProviderDefaultAnthropicBaseURL?: string
  inputClass: string
  miniInputClass: string
  tipWrapClass: string
  tipBubbleClass: string
  onUpdateSelectedProvider: (patch: Partial<AiProviderConfig>) => void
  onSelectedProviderTypeChange: (nextType: string) => void
  openApiKeyManager: () => void
  onUpdateSelectedProviderParams: (patch: Partial<AiModelParameters>) => void
  onToggleSelectedProviderParam: (key: 'temperatureEnabled' | 'topPEnabled') => void
  onToggleSelectedProviderMaxTokens: () => void
  getProviderTypeLabel: (provider: AiProviderConfig) => string
}

export default function ProviderConfigPanel({
  section,
  aiDraft,
  selectedProvider,
  selectedProviderValidation,
  selectedProviderType,
  selectedProviderSupportsEndpointRouting,
  selectedProviderDefaultBaseURL,
  selectedProviderDefaultAnthropicBaseURL,
  inputClass,
  miniInputClass,
  tipWrapClass,
  tipBubbleClass,
  onUpdateSelectedProvider,
  onSelectedProviderTypeChange,
  openApiKeyManager,
  onUpdateSelectedProviderParams,
  onToggleSelectedProviderParam,
  onToggleSelectedProviderMaxTokens,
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
  const apiKeyCount = splitApiKeyString(selectedProvider.apiKey).length

  return (
    <>
      {section === 'connection' ? (
        <section aria-labelledby="provider-connection-heading" className="space-y-5">
          <div>
            <h3 id="provider-connection-heading" className="text-base font-semibold text-slate-900 dark:text-white">连接配置</h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">配置协议、地址和凭据。修改后将自动保存。</p>
          </div>
          <div className="grid grid-cols-1 gap-x-4 gap-y-4 md:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              供应商类型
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
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              实例 ID
              <input
                className={inputClass}
                placeholder="例如 v3-openai"
                value={selectedProvider.id}
                onChange={(e) => onUpdateSelectedProvider({ id: e.target.value })}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              显示名称
              <input
                className={inputClass}
                placeholder="可选"
                value={selectedProvider.label || ''}
                onChange={(e) => onUpdateSelectedProvider({ label: e.target.value })}
              />
            </label>
            <div className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              API 密钥
              <button
                type="button"
                className="flex min-h-10 items-center justify-between rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-left text-sm font-normal text-slate-700 transition hover:border-slate-300 hover:bg-slate-50 active:scale-[0.995] dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200 dark:hover:border-slate-700 dark:hover:bg-slate-900 no-drag"
                onClick={openApiKeyManager}
              >
                <span>{apiKeyCount > 0 ? `已配置 ${apiKeyCount} 个密钥` : '尚未配置密钥'}</span>
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400">管理</span>
              </button>
            </div>
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 md:col-span-2">
              Base URL
              <input
                className={inputClass}
                placeholder={selectedProviderDefaultBaseURL || '请输入 API 基础地址'}
                value={selectedProvider.baseURL || ''}
                onChange={(e) => onUpdateSelectedProvider({ baseURL: e.target.value })}
              />
              <span className="font-normal text-[11px] text-slate-500 dark:text-slate-400">
                默认地址：{selectedProviderDefaultBaseURL || '无，需手动填写'}
              </span>
            </label>
            {selectedProviderSupportsEndpointRouting && (
              <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 md:col-span-2">
                Anthropic Base URL
                <input
                  className={inputClass}
                  placeholder={selectedProviderDefaultAnthropicBaseURL || '可选，留空时使用 Base URL'}
                  value={selectedProvider.anthropicBaseURL || selectedProviderDefaultAnthropicBaseURL || ''}
                  onChange={(e) => onUpdateSelectedProvider({ anthropicBaseURL: e.target.value })}
                />
                <span className="font-normal text-[11px] text-slate-500 dark:text-slate-400">
                  默认地址：{selectedProviderDefaultAnthropicBaseURL || '使用 Base URL'}
                </span>
              </label>
            )}
            {(selectedProviderType === 'azure-openai' || selectedProviderType === 'azure') && (
              <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 md:col-span-2">
                API Version
                <input
                  className={inputClass}
                  placeholder="Azure OpenAI API Version"
                  value={selectedProvider.apiVersion || ''}
                  onChange={(e) => onUpdateSelectedProvider({ apiVersion: e.target.value })}
                />
              </label>
            )}
          </div>
          {selectedProviderValidation.issues.length > 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:border-amber-900/60 dark:bg-amber-900/20 dark:text-amber-200">
              {selectedProviderValidation.issues.join('；')}
            </div>
          )}
        </section>
      ) : null}
      {section === 'images' ? (
        <section aria-labelledby="provider-image-heading" className="space-y-3">
          <div>
            <h3 id="provider-image-heading" className="text-base font-semibold text-slate-900 dark:text-white">图片协议</h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">查看自动识别结果，需要时再覆盖高级协议。</p>
          </div>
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
        </section>
      ) : null}
      {section === 'parameters' ? (
        <section aria-labelledby="provider-parameters-heading" className="space-y-4">
          <div>
            <h3 id="provider-parameters-heading" className="text-base font-semibold text-slate-900 dark:text-white">供应商默认参数</h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">仅覆盖这个供应商。模型级参数仍具有更高优先级。</p>
          </div>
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
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              Presence Penalty
              <input
                className={inputClass}
                type="number"
                min="-2"
                max="2"
                step="0.1"
                placeholder="-2 到 2"
                value={formatNumber(selectedProvider.defaultParams?.presencePenalty)}
                onChange={(e) => onUpdateSelectedProviderParams({ presencePenalty: parseOptionalNumber(e.target.value) })}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              Frequency Penalty
              <input
                className={inputClass}
                type="number"
                min="-2"
                max="2"
                step="0.1"
                placeholder="-2 到 2"
                value={formatNumber(selectedProvider.defaultParams?.frequencyPenalty)}
                onChange={(e) => onUpdateSelectedProviderParams({ frequencyPenalty: parseOptionalNumber(e.target.value) })}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              Seed
              <input
                className={inputClass}
                type="number"
                step="1"
                placeholder="可选"
                value={formatNumber(selectedProvider.defaultParams?.seed)}
                onChange={(e) => onUpdateSelectedProviderParams({ seed: parseOptionalNumber(e.target.value) })}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 sm:col-span-3">
              Stop sequences
              <textarea
                className={`${inputClass} min-h-[72px]`}
                placeholder="使用换行或逗号分隔"
                value={formatStopSequences(selectedProvider.defaultParams?.stopSequences)}
                onChange={(e) => onUpdateSelectedProviderParams({ stopSequences: parseStopSequences(e.target.value) })}
              />
            </label>
          </div>
        </div>
        </section>
      ) : null}
    </>
  )
}
