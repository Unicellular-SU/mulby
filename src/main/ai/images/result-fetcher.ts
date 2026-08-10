import { permanentImageDownloadError } from './errors'

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_REDIRECTS = 5
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

export interface ImageResultFetchInput {
  url: string
  signal?: AbortSignal
}

export type ImageResultFetcher = (
  input: ImageResultFetchInput
) => Promise<Response>

function permanentInvalidUrl(message: string): never {
  throw permanentImageDownloadError(message)
}

function parseHttpUrl(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return permanentInvalidUrl('Invalid image result URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return permanentInvalidUrl('Image result URL must use HTTP(S)')
  }
  return parsed.toString()
}

function combinedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  if (!callerSignal) {
    return { signal: timeoutSignal, cleanup: () => {} }
  }
  if (typeof AbortSignal.any === 'function') {
    return {
      signal: AbortSignal.any([callerSignal, timeoutSignal]),
      cleanup: () => {}
    }
  }

  const controller = new AbortController()
  let callerListening = false
  let timeoutListening = false
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    if (callerListening) {
      callerSignal.removeEventListener('abort', abortFromCaller)
      callerListening = false
    }
    if (timeoutListening) {
      timeoutSignal.removeEventListener('abort', abortFromTimeout)
      timeoutListening = false
    }
  }
  const abort = (signal: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(signal.reason)
    cleanup()
  }
  const abortFromCaller = () => abort(callerSignal)
  const abortFromTimeout = () => abort(timeoutSignal)

  if (callerSignal.aborted) {
    abort(callerSignal)
  } else if (timeoutSignal.aborted) {
    abort(timeoutSignal)
  } else {
    callerSignal.addEventListener('abort', abortFromCaller, {
      once: true
    })
    callerListening = true
    timeoutSignal.addEventListener('abort', abortFromTimeout, {
      once: true
    })
    timeoutListening = true
  }

  return { signal: controller.signal, cleanup }
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Redirect response cleanup must not hide the download result.
  }
}

function responseWithAbortableBody(
  response: Response,
  signal: AbortSignal,
  finishAttempt: () => void
): Response {
  const body = response.body
  if (!body) {
    finishAttempt()
    return response
  }

  const reader = body.getReader()
  let settled = false
  let readerReleased = false
  let streamController: ReadableStreamDefaultController<Uint8Array>

  const releaseReader = () => {
    if (readerReleased) return
    readerReleased = true
    reader.releaseLock()
  }
  const releaseReaderWithoutThrowing = () => {
    try {
      releaseReader()
    } catch {
      // A secondary release failure must not replace the body result.
    }
  }
  const cancelReaderAndRelease = async (
    reason: unknown,
    suppressCancelError: boolean
  ) => {
    try {
      await reader.cancel(reason)
    } catch (error) {
      if (!suppressCancelError) throw error
    } finally {
      releaseReaderWithoutThrowing()
    }
  }

  const settle = () => {
    if (settled) return false
    settled = true
    signal.removeEventListener('abort', abortBody)
    finishAttempt()
    return true
  }
  const abortBody = () => {
    if (!settle()) return
    const reason =
      signal.reason ?? new DOMException('Image result download aborted', 'AbortError')
    streamController.error(reason)
    void cancelReaderAndRelease(reason, true)
  }

  const wrappedBody = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      if (signal.aborted) abortBody()
      else signal.addEventListener('abort', abortBody, { once: true })
    },
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (settled) return
        if (chunk.done) {
          settle()
          releaseReader()
          controller.close()
          return
        }
        controller.enqueue(chunk.value)
      } catch (error) {
        if (!settle()) return
        releaseReaderWithoutThrowing()
        controller.error(error)
      }
    },
    async cancel(reason) {
      if (!settle()) return
      await cancelReaderAndRelease(reason, false)
    }
  })

  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
}

export function createImageResultFetcher(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  options: { timeoutMs?: number; maxRedirects?: number } = {}
): ImageResultFetcher {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS

  return async ({ url, signal: callerSignal }): Promise<Response> => {
    let currentUrl = parseHttpUrl(url)
    const timeoutController = new AbortController()
    const timeout = setTimeout(() => {
      timeoutController.abort(
        new DOMException('Image result download timed out', 'TimeoutError')
      )
    }, timeoutMs)
    const combined = combinedSignal(callerSignal, timeoutController.signal)
    const { signal } = combined
    let deadlineOwnedByBody = false
    let finished = false
    const finishAttempt = () => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      combined.cleanup()
    }

    try {
      for (let redirectCount = 0; ; redirectCount += 1) {
        const response = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          cache: 'no-store',
          headers: {},
          signal
        })
        if (!REDIRECT_STATUS_CODES.has(response.status)) {
          if (!response.body) {
            finishAttempt()
            return response
          }
          const wrappedResponse = responseWithAbortableBody(
            response,
            signal,
            finishAttempt
          )
          deadlineOwnedByBody = true
          return wrappedResponse
        }

        const location = response.headers.get('location')
        await cancelResponseBody(response)
        if (!location) {
          throw permanentImageDownloadError(
            'Image result redirect has no location'
          )
        }
        if (redirectCount >= maxRedirects) {
          throw permanentImageDownloadError(
            'Image result exceeded redirect limit'
          )
        }
        try {
          currentUrl = parseHttpUrl(
            new URL(location, currentUrl).toString()
          )
        } catch (error) {
          if (
            error &&
            typeof error === 'object' &&
            'imageErrorCode' in error
          ) {
            throw error
          }
          throw permanentImageDownloadError('Invalid image result redirect URL')
        }
      }
    } finally {
      if (!deadlineOwnedByBody) finishAttempt()
    }
  }
}
