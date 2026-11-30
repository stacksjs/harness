import { previewAddress } from './browser-preview'

interface PreviewWindowBridge {
  openExternal: (options: {
    name: string
    dataStore: string
    url: string
    title: string
    parent: 'main'
    width: number
    height: number
    alwaysOnTop: boolean
    minimizable: boolean
    chromeControls: boolean
  }) => Promise<unknown>
  onClose: (listener: (event: { windowId?: string }) => void) => () => void
  _call: (action: 'destroy', options: undefined, name: string) => Promise<unknown>
  removeDataStore: (name: string) => Promise<unknown>
}

export function canOpenPreviewWindow(bridge: unknown): bridge is PreviewWindowBridge {
  if (!globalThis.navigator?.platform.startsWith('Mac') || !bridge || typeof bridge !== 'object') return false
  const api = bridge as Partial<PreviewWindowBridge>
  return typeof api.openExternal === 'function' && typeof api.onClose === 'function'
    && typeof api._call === 'function' && typeof api.removeDataStore === 'function'
}

export async function openPreviewWindow(
  bridge: PreviewWindowBridge,
  address: string,
  owner: string,
  signal: AbortSignal,
  onClose: () => void,
): Promise<void> {
  signal.throwIfAborted()
  const result = previewAddress(address, owner)
  if ('error' in result) throw new Error(result.error)
  const name = `harness-preview-${crypto.randomUUID()}`
  let opened = false
  let closed = false
  const unsubscribe = bridge.onClose((event) => {
    if (event.windowId === name) close()
  })

  async function dispose() {
    await bridge._call('destroy', undefined, name)
    await bridge.removeDataStore(name)
  }

  function close() {
    if (closed) return
    closed = true
    unsubscribe()
    signal.removeEventListener('abort', close)
    globalThis.removeEventListener?.('pagehide', close)
    onClose()
    if (opened) void dispose().catch(() => {})
  }

  signal.addEventListener('abort', close, { once: true })
  globalThis.addEventListener?.('pagehide', close, { once: true })
  try {
    await bridge.openExternal({
      name, dataStore: name, url: result.url, title: `Preview · ${new URL(result.url).host}`,
      parent: 'main', width: 640, height: 440, alwaysOnTop: true, minimizable: false, chromeControls: false,
    })
    opened = true
    if (closed) void dispose().catch(() => {})
  }
  catch (error) {
    close()
    throw error
  }
}
