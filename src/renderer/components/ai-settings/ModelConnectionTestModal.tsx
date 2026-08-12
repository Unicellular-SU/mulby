import { useEffect, useMemo, useState } from 'react'
import {
  CheckCircle2,
  Circle,
  FlaskConical,
  Loader2,
  Search,
  X,
  XCircle
} from 'lucide-react'
import type {
  AiEndpointType,
  AiModel,
  AiProviderConfig,
  AiTestConnectionInput
} from '../../../shared/types/ai'
import { inferProviderType } from '../../../shared/ai/providerType'
import UnifiedSelect from '../UnifiedSelect'
import { Switch, classNames } from './shared'
import { getProviderKey } from './providerUtils'

type TestEndpointMode = 'auto' | Extract<AiEndpointType, 'openai' | 'openai-response' | 'anthropic' | 'gemini'>
type ModelTestState = 'idle' | 'testing' | 'success' | 'error'

interface ModelTestStatus {
  state: ModelTestState
  message?: string
  durationMs?: number
  reasoning?: string
}

interface ModelConnectionTestModalProps {
  show: boolean
  provider: AiProviderConfig
  models: AiModel[]
  initialModelId?: string
  onClose: () => void
}

const ENDPOINT_MODE_LABELS: Record<TestEndpointMode, string> = {
  auto: '自动检测',
  openai: 'OpenAI Chat Completions',
  'openai-response': 'OpenAI Responses',
  anthropic: 'Anthropic Messages',
  gemini: 'Gemini Generate Content'
}

function resolveAutomaticEndpointLabel(provider: AiProviderConfig, model: AiModel): string {
  if (model.endpointType) return model.endpointType
  const providerType = inferProviderType(provider)
  if (providerType === 'openai-response') return 'openai-response'
  if (providerType === 'anthropic') return 'anthropic'
  if (providerType === 'gemini' || providerType === 'google') return 'gemini'
  return 'openai'
}

function statusPresentation(status?: ModelTestStatus): {
  label: string
  className: string
  icon: typeof Circle
} {
  switch (status?.state) {
    case 'testing':
      return {
        label: '测试中',
        className: 'text-blue-600 dark:text-blue-300',
        icon: Loader2
      }
    case 'success':
      return {
        label: `通过${status.durationMs === undefined ? '' : ` · ${status.durationMs}ms`}`,
        className: 'text-emerald-600 dark:text-emerald-300',
        icon: CheckCircle2
      }
    case 'error':
      return {
        label: `失败${status.durationMs === undefined ? '' : ` · ${status.durationMs}ms`}`,
        className: 'text-rose-600 dark:text-rose-300',
        icon: XCircle
      }
    default:
      return {
        label: '未测试',
        className: 'text-slate-500 dark:text-slate-400',
        icon: Circle
      }
  }
}

export default function ModelConnectionTestModal({
  show,
  provider,
  models,
  initialModelId,
  onClose
}: ModelConnectionTestModalProps) {
  const [endpointMode, setEndpointMode] = useState<TestEndpointMode>('auto')
  const [streamEnabled, setStreamEnabled] = useState(true)
  const [search, setSearch] = useState('')
  const [testingModelId, setTestingModelId] = useState<string | null>(null)
  const [statusByModelId, setStatusByModelId] = useState<Record<string, ModelTestStatus>>({})

  useEffect(() => {
    if (!show) return
    setEndpointMode('auto')
    setStreamEnabled(true)
    setSearch('')
    setTestingModelId(null)
    setStatusByModelId({})
  }, [show, provider.id])

  useEffect(() => {
    if (!show) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !testingModelId) onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [show, testingModelId, onClose])

  const visibleModels = useMemo(() => {
    const query = search.trim().toLowerCase()
    return models
      .filter((model) => {
        if (!query) return true
        return model.id.toLowerCase().includes(query) || model.label.toLowerCase().includes(query)
      })
      .sort((left, right) => {
        if (left.id === initialModelId) return -1
        if (right.id === initialModelId) return 1
        return left.label.localeCompare(right.label)
      })
  }, [initialModelId, models, search])

  const testModel = async (model: AiModel) => {
    if (!window.mulby?.ai?.testConnection) {
      setStatusByModelId((previous) => ({
        ...previous,
        [model.id]: { state: 'error', message: 'AI 接口未就绪，请重启应用' }
      }))
      return
    }

    const endpointType = endpointMode === 'auto' ? model.endpointType : endpointMode
    const input: AiTestConnectionInput = {
      model: model.id,
      providerId: String(provider.id),
      providerType: inferProviderType(provider),
      endpointType,
      apiKey: provider.apiKey,
      baseURL: provider.baseURL,
      anthropicBaseURL: provider.anthropicBaseURL,
      apiVersion: provider.apiVersion,
      headers: provider.headers
    }

    const startedAt = performance.now()
    setTestingModelId(model.id)
    setStatusByModelId((previous) => ({
      ...previous,
      [model.id]: { state: 'testing', message: '正在发送 ping 请求' }
    }))

    try {
      let streamedContent = ''
      let streamedReasoning = ''
      const result = streamEnabled && window.mulby.ai.testConnectionStream
        ? await window.mulby.ai.testConnectionStream(input, (chunk) => {
            if (chunk.type === 'reasoning') streamedReasoning += chunk.text
            if (chunk.type === 'content') streamedContent += chunk.text
          })
        : await window.mulby.ai.testConnection(input)
      const responseReasoning = 'reasoning' in result && typeof result.reasoning === 'string'
        ? result.reasoning
        : ''
      const durationMs = Math.max(1, Math.round(performance.now() - startedAt))
      setStatusByModelId((previous) => ({
        ...previous,
        [model.id]: result.success
          ? {
              state: 'success',
              durationMs,
              message: result.message || streamedContent || '连接成功',
              reasoning: responseReasoning || streamedReasoning || undefined
            }
          : {
              state: 'error',
              durationMs,
              message: result.message || '连接失败'
            }
      }))
    } catch (error) {
      setStatusByModelId((previous) => ({
        ...previous,
        [model.id]: {
          state: 'error',
          durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
          message: error instanceof Error ? error.message : '连接失败'
        }
      }))
    } finally {
      setTestingModelId(null)
    }
  }

  if (!show) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4 py-6"
      onClick={() => {
        if (!testingModelId) onClose()
      }}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-[28px] border border-slate-200/80 bg-white shadow-2xl dark:border-slate-800/80 dark:bg-slate-900 no-drag"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="model-connection-test-title"
      >
        <div className="flex items-start justify-between gap-4 border-b border-slate-200/80 px-5 py-4 dark:border-slate-800/80">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <FlaskConical className="h-5 w-5 text-slate-700 dark:text-slate-200" strokeWidth={1.8} />
              <h2 id="model-connection-test-title" className="text-lg font-semibold text-slate-900 dark:text-white">
                测试模型连接
              </h2>
            </div>
            <p className="mt-1 truncate text-xs text-slate-500 dark:text-slate-400">
              Provider：{getProviderKey(provider)}，共 {models.length} 个模型
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={!!testingModelId}
            className="rounded-full p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            aria-label="关闭模型测试"
          >
            <X className="h-5 w-5" strokeWidth={1.8} />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 border-b border-slate-200/80 px-5 py-4 dark:border-slate-800/80 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="space-y-2">
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-200" htmlFor="model-test-endpoint">
              端点类型
            </label>
            <UnifiedSelect
              id="model-test-endpoint"
              value={endpointMode}
              onChange={(event) => setEndpointMode(event.target.value as TestEndpointMode)}
              disabled={!!testingModelId}
            >
              {(Object.keys(ENDPOINT_MODE_LABELS) as TestEndpointMode[]).map((mode) => (
                <option key={mode} value={mode}>
                  {ENDPOINT_MODE_LABELS[mode]}{mode === 'auto' ? '（默认）' : ''}
                </option>
              ))}
            </UnifiedSelect>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              自动模式优先使用模型端点配置，再回退到 Provider 协议。
            </p>
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-slate-700 dark:text-slate-200">流式模式</div>
            <div className="flex min-h-10 items-center gap-3">
              <Switch
                checked={streamEnabled}
                onChange={() => setStreamEnabled((value) => !value)}
                disabled={!!testingModelId}
                ariaLabel="切换模型测试流式模式"
              />
              <span className="text-sm font-medium text-slate-800 dark:text-slate-100">
                {streamEnabled ? '已启用' : '已禁用'}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Responses-only 网关通常需要开启流式模式。
            </p>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-5 py-4">
          <div className="relative mb-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" strokeWidth={1.8} />
            <input
              className={`${classNames.inputClass} pl-9`}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="筛选模型"
              aria-label="筛选模型"
            />
          </div>

          <div className="min-h-0 overflow-y-auto rounded-2xl border border-slate-200/80 dark:border-slate-800/80">
            {visibleModels.length === 0 ? (
              <div className="px-4 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                没有匹配的模型
              </div>
            ) : (
              <div className="divide-y divide-slate-200/80 dark:divide-slate-800/80">
                {visibleModels.map((model) => {
                  const status = statusByModelId[model.id]
                  const presentation = statusPresentation(status)
                  const StatusIcon = presentation.icon
                  return (
                    <div key={model.id} className="grid grid-cols-1 gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(160px,0.55fr)_auto] md:items-center">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                          {model.label || model.id}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                          {model.id}
                        </div>
                        <div className="mt-1 text-[11px] text-slate-400 dark:text-slate-500">
                          端点：{endpointMode === 'auto' ? resolveAutomaticEndpointLabel(provider, model) : endpointMode}
                        </div>
                      </div>

                      <div className="min-w-0">
                        <div className={`flex items-center gap-2 text-sm ${presentation.className}`}>
                          <StatusIcon className={`h-4 w-4 shrink-0 ${status?.state === 'testing' ? 'animate-spin' : ''}`} strokeWidth={1.8} />
                          <span>{presentation.label}</span>
                        </div>
                        {status?.message ? (
                          <div className="mt-1 line-clamp-2 break-all text-xs text-slate-500 dark:text-slate-400" title={status.message}>
                            {status.message}
                          </div>
                        ) : null}
                        {status?.reasoning ? (
                          <details className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                            <summary className="cursor-pointer">查看思考内容</summary>
                            <div className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-slate-50 p-2 dark:bg-slate-950/60">
                              {status.reasoning}
                            </div>
                          </details>
                        ) : null}
                      </div>

                      <button
                        type="button"
                        className={classNames.actionButtonClass}
                        onClick={() => void testModel(model)}
                        disabled={!!testingModelId}
                      >
                        {testingModelId === model.id ? '测试中…' : status?.state === 'success' || status?.state === 'error' ? '重新测试' : '测试'}
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-slate-200/80 px-5 py-4 dark:border-slate-800/80">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            测试会发送一条简短的 ping 请求，可能产生少量费用。
          </p>
          <button type="button" className={classNames.pillClass} onClick={onClose} disabled={!!testingModelId}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
