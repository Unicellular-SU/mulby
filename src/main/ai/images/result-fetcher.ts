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
): AbortSignal {
  if (!callerSignal) return timeoutSignal
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal])
  }
  const controller = new AbortController()
  const abort = (signal: AbortSignal) => {
    controller.abort(signal.reason)
  }
  if (callerSignal.aborted) abort(callerSignal)
  else callerSignal.addEventListener('abort', () => abort(callerSignal), {
    once: true
  })
  if (timeoutSignal.aborted) abort(timeoutSignal)
  else timeoutSignal.addEventListener('abort', () => abort(timeoutSignal), {
    once: true
  })
  return controller.signal
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Redirect response cleanup must not hide the download result.
  }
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
    const signal = combinedSignal(callerSignal, timeoutController.signal)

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
          return response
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
      clearTimeout(timeout)
    }
  }
}
