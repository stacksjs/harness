import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { fixtureGitHubCli } from '../packages/server/test/fixtures/github-cli'

const fixture = mkdtempSync(join(tmpdir(), 'harness-azure-issues-'))
const now = Date.parse('2026-11-27T18:00:00Z')
const databasePath = join(fixture, 'workspace.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const projects = [['GitHub notes', 'https://github.com/fixture/notes'],
  ['Azure notes', 'https://dev.azure.com/atlas/Field%20Notes/_git/Notebook'],
  ['Azure mirror', 'git@ssh.dev.azure.com:v3/atlas/Field%20Notes/Notebook']] as const
for (const [folder, remote] of projects) {
  const cwd = join(fixture, folder)
  mkdirSync(cwd)
  for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', remote]]) {
    const result = Bun.spawnSync(['git', ...args], { cwd })
    assert.ok(result.success, result.stderr.toString())
  }
}
const github = fixtureGitHubCli(fixture, { 'fixture/notes': { bare: join(fixture, 'GitHub notes', '.git') } })
const previousPath = process.env.PATH
const state = JSON.parse(readFileSync(github.state, 'utf8'))
state.issues = { 'fixture/notes': [{ number: 11, title: 'GitHub note', state: 'open', html_url: 'https://github.com/fixture/notes/issues/11',
  user: { login: 'fixture-user' }, created_at: '2026-11-13T00:00:00Z', updated_at: '2026-11-15T00:00:00Z' }] }
writeFileSync(github.state, JSON.stringify(state))
const azureFailure = join(fixture, 'azure-unavailable')
writeFileSync(join(github.bin, 'az'), `#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const opt = flag => argv[argv.indexOf(flag) + 1]
const output = data => process.stdout.write(JSON.stringify(data))
const fail = () => process.exit(1)
if (existsSync(${JSON.stringify(azureFailure)}) || opt('--organization') !== 'https://dev.azure.com/atlas'
  || opt('--detect') !== 'false' || process.env.AZURE_EXTENSION_USE_DYNAMIC_INSTALL !== 'no') fail()
const pullProject = '12345678-abcd-1111-aaaa-123456789000'
const pullRepo = '12345678-abcd-2222-bbbb-123456789000'
const workItem = (id, project = 'Field Notes') => ({ id, relations: [{ rel: 'ArtifactLink',
  url: 'vstfs:///Git/PullRequestId/' + encodeURIComponent(pullProject + '/' + pullRepo + '/14') }], fields: {
  'System.TeamProject': project, 'System.Title': id === 42 ? 'Restore field notes' : 'Archive the map',
  'System.State': id === 42 ? 'Doing' : 'Shipped', 'System.CreatedDate': '2026-11-01T00:00:00Z',
  'System.ChangedDate': '2026-11-20T00:00:00Z', 'System.CreatedBy': { displayName: 'Fixture Reporter' },
  'System.AssignedTo': { uniqueName: 'reviewer@example.test' }, 'System.Description': '<div>Restored &amp; ready</div><p>Keep the draft.</p>',
  'System.CommentCount': 2, 'System.Tags': 'Mobile; Offline',
} })
if (argv[0] === 'boards' && argv.slice(1, 3).join(' ') === 'work-item show') {
  const id = Number(opt('--id'))
  output(workItem(id, id === 99 ? 'Other Project' : 'Field Notes'))
} else if (argv[0] === 'repos' && argv.slice(1, 3).join(' ') === 'pr show' && opt('--id') === '14') {
  output({ pullRequestId: 14, title: 'Preserve the field draft', status: 'completed',
    repository: { name: 'Notebook', id: pullRepo, project: { name: 'Field Notes', id: pullProject } } })
} else if (argv[0] === 'devops' && opt('--route-parameters') === 'project=Field Notes') {
  const resource = opt('--resource')
  switch (resource) {
    case 'workitemtypes': output({ value: [{ states: [{ name: 'Shipped', category: 'Completed' }] }] }); break
    case 'wiql': {
      const { query } = JSON.parse(readFileSync(opt('--in-file'), 'utf8'))
      if (!query.includes("[System.TeamProject] = 'Field Notes'") || !argv.some(value => value.startsWith('$top='))) fail()
      output({ workItems: [{ id: query.includes("[System.State] IN ('Shipped')") ? 43 : 42 }] })
      break
    }
    case 'workitemsbatch': {
      const { ids } = JSON.parse(readFileSync(opt('--in-file'), 'utf8'))
      output({ value: ids.map(id => workItem(id)) })
      break
    }
    case 'comments': {
      if (!argv.includes('workItemId=42')) fail()
      const older = argv.includes('continuationToken=next-42')
      output({ continuationToken: older ? null : 'next-42', comments: [{
        id: older ? 1 : 2, workItemId: 42, text: older ? '<p>Earlier board note.</p>' : '<p>Latest board note.</p>',
        createdDate: '2026-11-20T00:00:00Z', createdBy: { displayName: 'Fixture Reviewer' },
      }] })
      break
    }
    default: fail()
  }
} else fail()
`, { mode: 0o700 })
process.env.PATH = [github.bin, previousPath].join(delimiter)
const startHost = (port = 0) => serve({ port, databasePath, resolveDriver: kind => ({
  kind,
  async probe() { return { status: 'ready' } },
  async create() { return {
    async *startTurn() {
      yield { type: 'assistant-delta', text: 'The issue reached the fixture provider.' } as const
      yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 } as const
    },
    async stop() {},
    async interrupt() {},
  } },
}) })
let host = await startHost()
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const browser = await engine.launch()
const errors: string[] = []
try {
  for (const [folder] of projects)
    await host.engine.dispatch({ id: folder, at: now, command: { type: 'workspace.register', path: join(fixture, folder), trusted: true } })
  const url = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' })
  await page.clock.setFixedTime(now)
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(15_000)
  const rows = () => page.locator('[data-issue-row]')
  const azureKey = 'azure-devops:dev.azure.com/atlas/field notes'
  const issueAddress = 'https://dev.azure.com/atlas/field%20notes/_workitems/edit/42'
  await page.goto(url + '/issues')
  assert.deepEqual((await rows().allTextContents()).map(row => row.match(/Restore field notes|GitHub note/u)?.[0]),
    ['Restore field notes', 'GitHub note'])
  await page.goto(url + '/issues?sort=created')
  assert.match(await rows().first().innerText(), /GitHub note/u)
  await page.goto(url + '/issues?' + new URLSearchParams({ repository: azureKey, state: 'closed' }))
  assert.match(await rows().first().innerText(), /Archive the map/u)
  await page.goto(url + '/issues')
  await rows().filter({ hasText: 'Restore field notes' }).click()
  const view = page.getByRole('link', { name: 'View on Azure DevOps' })
  assert.equal(await view.getAttribute('href'), issueAddress)
  await page.getByText('Restored & ready', { exact: false }).waitFor()
  await page.getByText('Latest board note.').waitFor()
  assert.equal(await page.getByRole('link', { name: 'Preserve the field draft #14' }).getAttribute('href'),
    'https://dev.azure.com/atlas/Field%20Notes/_git/Notebook/pullrequest/14')
  await page.getByRole('link', { name: 'Load older comments' }).click()
  await page.getByText('Earlier board note.').waitFor()
  await page.getByRole('link', { name: 'Latest comments' }).click()
  await page.getByText('Latest board note.').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Post comment' }).count(), 0)
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    assert.ok(await view.isVisible())
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (destination) await page.screenshot({ path: join(destination, 'azure-issue-' + width + 'x' + height + '.png') })
  }
  await page.getByRole('link', { name: 'Open as draft' }).click()
  await page.getByRole('button', { name: 'Open project draft' }).click()
  assert.equal(host.engine.current.sessions.size, 0)
  await page.locator('[data-draft-issue] a').waitFor()
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('The issue reached the fixture provider.').waitFor()
  const session = [...host.engine.current.sessions.values()][0]!
  assert.ok([derivedId('Azure notes'), derivedId('Azure mirror')].includes(session.workspaceId))
  const links = [{ tracker: 'azure-devops', host: 'dev.azure.com', repository: 'atlas/field notes', number: 42 }]
  assert.deepEqual(session.linkedIssues, links)
  const port = host.server.port
  host.stop()
  host = await startHost(port)
  assert.deepEqual(host.engine.current.sessions.get(session.id)?.linkedIssues, links)
  await page.goto(url + '/issues?' + new URLSearchParams({ selected: azureKey, issue: '99' }))
  await page.getByText('This work item is unavailable in the selected Azure DevOps project.').waitFor()
  writeFileSync(azureFailure, '')
  await page.goto(url + '/issues')
  await page.getByText('GitHub note', { exact: true }).waitFor()
  await page.getByText('Check the host CLI sign-in and project access.', { exact: false }).waitFor()
  assert.deepEqual(errors, [])
  console.log(engine.name() + ' ' + colorScheme + ': Azure Boards list, detail, comments, draft and restart passed')
}
finally {
  host.stop()
  await browser.close()
  process.env.PATH = previousPath
  rmSync(fixture, { recursive: true, force: true })
}
