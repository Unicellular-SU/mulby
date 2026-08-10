import type {
  AiImageOperationErrorPayload,
  AiImageRecoveryAction,
  AiImageTaskError
} from '../../../shared/types/ai'

const IMAGE_ERROR_CODES = new Set<AiImageTaskError['code']>([
  'invalid_request',
  'unsupported_operation',
  'unsupported_parameter',
  'auth_failed',
  'permission_denied',
  'rate_limited',
  'quota_exceeded',
  'content_policy',
  'input_upload_failed',
  'provider_rejected',
  'provider_unavailable',
  'network_policy',
  'submit_ambiguous',
  'provider_task_not_found',
  'poll_failed',
  'download_failed',
  'protocol_response_mismatch',
  'reconcile_failed',
  'legacy_result_too_large',
  'cancelled',
  'timeout',
  'internal_error'
])

const IMAGE_ERROR_PHASES = new Set<AiImageTaskError['phase']>([
  'validate',
  'prepare',
  'submit',
  'poll',
  'cancel',
  'download'
])

const IMAGE_RECOVERY_ACTIONS = new Set<AiImageRecoveryAction>([
  'retry_pre_dispatch',
  'resume_poll',
  'resume_download',
  'confirm_regenerate',
  'none'
])

function isImageErrorCode(value: unknown): value is AiImageTaskError['code'] {
  return typeof value === 'string' && IMAGE_ERROR_CODES.has(value as AiImageTaskError['code'])
}

function isImageErrorPhase(value: unknown): value is AiImageTaskError['phase'] {
  return typeof value === 'string' && IMAGE_ERROR_PHASES.has(value as AiImageTaskError['phase'])
}

function isImageRecoveryAction(value: unknown): value is AiImageRecoveryAction {
  return typeof value === 'string' && IMAGE_RECOVERY_ACTIONS.has(value as AiImageRecoveryAction)
}

export function serializeImageOperationError(
  error: unknown
): AiImageOperationErrorPayload {
  const value = error && typeof error === 'object'
    ? error as Record<string, unknown>
    : {}
  return {
    message: error instanceof Error ? error.message : String(error),
    code: isImageErrorCode(value.code) ? value.code : 'internal_error',
    phase: isImageErrorPhase(value.phase) ? value.phase : 'submit',
    taskId: typeof value.taskId === 'string' ? value.taskId : '',
    retryable: value.retryable === true,
    billed:
      value.billed === 'yes' ||
      value.billed === 'no' ||
      value.billed === 'unknown'
        ? value.billed
        : 'unknown',
    recoveryAction: isImageRecoveryAction(value.recoveryAction)
      ? value.recoveryAction
      : 'none'
  }
}
