import { directOrigin, environmentOpenPath, environmentProbePath, environmentsPath, isEnvironmentId } from './direct-environment'

const directoryKey = 'harness.direct-environments.v1'
const pendingKey = 'harness.environment-pairing.v1'

interface SavedEnvironment {
  id: string
  label: string
  routes: string[]
}

function read(storage: Storage, key: string): unknown {
  try { return JSON.parse(storage.getItem(key) ?? 'null') }
  catch { return null }
}

export function savedEnvironments(view: Window): SavedEnvironment[] {
  const stored = read(view.localStorage, directoryKey)
  if (!Array.isArray(stored)) return []
  return stored.flatMap((value: unknown) => {
    if (!value || typeof value !== 'object' || !('id' in value) || !isEnvironmentId(value.id)
      || !('label' in value) || typeof value.label !== 'string' || !('routes' in value) || !Array.isArray(value.routes)) return []
    const routes = [...new Set(value.routes.map(directOrigin).filter((origin): origin is string => Boolean(origin)))]
    return routes.length ? [{ id: value.id, label: value.label.slice(0, 160), routes }] : []
  })
}

export function startEnvironmentPairing(view: Window, input: string): void {
  if ('craft' in view) throw new Error('Open Settings in a browser to add an environment.')
  const url = URL.parse(input.trim())
  if (!url || !directOrigin(url.origin) || url.username || url.password || url.pathname !== '/pair' || url.search)
    throw new Error('Enter a complete Harness pairing link.')
  if (url.origin === view.location.origin)
    throw new Error('This link is for the environment already open.')

  const fields = new URLSearchParams(url.hash.slice(1))
  const id = fields.get('environment')
  const code = fields.get('code')
  if (!isEnvironmentId(id) || !code || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(code))
    throw new Error('Enter a complete Harness pairing link.')
  if (savedEnvironments(view).some(entry => entry.id !== id && entry.routes.includes(url.origin)))
    throw new Error('This address is already saved for a different environment. Remove that route before adding it here.')

  // A saved entry is written only when the host returns the matching intent.
  const random = view.crypto.getRandomValues(new Uint8Array(16))
  random[6] = (random[6]! & 0x0f) | 0x40
  random[8] = (random[8]! & 0x3f) | 0x80
  const hex = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('')
  const state = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  view.sessionStorage.setItem(pendingKey, JSON.stringify({
    id, state, origin: url.origin, expiresAt: Date.now() + 5 * 60_000,
  }))
  url.hash = new URLSearchParams({ code, environment: id, returnOrigin: view.location.origin, returnState: state }).toString()
  view.location.assign(url.href)
}

export function completeEnvironmentPairing(view: Window): string | undefined {
  if (view.location.pathname !== environmentsPath || !view.location.hash) return undefined
  const fields = new URLSearchParams(view.location.hash.slice(1))
  const state = fields.get('environmentState')
  if (!state) return undefined
  view.history.replaceState(view.history.state, '', view.location.pathname + view.location.search)

  const pending = read(view.sessionStorage, pendingKey)
  const id = fields.get('environment')
  if (!pending || typeof pending !== 'object' || !('state' in pending) || pending.state !== state)
    throw new Error('This pairing return has no matching request in this tab.')
  view.sessionStorage.removeItem(pendingKey)
  if (!('expiresAt' in pending) || typeof pending.expiresAt !== 'number' || pending.expiresAt <= Date.now())
    throw new Error('The request to save this environment has expired.')
  if (!isEnvironmentId(id) || !('id' in pending) || pending.id !== id || !('origin' in pending))
    throw new Error('The responding environment differs from the invitation.')
  const origin = directOrigin(pending.origin)
  if (!origin) throw new Error('The environment address is invalid.')

  const entries = savedEnvironments(view)
  if (entries.some(entry => entry.id !== id && entry.routes.includes(origin)))
    throw new Error('This address is already saved for a different environment.')
  const existing = entries.find(entry => entry.id === id)
  const label = (fields.get('label') ?? '').trim().slice(0, 160) || new URL(origin).hostname
  if (existing) {
    existing.label = label
    if (!existing.routes.includes(origin)) existing.routes.push(origin)
  }
  else entries.push({ id, label, routes: [origin] })
  view.localStorage.setItem(directoryKey, JSON.stringify(entries))
  return label
}

export function forgetEnvironmentRoute(view: Window, id: string, origin: string): void {
  const entries = savedEnvironments(view).map(entry => entry.id === id
    ? { ...entry, routes: entry.routes.filter(route => route !== origin) }
    : entry,
  ).filter(entry => entry.routes.length > 0)
  view.localStorage.setItem(directoryKey, JSON.stringify(entries))
}

export function environmentRouteHref(id: string, origin: string): string {
  const address = new URL(environmentOpenPath, origin)
  address.searchParams.set('environment', id)
  return address.href
}

export function moveEnvironmentRoute(view: Window, id: string, origin: string, direction: -1 | 1): boolean {
  const entries = savedEnvironments(view)
  const entry = entries.find(saved => saved.id === id)
  if (!entry) return false
  const index = entry.routes.indexOf(origin)
  const target = index + direction
  if (index < 0 || target < 0 || target >= entry.routes.length) return false
  entry.routes.splice(index, 1)
  entry.routes.splice(target, 0, origin)
  view.localStorage.setItem(directoryKey, JSON.stringify(entries))
  return true
}

export async function firstAvailableEnvironmentRoute(
  view: Window,
  routes: readonly string[],
  signal: AbortSignal,
  onAttempt: (origin: string) => void,
): Promise<string | undefined> {
  for (const origin of routes) {
    if (signal.aborted) return undefined
    onAttempt(origin)
    try {
      const response = await view.fetch(new URL(environmentProbePath, origin), {
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]),
      })
      if (!signal.aborted && response.status === 204 && response.headers.get('x-harness-route-ready') === '1')
        return origin
    }
    catch { /* Network errors and timed-out routes leave the next route available. */ }
  }
  return undefined
}
