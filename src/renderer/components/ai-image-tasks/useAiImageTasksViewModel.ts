import { useEffect, useRef, useSyncExternalStore } from 'react'
import type {
  AiImageArtifactPreview,
  AiImageSystemTaskDetail,
  AiImageSystemTaskEvent,
  AiImageSystemTaskGroup,
  AiImageSystemTaskSummary,
  AiImageTask,
  AiImageTaskEvent,
  AiImageTaskExportPreview,
  AiImageTaskExportRequest,
  AiImageTaskExportResult,
  AiImageTaskExportScope,
  AiImageTaskExportSelection
} from '../../../shared/types/ai'
import {
  eventMayChangeImageTaskGroup,
  mergeImageTaskEvent
} from './state'

const IMAGE_TASK_PAGE_SIZE = 50
const IMAGE_TASK_EVENT_PAGE_SIZE = 100
const IMAGE_TASK_QUERY_DEBOUNCE_MS = 300
const IMAGE_TASK_CALIBRATION_INTERVAL_MS = 30_000
const IMAGE_TASK_FALLBACK_INTERVAL_MS = 15_000

type ImageTaskApi = typeof window.mulby.ai.images.tasks
type ImageSystemTaskApi = typeof window.mulby.ai.images.systemTasks

interface LiveSyncEventTarget {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

interface LiveSyncDocumentTarget extends LiveSyncEventTarget {
  visibilityState: DocumentVisibilityState
}

interface LiveSyncTimers {
  setInterval(callback: () => void, delay: number): number
  clearInterval(timer: number): void
}

interface StartAiImageTaskLiveSyncOptions {
  tasks: Pick<ImageTaskApi, 'onEvent' | 'subscribe' | 'unsubscribe'>
  onTaskEvent: (event: AiImageTaskEvent) => void
  refresh: () => Promise<void>
  setDegraded: (degraded: boolean) => void
  windowTarget: LiveSyncEventTarget
  documentTarget: LiveSyncDocumentTarget
  timers: LiveSyncTimers
}

export function startAiImageTaskLiveSync({
  tasks,
  onTaskEvent,
  refresh,
  setDegraded,
  windowTarget,
  documentTarget,
  timers
}: StartAiImageTaskLiveSyncOptions): () => void {
  let active = true
  let subscriptionId: string | undefined
  let calibrationTimer: number | undefined
  let fallbackTimer: number | undefined

  const refreshSafely = (): void => {
    void refresh().catch(() => {})
  }
  const onFocus = (): void => refreshSafely()
  const onVisibilityChange = (): void => {
    if (documentTarget.visibilityState === 'visible') {
      refreshSafely()
    }
  }

  const offEvent = tasks.onEvent(onTaskEvent)
  windowTarget.addEventListener('focus', onFocus)
  documentTarget.addEventListener('visibilitychange', onVisibilityChange)

  void (async () => {
    try {
      const subscription = await tasks.subscribe({})
      if (!active) {
        await tasks.unsubscribe({
          subscriptionId: subscription.subscriptionId
        })
        return
      }
      subscriptionId = subscription.subscriptionId
      calibrationTimer = timers.setInterval(
        refreshSafely,
        IMAGE_TASK_CALIBRATION_INTERVAL_MS
      )
      await refresh()
    } catch {
      if (!active) return
      setDegraded(true)
      fallbackTimer = timers.setInterval(
        refreshSafely,
        IMAGE_TASK_FALLBACK_INTERVAL_MS
      )
      await refresh().catch(() => {})
    }
  })()

  return () => {
    if (!active) return
    active = false
    if (calibrationTimer !== undefined) {
      timers.clearInterval(calibrationTimer)
    }
    if (fallbackTimer !== undefined) {
      timers.clearInterval(fallbackTimer)
    }
    windowTarget.removeEventListener('focus', onFocus)
    documentTarget.removeEventListener('visibilitychange', onVisibilityChange)
    offEvent()
    if (subscriptionId !== undefined) {
      void tasks.unsubscribe({ subscriptionId }).catch(() => {})
    }
  }
}

export interface AiImageTaskArtifactPreviewState {
  artifactId: string
  preview: AiImageArtifactPreview | null
}

export interface AiImageTasksViewModel {
  list: {
    tasks: AiImageSystemTaskSummary[]
    loading: boolean
    error: string | null
    group: AiImageSystemTaskGroup
    query: string
    nextCursor?: string
    degraded: boolean
  }
  selection: {
    taskIds: ReadonlySet<string>
    toggle: (taskId: string) => void
    togglePage: () => void
    clear: () => void
  }
  detail: {
    task: AiImageSystemTaskDetail | null
    events: AiImageSystemTaskEvent[]
    nextCursor?: string
    previews: Record<string, AiImageTaskArtifactPreviewState>
    loading: boolean
    error: string | null
  }
  exportState: {
    open: boolean
    initialScope: AiImageTaskExportScope['kind']
    preview: AiImageTaskExportPreview | null
    loading: boolean
    error: string | null
  }
  actions: {
    setGroup: (group: AiImageSystemTaskGroup) => void
    setQuery: (query: string) => void
    refresh: () => Promise<void>
    loadMore: () => Promise<void>
    selectTask: (taskId: string | null) => void
    loadMoreEvents: () => Promise<void>
    cancelTask: (taskId: string) => Promise<AiImageTask>
    retryTask: (
      taskId: string,
      confirmBillableRisk?: boolean
    ) => Promise<{ task: AiImageTask; createdNewTask: boolean }>
    openExport: (initialScope?: AiImageTaskExportScope['kind']) => void
    closeExport: () => void
    previewExport: (
      selection: AiImageTaskExportSelection
    ) => Promise<AiImageTaskExportPreview>
    exportArchive: (
      request: AiImageTaskExportRequest
    ) => Promise<AiImageTaskExportResult>
  }
}

interface AiImageTasksSnapshot {
  list: AiImageTasksViewModel['list']
  selection: Pick<AiImageTasksViewModel['selection'], 'taskIds'>
  detail: AiImageTasksViewModel['detail']
  exportState: AiImageTasksViewModel['exportState']
}

interface CoordinatorScheduler extends LiveSyncTimers {
  setTimeout(callback: () => void, delay: number): number
  clearTimeout(timer: number): void
}

interface CreateAiImageTasksCoordinatorOptions {
  tasks: Pick<
    ImageTaskApi,
    'onEvent' | 'subscribe' | 'unsubscribe' | 'cancel' | 'retry'
  >
  systemTasks: Pick<
    ImageSystemTaskApi,
    | 'list'
    | 'getDetail'
    | 'listEvents'
    | 'getArtifactPreview'
    | 'previewExport'
    | 'exportArchive'
  >
  scheduler: CoordinatorScheduler
  windowTarget: LiveSyncEventTarget
  documentTarget: LiveSyncDocumentTarget
}

export interface AiImageTasksCoordinator {
  getSnapshot: () => AiImageTasksSnapshot
  subscribe: (listener: () => void) => () => void
  start: () => () => void
  selection: Omit<AiImageTasksViewModel['selection'], 'taskIds'>
  actions: AiImageTasksViewModel['actions']
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function cancelImageTask(
  tasks: Pick<ImageTaskApi, 'cancel'>,
  taskId: string
): Promise<AiImageTask> {
  return tasks.cancel({ taskId })
}

export function retryImageTask(
  tasks: Pick<ImageTaskApi, 'retry'>,
  taskId: string,
  confirmBillableRisk: boolean
): Promise<{ task: AiImageTask; createdNewTask: boolean }> {
  return tasks.retry({
    taskId,
    ...(confirmBillableRisk ? { confirmBillableRisk: true } : {})
  })
}

export function exportImageTasks(
  systemTasks: Pick<ImageSystemTaskApi, 'exportArchive'>,
  selection: AiImageTaskExportSelection,
  confirmSensitive: boolean
): Promise<AiImageTaskExportResult> {
  return systemTasks.exportArchive({
    ...selection,
    confirmSensitive
  })
}

function dedupeTasks(
  current: AiImageSystemTaskSummary[],
  incoming: AiImageSystemTaskSummary[]
): AiImageSystemTaskSummary[] {
  const tasks = new Map(current.map((task) => [task.taskId, task]))
  for (const task of incoming) tasks.set(task.taskId, task)
  return [...tasks.values()]
}

function dedupeEvents(
  current: AiImageSystemTaskEvent[],
  incoming: AiImageSystemTaskEvent[]
): AiImageSystemTaskEvent[] {
  const events = new Map(current.map((event) => [event.eventId, event]))
  for (const event of incoming) events.set(event.eventId, event)
  return [...events.values()]
}

function mergeTaskSnapshot<T extends AiImageSystemTaskSummary>(
  current: T,
  snapshot: AiImageTask
): T {
  if (snapshot.revision < current.revision) return current
  return {
    ...current,
    ...snapshot,
    error: snapshot.error,
    usage: snapshot.usage
  }
}

export function createAiImageTasksCoordinator({
  tasks,
  systemTasks,
  scheduler,
  windowTarget,
  documentTarget
}: CreateAiImageTasksCoordinatorOptions): AiImageTasksCoordinator {
  let snapshot: AiImageTasksSnapshot = {
    list: {
      tasks: [],
      loading: false,
      error: null,
      group: 'all',
      query: '',
      nextCursor: undefined,
      degraded: false
    },
    selection: { taskIds: new Set() },
    detail: {
      task: null,
      events: [],
      nextCursor: undefined,
      previews: {},
      loading: false,
      error: null
    },
    exportState: {
      open: false,
      initialScope: 'all',
      preview: null,
      loading: false,
      error: null
    }
  }
  const listeners = new Set<() => void>()
  let active = true
  let appliedQuery = ''
  let queryTimer: number | undefined
  let refreshGeneration = 0
  let activeRefreshGeneration: number | null = null
  let loadMoreGeneration = 0
  let loadMorePromise: Promise<void> | null = null
  let selectedDetailTaskId: string | null = null
  let detailGeneration = 0
  let loadMoreEventsPromise: Promise<void> | null = null
  let exportGeneration = 0
  let liveCleanup: (() => void) | null = null

  const update = (next: (current: AiImageTasksSnapshot) => AiImageTasksSnapshot) => {
    if (!active) return
    snapshot = next(snapshot)
    listeners.forEach((listener) => listener())
  }

  const clearSelection = (): void => {
    update((current) => ({
      ...current,
      selection: { taskIds: new Set() }
    }))
  }

  const refresh = async (): Promise<void> => {
    const generation = ++refreshGeneration
    ++loadMoreGeneration
    activeRefreshGeneration = generation
    const requestGroup = snapshot.list.group
    const requestQuery = appliedQuery
    update((current) => ({
      ...current,
      list: { ...current.list, loading: true, error: null }
    }))
    try {
      const page = await systemTasks.list({
        group: requestGroup,
        ...(requestQuery ? { query: requestQuery } : {}),
        limit: IMAGE_TASK_PAGE_SIZE
      })
      if (
        !active ||
        generation !== refreshGeneration ||
        requestGroup !== snapshot.list.group ||
        requestQuery !== appliedQuery
      ) return
      update((current) => ({
        ...current,
        list: {
          ...current.list,
          tasks: page.tasks,
          nextCursor: page.nextCursor,
          error: null
        }
      }))
    } catch (error) {
      if (active && generation === refreshGeneration) {
        update((current) => ({
          ...current,
          list: { ...current.list, error: errorMessage(error) }
        }))
      }
    } finally {
      if (active && generation === refreshGeneration) {
        activeRefreshGeneration = null
        update((current) => ({
          ...current,
          list: { ...current.list, loading: false }
        }))
      }
    }
  }

  const loadMore = async (): Promise<void> => {
    if (activeRefreshGeneration !== null) return
    if (loadMorePromise) return loadMorePromise
    const cursor = snapshot.list.nextCursor
    if (!cursor) return
    const generation = ++loadMoreGeneration
    const requestGroup = snapshot.list.group
    const requestQuery = appliedQuery
    const operation = (async () => {
      update((current) => ({
        ...current,
        list: { ...current.list, loading: true, error: null }
      }))
      try {
        const page = await systemTasks.list({
          group: requestGroup,
          ...(requestQuery ? { query: requestQuery } : {}),
          limit: IMAGE_TASK_PAGE_SIZE,
          cursor
        })
        if (
          !active ||
          generation !== loadMoreGeneration ||
          activeRefreshGeneration !== null ||
          cursor !== snapshot.list.nextCursor ||
          requestGroup !== snapshot.list.group ||
          requestQuery !== appliedQuery
        ) return
        update((current) => ({
          ...current,
          list: {
            ...current.list,
            tasks: dedupeTasks(current.list.tasks, page.tasks),
            nextCursor: page.nextCursor,
            error: null
          }
        }))
      } catch (error) {
        if (active && generation === loadMoreGeneration) {
          update((current) => ({
            ...current,
            list: { ...current.list, error: errorMessage(error) }
          }))
        }
      } finally {
        if (
          active &&
          generation === loadMoreGeneration &&
          activeRefreshGeneration === null
        ) {
          update((current) => ({
            ...current,
            list: { ...current.list, loading: false }
          }))
        }
      }
    })()
    loadMorePromise = operation
    try {
      await operation
    } finally {
      if (loadMorePromise === operation) loadMorePromise = null
    }
  }

  const loadDetail = async (taskId: string): Promise<void> => {
    const generation = ++detailGeneration
    update((current) => ({
      ...current,
      detail: { ...current.detail, loading: true, error: null }
    }))
    try {
      const [task, eventPage] = await Promise.all([
        systemTasks.getDetail({ taskId }),
        systemTasks.listEvents({ taskId, limit: IMAGE_TASK_EVENT_PAGE_SIZE })
      ])
      if (
        !active ||
        generation !== detailGeneration ||
        selectedDetailTaskId !== taskId
      ) return
      update((current) => ({
        ...current,
        detail: {
          ...current.detail,
          task,
          events: eventPage.events,
          nextCursor: eventPage.nextCursor
        }
      }))
      const previewEntries = await Promise.all(
        (task?.artifacts ?? []).map(async (artifact) => {
          try {
            const preview = await systemTasks.getArtifactPreview({
              taskId,
              artifactId: artifact.artifactId
            })
            return [artifact.artifactId, { artifactId: artifact.artifactId, preview }] as const
          } catch {
            return [artifact.artifactId, { artifactId: artifact.artifactId, preview: null }] as const
          }
        })
      )
      if (
        !active ||
        generation !== detailGeneration ||
        selectedDetailTaskId !== taskId
      ) return
      update((current) => ({
        ...current,
        detail: {
          ...current.detail,
          previews: Object.fromEntries(previewEntries),
          error: null
        }
      }))
    } catch (error) {
      if (active && generation === detailGeneration && selectedDetailTaskId === taskId) {
        update((current) => ({
          ...current,
          detail: { ...current.detail, error: errorMessage(error) }
        }))
      }
    } finally {
      if (active && generation === detailGeneration) {
        update((current) => ({
          ...current,
          detail: { ...current.detail, loading: false }
        }))
      }
    }
  }

  const loadMoreEvents = async (): Promise<void> => {
    if (loadMoreEventsPromise) return loadMoreEventsPromise
    const taskId = selectedDetailTaskId
    const cursor = snapshot.detail.nextCursor
    if (!taskId || !cursor) return
    const generation = detailGeneration
    const operation = (async () => {
      update((current) => ({
        ...current,
        detail: { ...current.detail, loading: true }
      }))
      try {
        const page = await systemTasks.listEvents({
          taskId,
          cursor,
          limit: IMAGE_TASK_EVENT_PAGE_SIZE
        })
        if (
          !active ||
          generation !== detailGeneration ||
          selectedDetailTaskId !== taskId ||
          snapshot.detail.nextCursor !== cursor
        ) return
        update((current) => ({
          ...current,
          detail: {
            ...current.detail,
            events: dedupeEvents(current.detail.events, page.events),
            nextCursor: page.nextCursor,
            error: null
          }
        }))
      } catch (error) {
        if (active && generation === detailGeneration) {
          update((current) => ({
            ...current,
            detail: { ...current.detail, error: errorMessage(error) }
          }))
        }
      } finally {
        if (active && generation === detailGeneration) {
          update((current) => ({
            ...current,
            detail: { ...current.detail, loading: false }
          }))
        }
      }
    })()
    loadMoreEventsPromise = operation
    try {
      await operation
    } finally {
      if (loadMoreEventsPromise === operation) loadMoreEventsPromise = null
    }
  }

  const selectTask = (taskId: string | null): void => {
    selectedDetailTaskId = taskId
    ++detailGeneration
    loadMoreEventsPromise = null
    update((current) => ({
      ...current,
      detail: {
        task: null,
        events: [],
        nextCursor: undefined,
        previews: {},
        loading: taskId !== null,
        error: null
      }
    }))
    if (taskId) void loadDetail(taskId)
  }

  const onTaskEvent = (event: AiImageTaskEvent): void => {
    const index = snapshot.list.tasks.findIndex((task) => task.taskId === event.taskId)
    if (index === -1) {
      void refresh()
    } else {
      const current = snapshot.list.tasks[index]
      const merged = mergeImageTaskEvent(current, event)
      if (merged !== current) {
        update((state) => {
          const nextTasks = [...state.list.tasks]
          nextTasks[index] = merged
          return { ...state, list: { ...state.list, tasks: nextTasks } }
        })
        if (eventMayChangeImageTaskGroup(snapshot.list.group, event.state)) {
          void refresh()
        }
      }
    }
    if (selectedDetailTaskId === event.taskId) {
      if (snapshot.detail.task) {
        const merged = mergeImageTaskEvent(snapshot.detail.task, event)
        update((current) => ({
          ...current,
          detail: { ...current.detail, task: merged }
        }))
      }
      void loadDetail(event.taskId)
    }
  }

  const setGroup = (group: AiImageSystemTaskGroup): void => {
    if (group === snapshot.list.group) return
    update((current) => ({
      ...current,
      list: { ...current.list, group, nextCursor: undefined },
      selection: { taskIds: new Set() }
    }))
    void refresh()
  }

  const setQuery = (query: string): void => {
    if (queryTimer !== undefined) {
      scheduler.clearTimeout(queryTimer)
      queryTimer = undefined
    }
    update((current) => ({
      ...current,
      list: { ...current.list, query }
    }))
    const normalized = query.trim()
    if (normalized === appliedQuery) return
    queryTimer = scheduler.setTimeout(() => {
      queryTimer = undefined
      if (!active || snapshot.list.query.trim() !== normalized || normalized === appliedQuery) return
      appliedQuery = normalized
      update((current) => ({
        ...current,
        list: { ...current.list, nextCursor: undefined },
        selection: { taskIds: new Set() }
      }))
      void refresh()
    }, IMAGE_TASK_QUERY_DEBOUNCE_MS)
  }

  const toggle = (taskId: string): void => {
    const next = new Set(snapshot.selection.taskIds)
    if (next.has(taskId)) next.delete(taskId)
    else next.add(taskId)
    update((current) => ({ ...current, selection: { taskIds: next } }))
  }

  const togglePage = (): void => {
    const pageIds = snapshot.list.tasks.map((task) => task.taskId)
    const allSelected = pageIds.length > 0 && pageIds.every((id) => snapshot.selection.taskIds.has(id))
    const next = new Set(snapshot.selection.taskIds)
    pageIds.forEach((id) => allSelected ? next.delete(id) : next.add(id))
    update((current) => ({ ...current, selection: { taskIds: next } }))
  }

  const updateTaskSnapshot = (task: AiImageTask): void => {
    update((current) => ({
      ...current,
      list: {
        ...current.list,
        tasks: current.list.tasks.map((item) =>
          item.taskId === task.taskId ? mergeTaskSnapshot(item, task) : item
        )
      },
      detail: current.detail.task?.taskId === task.taskId
        ? { ...current.detail, task: mergeTaskSnapshot(current.detail.task, task) }
        : current.detail
    }))
  }

  const cancelTask = async (taskId: string): Promise<AiImageTask> => {
    const task = await cancelImageTask(tasks, taskId)
    if (active) updateTaskSnapshot(task)
    return task
  }

  const retryTask = async (taskId: string, confirmBillableRisk = false) => {
    const result = await retryImageTask(tasks, taskId, confirmBillableRisk)
    if (active) {
      if (result.createdNewTask) {
        selectTask(result.task.taskId)
      } else {
        updateTaskSnapshot(result.task)
      }
      void refresh()
    }
    return result
  }

  const openExport = (initialScope: AiImageTaskExportScope['kind'] = 'all'): void => {
    update((current) => ({
      ...current,
      exportState: {
        open: true,
        initialScope,
        preview: null,
        loading: false,
        error: null
      }
    }))
  }

  const closeExport = (): void => {
    ++exportGeneration
    update((current) => ({
      ...current,
      exportState: { ...current.exportState, open: false, loading: false, error: null }
    }))
  }

  const previewExport = async (selection: AiImageTaskExportSelection) => {
    const generation = ++exportGeneration
    update((current) => ({
      ...current,
      exportState: { ...current.exportState, loading: true, error: null }
    }))
    try {
      const preview = await systemTasks.previewExport(selection)
      if (active && generation === exportGeneration) {
        update((current) => ({
          ...current,
          exportState: { ...current.exportState, preview }
        }))
      }
      return preview
    } catch (error) {
      if (active && generation === exportGeneration) {
        update((current) => ({
          ...current,
          exportState: { ...current.exportState, error: errorMessage(error) }
        }))
      }
      throw error
    } finally {
      if (active && generation === exportGeneration) {
        update((current) => ({
          ...current,
          exportState: { ...current.exportState, loading: false }
        }))
      }
    }
  }

  const exportArchive = async (request: AiImageTaskExportRequest) => {
    const generation = ++exportGeneration
    update((current) => ({
      ...current,
      exportState: { ...current.exportState, loading: true, error: null }
    }))
    try {
      const { confirmSensitive, ...selection } = request
      return await exportImageTasks(
        systemTasks,
        selection,
        confirmSensitive
      )
    } catch (error) {
      if (active && generation === exportGeneration) {
        update((current) => ({
          ...current,
          exportState: { ...current.exportState, error: errorMessage(error) }
        }))
      }
      throw error
    } finally {
      if (active && generation === exportGeneration) {
        update((current) => ({
          ...current,
          exportState: { ...current.exportState, loading: false }
        }))
      }
    }
  }

  const actions: AiImageTasksViewModel['actions'] = {
    setGroup,
    setQuery,
    refresh,
    loadMore,
    selectTask,
    loadMoreEvents,
    cancelTask,
    retryTask,
    openExport,
    closeExport,
    previewExport,
    exportArchive
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start: () => {
      active = true
      liveCleanup?.()
      liveCleanup = startAiImageTaskLiveSync({
        tasks,
        onTaskEvent,
        refresh,
        setDegraded: (degraded) => update((current) => ({
          ...current,
          list: { ...current.list, degraded }
        })),
        windowTarget,
        documentTarget,
        timers: scheduler
      })
      let running = true
      return () => {
        if (!running) return
        running = false
        active = false
        if (queryTimer !== undefined) scheduler.clearTimeout(queryTimer)
        queryTimer = undefined
        ++refreshGeneration
        ++loadMoreGeneration
        ++detailGeneration
        ++exportGeneration
        activeRefreshGeneration = null
        const cleanup = liveCleanup
        liveCleanup = null
        cleanup?.()
      }
    },
    selection: { toggle, togglePage, clear: clearSelection },
    actions
  }
}

export function useAiImageTasksViewModel(): AiImageTasksViewModel {
  const coordinatorRef = useRef<AiImageTasksCoordinator | null>(null)
  if (coordinatorRef.current === null) {
    coordinatorRef.current = createAiImageTasksCoordinator({
      tasks: window.mulby.ai.images.tasks,
      systemTasks: window.mulby.ai.images.systemTasks,
      scheduler: {
        setTimeout: (callback, delay) => window.setTimeout(callback, delay),
        clearTimeout: (timer) => window.clearTimeout(timer),
        setInterval: (callback, delay) => window.setInterval(callback, delay),
        clearInterval: (timer) => window.clearInterval(timer)
      },
      windowTarget: window,
      documentTarget: document
    })
  }
  const coordinator = coordinatorRef.current
  const state = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getSnapshot,
    coordinator.getSnapshot
  )
  useEffect(() => coordinator.start(), [coordinator])
  return {
    ...state,
    selection: { ...state.selection, ...coordinator.selection },
    actions: coordinator.actions
  }
}
