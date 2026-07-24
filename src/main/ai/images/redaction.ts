const REDACTED = '[redacted]'
const SENSITIVE_KEY =
  /authorization|api[-_]?key|token|secret|password|credential|prompt|request|profile.*snapshot|provider.*task.*id/i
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
