import type {
  AiImageSystemTaskEvent,
  AiImageSystemTaskGroup,
  AiImageSystemTaskSummary,
  AiImageTaskEvent,
  AiImageTaskState
} from '../../../shared/types/ai'

export const IMAGE_TASK_GROUP_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '进行中' },
  { id: 'completed', label: '已完成' },
  { id: 'failed_or_blocked', label: '失败/受阻' },
  { id: 'billing_risk', label: '计费风险' }
] as const

export const IMAGE_TASK_ACTIVE_STATES = new Set<AiImageTaskState>([
  'queued',
  'preparing',
  'submitting',
  'submitted',
  'running',
  'cancelling',
  'downloading',
  'reconciling'
])

export const IMAGE_TASK_RETRY_STATES = new Set<AiImageTaskState>([
  'failed',
  'blocked',
  'unknown',
  'safe_to_retry'
])

const IMAGE_TASK_FAILED_OR_BLOCKED_STATES = new Set<AiImageTaskState>([
  'failed',
  'blocked',
  'cancelled'
])

const IMAGE_TASK_BILLING_RISK_STATES = new Set<AiImageTaskState>([
  'unknown',
  'safe_to_retry'
])

type MergeableImageTaskEvent = AiImageTaskEvent | AiImageSystemTaskEvent

export function mergeImageTaskEvent<T extends AiImageSystemTaskSummary>(
  current: T,
  event: MergeableImageTaskEvent
): T {
  if (event.taskId !== current.taskId || event.revision <= current.revision) {
    return current
  }

  let artifacts = current.artifacts
  if (event.type === 'artifact_ready' && event.artifact) {
    const existingIndex = artifacts.findIndex(
      (artifact) => artifact.artifactId === event.artifact?.artifactId
    )
    if (existingIndex === -1) {
      artifacts = [...artifacts, event.artifact]
    } else {
      artifacts = artifacts.map((artifact, index) =>
        index === existingIndex ? event.artifact! : artifact
      )
    }
  }

  const eventUsage = 'usage' in event ? event.usage : undefined

  return {
    ...current,
    state: event.state,
    revision: event.revision,
    ...(event.progress !== undefined ? { progress: event.progress } : {}),
    artifacts,
    ...(event.error !== undefined ? { error: event.error } : {}),
    ...(eventUsage !== undefined ? { usage: eventUsage } : {})
  }
}

export function eventMayChangeImageTaskGroup(
  group: AiImageSystemTaskGroup,
  nextState: AiImageTaskState
): boolean {
  switch (group) {
    case 'all':
      return false
    case 'active':
      return !IMAGE_TASK_ACTIVE_STATES.has(nextState)
    case 'completed':
      return nextState !== 'completed'
    case 'failed_or_blocked':
      return !IMAGE_TASK_FAILED_OR_BLOCKED_STATES.has(nextState)
    case 'billing_risk':
      return !IMAGE_TASK_BILLING_RISK_STATES.has(nextState)
  }
}

export type ImageTaskRetryRisk = 'normal' | 'high'

export function imageTaskRetryRisk(
  task: AiImageSystemTaskSummary
): ImageTaskRetryRisk {
  if (
    task.state === 'unknown' ||
    task.error?.code === 'submit_ambiguous' ||
    task.billed === 'unknown'
  ) {
    return 'high'
  }
  return 'normal'
}
