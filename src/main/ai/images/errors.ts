import type {
  AiImageTaskError,
  AiImageTaskErrorCode
} from '../../../shared/types/ai'
import { redactImageDiagnostic } from './redaction'

type ErrorPhase = AiImageTaskError['phase']

export type PermanentImageDownloadError = Error & {
  imageErrorCode: 'download_failed'
  imageErrorRetryable: false
}

export type ImageUrlPolicyError = Error & {
  imageUrlPolicyViolation: true
  imageErrorRetryable: false
  dispatched: false
}

export type ProtocolResponseMismatchError = Error & {
  imageErrorCode: 'protocol_response_mismatch'
  imageErrorRetryable: false
  dispatched: true
  details: Record<string, unknown>
}

export function protocolResponseMismatch(input: {
  httpStatus: number
  lifecycle: 'sync' | 'stream' | 'async'
  expectedPaths: string[]
  body: unknown
  profileId: string
  bindingId?: string
}): ProtocolResponseMismatchError {
  const topLevelKeys =
    input.body && typeof input.body === 'object' && !Array.isArray(input.body)
      ? Object.keys(input.body as Record<string, unknown>).sort().slice(0, 32)
      : []
  return Object.assign(
    new Error('Image provider response does not match the resolved protocol'),
    {
      imageErrorCode: 'protocol_response_mismatch' as const,
      imageErrorRetryable: false as const,
      dispatched: true as const,
      details: {
        httpStatus: input.httpStatus,
        lifecycle: input.lifecycle,
        expectedPaths: input.expectedPaths,
        topLevelKeys,
        profileId: input.profileId,
        bindingId: input.bindingId
      }
    }
  )
}

export function permanentImageDownloadError(
  message: string
): PermanentImageDownloadError {
  return Object.assign(new Error(message), {
    imageErrorCode: 'download_failed' as const,
    imageErrorRetryable: false as const
  })
}

export function permanentImageUrlPolicyError(
  message: string
): ImageUrlPolicyError {
  return Object.assign(new Error(message), {
    imageUrlPolicyViolation: true as const,
    imageErrorRetryable: false as const,
    dispatched: false as const
  })
}

function errorRecord(error: unknown): Record<string, unknown> {
  return error && typeof error === 'object'
    ? (error as Record<string, unknown>)
    : {}
}

function statusCode(error: unknown): number | undefined {
  const value = errorRecord(error)
  const status = value.statusCode ?? value.status
  const parsed = Number(status)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

function providerCode(error: unknown): string | undefined {
  const value = errorRecord(error)
  const code = value.providerCode ?? value.code
  if (typeof code === 'string') return code
  const cause = value.cause
  return cause && cause !== error ? providerCode(cause) : undefined
}

function stableMessage(code: AiImageTaskErrorCode): string {
  switch (code) {
    case 'auth_failed':
      return 'Image provider authentication failed'
    case 'permission_denied':
      return 'Image provider denied this request'
    case 'rate_limited':
      return 'Image provider rate limit exceeded'
    case 'quota_exceeded':
      return 'Image provider quota exceeded'
    case 'content_policy':
      return 'Image request was rejected by the provider content policy'
    case 'provider_unavailable':
      return 'Image provider is unavailable'
    case 'network_policy':
      return 'Image network address was rejected by the security policy'
    case 'submit_ambiguous':
      return 'Image submission may have reached the provider; automatic resubmission is disabled'
    case 'provider_task_not_found':
      return 'Image provider task was not found'
    case 'poll_failed':
      return 'Image provider task polling failed'
    case 'download_failed':
      return 'Generated image download failed'
    case 'protocol_response_mismatch':
      return 'Image provider response does not match the resolved protocol'
    case 'reconcile_failed':
      return 'Image task reconciliation failed'
    case 'input_upload_failed':
      return 'Image input upload failed'
    case 'cancelled':
      return 'Image task was cancelled'
    case 'timeout':
      return 'Image task timed out'
    case 'invalid_request':
      return 'Image request is invalid'
    case 'unsupported_operation':
      return 'Image operation is not supported'
    case 'unsupported_parameter':
      return 'Image request contains an unsupported parameter'
    case 'provider_rejected':
      return 'Image provider rejected the request'
    default:
      return 'Image task failed'
  }
}

const PROVEN_PRE_DISPATCH_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER'
])

export function isProvenPreDispatchSubmitError(
  error: AiImageTaskError
): boolean {
  return (
    error.phase === 'submit' &&
    error.code === 'provider_unavailable' &&
    error.retryable === true &&
    error.billed === 'no' &&
    error.httpStatus === undefined &&
    typeof error.providerCode === 'string' &&
    PROVEN_PRE_DISPATCH_CODES.has(error.providerCode)
  )
}

export function isAmbiguousDispatchError(error: unknown): boolean {
  const value = errorRecord(error)
  return value.dispatched === true
}

// Structure summaries attached to errors are diagnostics: keep only the
// redacted shape so keys like `prompt` survive but values never do.
function redactedDetails(
  value: Record<string, unknown>
): Record<string, unknown> | undefined {
  const details = value.details
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    return undefined
  }
  return redactImageDiagnostic(details) as Record<string, unknown>
}

export function classifyImageError(
  error: unknown,
  input: { phase: ErrorPhase; dispatched?: boolean }
): AiImageTaskError {
  const status = statusCode(error)
  const rawCode = providerCode(error)
  const dispatched = input.dispatched ?? isAmbiguousDispatchError(error)
  const value = errorRecord(error)
  const mappedCode =
    typeof value.imageErrorCode === 'string'
      ? (value.imageErrorCode as AiImageTaskErrorCode)
      : undefined

  if (value.imageUrlPolicyViolation === true) {
    const code: AiImageTaskErrorCode =
      input.phase === 'download'
        ? 'download_failed'
        : input.phase === 'prepare'
          ? 'input_upload_failed'
          : input.phase === 'poll'
            ? 'poll_failed'
            : 'network_policy'
    return {
      code,
      phase: input.phase,
      message: stableMessage(code),
      retryable: false,
      billed:
        input.phase === 'validate' ||
        input.phase === 'prepare' ||
        input.phase === 'submit'
          ? 'no'
          : 'unknown'
    }
  }

  if (mappedCode) {
    const details = redactedDetails(value)
    return {
      code: mappedCode,
      phase: input.phase,
      message: stableMessage(mappedCode),
      retryable: value.imageErrorRetryable === true,
      billed: status && status < 500 ? 'no' : 'unknown',
      providerCode: rawCode,
      httpStatus: status,
      ...(details ? { details } : {})
    }
  }

  if (rawCode === 'invalid_request') {
    return {
      code: 'invalid_request',
      phase: input.phase,
      message: stableMessage('invalid_request'),
      retryable: false,
      billed: 'no'
    }
  }

  if (input.phase === 'submit' && !status) {
    if (!dispatched && rawCode && PROVEN_PRE_DISPATCH_CODES.has(rawCode)) {
      return {
        code: 'provider_unavailable',
        phase: input.phase,
        message: stableMessage('provider_unavailable'),
        retryable: true,
        billed: 'no',
        providerCode: rawCode
      }
    }
    return {
      code: 'submit_ambiguous',
      phase: input.phase,
      message: stableMessage('submit_ambiguous'),
      retryable: true,
      billed: 'unknown',
      providerCode: rawCode
    }
  }

  let code: AiImageTaskErrorCode = 'internal_error'
  let retryable = false
  let billed: AiImageTaskError['billed'] =
    input.phase === 'prepare' || input.phase === 'validate' ? 'no' : 'unknown'

  if (status === 400 || status === 404 || status === 422) {
    code = 'provider_rejected'
    billed = 'no'
  } else if (status === 401) {
    code = 'auth_failed'
    billed = 'no'
  } else if (status === 403) {
    code = 'permission_denied'
    billed = 'no'
  } else if (status === 429) {
    code = 'rate_limited'
    retryable = true
    billed = 'no'
  } else if (status && status >= 500) {
    code = 'provider_unavailable'
    retryable = true
  } else if (input.phase === 'poll') {
    code = 'poll_failed'
    retryable = true
  } else if (input.phase === 'download') {
    code = 'download_failed'
    retryable = true
  } else if (input.phase === 'prepare') {
    code = 'input_upload_failed'
    retryable = !dispatched
    billed = dispatched ? 'unknown' : 'no'
  }

  return {
    code,
    phase: input.phase,
    message: stableMessage(code),
    retryable,
    billed,
    providerCode: rawCode,
    httpStatus: status
  }
}
