import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject
} from 'react'
import type {
  AiImageSystemTaskGroup,
  AiImageTaskExportContents,
  AiImageTaskExportScope,
  AiImageTaskExportSelection,
  AiImageTaskExportPreview
} from '../../../shared/types/ai'
import { taskButtonClass, taskPrimaryButtonClass } from './shared'

export type AiImageExportScopeKind = AiImageTaskExportScope['kind']

const defaultContents: AiImageTaskExportContents = {
  prompt: false,
  base64: false,
  sourceUrls: false,
  imageBinary: false
}

export function hasSensitiveContents(contents: AiImageTaskExportContents): boolean {
  return contents.prompt || contents.base64 || contents.sourceUrls || contents.imageBinary
}

const modalFocusableSelector = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

function modalFocusableElements(dialog: HTMLDialogElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(modalFocusableSelector))
    .filter((element) => !('disabled' in element && element.disabled) && element.tabIndex >= 0)
}

export function installModalFocusController({
  dialog,
  trigger,
  documentTarget,
  onClose
}: {
  dialog: HTMLDialogElement
  trigger?: HTMLElement | null
  documentTarget?: Document
  onClose: () => void
}): () => void {
  const inerted: Array<{ element: HTMLElement; previous: boolean }> = []
  let current: HTMLElement | null = dialog
  while (current) {
    const parent: HTMLElement | null = current.parentElement
    if (!parent) break
    for (const sibling of Array.from(parent.children)) {
      const element = sibling as HTMLElement
      if (element === current || !('inert' in element)) continue
      inerted.push({ element, previous: element.inert })
      element.inert = true
    }
    if (documentTarget?.body === parent) break
    current = parent
  }

  if (!dialog.open) {
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    const focusable = modalFocusableElements(dialog)
    if (focusable.length === 0) {
      event.preventDefault()
      dialog.focus()
      return
    }
    const activeIndex = focusable.indexOf(
      documentTarget?.activeElement as HTMLElement
    )
    const next = event.shiftKey
      ? activeIndex <= 0 ? focusable.at(-1) : undefined
      : activeIndex === -1 || activeIndex === focusable.length - 1
        ? focusable[0]
        : undefined
    if (next) {
      event.preventDefault()
      next.focus()
    }
  }

  dialog.addEventListener('keydown', onKeyDown)
  const initialFocus = modalFocusableElements(dialog)[0]
  if (initialFocus) initialFocus.focus()
  else {
    dialog.tabIndex = -1
    dialog.focus()
  }

  return () => {
    dialog.removeEventListener('keydown', onKeyDown)
    if (dialog.open && typeof dialog.close === 'function') dialog.close()
    else dialog.removeAttribute('open')
    for (const { element, previous } of inerted.reverse()) {
      element.inert = previous
    }
    trigger?.focus()
  }
}

export interface AiImageTaskExportDialogProps {
  open: boolean
  initialScope?: AiImageExportScopeKind
  initialContents?: AiImageTaskExportContents
  currentTaskId: string | null
  selectedTaskIds: string[]
  group: AiImageSystemTaskGroup
  query: string
  preview: AiImageTaskExportPreview | null
  loading: boolean
  error: string | null
  triggerRef?: RefObject<HTMLElement | null>
  onClose: () => void
  onPreview: (selection: AiImageTaskExportSelection) => Promise<void>
  onExport: (selection: AiImageTaskExportSelection) => Promise<void>
}

function buildScope(
  kind: AiImageExportScopeKind,
  currentTaskId: string | null,
  selectedTaskIds: string[],
  group: AiImageSystemTaskGroup,
  query: string
): AiImageTaskExportScope {
  switch (kind) {
    case 'current':
      return { kind, taskId: currentTaskId || '' }
    case 'selected':
      return { kind, taskIds: selectedTaskIds }
    case 'filtered':
      return {
        kind,
        ...(group !== 'all' ? { group } : {}),
        ...(query.trim() ? { query: query.trim() } : {})
      }
    case 'all':
      return { kind }
  }
}

export function AiImageTaskExportDialog({
  open,
  initialScope = 'all',
  initialContents = defaultContents,
  currentTaskId,
  selectedTaskIds,
  group,
  query,
  preview,
  loading,
  error,
  triggerRef,
  onClose,
  onPreview,
  onExport
}: AiImageTaskExportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [scopeKind, setScopeKind] = useState<AiImageExportScopeKind>(initialScope)
  const [contents, setContents] = useState<AiImageTaskExportContents>(initialContents)
  const selection = useMemo<AiImageTaskExportSelection>(() => ({
    scope: buildScope(scopeKind, currentTaskId, selectedTaskIds, group, query),
    contents
  }), [contents, currentTaskId, group, query, scopeKind, selectedTaskIds])
  const selectionKey = JSON.stringify(selection)
  const [previewKey, setPreviewKey] = useState<string | null>(preview ? selectionKey : null)

  useEffect(() => {
    if (!open) return
    let current = true
    setPreviewKey(null)
    void onPreview(selection)
      .then(() => {
        if (current) setPreviewKey(selectionKey)
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [open, onPreview, selectionKey])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!open || !dialog) return
    return installModalFocusController({
      dialog,
      trigger: triggerRef?.current,
      documentTarget: typeof document === 'undefined' ? undefined : document,
      onClose
    })
  }, [onClose, open, triggerRef])

  if (!open) return null

  const sensitive = hasSensitiveContents(contents)
  const previewReady = preview !== null && previewKey === selectionKey && !loading && !error
  const updateContent = (key: keyof AiImageTaskExportContents, value: boolean) => {
    setContents((current) => ({ ...current, [key]: value }))
  }

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ai-image-export-title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      className="m-0 h-full max-h-none w-full max-w-none border-0 bg-transparent p-0 backdrop:bg-slate-950/40"
    >
      <div className="grid h-full place-items-center p-4">
        <section
          className="flex max-h-[min(44rem,calc(100vh-2rem))] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
        >
        <header className="flex items-center gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <div className="min-w-0 flex-1">
            <h2 id="ai-image-export-title" className="text-base font-semibold text-slate-900 dark:text-slate-100">导出图片任务记录</h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">元数据始终包含；敏感内容需单独选择和确认。</p>
          </div>
          <button type="button" className={taskButtonClass} onClick={onClose}>关闭</button>
        </header>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          <fieldset>
            <legend className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">导出范围</legend>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {([
                ['current', '当前任务', !currentTaskId],
                ['selected', '当前勾选任务', selectedTaskIds.length === 0],
                ['filtered', '当前筛选结果', false],
                ['all', '全部历史', false]
              ] as const).map(([value, label, disabled]) => (
                <label key={value} className={`flex min-h-10 items-center gap-2 rounded-xl border px-3 text-sm ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'} ${scopeKind === value ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/30' : 'border-slate-200 dark:border-slate-700'}`}>
                  <input
                    type="radio"
                    name="ai-image-export-scope"
                    value={value}
                    checked={scopeKind === value}
                    disabled={disabled}
                    onChange={() => setScopeKind(value)}
                    className="text-blue-600 focus:ring-blue-500"
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset>
            <legend className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">导出内容</legend>
            <div className="mt-2 space-y-2">
              <label className="flex items-center gap-2 rounded-xl bg-slate-50 px-3 py-2 text-sm dark:bg-slate-950">
                <input aria-label="包含元数据" type="checkbox" checked disabled className="rounded border-slate-300 text-blue-600" />
                <span>元数据 <span className="text-xs text-slate-400">（固定包含）</span></span>
              </label>
              {([
                ['prompt', '完整 Prompt'],
                ['base64', 'Base64'],
                ['sourceUrls', '来源 URL'],
                ['imageBinary', '图片二进制']
              ] as const).map(([key, label]) => (
                <label key={key} className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-sm dark:border-slate-700">
                  <input
                    aria-label={`包含${label}`}
                    type="checkbox"
                    checked={contents[key]}
                    onChange={(event) => updateContent(key, event.currentTarget.checked)}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          {sensitive ? (
            <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
              导出内容可能包含创作 Prompt、可直接还原的图片数据或带临时签名参数的来源 URL。请仅保存到可信位置。
            </p>
          ) : null}

          {loading ? <p role="status" className="text-xs text-slate-500">正在预览导出内容…</p> : null}
          {error ? <p role="alert" className="text-xs text-red-600 dark:text-red-300">{error}</p> : null}
          {previewReady && preview ? (
            <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-600 dark:bg-slate-950 dark:text-slate-300">
              <span>{preview.taskCount} 个任务</span>
              <span>{preview.artifactCount} 个制品</span>
              <span>{preview.sourceUrlCount} 个来源 URL</span>
              <span>{preview.unavailableSourceTaskCount} 个任务的来源 URL 不可用</span>
            </div>
          ) : null}
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-4 dark:border-slate-800">
          <button type="button" className={taskButtonClass} onClick={onClose}>取消</button>
          <button
            type="button"
            disabled={!previewReady}
            className={taskPrimaryButtonClass}
            onClick={() => void onExport(selection)}
          >
            导出 ZIP
          </button>
        </footer>
        </section>
      </div>
    </dialog>
  )
}
