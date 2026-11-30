/**
 * Composer attachments across a disconnect.
 *
 * The distinction this file exists for: a host that does not answer is not a
 * host that refused. The first is worth waiting out, because the message is
 * being held anyway; the second is an answer, and retrying it would only get
 * the same answer.
 */

import type { ComposerDraftFile } from '../src/browser-composer-files'
import { afterEach, describe, expect, it } from 'bun:test'
import { composerFileStatus, createComposerFileActions } from '../src/browser-composer-files'

const realFetch = globalThis.fetch

interface Harness {
  actions: ReturnType<typeof createComposerFileActions>
  files: () => ComposerDraftFile[]
  sources: Map<string, File>
  errors: string[]
}

/** The island's state, as plain values. */
function harness(overrides: { inputBlocked?: () => boolean } = {}): Harness {
  let held: ComposerDraftFile[] = []
  const sources = new Map<string, File>()
  const errors: string[] = []
  let keys = 0
  const actions = createComposerFileActions({
    files: () => held,
    upload: () => ({ scope: 'session:1', draft: 'draft-1' }),
    setFiles: (files) => { held = files },
    setError: (message) => { errors.push(message) },
    inputBlocked: overrides.inputBlocked ?? (() => false),
    newKey: () => `k${++keys}`,
    focusEditor: () => {},
    sources,
    scope: 'session:1',
  })
  return { actions, files: () => held, sources, errors }
}

function attachment(name = 'notes.txt'): File {
  return new File(['hello'], name, { type: 'text/plain' })
}

/** Resolve after the in-flight upload promises settle. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('composer attachments while the host is away', () => {
  it('holds a file the host could not be reached for, and keeps its bytes', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
    const { actions, files, sources } = harness()

    actions.add([attachment()])
    await settle()

    const [file] = files()
    expect(file?.status).toBe('queued')
    expect(file?.error).toBe('')
    expect(composerFileStatus(file!)).toBe('Waiting for the host…')
    // The bytes are still here, which is what makes the retry possible.
    expect(sources.has(file!.key)).toBe(true)
  })

  it('uploads what was waiting once the host answers, and lets go of the bytes', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
    const { actions, files, sources } = harness()
    actions.add([attachment()])
    await settle()
    expect(files()[0]?.status).toBe('queued')

    let uploads = 0
    globalThis.fetch = ((() => {
      uploads++
      return Promise.resolve(Response.json({ id: 'att_1', name: 'notes.txt', size: 5, image: false }))
    }) as unknown) as typeof fetch
    await actions.retryPending()

    expect(uploads).toBe(1)
    expect(files()[0]).toMatchObject({ id: 'att_1', status: 'ready', name: 'notes.txt' })
    expect(sources.size).toBe(0)
  })

  it('leaves a refusal alone, because retrying it would get the same answer', async () => {
    globalThis.fetch = (() => Promise.resolve(Response.json({ error: 'That file type is not accepted.' }, { status: 415 }))) as typeof fetch
    const { actions, files } = harness()
    actions.add([attachment('clip.bin')])
    await settle()

    expect(files()[0]?.status).toBe('failed')
    expect(composerFileStatus(files()[0]!)).toBe('That file type is not accepted.')

    let uploads = 0
    globalThis.fetch = ((() => {
      uploads++
      return Promise.resolve(Response.json({ id: 'att_2', name: 'clip.bin', size: 5, image: false }))
    }) as unknown) as typeof fetch
    await actions.retryPending()
    expect(uploads).toBe(0)
    expect(files()[0]?.status).toBe('failed')
  })

  it('retries every waiting file and nothing else', async () => {
    let answer: (() => Promise<Response>) | null = null
    globalThis.fetch = ((() => answer
      ? answer()
      : Promise.reject(new TypeError('Failed to fetch'))) as unknown) as typeof fetch
    const { actions, files } = harness()
    actions.add([attachment('one.txt'), attachment('two.txt')])
    await settle()
    expect(files().map(file => file.status)).toEqual(['queued', 'queued'])

    let uploads = 0
    answer = () => {
      uploads++
      return Promise.resolve(Response.json({ id: `att_${uploads}`, name: 'one.txt', size: 5, image: false }))
    }
    await actions.retryPending()
    expect(uploads).toBe(2)
    expect(files().every(file => file.status === 'ready')).toBe(true)

    // Nothing is waiting now, so a second reconnect uploads nothing again.
    await actions.retryPending()
    expect(uploads).toBe(2)
  })

  it('does nothing while composer input is blocked', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
    const { actions, files } = harness({ inputBlocked: () => true })

    actions.add([attachment()])
    await settle()
    expect(files()).toEqual([])
  })
})
