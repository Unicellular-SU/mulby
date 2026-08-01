import { useCallback, useEffect, useRef, useState } from 'react'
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
    openExport: () => void
    closeExport: () => void
    previewExport: (
      selection: AiImageTaskExportSelection
    ) => Promise<AiImageTaskExportPreview>
    exportArchive: (
      request: AiImageTaskExportRequest
    ) => Promise<AiImageTaskExportResult>
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

export function useAiImageTasksViewModel(): AiImageTasksViewModel {
  const tasksApi: ImageTaskApi = window.mulby.ai.images.tasks
  const systemTasksApi: ImageSystemTaskApi = window.mulby.ai.images.systemTasks

  const [tasks, setTasks] = useState<AiImageSystemTaskSummary[]>([])
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [group, setGroupState] = useState<AiImageSystemTaskGroup>('all')
  const [query, setQueryState] = useState('')
  const [nextCursor, setNextCursor] = useState<string | undefined>()
  const [degraded, setDegraded] = useState(false)
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(
    () => new Set()
  )

  const [detailTask, setDetailTask] =
    useState<AiImageSystemTaskDetail | null>(null)
  const [detailEvents, setDetailEvents] = useState<AiImageSystemTaskEvent[]>([])
  const [detailNextCursor, setDetailNextCursor] = useState<string | undefined>()
  const [detailPreviews, setDetailPreviews] = useState<
    Record<string, AiImageTaskArtifactPreviewState>
  >({})
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const [exportOpen, setExportOpen] = useState(false)
  const [exportPreview, setExportPreview] =
    useState<AiImageTaskExportPreview | null>(null)
  const [exportLoading, setExportLoading] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const tasksRef = useRef(tasks)
  const groupRef = useRef(group)
  const appliedQueryRef = useRef('')
  const nextCursorRef = useRef(nextCursor)
  const selectedTaskIdsRef = useRef(selectedTaskIds)
  const selectedDetailTaskIdRef = useRef<string | null>(null)
  const detailTaskRef = useRef(detailTask)
  const detailEventsRef = useRef(detailEvents)
  const detailNextCursorRef = useRef(detailNextCursor)
  const listRequestRef = useRef(0)
  const loadMorePromiseRef = useRef<Promise<void> | null>(null)
  const detailRequestRef = useRef(0)
  const detailGenerationRef = useRef(0)
  const loadMoreEventsPromiseRef = useRef<Promise<void> | null>(null)
  const exportRequestRef = useRef(0)

  const clearSelection = useCallback(() => {
    const empty = new Set<string>()
    selectedTaskIdsRef.current = empty
    setSelectedTaskIds(empty)
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    const requestId = ++listRequestRef.current
    const requestGroup = groupRef.current
    const requestQuery = appliedQueryRef.current.trim()
    if (mountedRef.current) {
      setListLoading(true)
      setListError(null)
    }
    try {
      const page = await systemTasksApi.list({
        group: requestGroup,
        ...(requestQuery ? { query: requestQuery } : {}),
        limit: IMAGE_TASK_PAGE_SIZE
      })
      if (
        !mountedRef.current ||
        requestId !== listRequestRef.current ||
        requestGroup !== groupRef.current ||
        requestQuery !== appliedQueryRef.current.trim()
      ) {
        return
      }
      tasksRef.current = page.tasks
      nextCursorRef.current = page.nextCursor
      setTasks(page.tasks)
      setNextCursor(page.nextCursor)
      setListError(null)
    } catch (error) {
      if (mountedRef.current && requestId === listRequestRef.current) {
        setListError(errorMessage(error))
      }
    } finally {
      if (mountedRef.current && requestId === listRequestRef.current) {
        setListLoading(false)
      }
    }
  }, [systemTasksApi])

  const loadMore = useCallback(async (): Promise<void> => {
    if (loadMorePromiseRef.current) return loadMorePromiseRef.current
    const cursor = nextCursorRef.current
    if (!cursor) return

    const requestId = ++listRequestRef.current
    const requestGroup = groupRef.current
    const requestQuery = appliedQueryRef.current.trim()
    const operation = (async () => {
      if (mountedRef.current) {
        setListLoading(true)
        setListError(null)
      }
      try {
        const page = await systemTasksApi.list({
          group: requestGroup,
          ...(requestQuery ? { query: requestQuery } : {}),
          limit: IMAGE_TASK_PAGE_SIZE,
          cursor
        })
        if (
          !mountedRef.current ||
          requestId !== listRequestRef.current ||
          cursor !== nextCursorRef.current ||
          requestGroup !== groupRef.current ||
          requestQuery !== appliedQueryRef.current.trim()
        ) {
          return
        }
        const merged = dedupeTasks(tasksRef.current, page.tasks)
        tasksRef.current = merged
        nextCursorRef.current = page.nextCursor
        setTasks(merged)
        setNextCursor(page.nextCursor)
        setListError(null)
      } catch (error) {
        if (mountedRef.current && requestId === listRequestRef.current) {
          setListError(errorMessage(error))
        }
      } finally {
        if (mountedRef.current && requestId === listRequestRef.current) {
          setListLoading(false)
        }
      }
    })()
    loadMorePromiseRef.current = operation
    try {
      await operation
    } finally {
      if (loadMorePromiseRef.current === operation) {
        loadMorePromiseRef.current = null
      }
    }
  }, [systemTasksApi])

  const loadDetail = useCallback(
    async (taskId: string): Promise<void> => {
      const requestId = ++detailRequestRef.current
      const generation = ++detailGenerationRef.current
      if (mountedRef.current) {
        setDetailLoading(true)
        setDetailError(null)
      }
      try {
        const [task, eventPage] = await Promise.all([
          systemTasksApi.getDetail({ taskId }),
          systemTasksApi.listEvents({
            taskId,
            limit: IMAGE_TASK_EVENT_PAGE_SIZE
          })
        ])
        if (
          !mountedRef.current ||
          requestId !== detailRequestRef.current ||
          generation !== detailGenerationRef.current ||
          selectedDetailTaskIdRef.current !== taskId
        ) {
          return
        }

        detailTaskRef.current = task
        detailEventsRef.current = eventPage.events
        detailNextCursorRef.current = eventPage.nextCursor
        setDetailTask(task)
        setDetailEvents(eventPage.events)
        setDetailNextCursor(eventPage.nextCursor)

        const previewEntries = await Promise.all(
          (task?.artifacts ?? []).map(async (artifact) => {
            try {
              const preview = await systemTasksApi.getArtifactPreview({
                taskId,
                artifactId: artifact.artifactId
              })
              return [
                artifact.artifactId,
                { artifactId: artifact.artifactId, preview }
              ] as const
            } catch {
              return [
                artifact.artifactId,
                { artifactId: artifact.artifactId, preview: null }
              ] as const
            }
          })
        )
        if (
          !mountedRef.current ||
          requestId !== detailRequestRef.current ||
          generation !== detailGenerationRef.current ||
          selectedDetailTaskIdRef.current !== taskId
        ) {
          return
        }
        const previews = Object.fromEntries(previewEntries)
        setDetailPreviews(previews)
        setDetailError(null)
      } catch (error) {
        if (
          mountedRef.current &&
          requestId === detailRequestRef.current &&
          selectedDetailTaskIdRef.current === taskId
        ) {
          setDetailError(errorMessage(error))
        }
      } finally {
        if (mountedRef.current && requestId === detailRequestRef.current) {
          setDetailLoading(false)
        }
      }
    },
    [systemTasksApi]
  )

  const loadMoreEvents = useCallback(async (): Promise<void> => {
    if (loadMoreEventsPromiseRef.current) {
      return loadMoreEventsPromiseRef.current
    }
    const taskId = selectedDetailTaskIdRef.current
    const cursor = detailNextCursorRef.current
    if (!taskId || !cursor) return
    const generation = detailGenerationRef.current
    const operation = (async () => {
      if (mountedRef.current) setDetailLoading(true)
      try {
        const page = await systemTasksApi.listEvents({
          taskId,
          cursor,
          limit: IMAGE_TASK_EVENT_PAGE_SIZE
        })
        if (
          !mountedRef.current ||
          generation !== detailGenerationRef.current ||
          selectedDetailTaskIdRef.current !== taskId ||
          detailNextCursorRef.current !== cursor
        ) {
          return
        }
        const merged = dedupeEvents(detailEventsRef.current, page.events)
        detailEventsRef.current = merged
        detailNextCursorRef.current = page.nextCursor
        setDetailEvents(merged)
        setDetailNextCursor(page.nextCursor)
        setDetailError(null)
      } catch (error) {
        if (
          mountedRef.current &&
          generation === detailGenerationRef.current &&
          selectedDetailTaskIdRef.current === taskId
        ) {
          setDetailError(errorMessage(error))
        }
      } finally {
        if (
          mountedRef.current &&
          generation === detailGenerationRef.current
        ) {
          setDetailLoading(false)
        }
      }
    })()
    loadMoreEventsPromiseRef.current = operation
    try {
      await operation
    } finally {
      if (loadMoreEventsPromiseRef.current === operation) {
        loadMoreEventsPromiseRef.current = null
      }
    }
  }, [systemTasksApi])

  const onTaskEvent = useCallback(
    (event: AiImageTaskEvent): void => {
      const currentIndex = tasksRef.current.findIndex(
        (task) => task.taskId === event.taskId
      )
      if (currentIndex === -1) {
        void refresh()
      } else {
        const current = tasksRef.current[currentIndex]
        const merged = mergeImageTaskEvent(current, event)
        if (merged !== current) {
          const next = [...tasksRef.current]
          next[currentIndex] = merged
          tasksRef.current = next
          setTasks(next)
          if (eventMayChangeImageTaskGroup(groupRef.current, event.state)) {
            void refresh()
          }
        }
      }

      if (selectedDetailTaskIdRef.current === event.taskId) {
        const currentDetail = detailTaskRef.current
        if (currentDetail) {
          const mergedDetail = mergeImageTaskEvent(currentDetail, event)
          detailTaskRef.current = mergedDetail
          setDetailTask(mergedDetail)
        }
        void loadDetail(event.taskId)
      }
    },
    [loadDetail, refresh]
  )

  const setGroup = useCallback(
    (nextGroup: AiImageSystemTaskGroup): void => {
      if (groupRef.current === nextGroup) return
      groupRef.current = nextGroup
      setGroupState(nextGroup)
      nextCursorRef.current = undefined
      setNextCursor(undefined)
      ++listRequestRef.current
      clearSelection()
      void refresh()
    },
    [clearSelection, refresh]
  )

  const setQuery = useCallback(
    (nextQuery: string): void => {
      setQueryState(nextQuery)
      nextCursorRef.current = undefined
      setNextCursor(undefined)
      ++listRequestRef.current
      clearSelection()
    },
    [clearSelection]
  )

  const toggle = useCallback((taskId: string): void => {
    const next = new Set(selectedTaskIdsRef.current)
    if (next.has(taskId)) next.delete(taskId)
    else next.add(taskId)
    selectedTaskIdsRef.current = next
    setSelectedTaskIds(next)
  }, [])

  const togglePage = useCallback((): void => {
    const pageTaskIds = tasksRef.current.map((task) => task.taskId)
    const allSelected =
      pageTaskIds.length > 0 &&
      pageTaskIds.every((taskId) => selectedTaskIdsRef.current.has(taskId))
    const next = new Set(selectedTaskIdsRef.current)
    for (const taskId of pageTaskIds) {
      if (allSelected) next.delete(taskId)
      else next.add(taskId)
    }
    selectedTaskIdsRef.current = next
    setSelectedTaskIds(next)
  }, [])

  const selectTask = useCallback(
    (taskId: string | null): void => {
      selectedDetailTaskIdRef.current = taskId
      ++detailRequestRef.current
      ++detailGenerationRef.current
      if (taskId === null) {
        detailTaskRef.current = null
        detailEventsRef.current = []
        detailNextCursorRef.current = undefined
        setDetailTask(null)
        setDetailEvents([])
        setDetailNextCursor(undefined)
        setDetailPreviews({})
        setDetailError(null)
        setDetailLoading(false)
        return
      }
      detailTaskRef.current = null
      detailEventsRef.current = []
      detailNextCursorRef.current = undefined
      setDetailTask(null)
      setDetailEvents([])
      setDetailNextCursor(undefined)
      setDetailPreviews({})
      void loadDetail(taskId)
    },
    [loadDetail]
  )

  const updateTaskSnapshot = useCallback((snapshot: AiImageTask): void => {
    const index = tasksRef.current.findIndex(
      (task) => task.taskId === snapshot.taskId
    )
    if (index !== -1) {
      const next = [...tasksRef.current]
      next[index] = mergeTaskSnapshot(next[index], snapshot)
      tasksRef.current = next
      setTasks(next)
    }
    if (detailTaskRef.current?.taskId === snapshot.taskId) {
      const merged = mergeTaskSnapshot(detailTaskRef.current, snapshot)
      detailTaskRef.current = merged
      setDetailTask(merged)
    }
  }, [])

  const cancelTask = useCallback(
    async (taskId: string): Promise<AiImageTask> => {
      const task = await tasksApi.cancel({ taskId })
      if (mountedRef.current) updateTaskSnapshot(task)
      return task
    },
    [tasksApi, updateTaskSnapshot]
  )

  const retryTask = useCallback(
    async (
      taskId: string,
      confirmBillableRisk = false
    ): Promise<{ task: AiImageTask; createdNewTask: boolean }> => {
      const result = await tasksApi.retry({
        taskId,
        ...(confirmBillableRisk ? { confirmBillableRisk: true } : {})
      })
      if (mountedRef.current) void refresh()
      return result
    },
    [refresh, tasksApi]
  )

  const openExport = useCallback((): void => {
    setExportOpen(true)
    setExportPreview(null)
    setExportError(null)
  }, [])

  const closeExport = useCallback((): void => {
    ++exportRequestRef.current
    setExportOpen(false)
    setExportLoading(false)
    setExportError(null)
  }, [])

  const previewExport = useCallback(
    async (
      selection: AiImageTaskExportSelection
    ): Promise<AiImageTaskExportPreview> => {
      const requestId = ++exportRequestRef.current
      if (mountedRef.current) {
        setExportLoading(true)
        setExportError(null)
      }
      try {
        const preview = await systemTasksApi.previewExport(selection)
        if (mountedRef.current && requestId === exportRequestRef.current) {
          setExportPreview(preview)
        }
        return preview
      } catch (error) {
        if (mountedRef.current && requestId === exportRequestRef.current) {
          setExportError(errorMessage(error))
        }
        throw error
      } finally {
        if (mountedRef.current && requestId === exportRequestRef.current) {
          setExportLoading(false)
        }
      }
    },
    [systemTasksApi]
  )

  const exportArchive = useCallback(
    async (
      request: AiImageTaskExportRequest
    ): Promise<AiImageTaskExportResult> => {
      const requestId = ++exportRequestRef.current
      if (mountedRef.current) {
        setExportLoading(true)
        setExportError(null)
      }
      try {
        return await systemTasksApi.exportArchive(request)
      } catch (error) {
        if (mountedRef.current && requestId === exportRequestRef.current) {
          setExportError(errorMessage(error))
        }
        throw error
      } finally {
        if (mountedRef.current && requestId === exportRequestRef.current) {
          setExportLoading(false)
        }
      }
    },
    [systemTasksApi]
  )

  useEffect(() => {
    if (query === appliedQueryRef.current) return
    const timer = window.setTimeout(() => {
      appliedQueryRef.current = query
      void refresh()
    }, IMAGE_TASK_QUERY_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [query, refresh])

  useEffect(() => {
    mountedRef.current = true
    const cleanup = startAiImageTaskLiveSync({
      tasks: tasksApi,
      onTaskEvent,
      refresh,
      setDegraded,
      windowTarget: window,
      documentTarget: document,
      timers: {
        setInterval: (callback, delay) => window.setInterval(callback, delay),
        clearInterval: (timer) => window.clearInterval(timer)
      }
    })
    return () => {
      mountedRef.current = false
      ++listRequestRef.current
      ++detailRequestRef.current
      ++detailGenerationRef.current
      ++exportRequestRef.current
      cleanup()
    }
  }, [onTaskEvent, refresh, tasksApi])

  return {
    list: {
      tasks,
      loading: listLoading,
      error: listError,
      group,
      query,
      nextCursor,
      degraded
    },
    selection: {
      taskIds: selectedTaskIds,
      toggle,
      togglePage,
      clear: clearSelection
    },
    detail: {
      task: detailTask,
      events: detailEvents,
      nextCursor: detailNextCursor,
      previews: detailPreviews,
      loading: detailLoading,
      error: detailError
    },
    exportState: {
      open: exportOpen,
      preview: exportPreview,
      loading: exportLoading,
      error: exportError
    },
    actions: {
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
  }
}
