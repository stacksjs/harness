import { emptyState } from '@harness/engine'
import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { respondWorkflows } from '../src/workflows/http'
import { WorkflowRunner } from '../src/workflows/runner'
import { requestedDefinitionSource, workflowWorkspace } from '../src/workflows/workspace'

const body = `export default {
  name: 'report', version: 2, run: input => input,
  schedules: [{ id: 'minute', profile: 1, everyMs: 60000 }],
}
`

it('reads the source the host loaded for a workflow and refuses anything else', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-definition-source-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, body)
  const state = emptyState()
  state.profiles.set(1, { id: 1, name: 'Profile 1', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })
  let runner: WorkflowRunner | undefined
  try {
    runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), () => state)
    const read = await runner.definitionSource('report')
    expect(read).toMatchObject({ workflow: 'report', file: 'report.ts', source: body, changed: false })
    expect('revision' in read && read.revision).toMatch(/^[\da-f]{64}$/u)
    expect(await runner.definitionSource('absent')).toEqual({ error: 'missing' })
    expect(await runner.definitionSource('not a name')).toEqual({ error: 'invalid' })
    expect(await runner.definitionSource(7)).toEqual({ error: 'invalid' })

    const url = (query: string) => new URL('http://127.0.0.1/workflows/source' + query)
    const get = (query: string) => respondWorkflows(runner!, 1, new Request(url(query)), url(query))
    expect((await get('?workflow=report')).status).toBe(200)
    expect(await (await get('?workflow=report')).json()).toMatchObject({ file: 'report.ts' })
    expect((await get('?workflow=absent')).status).toBe(404)
    expect((await get('?workflow=not a name')).status).toBe(400)
    expect((await get('')).status).toBe(400)
    // A read is a GET, like the other workflow reads beside it.
    const post = new Request(url('?workflow=report'), { method: 'POST' })
    expect((await respondWorkflows(runner, 1, post, url('?workflow=report'))).status).toBe(405)

    // Bun keeps a module it has resolved, so the host still runs what it loaded.
    // An edit reads back as changed, against the revision that is still in force.
    writeFileSync(file, body + '// reviewed\n')
    const edited = await runner.definitionSource('report')
    expect(edited).toMatchObject({ changed: true, source: body + '// reviewed\n' })
    expect('revision' in edited && edited.revision).toBe('revision' in read ? read.revision : '')
    expect((await get('?workflow=report')).status).toBe(200)
    // Putting the file back as it was settles the notice again.
    writeFileSync(file, body)
    expect(await runner.definitionSource('report')).toMatchObject({ changed: false })

    // The file going away is told apart from a workflow this host never had.
    rmSync(file)
    expect(await runner.definitionSource('report')).toEqual({ error: 'unreadable' })
    expect((await get('?workflow=report')).status).toBe(409)
  }
  finally {
    runner?.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('opens one definition’s source on the Definitions page and closes it again', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-definition-page-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, body)
  const state = emptyState()
  state.profiles.set(1, { id: 1, name: 'Profile 1', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })
  let runner: WorkflowRunner | undefined
  try {
    runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), () => state)
    const query = (values: Record<string, string>) => new URLSearchParams({ view: 'workspace', profile: '1', ...values })

    // The source is asked for only on the page that shows it.
    expect(requestedDefinitionSource(query({ source: 'report' }))).toBe('')
    expect(requestedDefinitionSource(query({ page: 'definitions', source: 'report' }))).toBe('report')
    expect(requestedDefinitionSource(query({ page: 'definitions', source: 'not a name' }))).toBe('')
    expect(requestedDefinitionSource(query({ page: 'definitions' }))).toBe('')

    const closed = workflowWorkspace(runner, state, 1, query({ page: 'definitions' }))
    expect(closed.definitionSource).toBeNull()
    expect(closed.definitions[0]).toMatchObject({ file: 'report.ts', sourceOpen: false })
    // Closed, the link opens this definition; open, it closes it again.
    expect(closed.definitions[0]?.sourceHref).toContain('source=report')

    const asked = query({ page: 'definitions', source: 'report' })
    const open = workflowWorkspace(runner, state, 1, asked, undefined, await runner.definitionSource('report'))
    expect(open.definitionSource).toMatchObject({ source: body, message: '', state: 'loaded',
      note: 'Editing the file takes effect when the host restarts.' })
    expect(open.definitions[0]).toMatchObject({ sourceOpen: true })
    expect(open.definitions[0]?.sourceHref).not.toContain('source=')

    // An edited file is named as changed, so the page does not promise the host
    // is running what the reader is looking at.
    writeFileSync(file, body + 'export const note = 1\n')
    const drifted = workflowWorkspace(runner, state, 1, asked, undefined, await runner.definitionSource('report'))
    expect(drifted.definitionSource).toMatchObject({ state: 'changed',
      note: 'This file has changed since the host loaded it. The host still runs the revision above, so restart it to pick the edit up.' })

    const gone = workflowWorkspace(runner, state, 1, asked, undefined, { error: 'unreadable' })
    expect(gone.definitionSource).toMatchObject({ workflow: 'report', source: '', state: '', note: '', message: 'The file could not be read. Check it is still on the host.' })
  }
  finally {
    runner?.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})
