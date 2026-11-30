import { randomUUID } from 'node:crypto'
import type { Browser, BrowserContext, Page, Route } from 'playwright-core'
import { isLoopbackHost } from './access'
import type { PreviewBrowserInput, PreviewBrowserSize } from './preview-browser-input'
import { openPreviewBrowserProxy } from './preview-browser-proxy'
import { previewTunnelDestination } from './preview-tunnel'

const defaultViewport = { width: 1024, height: 720 }
const maxSessions = 4
const idleTimeout = 45_000
const minimumFrameInterval = 200
const maximumResourceBytes = 16 * 1024 * 1024

interface PreviewScope {
  sessionId: number
  workspaceId: number
  deviceId: string
  tokenHash?: string
}

interface Preview extends PreviewScope {
  abort: AbortController
  context?: BrowserContext
  page?: Page
  expiresAt: number
  lastFrameAt?: number
  lastFrame?: Uint8Array<ArrayBuffer>
  pendingFrame?: Promise<Uint8Array<ArrayBuffer>>
  inputPending?: boolean
  viewportPending?: Promise<void>
}

export class PreviewBrowserError extends Error {
  constructor(readonly status: number, message: string, cause?: unknown) { super(message, { cause }) }
}

export function previewBrowserDestination(address: unknown, inventory: readonly { url: string }[]): URL | undefined {
  if (typeof address !== 'string' || address.length > 4096) return
  const requested = URL.parse(address)
  if (!requested || requested.protocol !== 'http:' || !isLoopbackHost(requested.hostname) || requested.username || requested.password) return
  const port = Number(requested.port || '80')
  const local = inventory.find(({ url }) => {
    const target = previewTunnelDestination(url)
    return target?.port === port && (requested.hostname === 'localhost' || URL.parse(url)?.hostname === requested.hostname)
  })
  if (!local) return
  const destination = new URL(local.url)
  destination.pathname = requested.pathname
  destination.search = requested.search
  destination.hash = requested.hash
  return destination
}

async function servePreviewResource(route: Route, origin: string, signal: AbortSignal): Promise<void> {
  const request = route.request()
  const destination = URL.parse(request.url())
  if (!destination || destination.origin !== origin || destination.username || destination.password) {
    await route.abort('blockedbyclient')
    return
  }
  try {
    const headers = new Headers(await request.allHeaders())
    for (const name of ['host', 'content-length', 'connection', 'accept-encoding', 'proxy-authorization']) headers.delete(name)
    const payload = request.postDataBuffer()
    if (payload && payload.byteLength > maximumResourceBytes) {
      await route.abort('blockedbyclient')
      return
    }
    const response = await fetch(destination, {
      method: request.method(), headers, ...(payload ? { body: new Uint8Array(payload) } : {}),
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), proxy: '',
    })
    const location = response.headers.get('location')
    if (location && response.status >= 300 && response.status < 400 && URL.parse(location, destination)?.origin !== origin) {
      await response.body?.cancel()
      await route.abort('blockedbyclient')
      return
    }
    const responseHeaders = Object.fromEntries(response.headers)
    // Fetch delivers the decoded bytes to Playwright.
    delete responseHeaders['content-encoding']
    delete responseHeaders['content-length']
    delete responseHeaders['transfer-encoding']
    const chunks: Uint8Array[] = []
    if (response.body) {
      let length = 0
      for await (const chunk of response.body) {
        length += chunk.byteLength
        if (length > maximumResourceBytes) throw new Error('Preview resource exceeds the browser limit.')
        chunks.push(chunk)
      }
    }
    await route.fulfill({ status: response.status, headers: responseHeaders, body: Buffer.concat(chunks) })
  }
  catch { await route.abort('failed').catch(() => {}) }
}

export class PreviewBrowser {
  private readonly previews = new Map<string, Preview>()
  private browser?: Promise<Browser>
  private timer?: ReturnType<typeof setInterval>
  private stopped = false

  constructor(private readonly executablePath: string) {}

  private browserInstance(): Promise<Browser> {
    return this.browser ??= import('playwright-core').then(({ chromium }) => chromium.launch({
      executablePath: this.executablePath,
      headless: true,
      chromiumSandbox: true,
      timeout: 25_000,
      // Deny direct traffic, including Chromium's implicit loopback bypass.
      // Each preview context gets a proxy limited to its verified listener.
      args: ['--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>', '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    })).then((browser) => {
      browser.on('disconnected', () => {
        this.browser = undefined
        this.endMatching(() => true)
      })
      return browser
    }).catch((error) => {
      this.browser = undefined
      throw new PreviewBrowserError(503, 'The host could not start its preview browser.', error)
    })
  }

  async open(scope: PreviewScope, destination: URL, viewport: PreviewBrowserSize = defaultViewport): Promise<string> {
    if (this.stopped || this.previews.size >= maxSessions) throw new PreviewBrowserError(409, 'The host preview browser is busy.')
    const id = randomUUID()
    const preview: Preview = { ...scope, abort: new AbortController(), expiresAt: Date.now() + idleTimeout }
    this.previews.set(id, preview)
    this.timer ??= setInterval(() => this.endMatching(entry => entry.expiresAt <= Date.now()), 5000)
    this.timer.unref()
    try {
      const browser = await this.browserInstance()
      if (this.previews.get(id) !== preview) throw new PreviewBrowserError(404, 'The preview session closed.')
      const proxy = await openPreviewBrowserProxy(destination, preview.abort.signal)
      const context = await browser.newContext({
        acceptDownloads: false, serviceWorkers: 'block', viewport,
        proxy: { server: proxy, bypass: '<-loopback>' },
      })
      preview.context = context
      if (this.previews.get(id) !== preview) throw new PreviewBrowserError(404, 'The preview session closed.')
      await context.route('**/*', route => servePreviewResource(route, destination.origin, preview.abort.signal))
      const socketOrigin = new URL(destination.origin)
      socketOrigin.protocol = 'ws:'
      await context.routeWebSocket('**/*', (socket) => {
        const requested = URL.parse(socket.url())
        if (!preview.abort.signal.aborted && requested?.origin === socketOrigin.origin && !requested.username && !requested.password)
          socket.connectToServer()
        else return socket.close({ code: 1008, reason: 'Use the preview’s development listener.' })
      })
      const page = await context.newPage()
      preview.page = page
      page.on('popup', popup => void popup.close().catch(() => {}))
      await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 10_000 })
      if (this.previews.get(id) !== preview) throw new PreviewBrowserError(404, 'The preview session closed.')
      return id
    }
    catch (error) {
      await this.close(id, scope)
      await preview.context?.close().catch(() => {})
      if (error instanceof PreviewBrowserError) throw error
      throw new PreviewBrowserError(502, 'The preview page could not be opened.', error)
    }
  }

  async frame(id: string, scope: PreviewScope): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.scoped(id, scope)
    if (!entry?.page) throw new PreviewBrowserError(404, 'The preview session closed.')
    entry.expiresAt = Date.now() + idleTimeout
    // A frame being captured before a resize may finish at the old size.
    // Wait for the resize before reusing or starting a capture.
    if (entry.viewportPending) {
      await entry.viewportPending.catch(() => {})
      if (this.scoped(id, scope) !== entry) throw new PreviewBrowserError(404, 'The preview session closed.')
    }
    if (entry.lastFrame && Date.now() - (entry.lastFrameAt ?? 0) < minimumFrameInterval) return entry.lastFrame
    const page = entry.page
    entry.pendingFrame ??= page.screenshot({ type: 'jpeg', quality: 72, timeout: 8000 })
      .then((frame) => {
        if (this.scoped(id, scope) !== entry) throw new PreviewBrowserError(404, 'The preview session closed.')
        entry.lastFrame = new Uint8Array(frame)
        entry.lastFrameAt = Date.now()
        return entry.lastFrame
      })
      .catch((error) => {
        if (error instanceof PreviewBrowserError) throw error
        throw new PreviewBrowserError(502, 'Could not read a preview frame.', error)
      })
      .finally(() => { entry.pendingFrame = undefined })
    return entry.pendingFrame
  }

  async interact(id: string, scope: PreviewScope, input: PreviewBrowserInput): Promise<void> {
    const entry = this.scoped(id, scope)
    if (!entry?.page) throw new PreviewBrowserError(404, 'The preview session closed.')
    if (input.type !== 'viewport' && !entry.lastFrame) throw new PreviewBrowserError(409, 'Wait for the first preview frame before sending input.')
    if (entry.inputPending) throw new PreviewBrowserError(409, 'The preview is still handling input.')
    entry.expiresAt = Date.now() + idleTimeout
    entry.inputPending = true
    const page = entry.page
    const assertActive = () => {
      if (this.scoped(id, scope) !== entry) throw new PreviewBrowserError(404, 'The preview session closed.')
    }
    const deliver = async () => {
      if (input.type === 'viewport') {
        await entry.pendingFrame?.catch(() => {})
        assertActive()
        await page.setViewportSize(input.size ?? defaultViewport)
        entry.lastFrame = undefined
      }
      else if (input.type === 'key') await page.keyboard.press(input.key)
      else if (input.type === 'text') await page.keyboard.insertText(input.text)
      else {
        const viewport = page.viewportSize()
        if (!viewport) throw new PreviewBrowserError(409, 'The host preview has no viewport.')
        if (input.frame && (input.frame.width !== viewport.width || input.frame.height !== viewport.height))
          throw new PreviewBrowserError(409, 'The preview changed size. Wait for the updated frame.')
        const x = viewport.width * input.x
        const y = viewport.height * input.y
        if (input.type === 'click') await page.mouse.click(x, y)
        else {
          await page.mouse.move(x, y)
          assertActive()
          await page.mouse.wheel(input.dx, input.dy)
        }
      }
      assertActive()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void this.close(id, scope)
        reject(new PreviewBrowserError(504, 'The host preview stopped responding to input. Reopen it to continue.'))
      }, 7000)
    })
    try {
      const pending = Promise.race([deliver(), timeout])
      if (input.type === 'viewport') entry.viewportPending = pending
      await pending
      entry.lastFrameAt = undefined
    }
    catch (error) {
      if (error instanceof PreviewBrowserError) throw error
      assertActive()
      throw new PreviewBrowserError(502, 'Could not deliver the preview input.', error)
    }
    finally {
      clearTimeout(timer)
      entry.viewportPending = undefined
      entry.inputPending = false
    }
  }

  async close(id: string, scope: PreviewScope): Promise<void> {
    const preview = this.scoped(id, scope)
    if (!preview) return
    this.previews.delete(id)
    preview.abort.abort()
    if (!this.previews.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await preview.context?.close().catch(() => {})
  }

  endMatching(matches: (preview: Preview) => boolean): void {
    for (const [id, preview] of this.previews)
      if (matches(preview)) void this.close(id, preview)
  }

  stop(): void {
    this.stopped = true
    this.endMatching(() => true)
    void this.browser?.then(browser => browser.close()).catch(() => {})
  }

  private scoped(id: string, scope: PreviewScope): Preview | undefined {
    const entry = this.previews.get(id)
    return entry?.sessionId === scope.sessionId && entry.workspaceId === scope.workspaceId
      && entry.deviceId === scope.deviceId && entry.tokenHash === scope.tokenHash ? entry : undefined
  }
}
