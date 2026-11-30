import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { fixtureGitHubCli } from '../packages/server/test/fixtures/github-cli'

const fixture = mkdtempSync(join(tmpdir(), 'harness-linear-issues-'))
const databasePath = join(fixture, 'workspace.sqlite')
const now = Date.parse('2026-11-27T18:00:00Z')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const linearFolder = join(fixture, 'Field notes')
const forgeFolder = join(fixture, 'Forge notes')
mkdirSync(linearFolder)
mkdirSync(forgeFolder)
for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/fixture/notes']]) {
  const result = Bun.spawnSync(['git', ...args], { cwd: forgeFolder })
  assert.ok(result.success, result.stderr.toString())
}
const github = fixtureGitHubCli(fixture, { 'fixture/notes': { bare: join(forgeFolder, '.git') } })
const state = JSON.parse(readFileSync(github.state, 'utf8'))
state.issues = { 'fixture/notes': [{ number: 11, title: 'GitHub marker', state: 'open', html_url: 'https://github.com/fixture/notes/issues/11',
  user: { login: 'fixture-user' }, created_at: '2026-11-20T00:00:00Z', updated_at: '2026-11-22T00:00:00Z' }] }
writeFileSync(github.state, JSON.stringify(state))
const previousPath = process.env.PATH
process.env.PATH = [github.bin, previousPath].join(delimiter)
const secret = 'lin_api_fixtureCredential573'
const credentialFile = join(fixture, 'linear-key')
writeFileSync(credentialFile, secret + '\n', { mode: 0o600 })
const previousFetch = globalThis.fetch
const address = 'https://linear.app/atlas/issue/ENG-42/restore-the-marker'
const source = 'linear:linear.app/atlas/eng'
const issue = { identifier: 'ENG-42', number: 42, title: 'Restore the Linear marker', url: address,
  createdAt: '2026-11-12T00:00:00Z', updatedAt: '2026-11-26T00:00:00Z', state: { name: 'In progress', type: 'started' },
  team: { key: 'ENG' }, creator: { displayName: 'Kara' }, assignee: { email: 'riley@example.test' },
  labels: { nodes: [{ name: 'Trace', color: '#123456' }] }, description: 'Mirror the **field marker** before publishing.' }
const queries: Record<string, unknown>[] = []
let rejected = false
let wrongOrganization = false
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input) !== 'https://api.linear.app/graphql') return previousFetch(input, init)
  assert.equal(new Headers(init?.headers).get('authorization'), secret)
  assert.equal(init?.redirect, 'error')
  const { query, variables } = JSON.parse(String(init?.body))
  queries.push(variables)
  if (rejected) return Response.json({ errors: [{ message: secret }] }, { status: 403 })
  const organization = { urlKey: wrongOrganization ? 'another-workspace' : 'atlas' }
  if (query.includes('HarnessLinearViewer')) return Response.json({ data: { organization, viewer: { id: 'viewer' } } })
  if (query.includes('HarnessLinearIssues')) {
    assert.equal(variables.filter.team.key.eq, 'ENG')
    const issueRows = variables.after ? [issue] : [{ ...issue, identifier: 'OPS-42', team: { key: 'OPS' }, url: 'https://linear.app/atlas/issue/OPS-42' }]
    return Response.json({ data: { organization, issues: { nodes: issueRows,
      pageInfo: { hasNextPage: !variables.after, endCursor: 'more' } } } })
  }
  assert.equal(variables.id, 'ENG-42')
  const older = variables.before === 'previous'
  return Response.json({ data: { organization, issue: { ...issue, comments: { nodes: [{
    id: '9caba813-1ecf-437a-93bb-debbaa1decac', createdAt: '2026-11-14T00:00:00Z',
    body: older ? 'Earlier Linear note.' : 'Latest **Linear note**.', user: { displayName: 'Riley' },
  }], pageInfo: { hasPreviousPage: !older, startCursor: 'previous' } } } } })
}, { preconnect: previousFetch.preconnect })
const oldBindings = process.env.HARNESS_LINEAR_TEAMS
const startHost = (port = 0) => serve({ port, databasePath, resolveDriver: kind => ({
  kind,
  async probe() { return { status: 'ready' } },
  async create() { return {
    async *startTurn() {
      yield { type: 'assistant-delta', text: 'Linear context reached the fixture provider.' } as const
      yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 } as const
    },
    async stop() {},
    async interrupt() {},
  } },
}) })
let host = await startHost()
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const browser = await engine.launch()
try {
  for (const path of [linearFolder, forgeFolder])
    await host.engine.dispatch({ id: path, at: now, command: { type: 'workspace.register', path, trusted: true } })
  const project = host.engine.current.workspaces.get(derivedId(linearFolder))!
  assert.ok(project?.trusted)
  process.env.HARNESS_LINEAR_TEAMS = JSON.stringify([{
    profileId: project.profileId, workspaceId: project.id, organization: 'atlas', team: 'ENG', credentialFile,
  }])
  const url = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.clock.setFixedTime(now)
  await page.goto(url + '/issues')
  const rows = page.locator('[data-issue-row]')
  assert.match(await rows.first().innerText(), /Restore the Linear marker/u)
  await page.goto(url + '/issues?sort=created')
  assert.match(await rows.first().innerText(), /GitHub marker/u)
  await page.goto(url + '/issues?' + new URLSearchParams({ repository: source, q: 'ENG-42', involvement: 'assigned', label: 'Trace', assignee: 'riley@example.test' }))
  assert.match(await rows.first().innerText(), /ENG-42/u)
  assert.ok(queries.some(query => String(JSON.stringify(query.filter)).includes('"eq":"viewer"') && String(JSON.stringify(query.filter)).includes('riley@example.test')))
  await rows.filter({ hasText: 'Restore the Linear marker' }).click()
  await page.getByText('In progress', { exact: true }).waitFor()
  assert.equal(await page.getByRole('link', { name: 'View on Linear' }).getAttribute('href'), address)
  await page.getByText('field marker', { exact: true }).waitFor()
  await page.getByText('Linear note', { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Older comments' }).click()
  await page.getByText('Earlier Linear note.', { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Latest comments' }).click()
  assert.equal(await page.getByRole('button', { name: 'Post comment' }).count(), 0)
  const draft = page.getByRole('link', { name: 'Open as draft' })
  const draftLink = new URL((await draft.getAttribute('href'))!, url)
  assert.equal(draftLink.searchParams.get('issue'), address)
  const matched = await page.request.get(url + '/prompt-link/project?' + new URLSearchParams({ repo: source, profile: String(project.profileId) }))
  assert.equal((await matched.json()).project.id, project.id)
  const selectedUrl = page.url()
  const destination = process.env.HARNESS_SCREENSHOT_DIR
  if (destination) mkdirSync(destination, { recursive: true })
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    assert.ok(await draft.isVisible())
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (destination) await page.screenshot({ path: join(destination, 'linear-' + width + 'x' + height + '.png') })
  }
  assert.ok(!(await page.content()).includes(secret))
  assert.ok(!(await page.content()).includes(credentialFile))
  await draft.click()
  await page.getByRole('button', { name: 'Open project draft' }).click()
  await page.locator('[data-draft-issue] a').filter({ hasText: /^ENG-42$/u }).waitFor()
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Linear context reached the fixture provider.').waitFor()
  const session = [...host.engine.current.sessions.values()][0]!
  assert.equal(session.workspaceId, project.id)
  const links = [{ tracker: 'linear', host: 'linear.app', repository: 'atlas/eng', number: 42 }]
  assert.deepEqual(session.linkedIssues, links)
  const port = host.server.port
  host.stop()
  host = await startHost(port)
  assert.deepEqual(host.engine.current.sessions.get(session.id)?.linkedIssues, links)
  rejected = true
  await page.goto(url + '/issues')
  await page.getByText('The Linear account could not read this team.', { exact: false }).waitFor()
  assert.match(await rows.first().innerText(), /GitHub marker/u)
  rejected = false
  wrongOrganization = true
  await page.goto(selectedUrl)
  await page.locator('[data-issue-detail]').getByText('The Linear account belongs to a different workspace.', { exact: true }).waitFor()
  assert.ok(!(await page.content()).includes('Mirror the'))
  assert.deepEqual(errors, [])
  console.log(`Linear Issues passed in ${engine.name()} ${colorScheme}`)
}
finally {
  globalThis.fetch = previousFetch
  if (previousPath === undefined) delete process.env.PATH
  else process.env.PATH = previousPath
  if (oldBindings === undefined) delete process.env.HARNESS_LINEAR_TEAMS
  else process.env.HARNESS_LINEAR_TEAMS = oldBindings
  await browser.close()
  host.stop()
  rmSync(fixture, { recursive: true, force: true })
}
