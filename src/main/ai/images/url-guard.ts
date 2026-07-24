import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export interface ImageUrlGuardOptions {
  allowInsecureLocalhost?: boolean
  providerOrigin?: string
  lookup?: (
    hostname: string
  ) => Promise<Array<{ address: string; family: number }>>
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

export async function assertImageUrlAllowed(
  value: string,
  options: ImageUrlGuardOptions = {}
): Promise<void> {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Invalid image result URL')
  }
  if (url.username || url.password) {
    throw new Error('Image result URL may not contain credentials')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Image result URL must use HTTP or HTTPS')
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
    throw new Error('Image result URL resolves to a private network')
  }
  if (url.protocol !== 'https:' && !localExemption) {
    throw new Error('Image result URL must use HTTPS')
  }
}
