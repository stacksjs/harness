export type HostPreviewStatus = 'live' | 'reconnecting'

class HostPreviewRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const hostPreviewPath = (thread: number) => `/s/${thread}/preview-browser`

export async function hostPreviewAvailable(thread: number, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(hostPreviewPath(thread), { cache: 'no-store', signal })
    return response.ok && (await response.json()).status === 'ready'
  }
  catch { return false }
}

async function requireResponse(response: Response, fallback: string): Promise<Response> {
  if (response.ok) return response
  const message = await response.json().then(body => body?.error, () => null)
  throw new HostPreviewRequestError(response.status, typeof message === 'string' ? message : fallback)
}

export async function followHostPreview(
  canvas: HTMLCanvasElement,
  thread: number,
  url: string,
  signal: AbortSignal,
  onStatus: (status: HostPreviewStatus) => void,
): Promise<void> {
  signal.throwIfAborted()
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The preview surface is unavailable.')
  context.clearRect(0, 0, canvas.width, canvas.height)
  const base = hostPreviewPath(thread)
  const shutdown = new AbortController()
  const stopSignal = AbortSignal.any([signal, shutdown.signal])
  const stop = () => shutdown.abort()
  let endpoint: string | undefined
  let closeRequest: Promise<unknown> | undefined
  const release = () => {
    if (!endpoint) return
    closeRequest ??= fetch(endpoint, { method: 'DELETE', keepalive: true, signal: AbortSignal.timeout(5000) }).catch(() => {})
  }
  canvas.ownerDocument.defaultView?.addEventListener('pagehide', stop, { once: true })
  stopSignal.addEventListener('abort', release, { once: true })
  let errors = 0
  let receivedFrame = false
  try {
    // A late creation receipt identifies the session to close if the pane
    // was dismissed while the host was launching the browser.
    const response = await requireResponse(await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }), signal: AbortSignal.timeout(50_000),
    }), 'Could not create a host preview.')
    const receipt: unknown = await response.json()
    const id = receipt && typeof receipt === 'object' && 'id' in receipt ? receipt.id : null
    if (typeof id !== 'string' || !/^[a-f\d-]{36}$/u.test(id)) throw new Error('The host returned an invalid preview session.')
    endpoint = base + '/' + id
    while (!stopSignal.aborted) {
      try {
        const response = await requireResponse(await fetch(endpoint, {
          cache: 'no-store', signal: AbortSignal.any([stopSignal, AbortSignal.timeout(10_000)]),
        }), 'Could not read a host preview frame.')
        const frame = await createImageBitmap(await response.blob())
        try {
          if (stopSignal.aborted) return
          if (canvas.width !== frame.width || canvas.height !== frame.height) {
            canvas.width = frame.width
            canvas.height = frame.height
          }
          context.drawImage(frame, 0, 0)
        }
        finally { frame.close() }
        if (errors || !receivedFrame) {
          onStatus('live')
          receivedFrame = true
        }
        errors = 0
      }
      catch (error) {
        if (stopSignal.aborted) return
        if (error instanceof HostPreviewRequestError && error.status >= 400 && error.status < 500) {
          context.clearRect(0, 0, canvas.width, canvas.height)
          throw error
        }
        if (++errors >= 3) throw error
        if (errors === 1) onStatus('reconnecting')
      }
      await new Promise<void>(resolve => {
        const resume = () => {
          clearTimeout(timer)
          stopSignal.removeEventListener('abort', resume)
          resolve()
        }
        const timer = setTimeout(resume, errors ? errors * 500 : 200)
        stopSignal.addEventListener('abort', resume, { once: true })
        if (stopSignal.aborted) resume()
      })
    }
  }
  finally {
    canvas.ownerDocument.defaultView?.removeEventListener('pagehide', stop)
    stopSignal.removeEventListener('abort', release)
    release()
    await closeRequest
  }
}
