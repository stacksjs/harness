import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { ProviderEvent } from '../packages/drivers/src/types'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const root = mkdtempSync(join(tmpdir(), 'harness-thread-mentions-'))
const databasePath = join(root, 'fixture.sqlite')
const projectPath = join(root, 'Release project')
const otherPath = join(root, 'Other profile')
const untrustedPath = join(root, 'Untrusted project')
for (const folder of [projectPath, otherPath, untrustedPath]) mkdirSync(folder)
writeFileSync(join(projectPath, 'Build checklist.md'), 'Workspace file to match the same query.\n')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const received: string[] = []
const sourceReply = 'The build needs a signed manifest before rollout.'
const foreignReply = 'Only the other profile has this fixture answer.'
const revokedReply = 'This fixture answer belongs to the former trusted project.'
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'codex',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn({ text }): AsyncIterable<ProviderEvent> {
        received.push(text)
        const reply = text === 'Build notes' ? sourceReply : text === 'Build notes from the other profile' ? foreignReply
          : text === 'Build notes from the revoked project' ? revokedReply : 'Reviewed thread context.'
        yield { type: 'assistant-delta', text: reply }
        yield { type: 'turn-complete', finalResponse: reply, tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async stop() {},
    }
  },
}) })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const browser = await engine.launch()

try {
  const at = 1770000000000
  const seed = async (key: string, command: Command) => {
    const id = 'mention-fixture-' + key
    await host.engine.dispatch({ id, at, command })
    return derivedId(id)
  }
  const profile = await seed('profile', { type: 'profile.create', name: 'Release team' })
  const foreignProfile = await seed('other-profile', { type: 'profile.create', name: 'Other team' })
  const workspace = await seed('workspace', { type: 'workspace.add', profileId: profile, path: projectPath })
  const foreignWorkspace = await seed('other-workspace', { type: 'workspace.add', profileId: foreignProfile, path: otherPath })
  const untrusted = await seed('untrusted', { type: 'workspace.add', profileId: profile, path: untrustedPath })
  await seed('trust', { type: 'workspace.trust', workspaceId: workspace, trusted: true })
  await seed('trust-other', { type: 'workspace.trust', workspaceId: foreignWorkspace, trusted: true })
  await seed('trust-before-revoke', { type: 'workspace.trust', workspaceId: untrusted, trusted: true })
  const source = await seed('source', { type: 'session.create', workspaceId: workspace, driverKind: 'codex' })
  const destination = await seed('destination', { type: 'session.create', workspaceId: workspace, driverKind: 'codex' })
  const foreign = await seed('foreign', { type: 'session.create', workspaceId: foreignWorkspace, driverKind: 'codex' })
  const hidden = await seed('hidden', { type: 'session.create', workspaceId: untrusted, driverKind: 'codex' })
  for (const [id, text] of [[source, 'Build notes'], [destination, 'Build request'], [foreign, 'Build notes from the other profile'], [hidden, 'Build notes from the revoked project']] as const) {
    await seed('turn-' + id, { type: 'session.turn.start', sessionId: id, text })
    await host.runtime.runTurn(id, host.engine.current.sessions.get(id)!.turns.at(-1)!.id, text)
  }
  await seed('revoke', { type: 'workspace.trust', workspaceId: untrusted, trusted: false })

  const base = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  await page.clock.setFixedTime(at)
  page.setDefaultTimeout(12000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(base + '/s/' + destination)
  const editor = page.getByRole('textbox', { name: 'Message', exact: true })
  const menu = page.getByRole('listbox', { name: 'Files and threads' })
  const conversation = page.getByRole('region', { name: 'Conversation' })
  const linked = `[Build notes](/s/${source})`
  await editor.fill('Review @Build')
  await menu.getByRole('option', { name: /Build notes/ }).waitFor()
  await menu.getByRole('option', { name: /Build checklist/ }).waitFor()
  assert.equal(await menu.getByRole('option').count(), 2)
  assert.equal(await menu.getByRole('option', { name: /Build request|other profile/ }).count(), 0)
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    const bounds = await menu.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height)
    if (output) await page.screenshot({ path: join(output, `file-and-thread-picker-${width}x${height}.png`), animations: 'disabled' })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await editor.press('ArrowDown')
  assert.equal(await menu.getByRole('option', { name: /Build checklist/ }).getAttribute('aria-selected'), 'true')
  await editor.press('ArrowUp')
  await editor.press('Enter')
  assert.equal(await editor.inputValue(), 'Review ' + linked + ' ')

  await page.reload()
  await page.waitForFunction(expected => document.querySelector('textarea[data-prompt]')?.value === expected, 'Review ' + linked + ' ')
  const prompt = 'Review ' + linked + ` and [different profile](/s/${foreign}). Untrusted [link](/s/${hidden}).`
  await editor.fill(prompt)
  await page.locator('[data-composer][data-session-online="true"] [data-send]:enabled').click()
  const sentLink = conversation.getByRole('link', { name: 'Build notes', exact: true })
  await sentLink.waitFor()
  await conversation.locator('[data-turn]').last().getByText('Reviewed thread context.', { exact: true }).waitFor()
  const submitted = received.at(-1)!
  assert.ok(submitted.startsWith(prompt + '\n\n<referenced_threads>'))
  assert.ok(submitted.includes(sourceReply))
  assert.ok(!submitted.includes(foreignReply))
  assert.ok(!submitted.includes(revokedReply))
  assert.equal(JSON.parse(submitted.split('\n').at(-2)!).length, 1)
  await page.reload()
  await sentLink.waitFor()
  if (output) await page.screenshot({ path: join(output, 'sent-thread-link-desktop.png'), animations: 'disabled' })
  await editor.focus()
  await editor.press('ArrowUp')
  assert.equal(await editor.inputValue(), prompt)
  await sentLink.click()
  await page.waitForURL(base + '/s/' + source)
  await conversation.getByText(sourceReply, { exact: true }).waitFor()

  const scope = await page.evaluate(({ profile, foreignProfile, destination }) => Promise.all([profile, foreignProfile].map(async id =>
    (await fetch(`/threads/search?mode=mention&q=build&session=${destination}&profile=${id}`)).json()
  )), { profile, foreignProfile, destination })
  assert.deepEqual(scope.map(({ results }) => results.map((row: { id: number }) => row.id)), [[source], []])

  const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, colorScheme, hasTouch: true, reducedMotion: 'reduce' })
  await phone.goto(base + '/?profile=' + profile + '&project=none')
  const phoneEditor = phone.getByRole('textbox', { name: 'Message', exact: true })
  await phoneEditor.fill('@Build')
  const phoneThread = phone.getByRole('listbox', { name: 'Threads', exact: true }).getByRole('option', { name: /Build notes/ })
  await phoneThread.waitFor()
  const bounds = await phoneThread.boundingBox()
  assert.ok(bounds && bounds.height >= 44 && bounds.x >= 0 && bounds.x + bounds.width <= 360)
  if (output) await phone.screenshot({ path: join(output, 'projectless-thread-picker-phone.png'), animations: 'disabled' })
  await phoneThread.tap()
  assert.equal(await phoneEditor.inputValue(), linked + ' ')
  assert.deepEqual(errors, [])
  console.log(`THREAD MENTIONS PASS ${engine.name()} ${colorScheme}`)
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
