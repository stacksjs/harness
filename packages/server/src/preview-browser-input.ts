export type PreviewBrowserInput =
  | { type: 'click', x: number, y: number }
  | { type: 'scroll', x: number, y: number, dx: number, dy: number }
  | { type: 'key', key: string }
  | { type: 'text', text: string }

const keys = new Set([
  'Backspace', 'Delete', 'Enter', 'Tab', 'Shift+Tab', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Shift+ArrowLeft', 'Shift+ArrowRight', 'Shift+ArrowUp', 'Shift+ArrowDown',
  'Control+a', 'Meta+a', 'Control+z', 'Meta+z', 'Control+Shift+z', 'Meta+Shift+z',
])

export const maxPreviewInputText = 2048

export function isPreviewBrowserKey(key: string): boolean {
  return keys.has(key)
}

function proportion(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1
}

function scrollDistance(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 2400
}

export function parsePreviewBrowserInput(value: unknown): PreviewBrowserInput | undefined {
  if (!value || typeof value !== 'object') return
  const { type, x, y, dx, dy, key, text } = value as Record<string, unknown>
  if (type === 'click' && proportion(x) && proportion(y)) return { type, x, y }
  if (type === 'scroll' && proportion(x) && proportion(y) && scrollDistance(dx) && scrollDistance(dy)) return { type, x, y, dx, dy }
  if (type === 'key' && typeof key === 'string' && isPreviewBrowserKey(key)) return { type, key }
  if (type === 'text' && typeof text === 'string' && text.length > 0 && text.length <= maxPreviewInputText && !text.includes('\0'))
    return { type, text }
}
