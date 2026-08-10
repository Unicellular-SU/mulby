export type AiImageTasksViewMode = 'ai-image-tasks'
export type AiImageTasksBackViewMode = 'ai-settings'

interface NavigateToAiImageTasksOptions {
  isSystemWindow: boolean
  openSystemPage: (payload: { page: AiImageTasksViewMode }) => unknown
  setViewMode: (viewMode: AiImageTasksViewMode) => void
}

interface AiImageTasksAppEvents {
  onOpenAiImageTasks: (callback: () => void) => () => void
}

export function navigateToAiImageTasks({
  isSystemWindow,
  openSystemPage,
  setViewMode
}: NavigateToAiImageTasksOptions): void {
  if (!isSystemWindow) {
    void openSystemPage({ page: 'ai-image-tasks' })
    return
  }
  setViewMode('ai-image-tasks')
}

export function subscribeToOpenAiImageTasks(
  appEvents: AiImageTasksAppEvents,
  navigate: () => void
): () => void {
  return appEvents.onOpenAiImageTasks(navigate)
}

export function createAiImageTasksViewNavigation(
  setViewMode: (viewMode: AiImageTasksBackViewMode) => void
): { onBack: () => void } {
  return {
    onBack: () => setViewMode('ai-settings')
  }
}
