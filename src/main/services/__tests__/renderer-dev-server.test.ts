import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  RENDERER_DEV_SERVER_MARKER,
  isMulbyRendererDevServer,
  resolveRendererDevServerUrl
} from '../renderer-dev-server'

const MULBY_HTML = `<!DOCTYPE html><html><head>${RENDERER_DEV_SERVER_MARKER} content="host-renderer"><title>Mulby</title></head><body></body></html>`
const FOREIGN_HTML = '<!DOCTYPE html><html><head><title>Other Project</title></head><body><div id="app"></div></body></html>'

function startServer(body: string, statusCode = 200): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(statusCode, { 'Content-Type': 'text/html' })
      res.end(body)
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('unexpected server address')
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done()))
      })
    })
  })
}

describe('renderer dev server probing', () => {
  let mulbyServer: Awaited<ReturnType<typeof startServer>>
  let foreignServer: Awaited<ReturnType<typeof startServer>>

  before(async () => {
    mulbyServer = await startServer(MULBY_HTML)
    foreignServer = await startServer(FOREIGN_HTML)
  })

  after(async () => {
    await mulbyServer.close()
    await foreignServer.close()
  })

  it('index.html carries the host renderer marker the probe relies on', () => {
    const indexHtml = readFileSync(join(process.cwd(), 'index.html'), 'utf8')
    assert.ok(indexHtml.includes(RENDERER_DEV_SERVER_MARKER))
  })

  it('accepts a server that serves the Mulby renderer marker', async () => {
    assert.equal(await isMulbyRendererDevServer(mulbyServer.url), true)
  })

  it('rejects a foreign project occupying the port', async () => {
    assert.equal(await isMulbyRendererDevServer(foreignServer.url), false)
  })

  it('rejects an unreachable server', async () => {
    assert.equal(await isMulbyRendererDevServer('http://127.0.0.1:1'), false)
  })

  it('never resolves a dev server for packaged builds', async () => {
    const url = await resolveRendererDevServerUrl({
      isPackaged: true,
      envUrl: mulbyServer.url,
      fallbackUrl: mulbyServer.url
    })
    assert.equal(url, null)
  })

  it('prefers the env URL when it serves the Mulby renderer', async () => {
    const url = await resolveRendererDevServerUrl({
      isPackaged: false,
      envUrl: mulbyServer.url,
      fallbackUrl: foreignServer.url
    })
    assert.equal(url, mulbyServer.url)
  })

  it('skips a hijacked fallback port and reports no dev server', async () => {
    const url = await resolveRendererDevServerUrl({
      isPackaged: false,
      fallbackUrl: foreignServer.url
    })
    assert.equal(url, null)
  })

  it('uses the fallback URL when the env URL is down but the fallback is Mulby', async () => {
    const url = await resolveRendererDevServerUrl({
      isPackaged: false,
      envUrl: 'http://127.0.0.1:1',
      fallbackUrl: mulbyServer.url
    })
    assert.equal(url, mulbyServer.url)
  })
})
