import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

const resultFetcherPath = '../images/result-fetcher'

type FetchCall = {
  url: string
  init: RequestInit
}

type Deferred<T> = {
  promise: Promise<T>
  resolve(value: T | PromiseLike<T>): void
  reject(reason?: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve']
  let reject!: Deferred<T>['reject']
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function withForcedAbortSignalFallback<T>(
  run: () => Promise<T>
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  assert.ok(descriptor)
  Object.defineProperty(AbortSignal, 'any', {
    ...descriptor,
    value: undefined
  })
  try {
    return await run()
  } finally {
    Object.defineProperty(AbortSignal, 'any', descriptor)
  }
}

function trackedAbortController(): {
  controller: AbortController
  added: () => number
  removed: () => number
  active: () => number
  restore(): void
} {
  const controller = new AbortController()
  const signal = controller.signal
  const addDescriptor = Object.getOwnPropertyDescriptor(
    signal,
    'addEventListener'
  )
  const removeDescriptor = Object.getOwnPropertyDescriptor(
    signal,
    'removeEventListener'
  )
  const nativeAdd = signal.addEventListener.bind(signal) as EventTarget['addEventListener']
  const nativeRemove = signal.removeEventListener.bind(signal) as EventTarget['removeEventListener']
  const listeners = new Set<EventListenerOrEventListenerObject>()
  let added = 0
  let removed = 0
  Object.defineProperty(signal, 'addEventListener', {
    configurable: true,
    value: ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type === 'abort' && listener) {
        added += 1
        listeners.add(listener)
      }
      nativeAdd(type, listener, options)
    }) satisfies EventTarget['addEventListener']
  })
  Object.defineProperty(signal, 'removeEventListener', {
    configurable: true,
    value: ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions
    ) => {
      if (type === 'abort' && listener && listeners.delete(listener)) {
        removed += 1
      }
      nativeRemove(type, listener, options)
    }) satisfies EventTarget['removeEventListener']
  })
  return {
    controller,
    added: () => added,
    removed: () => removed,
    active: () => listeners.size,
    restore() {
      if (addDescriptor) {
        Object.defineProperty(signal, 'addEventListener', addDescriptor)
      } else {
        Reflect.deleteProperty(signal, 'addEventListener')
      }
      if (removeDescriptor) {
        Object.defineProperty(signal, 'removeEventListener', removeDescriptor)
      } else {
        Reflect.deleteProperty(signal, 'removeEventListener')
      }
    }
  }
}

function trackedStream(
  stream: ReadableStream<Uint8Array>
): {
  stream: ReadableStream<Uint8Array>
  releases: () => number
  released: Promise<void>
} {
  const nativeGetReader = stream.getReader.bind(stream)
  const released = deferred<void>()
  let releases = 0
  Object.defineProperty(stream, 'getReader', {
    configurable: true,
    value: () => {
      const reader = nativeGetReader()
      const nativeRelease = reader.releaseLock.bind(reader)
      Object.defineProperty(reader, 'releaseLock', {
        configurable: true,
        value: () => {
          releases += 1
          nativeRelease()
          released.resolve()
        }
      })
      return reader
    }
  })
  return { stream, releases: () => releases, released: released.promise }
}

async function withManualAttemptTimer<T>(
  run: (timer: {
    advancePastDeadline(): void
    cleared: () => number
  }) => Promise<T>
): Promise<T> {
  const setDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'setTimeout')
  const clearDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'clearTimeout'
  )
  assert.ok(setDescriptor)
  assert.ok(clearDescriptor)
  const timers: Array<{
    callback: () => void
    cleared: boolean
    fired: boolean
  }> = []
  let cleared = 0
  const manualSetTimeout = ((
    callback: (...args: unknown[]) => void,
    _delay?: number,
    ...args: unknown[]
  ) => {
    const timer = {
      callback: () => callback(...args),
      cleared: false,
      fired: false
    }
    timers.push(timer)
    return timer as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  const manualClearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    const timer = handle as unknown as (typeof timers)[number]
    if (!timer.cleared) {
      timer.cleared = true
      cleared += 1
    }
  }) as typeof clearTimeout
  Object.defineProperty(globalThis, 'setTimeout', {
    ...setDescriptor,
    value: manualSetTimeout
  })
  Object.defineProperty(globalThis, 'clearTimeout', {
    ...clearDescriptor,
    value: manualClearTimeout
  })
  try {
    return await run({
      advancePastDeadline() {
        const timer = timers.find((candidate) => !candidate.fired)
        assert.ok(timer)
        timer.fired = true
        if (!timer.cleared) timer.callback()
      },
      cleared: () => cleared
    })
  } finally {
    Object.defineProperty(globalThis, 'setTimeout', setDescriptor)
    Object.defineProperty(globalThis, 'clearTimeout', clearDescriptor)
  }
}

function assertCallerSignalClean(input: {
  added: () => number
  removed: () => number
  active: () => number
}): void {
  assert.equal(input.added(), 1)
  assert.equal(input.removed(), 1)
  assert.equal(input.active(), 0)
}

function assertTerminalAttemptClean(input: {
  caller: ReturnType<typeof trackedAbortController>
  requestSignal: AbortSignal | undefined
  timer: {
    advancePastDeadline(): void
    cleared: () => number
  }
}): void {
  assertCallerSignalClean(input.caller)
  assert.equal(input.timer.cleared(), 1)
  assert.ok(input.requestSignal)
  input.timer.advancePastDeadline()
  assert.equal(input.requestSignal.aborted, false)
}

function pendingTrackedStream(): {
  tracked: ReturnType<typeof trackedStream>
  cancelStarted: Promise<void>
  finishCancel(): void
  cancelFinished: Promise<void>
  cancelCalls: () => number
} {
  const cancelGate = deferred<void>()
  const cancelStarted = deferred<void>()
  const cancelFinished = deferred<void>()
  let cancelCalls = 0
  const tracked = trackedStream(
    new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelCalls += 1
        cancelStarted.resolve()
        return cancelGate.promise.finally(() => cancelFinished.resolve())
      }
    })
  )
  return {
    tracked,
    cancelStarted: cancelStarted.promise,
    finishCancel: () => cancelGate.resolve(),
    cancelFinished: cancelFinished.promise,
    cancelCalls: () => cancelCalls
  }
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

  it('returns a non-redirect 304 response unchanged and cleans fallback listeners', async () => {
    await withForcedAbortSignalFallback(async () => {
      const createImageResultFetcher = await loadCreateImageResultFetcher()
      const caller = trackedAbortController()
      try {
        const response = new Response(null, { status: 304 })
        let calls = 0
        const fetcher = createImageResultFetcher(async () => {
          calls += 1
          return response
        })

        const result = await fetcher({
          url: 'https://images.example/not-modified.png',
          signal: caller.controller.signal
        })

        assert.equal(result, response)
        assert.equal(result.status, 304)
        assert.equal(calls, 1)
        assertCallerSignalClean(caller)
      } finally {
        caller.restore()
      }
    })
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

  it('cleans fallback resources when the redirect limit fails permanently', async () => {
    await withForcedAbortSignalFallback(async () => {
      await withManualAttemptTimer(async (timer) => {
        const createImageResultFetcher = await loadCreateImageResultFetcher()
        const caller = trackedAbortController()
        let requestSignal: AbortSignal | undefined
        let calls = 0
        try {
          const fetcher = createImageResultFetcher(async (_url, init) => {
            calls += 1
            requestSignal = init.signal ?? undefined
            return new Response(null, {
              status: 302,
              headers: { location: '/again' }
            })
          })

          const error = await rejectedBy(() =>
            fetcher({
              url: 'https://images.example/start',
              signal: caller.controller.signal
            })
          )

          assertPermanentDownloadFailure(error)
          assert.equal(calls, 6)
          assertTerminalAttemptClean({ caller, requestSignal, timer })
        } finally {
          caller.restore()
        }
      })
    })
  })

  it('cleans fallback resources when a redirect has no location', async () => {
    await withForcedAbortSignalFallback(async () => {
      await withManualAttemptTimer(async (timer) => {
        const createImageResultFetcher = await loadCreateImageResultFetcher()
        const caller = trackedAbortController()
        let requestSignal: AbortSignal | undefined
        try {
          const fetcher = createImageResultFetcher(async (_url, init) => {
            requestSignal = init.signal ?? undefined
            return new Response(null, { status: 302 })
          })

          const error = await rejectedBy(() =>
            fetcher({
              url: 'https://images.example/missing-location',
              signal: caller.controller.signal
            })
          )

          assertPermanentDownloadFailure(error)
          assertTerminalAttemptClean({ caller, requestSignal, timer })
        } finally {
          caller.restore()
        }
      })
    })
  })

  it('cleans fallback resources when fetch rejects independently of abort', async () => {
    await withForcedAbortSignalFallback(async () => {
      await withManualAttemptTimer(async (timer) => {
        const createImageResultFetcher = await loadCreateImageResultFetcher()
        const caller = trackedAbortController()
        const fetchError = new Error('synthetic fetch rejection')
        let requestSignal: AbortSignal | undefined
        try {
          const fetcher = createImageResultFetcher(async (_url, init) => {
            requestSignal = init.signal ?? undefined
            throw fetchError
          })

          const error = await rejectedBy(() =>
            fetcher({
              url: 'https://images.example/fetch-error.png',
              signal: caller.controller.signal
            })
          )

          assert.equal(error, fetchError)
          assertTerminalAttemptClean({ caller, requestSignal, timer })
        } finally {
          caller.restore()
        }
      })
    })
  })

  it('cleans fallback resources when redirect header lookup throws', async () => {
    await withForcedAbortSignalFallback(async () => {
      await withManualAttemptTimer(async (timer) => {
        const createImageResultFetcher = await loadCreateImageResultFetcher()
        const caller = trackedAbortController()
        const headerError = new Error('synthetic header lookup failure')
        let requestSignal: AbortSignal | undefined
        try {
          const fetcher = createImageResultFetcher(async (_url, init) => {
            requestSignal = init.signal ?? undefined
            return {
              status: 302,
              headers: {
                get() {
                  throw headerError
                }
              }
            } as unknown as Response
          })

          const error = await rejectedBy(() =>
            fetcher({
              url: 'https://images.example/header-error.png',
              signal: caller.controller.signal
            })
          )

          assert.equal(error, headerError)
          assertTerminalAttemptClean({ caller, requestSignal, timer })
        } finally {
          caller.restore()
        }
      })
    })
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

  it('times out a pending body read and releases fallback resources after cancellation settles', async () => {
    await withForcedAbortSignalFallback(async () => {
      await withManualAttemptTimer(async (timer) => {
        const createImageResultFetcher = await loadCreateImageResultFetcher()
        const caller = trackedAbortController()
        const pending = pendingTrackedStream()
        try {
          const fetcher = createImageResultFetcher(
            async () =>
              new Response(pending.tracked.stream, {
                status: 200,
                headers: { 'content-type': 'image/png' }
              }),
            { timeoutMs: 10 }
          )
          const response = await fetcher({
            url: 'https://images.example/stalled.png',
            signal: caller.controller.signal
          })
          const bodyRead = response.arrayBuffer()

          timer.advancePastDeadline()
          const error = await rejectedBy(() => bodyRead)
          await pending.cancelStarted

          assert.equal(error.name, 'TimeoutError')
          assert.equal(pending.tracked.stream.locked, true)
          pending.finishCancel()
          await pending.cancelFinished
          await pending.tracked.released

          assert.deepEqual(
            {
              locked: pending.tracked.stream.locked,
              releases: pending.tracked.releases(),
              cancelCalls: pending.cancelCalls(),
              listenerAdds: caller.added(),
              listenerRemoves: caller.removed(),
              activeListeners: caller.active(),
              clearedTimers: timer.cleared()
            },
            {
              locked: false,
              releases: 1,
              cancelCalls: 1,
              listenerAdds: 1,
              listenerRemoves: 1,
              activeListeners: 0,
              clearedTimers: 1
            }
          )
        } finally {
          pending.finishCancel()
          caller.restore()
        }
      })
    })
  })

  it('releases the source and fallback listener after body EOF without changing metadata', async () => {
    await withForcedAbortSignalFallback(async () => {
      const createImageResultFetcher = await loadCreateImageResultFetcher()
      const caller = trackedAbortController()
      const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47])
      const source = trackedStream(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes)
            controller.close()
          }
        })
      )
      try {
        const fetcher = createImageResultFetcher(async () =>
          new Response(source.stream, {
            status: 206,
            statusText: 'Partial Content',
            headers: {
              'content-type': 'image/png',
              'x-result-id': 'result-1'
            }
          })
        )
        const response = await fetcher({
          url: 'https://images.example/complete.png',
          signal: caller.controller.signal
        })

        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
        assert.equal(response.status, 206)
        assert.equal(response.statusText, 'Partial Content')
        assert.equal(response.headers.get('content-type'), 'image/png')
        assert.equal(response.headers.get('x-result-id'), 'result-1')
        assert.equal(source.stream.locked, false)
        assert.equal(source.releases(), 1)
        assertCallerSignalClean(caller)
      } finally {
        caller.restore()
      }
    })
  })

  it('releases the source and fallback listener after a body read error', async () => {
    await withForcedAbortSignalFallback(async () => {
      const createImageResultFetcher = await loadCreateImageResultFetcher()
      const caller = trackedAbortController()
      const sourceError = new Error('synthetic body read failed')
      const source = trackedStream(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(sourceError)
          }
        })
      )
      try {
        const fetcher = createImageResultFetcher(async () =>
          new Response(source.stream, {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        )
        const response = await fetcher({
          url: 'https://images.example/read-error.png',
          signal: caller.controller.signal
        })

        const error = await rejectedBy(() => response.arrayBuffer())

        assert.equal(error, sourceError)
        assert.equal(source.stream.locked, false)
        assert.equal(source.releases(), 1)
        assertCallerSignalClean(caller)
      } finally {
        caller.restore()
      }
    })
  })

  it('releases a pending source exactly once when consumer cancel races caller abort', async () => {
    await withForcedAbortSignalFallback(async () => {
      const createImageResultFetcher = await loadCreateImageResultFetcher()
      const caller = trackedAbortController()
      const pending = pendingTrackedStream()
      try {
        const fetcher = createImageResultFetcher(async () =>
          new Response(pending.tracked.stream, {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        )
        const response = await fetcher({
          url: 'https://images.example/consumer-cancel.png',
          signal: caller.controller.signal
        })

        const cancellation = response.body?.cancel('consumer cancelled')
        assert.ok(cancellation)
        await pending.cancelStarted
        assert.equal(pending.tracked.stream.locked, true)
        caller.controller.abort(
          new DOMException('late caller abort', 'AbortError')
        )
        pending.finishCancel()
        await cancellation

        assert.equal(pending.tracked.stream.locked, false)
        assert.equal(pending.tracked.releases(), 1)
        assert.equal(pending.cancelCalls(), 1)
        assertCallerSignalClean(caller)
      } finally {
        pending.finishCancel()
        caller.restore()
      }
    })
  })

  it('interrupts a pending body read on caller abort and releases after cancel settles', async () => {
    await withForcedAbortSignalFallback(async () => {
      const createImageResultFetcher = await loadCreateImageResultFetcher()
      const caller = trackedAbortController()
      const pending = pendingTrackedStream()
      try {
        const fetcher = createImageResultFetcher(async () =>
          new Response(pending.tracked.stream, {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        )
        const response = await fetcher({
          url: 'https://images.example/cancelled-body.png',
          signal: caller.controller.signal
        })

        const bodyRead = response.arrayBuffer()
        caller.controller.abort(
          new DOMException('cancelled by caller', 'AbortError')
        )
        const error = await rejectedBy(() => bodyRead)
        await pending.cancelStarted

        assert.equal(error.name, 'AbortError')
        assert.equal(pending.tracked.stream.locked, true)
        assertCallerSignalClean(caller)
        pending.finishCancel()
        await pending.cancelFinished
        await pending.tracked.released

        assert.equal(pending.tracked.stream.locked, false)
        assert.equal(pending.tracked.releases(), 1)
        assert.equal(pending.cancelCalls(), 1)
      } finally {
        pending.finishCancel()
        caller.restore()
      }
    })
  })

  it('propagates a caller abort to the result request', async () => {
    await withForcedAbortSignalFallback(async () => {
      const createImageResultFetcher = await loadCreateImageResultFetcher()
      const caller = trackedAbortController()
      try {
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
          signal: caller.controller.signal
        })
        caller.controller.abort(
          new DOMException('cancelled by caller', 'AbortError')
        )
        const error = await rejectedBy(() => pending)

        assert.equal(signal?.aborted, true)
        assert.equal(error.name, 'AbortError')
        assertCallerSignalClean(caller)
      } finally {
        caller.restore()
      }
    })
  })
})
