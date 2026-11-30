import { expect, spyOn, test } from 'bun:test'
import { followHostPreview, hostPreviewAvailable } from '../src/browser-host-preview'

const id = 'c19a68f2-3ca2-4260-91d0-af4905d15d23'
const base = '/s/420/preview-browser'
const address = 'http://127.0.0.1:4321/'

function canvasFixture() {
  const page = new EventTarget()
  const clearRect = () => clears++
  let clears = 0
  return {
    canvas: {
      ownerDocument: { defaultView: page },
      getContext: () => ({ clearRect }),
    } as unknown as HTMLCanvasElement,
    page,
    cleared: () => clears,
  }
}

test('clears the view and closes the host session when the paired credential loses access', async () => {
  const mocked = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ error: 'This device has lost access to the preview.' }, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  try {
    const { canvas, cleared } = canvasFixture()
    await expect(followHostPreview(canvas, 420, address, new AbortController().signal, () => {}))
      .rejects.toThrow('This device has lost access to the preview.')
    expect(cleared()).toBe(2)
    expect(mocked).toHaveBeenLastCalledWith(base + '/' + id, expect.objectContaining({ method: 'DELETE', keepalive: true }))
  }
  finally { mocked.mockRestore() }
})

test('closes a host session acknowledged after the preview pane has closed', async () => {
  const controller = new AbortController()
  const creation = Promise.withResolvers<Response>()
  const requests: string[] = []
  const mocked = spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    requests.push(init?.method + ' ' + input)
    return init?.method === 'POST' ? creation.promise : Promise.resolve(new Response(null, { status: 204 }))
  })
  try {
    const { canvas } = canvasFixture()
    const pending = followHostPreview(canvas, 420, address, controller.signal, () => {})
    controller.abort()
    creation.resolve(Response.json({ id }, { status: 201 }))
    await pending
    expect(requests).toEqual(['POST ' + base, 'DELETE ' + base + '/' + id])
  }
  finally { mocked.mockRestore() }
})

test('releases the host session when navigation starts with a frame request in flight', async () => {
  const requested = Promise.withResolvers<void>()
  const requests: string[] = []
  const mocked = spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    requests.push((init?.method || 'GET') + ' ' + input)
    if (init?.method === 'POST') return Promise.resolve(Response.json({ id }, { status: 201 }))
    if (init?.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }))
    requested.resolve()
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))
  })
  try {
    const { canvas, page } = canvasFixture()
    const pending = followHostPreview(canvas, 420, address, new AbortController().signal, () => {})
    await requested.promise
    page.dispatchEvent(new Event('pagehide'))
    await pending
    expect(requests).toEqual(['POST ' + base, 'GET ' + base + '/' + id, 'DELETE ' + base + '/' + id])
  }
  finally { mocked.mockRestore() }
})

test('hides the host preview control when the workspace endpoint cannot offer it', async () => {
  const mocked = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ status: 'ready' }))
  try {
    const signal = new AbortController().signal
    expect(await hostPreviewAvailable(420, signal)).toBe(false)
    expect(await hostPreviewAvailable(420, signal)).toBe(true)
  }
  finally { mocked.mockRestore() }
})
