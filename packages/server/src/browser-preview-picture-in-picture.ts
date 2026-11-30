type CaptureConfig = { handle: string, permittedOrigins: string[] }
type CaptureDevices = MediaDevices & { setCaptureHandleConfig?: (config: CaptureConfig) => void }
type CaptureTrack = MediaStreamTrack & {
  getCaptureHandle?: () => { handle: string } | null
  restrictTo?: (target: object) => Promise<void>
}

function restrictionTarget(document: Document) {
  const viewport = document.defaultView as (Window & {
    RestrictionTarget?: { fromElement: (element: Element) => Promise<object> }
  }) | null
  return viewport?.RestrictionTarget
}

function captureDevices(document: Document) {
  return document.defaultView?.navigator.mediaDevices as CaptureDevices | undefined
}

export function canPreparePreviewPictureInPicture(document: Document): boolean {
  const media = captureDevices(document)
  return Boolean(document.pictureInPictureEnabled && typeof document.createElement('video').requestPictureInPicture === 'function'
    && typeof restrictionTarget(document)?.fromElement === 'function'
    && typeof media?.getDisplayMedia === 'function' && typeof media.setCaptureHandleConfig === 'function')
}

export async function preparePreviewPictureInPicture(frame: HTMLIFrameElement, signal: AbortSignal, onClose: () => void) {
  signal.throwIfAborted()
  const document = frame.ownerDocument
  const media = captureDevices(document)
  const restriction = restrictionTarget(document)
  if (!media?.setCaptureHandleConfig || !restriction || !canPreparePreviewPictureInPicture(document))
    throw new Error('This browser does not support picture-in-picture for the preview.')

  const handle = crypto.randomUUID()
  media.setCaptureHandleConfig({ handle, permittedOrigins: [document.location.origin] })
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.style.cssText = 'position:fixed;inset:auto 0 0 auto;width:1px;height:1px;opacity:0;pointer-events:none'
  video.setAttribute('aria-hidden', 'true')

  let stream: MediaStream | undefined
  let track: CaptureTrack | undefined
  let closed = false
  const startup = new AbortController()

  function close() {
    if (closed) return
    closed = true
    startup.abort()
    signal.removeEventListener('abort', close)
    document.defaultView?.removeEventListener('pagehide', close)
    track?.removeEventListener('ended', close)
    track?.removeEventListener('capturehandlechange', verifySource)
    video.removeEventListener('leavepictureinpicture', close)
    if (document.pictureInPictureElement === video)
      void document.exitPictureInPicture().catch(() => {})
    for (const item of stream?.getTracks() ?? []) item.stop()
    video.srcObject = null
    video.remove()
    media?.setCaptureHandleConfig?.({ handle: '', permittedOrigins: [] })
    onClose()
  }

  function verifySource() {
    if (track?.getCaptureHandle?.()?.handle !== handle) close()
  }

  signal.addEventListener('abort', close, { once: true })
  document.defaultView?.addEventListener('pagehide', close, { once: true })
  try {
    stream = await media.getDisplayMedia({
      video: { displaySurface: 'browser' },
      audio: false,
      preferCurrentTab: true,
      surfaceSwitching: 'exclude',
      monitorTypeSurfaces: 'exclude',
    } as DisplayMediaStreamOptions)
    if (closed) {
      for (const item of stream.getTracks()) item.stop()
      throw new DOMException('Preview capture was cancelled.', 'AbortError')
    }
    track = stream.getVideoTracks()[0] as CaptureTrack | undefined
    if (!track?.restrictTo || track.getCaptureHandle?.()?.handle !== handle)
      throw new Error('Choose this Harness tab to share the preview.')
    track.addEventListener('ended', close, { once: true })
    track.addEventListener('capturehandlechange', verifySource)
    await track.restrictTo(await restriction.fromElement(frame))
    startup.signal.throwIfAborted()

    // Only attach the stream after the browser guarantees element restriction.
    video.srcObject = stream
    document.body.append(video)
    let timer: ReturnType<typeof setTimeout> | undefined
    const interrupted = new Promise<never>((_, reject) => {
      startup.signal.addEventListener('abort', () => reject(startup.signal.reason), { once: true })
      timer = setTimeout(() => reject(new Error('The browser did not receive a preview frame.')), 8000)
    })
    try { await Promise.race([video.play(), interrupted]) }
    finally { clearTimeout(timer) }

    video.addEventListener('leavepictureinpicture', close, { once: true })
    return {
      async open() {
        startup.signal.throwIfAborted()
        await video.requestPictureInPicture()
        if (closed && document.pictureInPictureElement === video)
          await document.exitPictureInPicture()
      },
    }
  }
  catch (error) {
    close()
    throw error
  }
}
