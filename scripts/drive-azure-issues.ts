import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { fixtureAzureCli, fixtureAzureCommentRequests } from '../packages/server/test/fixtures/azure-cli'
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
const azure = fixtureAzureCli(github.bin, fixture)
const { azureFailure, historyFailure, commentState, commentResponseFailure, commentDenied, viewerState, itemState, itemDenied, itemRace, itemResponseFailure } = azure
const restoreAzure = fixtureAzureCommentRequests(azure, process.env.HARNESS_BROWSER === 'webkit')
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
  page.setDefaultTimeout(45_000)
  page.setDefaultNavigationTimeout(60_000)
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
  const timeline = page.locator('[data-issue-comments]')
  const activity = timeline.locator('article, [data-issue-event]')
  const latest = (await activity.allTextContents()).map(text => text.replace(/\s+/gu, ' ').trim())
  assert.equal(latest.length, 9)
  for (const [index, text] of ['changed status to Doing', 'Latest board note.', 'closed the work item as Shipped',
    'renamed the work item to Restore field notes', 'reopened the work item as Doing',
    'removed label Draft', 'added label Mobile', 'unassigned Sam', 'assigned Riley'].entries())
    assert.ok(latest[index]?.includes(text), latest.join(' | '))
  assert.ok(latest.every(text => !text.includes('Other project event') && !text.includes('9999')))
  assert.equal(await page.getByRole('link', { name: 'Preserve the field draft #14' }).getAttribute('href'),
    'https://dev.azure.com/atlas/Field%20Notes/_git/Notebook/pullrequest/14')
  const older = page.getByRole('link', { name: 'Load older comments' })
  const originalAddress = page.url()
  const currentComment = page.getByText('Latest board note.', { exact: true })
  await currentComment.evaluate(element => element.setAttribute('data-test-still-mounted', 'true'))
  await page.route('**/issues/activity?*', route => route.fulfill({ status: 503 }), { times: 1 })
  await page.setViewportSize({ width: 390, height: 844 })
  await older.focus()
  await older.press('Enter')
  await page.getByText('Could not load older comments. Try again.').waitFor()
  assert.equal(await activity.count(), 9)
  assert.ok(await older.evaluate(element => element === document.activeElement))
  await older.press('Enter')
  await page.getByText('Earlier board note.').waitFor()
  assert.equal(await currentComment.getAttribute('data-test-still-mounted'), 'true')
  assert.equal(page.url(), originalAddress)
  assert.equal(await activity.count(), 10)
  assert.match((await activity.first().textContent()) ?? '', /Earlier board note\./u)
  assert.equal(await page.getByText('changed status to Doing').count(), 1)
  assert.ok(await older.isHidden())
  assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /Earlier board note\./u)
  assert.ok(await activity.first().evaluate(element => {
    const bottom = element.getBoundingClientRect().bottom
    const composer = document.querySelector('[data-issue-comment-composer]')!.getBoundingClientRect()
    return bottom <= Math.min(innerHeight, composer.top)
  }))
  const composer = page.getByRole('form', { name: 'Issue comment' })
  const post = composer.getByRole('button', { name: 'Post comment' })
  const draft = composer.getByRole('textbox', { name: 'Add a comment' })
  assert.ok(await post.isEnabled())
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    assert.ok(await view.isVisible())
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (destination) await page.screenshot({ path: join(destination, 'azure-issue-' + width + 'x' + height + '.png') })
  }
  await draft.fill('Keep this comment if Azure denies the request.')
  writeFileSync(commentDenied, '')
  await post.click()
  await composer.getByText('This Azure DevOps account cannot comment on this issue.').waitFor()
  assert.equal(await draft.inputValue(), 'Keep this comment if Azure denies the request.')
  rmSync(commentDenied)
  await draft.fill('A **durable** note with `<angle brackets>`.')
  writeFileSync(commentResponseFailure, '')
  await post.click()
  const reconcile = composer.getByRole('button', { name: 'Check Azure DevOps' })
  await reconcile.waitFor()
  assert.equal(await draft.inputValue(), 'A **durable** note with `<angle brackets>`.')
  assert.equal(JSON.parse(readFileSync(commentState, 'utf8')).length, 1)
  if (destination) await page.screenshot({ path: join(destination, 'azure-comment-pending.png') })
  rmSync(commentResponseFailure)
  const port = host.server.port
  host.stop()
  host = await startHost(port)
  await reconcile.click()
  const saved = page.locator('#issue-comment-3')
  await saved.getByText('durable', { exact: true }).waitFor()
  assert.equal(await saved.locator('code').innerText(), '<angle brackets>')
  assert.match(page.url(), /#issue-comment-3$/u)
  await page.getByText('Comment posted to Azure DevOps.').waitFor()
  assert.equal(JSON.parse(readFileSync(commentState, 'utf8')).length, 1)
  await page.setViewportSize({ width: 1440, height: 900 })
  if (destination) await page.screenshot({ path: join(destination, 'azure-comment-confirmed.png') })

  await draft.fill('Keep this draft for the original account.')
  writeFileSync(viewerState, '89001234-abcd-1111-aaaa-123456789001')
  await post.click()
  await composer.getByText('The issue, project, account, or submitted comment changed.', { exact: false }).waitFor()
  assert.equal(await draft.inputValue(), 'Keep this draft for the original account.')
  assert.equal(JSON.parse(readFileSync(commentState, 'utf8')).length, 1)
  writeFileSync(viewerState, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
  await page.goto(originalAddress)
  await page.getByText('Sign in to Azure DevOps on this host to comment.').waitFor()
  assert.equal(await post.count(), 0)
  rmSync(viewerState)
  await page.goto(originalAddress)
  const edit = page.getByRole('link', { name: 'Edit title', exact: true })
  const text = page.locator('[data-issue-text-editor]')
  const save = text.getByRole('button', { name: 'Save', exact: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await edit.click()
  await text.getByRole('textbox', { name: 'Issue title' }).fill('Rename the field notes')
  if (destination) await page.screenshot({ path: join(destination, 'azure-title-edit.png') })
  writeFileSync(itemRace, '')
  await save.click()
  await text.getByText('Changed while saving', { exact: true }).waitFor()
  if (destination) await page.screenshot({ path: join(destination, 'azure-title-conflict.png') })
  await text.getByRole('button', { name: 'Keep my draft' }).click()
  await save.click()
  await page.getByRole('heading', { name: 'Rename the field notes', exact: true }).waitFor()
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, 102)

  await page.setViewportSize({ width: 1440, height: 900 })
  await rows().getByText('Rename the field notes', { exact: true }).waitFor()
  const editDescription = page.getByRole('link', { name: 'Edit description', exact: true })
  await editDescription.click()
  const body = text.getByRole('textbox', { name: 'Description', exact: true })
  assert.match(await body.inputValue(), /<div>Restored &amp; ready<\/div>/u)
  await body.fill('<p>Keep the <strong>HTML source</strong>.</p>')
  if (destination) await page.screenshot({ path: join(destination, 'azure-description-edit.png') })
  await text.getByRole('button', { name: 'Preview', exact: true }).click()
  await text.locator('[data-issue-text-preview]').getByText('Keep the HTML source.', { exact: true }).waitFor()
  writeFileSync(itemResponseFailure, '')
  await save.click()
  const checkEdit = text.getByRole('button', { name: 'Check Azure DevOps' })
  await checkEdit.waitFor()
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, 103)
  rmSync(itemResponseFailure)
  host.stop()
  host = await startHost(port)
  await checkEdit.click()
  await page.locator('[data-issue-markdown="description"]').getByText('Keep the HTML source.', { exact: true }).waitFor()
  const updatedItem = JSON.parse(readFileSync(itemState, 'utf8'))
  assert.equal(updatedItem.rev, 103)
  assert.equal(updatedItem.fields['System.Description'], '<p>Keep the <strong>HTML source</strong>.</p>')

  delete updatedItem.fields['System.Description']
  updatedItem.fields['System.WorkItemType'] = 'Bug'
  updatedItem.fields['Microsoft.VSTS.TCM.ReproSteps'] = 'Use **old** steps.'
  updatedItem.multilineFieldsFormat = { 'Microsoft.VSTS.TCM.ReproSteps': 'Markdown' }
  writeFileSync(itemState, JSON.stringify(updatedItem))
  await page.goto(originalAddress)
  await editDescription.click()
  assert.equal(await body.inputValue(), 'Use **old** steps.')
  await body.fill('Use **new** steps.')
  await save.click()
  await page.locator('[data-issue-markdown="description"] strong').getByText('new', { exact: true }).waitFor()
  const revisedBug = JSON.parse(readFileSync(itemState, 'utf8'))
  assert.equal(revisedBug.fields['Microsoft.VSTS.TCM.ReproSteps'], 'Use **new** steps.')
  assert.equal(revisedBug.fields['System.Description'], undefined)
  if (destination) await page.screenshot({ path: join(destination, 'azure-text-saved.png') })

  await edit.click()
  const titleDraft = text.getByRole('textbox', { name: 'Issue title' })
  await titleDraft.fill('Title while permission is revoked')
  writeFileSync(itemDenied, '')
  await save.click()
  await text.getByText('This Azure DevOps account cannot edit this issue.', { exact: true }).waitFor()
  assert.equal(await titleDraft.inputValue(), 'Title while permission is revoked')
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, revisedBug.rev)
  await page.goto(originalAddress)
  assert.equal(await edit.count(), 0)
  assert.equal(await editDescription.count(), 0)
  rmSync(itemDenied)
  await page.goto(originalAddress)
  const stateControl = page.locator('[data-issue-status-control]')
  const stateEditor = page.locator('#issue-status')
  const stateMenu = page.getByRole('form', { name: 'New issue status' })
  const ship = stateMenu.getByRole('button', { name: 'Shipped' })
  await page.setViewportSize({ width: 390, height: 844 })
  await stateControl.click()
  assert.deepEqual(await stateMenu.getByRole('button').allTextContents().then(labels => labels.map(label => label.trim())),
    ['Shipped', 'Needs follow-up'])
  if (destination) await page.screenshot({ path: join(destination, 'azure-state-editor-mobile.png') })
  await ship.focus()
  await page.keyboard.press('Escape')
  assert.equal(await stateMenu.isVisible(), false)
  assert.ok(await stateControl.evaluate(control => control.matches(':focus')))
  await stateControl.press('ArrowDown')
  assert.ok(await ship.evaluate(choice => choice.matches(':focus')))
  await page.keyboard.press('ArrowDown')
  assert.ok(await stateMenu.getByRole('button', { name: 'Needs follow-up' }).evaluate(choice => choice.matches(':focus')))
  const changed = { ...revisedBug, rev: revisedBug.rev + 1 }
  writeFileSync(itemState, JSON.stringify(changed))
  await ship.click()
  await stateEditor.getByText('The issue, project, account, or selection changed.', { exact: false }).waitFor()
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, changed.rev)

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(originalAddress)
  await stateControl.click()
  writeFileSync(itemDenied, '')
  await ship.click()
  await stateEditor.getByText('Azure DevOps does not allow this issue status change.').waitFor()
  assert.equal(await stateControl.count(), 0)
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, changed.rev)
  rmSync(itemDenied)

  await page.goto(originalAddress)
  await stateControl.click()
  if (destination) await page.screenshot({ path: join(destination, 'azure-state-editor.png') })
  writeFileSync(itemResponseFailure, String(changed.rev))
  await ship.click()
  const checkStatus = stateEditor.getByRole('button', { name: 'Check Azure DevOps' })
  await checkStatus.waitFor()
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, changed.rev + 1)
  rmSync(itemResponseFailure)
  host.stop()
  host = await startHost(port)
  await checkStatus.click()
  await stateControl.getByText('Shipped', { exact: true }).waitFor()
  assert.equal(await rows().filter({ hasText: revisedBug.fields['System.Title'] }).locator('[data-issue-state]').getAttribute('data-issue-state'), 'closed')
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, changed.rev + 1)
  if (destination) await page.screenshot({ path: join(destination, 'azure-state-saved.png') })
  await stateControl.click()
  await stateMenu.getByRole('button', { name: 'Doing' }).click()
  await stateControl.getByText('Doing', { exact: true }).waitFor()
  assert.equal(JSON.parse(readFileSync(itemState, 'utf8')).rev, changed.rev + 2)
  await page.getByRole('link', { name: 'Open as draft' }).click()
  await page.getByRole('button', { name: 'Open project draft' }).click()
  assert.equal(host.engine.current.sessions.size, 0)
  await page.locator('[data-draft-issue] a').waitFor()
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('The issue reached the fixture provider.').waitFor({ timeout: 45_000 })
  const session = [...host.engine.current.sessions.values()][0]!
  assert.ok([derivedId('Azure notes'), derivedId('Azure mirror')].includes(session.workspaceId))
  const links = [{ tracker: 'azure-devops', host: 'dev.azure.com', repository: 'atlas/field notes', number: 42 }]
  assert.deepEqual(session.linkedIssues, links)
  host.stop()
  host = await startHost(port)
  assert.deepEqual(host.engine.current.sessions.get(session.id)?.linkedIssues, links)
  writeFileSync(historyFailure, '')
  await page.goto(url + '/issues?' + new URLSearchParams({ selected: azureKey, issue: '42' }))
  await page.getByText('Latest board note.').waitFor()
  await page.getByText('Some Azure DevOps activity could not load. Refresh to try again.').waitFor()
  rmSync(historyFailure)
  await page.goto(url + '/issues?' + new URLSearchParams({ selected: azureKey, issue: '99' }))
  await page.getByText('This work item is unavailable in the selected Azure DevOps project.').waitFor()
  writeFileSync(azureFailure, '')
  await page.goto(url + '/issues')
  await page.getByText('GitHub note', { exact: true }).waitFor()
  await page.getByText('Check the host CLI sign-in and project access.', { exact: false }).waitFor()
  assert.deepEqual(errors, [])
  console.log(engine.name() + ' ' + colorScheme + ': Azure Boards list, detail, comment, text and state updates, recovery across restart, and linked draft passed')
}
finally {
  host.stop()
  await browser.close()
  process.env.PATH = previousPath
  restoreAzure()
  rmSync(fixture, { recursive: true, force: true })
}
