import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

const resultFetcherPath = '../images/result-fetcher'

type FetchCall = {
  url: string
  init: RequestInit
}

type ResultFetcherModule = {
  createImageResultFetcher?: (
    fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
    options?: { timeoutMs?: number; maxRedirects?: number }
  ) => (input: {
    url: string
    signal?: AbortSignal
  }) => Promise<Response>
}

async function loadCreateImageResultFetcher(): Promise<NonNullable<ResultFetcherModule['createImageResultFetcher']>> {
  const module = await import(resultFetcherPath).catch(
    () => ({}) as ResultFetcherModule
  )
  const createImageResultFetcher = (
    module as ResultFetcherModule
  ).createImageResultFetcher
  assert.equal(typeof createImageResultFetcher, 'function')
  if (!createImageResultFetcher) throw new Error('Image result fetcher is missing')
  return createImageResultFetcher
}

async function rejectedBy(operation: () => Promise<unknown>): Promise<Error> {
  try {
    await operation()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error('Expected operation to reject')
}

async function rejectedWithin(
  operation: () => Promise<unknown>,
  timeoutMs: number
): Promise<Error> {
  let watchdog: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      rejectedBy(operation),
      new Promise<Error>((resolve) => {
        watchdog = setTimeout(
          () => resolve(new Error('Operation did not reject before watchdog')),
          timeoutMs
        )
      })
    ])
  } finally {
    if (watchdog) clearTimeout(watchdog)
  }
}

function assertPermanentDownloadFailure(error: Error): void {
  assert.equal(
    (error as Error & { imageErrorCode?: string }).imageErrorCode,
    'download_failed'
  )
  assert.equal(
    (error as Error & { imageErrorRetryable?: boolean }).imageErrorRetryable,
    false
  )
}

describe('image result fetcher', () => {
  it('downloads every HTTP(S) result URL with an anonymous manual GET request', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    const calls: FetchCall[] = []
    const fetcher = createImageResultFetcher(async (url, init) => {
      calls.push({ url, init })
      return new Response('image')
    })
    const accepted = [
      'http://127.0.0.1:9000/image.png',
      'http://192.168.1.20/image.png',
      'http://198.18.0.49/image.png',
      'http://[fdfe:dcba:9876::30]/image.png',
      'https://files.example/image.png?X-Signature=secret'
    ]

    for (const url of accepted) {
      const response = await fetcher({ url })
      assert.equal(await response.text(), 'image')
    }

    assert.deepEqual(
      calls.map(({ url }) => url),
      accepted
    )
    for (const { init } of calls) {
      assert.equal(init.method, 'GET')
      assert.equal(init.redirect, 'manual')
      assert.equal(init.credentials, 'omit')
      assert.equal(init.cache, 'no-store')
      assert.deepEqual(init.headers, {})
      assert.ok(init.signal)
    }
  })

  it('follows cross-origin redirects and cancels the redirected response body', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    let cancelled = false
    const redirectedBody = new ReadableStream({
      cancel: () => {
        cancelled = true
      }
    })
    const calls: string[] = []
    const fetcher = createImageResultFetcher(async (url) => {
      calls.push(url)
      if (calls.length === 1) {
        return new Response(redirectedBody, {
          status: 302,
          headers: { location: 'https://cdn.example/final.png' }
        })
      }
      return new Response('image')
    })

    const response = await fetcher({
      url: 'https://provider.example/start.png'
    })

    assert.equal(await response.text(), 'image')
    assert.deepEqual(calls, [
      'https://provider.example/start.png',
      'https://cdn.example/final.png'
    ])
    assert.equal(cancelled, true)
  })

  it('returns a non-redirect 304 response unchanged', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    const response = new Response(null, { status: 304 })
    let calls = 0
    const fetcher = createImageResultFetcher(async () => {
      calls += 1
      return response
    })

    const result = await fetcher({
      url: 'https://images.example/not-modified.png'
    })

    assert.equal(result, response)
    assert.equal(result.status, 304)
    assert.equal(calls, 1)
  })

  it('allows five redirects before returning the final response', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    const calls: string[] = []
    const fetcher = createImageResultFetcher(async (url) => {
      calls.push(url)
      if (calls.length <= 5) {
        return new Response(null, {
          status: 302,
          headers: { location: `/redirect-${calls.length}` }
        })
      }
      return new Response('image')
    })

    const response = await fetcher({
      url: 'https://images.example/start'
    })

    assert.equal(await response.text(), 'image')
    assert.equal(calls.length, 6)
    assert.equal(calls.at(-1), 'https://images.example/redirect-5')
  })

  it('fails permanently before a sixth redirect is fetched', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    let calls = 0
    const fetcher = createImageResultFetcher(async () => {
      calls += 1
      return new Response(null, {
        status: 302,
        headers: { location: '/again' }
      })
    })

    const error = await rejectedBy(() =>
      fetcher({ url: 'https://images.example/start' })
    )

    assertPermanentDownloadFailure(error)
    assert.equal(calls, 6)
  })

  it('rejects non-HTTP(S) result URLs permanently', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    const fetcher = createImageResultFetcher(async () => new Response('image'))

    const error = await rejectedBy(() =>
      fetcher({ url: 'ftp://files.example/image.png' })
    )

    assertPermanentDownloadFailure(error)
  })

  it('rejects malformed result URLs permanently before fetching', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    let calls = 0
    const fetcher = createImageResultFetcher(async () => {
      calls += 1
      return new Response('image')
    })

    const error = await rejectedBy(() =>
      fetcher({ url: 'this is not a URL' })
    )

    assertPermanentDownloadFailure(error)
    assert.equal(calls, 0)
  })

  it('aborts a request when its timeout expires', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    let signal: AbortSignal | undefined
    const fetcher = createImageResultFetcher(
      async (_url, init) => {
        signal = init.signal ?? undefined
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal?.reason), {
            once: true
          })
        })
      },
      { timeoutMs: 5 }
    )

    const error = await rejectedBy(() =>
      fetcher({ url: 'https://images.example/slow.png' })
    )

    assert.equal(signal?.aborted, true)
    assert.equal(error.name, 'TimeoutError')
  })

  it('keeps the attempt deadline active while the response body stalls', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    let bodyCancelled = false
    const stalledBody = new ReadableStream<Uint8Array>({
      cancel: () => {
        bodyCancelled = true
      }
    })
    const fetcher = createImageResultFetcher(
      async () =>
        new Response(stalledBody, {
          status: 200,
          headers: { 'content-type': 'image/png' }
        }),
      { timeoutMs: 10 }
    )

    const response = await fetcher({
      url: 'https://images.example/stalled.png'
    })
    const error = await rejectedWithin(() => response.arrayBuffer(), 100)

    assert.equal(error.name, 'TimeoutError')
    assert.equal(bodyCancelled, true)
  })

  it('clears the attempt deadline after body EOF without changing response metadata', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    let requestSignal: AbortSignal | undefined
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47])
    const fetcher = createImageResultFetcher(
      async (_url, init) => {
        requestSignal = init.signal ?? undefined
        return new Response(bytes, {
          status: 206,
          statusText: 'Partial Content',
          headers: {
            'content-type': 'image/png',
            'x-result-id': 'result-1'
          }
        })
      },
      { timeoutMs: 25 }
    )

    const response = await fetcher({
      url: 'https://images.example/complete.png'
    })

    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
    assert.equal(response.status, 206)
    assert.equal(response.statusText, 'Partial Content')
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.equal(response.headers.get('x-result-id'), 'result-1')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(requestSignal?.aborted, false)
  })

  it('interrupts response body consumption when the caller aborts', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    const controller = new AbortController()
    let bodyCancelled = false
    const stalledBody = new ReadableStream<Uint8Array>({
      cancel: () => {
        bodyCancelled = true
      }
    })
    const fetcher = createImageResultFetcher(async () =>
      new Response(stalledBody, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    )
    const response = await fetcher({
      url: 'https://images.example/cancelled-body.png',
      signal: controller.signal
    })

    const bodyRead = response.arrayBuffer()
    controller.abort(new DOMException('cancelled by caller', 'AbortError'))
    const error = await rejectedWithin(() => bodyRead, 100)

    assert.equal(error.name, 'AbortError')
    assert.equal(bodyCancelled, true)
  })

  it('propagates a caller abort to the result request', async () => {
    const createImageResultFetcher = await loadCreateImageResultFetcher()
    const controller = new AbortController()
    let signal: AbortSignal | undefined
    const fetcher = createImageResultFetcher(async (_url, init) => {
      signal = init.signal ?? undefined
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal?.reason), {
          once: true
        })
      })
    })

    const pending = fetcher({
      url: 'https://images.example/cancelled.png',
      signal: controller.signal
    })
    controller.abort(new DOMException('cancelled by caller', 'AbortError'))
    const error = await rejectedBy(() => pending)

    assert.equal(signal?.aborted, true)
    assert.equal(error.name, 'AbortError')
  })
})
