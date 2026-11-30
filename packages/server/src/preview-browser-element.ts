import type { PreviewCaptureRectangle } from './browser-preview'

export interface PreviewBrowserElement extends PreviewCaptureRectangle {
  tag: string
  id?: string
}

// This function runs in the rendered page. Only a selector and clipped bounds
// cross back to the host, without dispatching a click on the element.
export function previewElementAt({ x, y }: { x: number, y: number }): PreviewBrowserElement | null {
  const width = innerWidth
  const height = innerHeight
  let hit = document.elementFromPoint(x * width, y * height)
  let offsetX = 0
  let offsetY = 0
  let scaleX = 1
  let scaleY = 1
  let left = 0
  let top = 0
  let right = width
  let bottom = height

  for (let depth = 0; hit && depth < 8; depth++) {
    const hitX = (x * width - offsetX) / scaleX
    const hitY = (y * height - offsetY) / scaleY
    if (hit.shadowRoot) {
      const child = hit.shadowRoot.elementFromPoint(hitX, hitY)
      if (child && child !== hit) { hit = child; continue }
    }
    if (hit.localName !== 'iframe') break
    const frame = hit as HTMLIFrameElement
    const nested = frame.contentDocument
    if (!nested || !frame.offsetWidth || !frame.offsetHeight) break
    const box = frame.getBoundingClientRect()
    const ratioX = box.width / frame.offsetWidth
    const ratioY = box.height / frame.offsetHeight
    if (ratioX <= 0 || ratioY <= 0) break
    const insetX = box.left + frame.clientLeft * ratioX
    const insetY = box.top + frame.clientTop * ratioY
    const child = nested.elementFromPoint((hitX - insetX) / ratioX, (hitY - insetY) / ratioY)
    if (!child) break
    offsetX += scaleX * insetX
    offsetY += scaleY * insetY
    scaleX *= ratioX
    scaleY *= ratioY
    left = Math.max(left, offsetX)
    top = Math.max(top, offsetY)
    right = Math.min(right, offsetX + scaleX * frame.clientWidth)
    bottom = Math.min(bottom, offsetY + scaleY * frame.clientHeight)
    hit = child
  }

  if (!hit) return null
  const rect = hit.getBoundingClientRect()
  left = Math.max(left, offsetX + scaleX * rect.left)
  top = Math.max(top, offsetY + scaleY * rect.top)
  right = Math.min(right, offsetX + scaleX * rect.right)
  bottom = Math.min(bottom, offsetY + scaleY * rect.bottom)
  if (right <= left || bottom <= top || !width || !height) return null
  const tag = hit.localName
  if (!/^[a-z][a-z0-9-]{0,39}$/u.test(tag)) return null
  const id = /^[a-z_][a-z0-9_-]{0,79}$/iu.test(hit.id) ? hit.id : undefined
  return { x: left / width, y: top / height, width: (right - left) / width, height: (bottom - top) / height, tag, id }
}
