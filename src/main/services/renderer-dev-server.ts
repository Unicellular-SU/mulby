import http from 'http'
import https from 'https'

export const RENDERER_DEV_SERVER_FALLBACK_URL = 'http://localhost:5173'

// index.html 中的宿主标记。探测 dev server 时必须在响应里找到它，
// 防止 5173 端口被本机其他项目占用时把外部页面加载进宿主窗口。
export const RENDERER_DEV_SERVER_MARKER = '<meta name="mulby-app"'

const MAX_PROBE_BODY_BYTES = 512 * 1024

export function fetchUrlBody(url: string, timeoutMs = 800): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url)
      const requester = parsed.protocol === 'https:' ? https : http
      const req = requester.request(
        {
          method: 'GET',
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname || '/',
          timeout: timeoutMs
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume()
            resolve(null)
            return
          }
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            body += chunk
            if (body.length > MAX_PROBE_BODY_BYTES) {
              res.destroy()
              resolve(body)
            }
          })
          res.on('end', () => resolve(body))
          res.on('error', () => resolve(null))
        }
      )
      req.on('error', () => resolve(null))
      req.on('timeout', () => {
        req.destroy()
        resolve(null)
      })
      req.end()
    } catch {
      resolve(null)
    }
  })
}

export async function isMulbyRendererDevServer(url: string, timeoutMs = 800): Promise<boolean> {
  const body = await fetchUrlBody(url, timeoutMs)
  return body !== null && body.includes(RENDERER_DEV_SERVER_MARKER)
}

export interface ResolveRendererDevServerOptions {
  /** app.isPackaged；打包后的应用绝不加载本地 dev server */
  isPackaged: boolean
  /** process.env.VITE_DEV_SERVER_URL */
  envUrl?: string
  fallbackUrl?: string
  timeoutMs?: number
}

/**
 * 解析可用的 renderer dev server 地址。
 * 仅在开发环境（未打包）下探测，且要求响应携带 Mulby 宿主标记，
 * 双重保证不会把占用同端口的其他本地项目当成自己的 renderer。
 */
export async function resolveRendererDevServerUrl(
  options: ResolveRendererDevServerOptions
): Promise<string | null> {
  if (options.isPackaged) return null
  const candidates = [options.envUrl, options.fallbackUrl ?? RENDERER_DEV_SERVER_FALLBACK_URL]
  for (const url of candidates) {
    if (!url) continue
    if (await isMulbyRendererDevServer(url, options.timeoutMs)) return url
  }
  return null
}
