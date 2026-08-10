import type {
  AiImageTaskEvent,
  AiImageTaskState
} from '../../../shared/types/ai'

const REDACTED = '[redacted]'
const SENSITIVE_KEY =
  /authorization|cookie|multipart|api[-_]?key|token|secret|password|credential|prompt|request|profile.*snapshot|provider.*task.*id|provider.*handle|remote.*handle|result.*url|output.*url/i
const IMAGE_KEY = /image|base64|b64|bytes|buffer/i

function redactUrl(value: string): string {
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return REDACTED
  }
}

function redactValue(
  value: unknown,
  key: string | undefined,
  seen: WeakSet<object>
): unknown {
  if (key && SENSITIVE_KEY.test(key)) return REDACTED
  if (key && IMAGE_KEY.test(key)) return '[redacted:image]'
  if (typeof value === 'string') {
    if (/^data:image\//i.test(value)) return '[redacted:image]'
    if (key && /url/i.test(key)) return redactUrl(value)
    if (value.length > 96 && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      return '[redacted:encoded-data]'
    }
    return value
  }
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return '[redacted:circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, undefined, seen))
  }
  const output: Record<string, unknown> = {}
  for (const [childKey, childValue] of Object.entries(
    value as Record<string, unknown>
  )) {
    output[childKey] = redactValue(childValue, childKey, seen)
  }
  return output
}

export function redactImageDiagnostic(value: unknown): unknown {
  return redactValue(value, undefined, new WeakSet())
}

export interface ImageTaskDiagnosticInput {
  task: {
    taskId: string
    ownerPluginId?: string
    clientTag?: string
    operation?: string
    model?: string
    providerId: string
    profileId: string
    profileVersion: string
    adapterId: string
    adapterVersion: string
    state: AiImageTaskState
    revision: number
    progress?: number
    pollAttempt?: number
    downloadAttempt?: number
    billed?: 'yes' | 'no' | 'unknown'
    createdAt: number
    updatedAt: number
    completedAt?: number
    submitStartedAt?: number
    error?: unknown
    errorJson?: string
  }
  events?: Array<
    AiImageTaskEvent | {
      eventId: string
      taskId: string
      revision: number
      type: AiImageTaskEvent['type']
      createdAt: number
      payloadJson?: string
    }
  >
  capabilitySources?: Record<string, string>
  details?: unknown
}

function parseDiagnosticError(task: ImageTaskDiagnosticInput['task']): unknown {
  if (task.error !== undefined) return task.error
  if (!task.errorJson) return undefined
  try {
    return JSON.parse(task.errorJson)
  } catch {
    return { message: task.errorJson }
  }
}

export function buildImageTaskDiagnostic(
  input: ImageTaskDiagnosticInput
): unknown {
  const { task } = input
  const events = (input.events || [])
    .map((event) => {
      const timestamp =
        'timestamp' in event ? event.timestamp : event.createdAt
      const payload =
        'payloadJson' in event && event.payloadJson
          ? (() => {
              try {
                return JSON.parse(event.payloadJson as string)
              } catch {
                return undefined
              }
            })()
          : undefined
      return {
        revision: event.revision,
        type: event.type,
        state:
          'state' in event
            ? event.state
            : (payload as { state?: string } | undefined)?.state,
        progress:
          'progress' in event
            ? event.progress
            : (payload as { progress?: number } | undefined)?.progress,
        timestamp,
        elapsedMs: Math.max(0, timestamp - task.createdAt)
      }
    })
    .sort(
      (left, right) =>
        left.revision - right.revision ||
        left.timestamp - right.timestamp
    )

  return redactImageDiagnostic({
    taskId: task.taskId,
    ownerPluginId: task.ownerPluginId,
    operation: task.operation,
    model: task.model,
    providerId: task.providerId,
    profile: {
      id: task.profileId,
      version: task.profileVersion
    },
    adapter: {
      id: task.adapterId,
      version: task.adapterVersion
    },
    state: task.state,
    revision: task.revision,
    progress: task.progress,
    pollAttempt: task.pollAttempt,
    downloadAttempt: task.downloadAttempt,
    billed: task.billed,
    capabilitySources: input.capabilitySources,
    timing: {
      createdAt: task.createdAt,
      submitStartedAt: task.submitStartedAt,
      updatedAt: task.updatedAt,
      completedAt: task.completedAt,
      elapsedMs: Math.max(0, task.updatedAt - task.createdAt)
    },
    timeline: events,
    error: parseDiagnosticError(task),
    details: input.details
  })
}
