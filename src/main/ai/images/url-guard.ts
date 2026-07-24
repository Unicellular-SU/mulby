import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { permanentImageDownloadError } from './errors'

export interface ImageUrlGuardOptions {
  allowInsecureLocalhost?: boolean
  providerOrigin?: string
  lookup?: (
    hostname: string
  ) => Promise<Array<{ address: string; family: number }>>
}

export interface ValidatedImageUrl {
  url: URL
  addresses: Array<{ address: string; family: number }>
}

export interface ImageUrlFetchOptions extends ImageUrlGuardOptions {
  request?: (input: {
    address: string
    family: number
    url: URL
    init: RequestInit
  }) => Promise<Response>
}

function normalizeHostname(hostname: string): string {
  const value = hostname.toLowerCase().replace(/\.$/, '')
  return value.startsWith('[') && value.endsWith(']')
    ? value.slice(1, -1)
    : value
}

function ipv4Octets(address: string): number[] {
  return address.split('.').map(Number)
}

function isLoopbackAddress(address: string): boolean {
  const normalized = normalizeHostname(address)
  if (normalized === '::1') return true
  if (isIP(normalized) === 4) return ipv4Octets(normalized)[0] === 127
  if (normalized.toLowerCase().startsWith('::ffff:')) {
    return isLoopbackAddress(normalized.slice('::ffff:'.length))
  }
  return false
}

function isPrivateOrReservedAddress(address: string): boolean {
  const normalized = normalizeHostname(address)
  const family = isIP(normalized)
  if (family === 4) {
    const [a, b] = ipv4Octets(normalized)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51) ||
      (a === 203 && b === 0) ||
      a >= 224
    )
  }
  if (family === 6) {
    const lower = normalized.toLowerCase()
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedAddress(lower.slice('::ffff:'.length))
    }
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      /^fe[89ab]/.test(lower) ||
      lower.startsWith('ff') ||
      lower.startsWith('2001:db8:')
    )
  }
  return true
}

function isMatchingLocalProvider(
  url: URL,
  addresses: Array<{ address: string }>,
  options: ImageUrlGuardOptions
): boolean {
  if (!options.allowInsecureLocalhost || !options.providerOrigin) return false
  let providerOrigin: string
  try {
    providerOrigin = new URL(options.providerOrigin).origin
  } catch {
    return false
  }
  if (url.origin !== providerOrigin) return false
  const hostname = normalizeHostname(url.hostname)
  return (
    hostname === 'localhost' ||
    isLoopbackAddress(hostname) ||
    (addresses.length > 0 &&
      addresses.every((entry) => isLoopbackAddress(entry.address)))
  )
}

export async function validateImageUrl(
  value: string,
  options: ImageUrlGuardOptions = {}
): Promise<ValidatedImageUrl> {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw permanentImageDownloadError('Invalid image result URL')
  }
  if (url.username || url.password) {
    throw permanentImageDownloadError(
      'Image result URL may not contain credentials'
    )
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw permanentImageDownloadError(
      'Image result URL must use HTTP or HTTPS'
    )
  }

  const hostname = normalizeHostname(url.hostname)
  const lookup =
    options.lookup ||
    (async (host: string) =>
      await dnsLookup(host, { all: true, verbatim: true }))
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await lookup(hostname)
  if (addresses.length === 0) {
    throw new Error('Image result URL hostname did not resolve')
  }
  const containsPrivateAddress = addresses.some((entry) =>
    isPrivateOrReservedAddress(entry.address)
  )
  const localExemption = isMatchingLocalProvider(url, addresses, options)
  if (containsPrivateAddress && !localExemption) {
    throw permanentImageDownloadError(
      'Image result URL resolves to a private network'
    )
  }
  if (url.protocol !== 'https:' && !localExemption) {
    throw permanentImageDownloadError(
      'Image result URL must use HTTPS'
    )
  }
  return { url, addresses }
}

export async function assertImageUrlAllowed(
  value: string,
  options: ImageUrlGuardOptions = {}
): Promise<void> {
  await validateImageUrl(value, options)
}

async function requestPinnedAddress(input: {
  address: string
  family: number
  url: URL
  init: RequestInit
}): Promise<Response> {
  const requestValue = new Request(input.url, input.init)
  const headers = Object.fromEntries(requestValue.headers.entries())
  headers.host = input.url.host
  let dispatched = false

  return await new Promise<Response>((resolve, reject) => {
    const request = (
      input.url.protocol === 'https:' ? httpsRequest : httpRequest
    )(
      {
        protocol: input.url.protocol,
        hostname: input.address,
        family: input.family,
        port:
          input.url.port ||
          (input.url.protocol === 'https:' ? 443 : 80),
        method: requestValue.method,
        path: `${input.url.pathname}${input.url.search}`,
        headers,
        ...(input.url.protocol === 'https:'
          ? {
              servername: input.url.hostname,
              rejectUnauthorized: true
            }
          : {})
      },
      (response) => {
        const responseHeaders = new Headers()
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item)
          } else if (value !== undefined) {
            responseHeaders.set(name, String(value))
          }
        }
        const hasBody =
          requestValue.method !== 'HEAD' &&
          response.statusCode !== 204 &&
          response.statusCode !== 304
        resolve(
          new Response(
            hasBody
              ? (Readable.toWeb(response) as ReadableStream<Uint8Array>)
              : undefined,
            {
              status: response.statusCode || 500,
              statusText: response.statusMessage,
              headers: responseHeaders
            }
          )
        )
      }
    )
    request.once('socket', (socket) => {
      const event =
        input.url.protocol === 'https:' ? 'secureConnect' : 'connect'
      socket.once(event, () => {
        dispatched = true
      })
    })
    request.once('error', (error) => {
      reject(
        Object.assign(error, {
          dispatched,
          code: (error as NodeJS.ErrnoException).code
        })
      )
    })
    if (input.init.signal) {
      const abort = () => {
        request.destroy(
          Object.assign(new Error('Image HTTP request aborted'), {
            name: 'AbortError',
            code: 'ABORT_ERR',
            dispatched
          })
        )
      }
      if (input.init.signal.aborted) {
        abort()
        return
      }
      input.init.signal.addEventListener('abort', abort, { once: true })
      request.once('close', () =>
        input.init.signal?.removeEventListener('abort', abort)
      )
    }
    void (async () => {
      try {
        if (requestValue.body) {
          for await (const chunk of requestValue.body as unknown as AsyncIterable<
            Uint8Array
          >) {
            request.write(Buffer.from(chunk))
          }
        }
        request.end()
      } catch (error) {
        request.destroy(
          error instanceof Error ? error : new Error(String(error))
        )
      }
    })()
  })
}

export async function fetchImageUrl(
  value: string,
  init: RequestInit,
  options: ImageUrlFetchOptions = {}
): Promise<Response> {
  const validated = await validateImageUrl(value, options)
  const target = validated.addresses[0]
  if (!target) {
    throw new Error('Image result URL hostname did not resolve')
  }
  return await (options.request || requestPinnedAddress)({
    address: target.address,
    family: target.family,
    url: validated.url,
    init
  })
}
