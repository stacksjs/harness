import { expect, test } from 'bun:test'
import { openPreviewWindow } from '../src/browser-preview-window'

const address = 'http://127.0.0.1:5173'
const owner = 'http://127.0.0.1:5878'

function fixture() {
  type Bridge = Parameters<typeof openPreviewWindow>[0]
  const calls: string[] = []
  const listeners = new Set<Parameters<Bridge['onClose']>[0]>()
  const launch = Promise.withResolvers<void>()
  let options: Parameters<Bridge['openExternal']>[0] | undefined
  const bridge: Bridge = {
    openExternal: (value) => {
      options = value
      return launch.promise
    },
    onClose: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    _call: async (action, _, name) => { calls.push(action + ' ' + name) },
    removeDataStore: async (name) => { calls.push('remove ' + name) },
  }
  return { bridge, calls, listeners, launch, options: () => options! }
}

test('opens a named isolated child and releases its store when the native window closes', async () => {
  const { bridge, calls, listeners, launch, options } = fixture()
  const controller = new AbortController()
  const opening = openPreviewWindow(bridge, address, owner, controller.signal, () => calls.push('closed'))
  const { name } = options()
  expect(options()).toMatchObject({ name, dataStore: name, url: address + '/', parent: 'main', alwaysOnTop: true })
  launch.resolve()
  await opening
  for (const listener of listeners) listener({ windowId: 'main' })
  expect(calls).toEqual([])
  for (const listener of listeners) listener({ windowId: name })
  controller.abort()
  await Promise.resolve()
  expect(calls).toEqual(['closed', 'destroy ' + name, 'remove ' + name])
  expect(listeners.size).toBe(0)
})

test('destroys a child that opens after the owning pane closes', async () => {
  const { bridge, calls, listeners, launch, options } = fixture()
  const controller = new AbortController()
  const opening = openPreviewWindow(bridge, address, owner, controller.signal, () => calls.push('closed'))
  controller.abort()
  const { name } = options()
  expect(calls).toEqual(['closed'])
  expect(listeners.size).toBe(0)
  launch.resolve()
  await opening
  expect(calls).toEqual(['closed', 'destroy ' + name, 'remove ' + name])
})

test('rejects a Harness address and cleans up listeners on native rejection', async () => {
  const { bridge, calls, listeners, launch, options } = fixture()
  const signal = new AbortController().signal
  await expect(openPreviewWindow(bridge, owner, owner, signal, () => calls.push('closed'))).rejects.toThrow()
  expect(options()).toBeUndefined()
  const opening = openPreviewWindow(bridge, address, owner, signal, () => calls.push('closed'))
  launch.reject(new Error('Unsupported platform'))
  await expect(opening).rejects.toThrow('Unsupported platform')
  expect(calls).toEqual(['closed'])
  expect(listeners.size).toBe(0)
})
