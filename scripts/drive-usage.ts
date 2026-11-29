import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const directory = mkdtempSync(join(tmpdir(), 'harness-usage-drive-'))
const databasePath = join(directory, 'fixture.sqlite')
const workspaces = ['Usage fixture', 'Other project']
for (const name of workspaces) mkdirSync(join(directory, name))
{
  using db = new Database(databasePath)
  db.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL,
      type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT);
    CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE,
      seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT);
  `)
}
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const fixtureClock = Math.floor(Date.now() / 86_400_000) * 86_400_000
const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
const resetAt = new Date(fixtureClock + 36 * 60 * 60 * 1000).toISOString()

const host = await serve({
  port: 0, databasePath, scratchDirectory: join(directory, 'scratch'), remote: true,
  localTokenPath: join(directory, 'local-token'),
  resolveDriver: kind => ({
    kind,
    async probe(_config, options) {
      if (!options?.includeUsage) return { status: 'ready' }
      return { status: 'ready', usage: { status: 'ready', windows: [
        { id: 'primary', label: 'Session', durationMinutes: 300, usedPercent: 42, resetsAt: resetAt },
        { id: 'secondary', label: 'Weekly', durationMinutes: 10080, usedPercent: 16, resetsAt: resetAt },
      ] } }
    },
    async create() { throw new Error('The usage drive must not start a provider turn.') },
  }),
})
const browser = await engine.launch()
try {
  const fixtures = [
    { driverKind: 'claude', model: 'fixture-a', tokensIn: 90, tokensOut: 10, cost: 375_000 },
    { driverKind: 'codex', model: 'fixture-b', tokensIn: 180, tokensOut: 20, cost: 0 },
  ] as const

  for (const [index, fixture] of fixtures.entries()) {
    const workspace = 'usage-workspace-' + index
    const session = 'usage-session-' + index
    const profile = 'usage-profile-' + index
    const workspaceId = derivedId(workspace)
    const sessionId = derivedId(session)
    const at = fixtureClock - (index + 1) * 86_400_000
    await host.engine.dispatch({ id: profile, at, command: { type: 'profile.create', name: workspaces[index] } })
    await host.engine.dispatch({ id: workspace, at, command: { profileId: derivedId(profile), type: 'workspace.register', path: join(directory, workspaces[index]), trusted: true } })
    await host.engine.dispatch({ id: session, at, command: { type: 'session.create', workspaceId, driverKind: fixture.driverKind, model: fixture.model } })
    await host.engine.dispatch({ id: session + '-turn', at, command: { type: 'session.turn.start', sessionId, text: 'Recorded usage fixture' } })
    await host.engine.dispatchInternal({
      id: session + '-finish', at, command: { type: 'thread.turn.complete', sessionId, turnId: 1,
        tokensIn: fixture.tokensIn, tokensOut: fixture.tokensOut, cost: fixture.cost },
    })
  }

  const base = 'http://127.0.0.1:' + host.server.port
  const workspace = '/s/' + derivedId('usage-session-0')
  const access = host.access!
  const pending = access.openPairing()
  const device = await access.redeem(pending.code, 'Usage fixture device')
  assert.ok(device.ok)
  assert.equal((await fetch(base + '/usage', { headers: { authorization: 'Bearer ' + device.token } })).status, 403)
  assert.equal((await fetch(base + '/usage', { method: 'POST', headers: { authorization: 'Bearer ' + access.localToken } })).status, 405)

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme,
    locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const usagePage = page.locator('[data-usage-page]')
  const total = usagePage.locator('[data-usage-total]')
  const metric = usagePage.getByRole('navigation', { name: 'Usage metric' })
  const shortcutsSection = () => page.locator('[data-usage-page] h1').waitFor()
  await page.goto(base + workspace + '?token=' + encodeURIComponent(access.localToken))
  await page.locator('[data-navigation-usage]').click()
  await page.waitForURL(url => url.pathname === '/usage' && url.searchParams.get('from') === workspace)
  await total.getByText('$0.375', { exact: true }).waitFor()
  await usagePage.getByText('1 of 2 turns had no recorded cost.', { exact: true }).waitFor()

  async function capture(mode: string) {
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height })
      await page.mouse.move(1, 1)
      assert.ok(await usagePage.evaluate(element => element.scrollWidth <= element.clientWidth))
      assert.ok(await usagePage.locator('select').evaluateAll(fields =>
        fields.every(field => field.getBoundingClientRect().height >= 44)), 'Usage filters have full-size touch targets.')
      if (destination) await page.screenshot({ path: join(destination, `usage-${mode}-${width}x${height}.png`), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 1440, height: 900 })
  }
  await capture('cost')
  await page.keyboard.press('t')
  await page.waitForURL(url => url.searchParams.get('metric') === 'tokens')
  await total.getByText('300', { exact: true }).waitFor()
  await capture('tokens')
  await usagePage.getByRole('link', { name: 'Day', exact: true }).click()
  const dayBreakdown = usagePage.getByRole('region', { name: 'Breakdown', exact: true })
  assert.equal(await dayBreakdown.getByRole('listitem').count(), 2)
  await usagePage.getByRole('link', { name: 'Model', exact: true }).click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+2' : 'Control+Shift+2')
  await page.waitForURL(url => url.searchParams.get('period') === '7')
  await usagePage.getByRole('link', { name: 'fixture-b', exact: true }).click()
  await total.getByText('200', { exact: true }).waitFor()
  await usagePage.getByRole('link', { name: 'Show all models' }).click()
  assert.equal((await page.locator('[data-usage-model]').count()), 1)
  await usagePage.getByLabel('Provider').selectOption('')
  await usagePage.getByRole('button', { name: 'Apply', exact: true }).click()
  await total.getByText('300', { exact: true }).waitFor()
  await usagePage.getByLabel('Profile').selectOption(String(derivedId('usage-profile-1')))
  await usagePage.getByRole('button', { name: 'Apply', exact: true }).click()
  await total.getByText('200', { exact: true }).waitFor()
  await usagePage.getByRole('link', { name: '24 hours', exact: true }).click()
  await usagePage.getByText('No completed turns in this period.').waitFor()

  await metric.getByRole('link', { name: 'Limits', exact: true }).click()
  await usagePage.getByRole('meter', { name: 'Codex (default) Session remaining' }).waitFor()
  assert.equal(await usagePage.locator('time').first().getAttribute('datetime'), resetAt)
  await capture('limits')
  await page.keyboard.press('Escape')
  await page.waitForURL(base + workspace)
  await page.locator('[data-navigation-usage][aria-keyshortcuts]').waitFor()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+U' : 'Control+U')
  await page.waitForURL(url => url.pathname === '/usage')
  await shortcutsSection()

  const noJs = await browser.newContext({ javaScriptEnabled: false, storageState: await context.storageState() })
  try {
    const lap = await noJs.newPage()
    await lap.goto(base + '/usage?metric=tokens&tz=UTC')
    await lap.locator('[data-usage-total]').getByText('300', { exact: true }).waitFor()
    await lap.getByLabel('Provider').selectOption('claude')
    await lap.getByRole('button', { name: 'Apply', exact: true }).click()
    await lap.locator('[data-usage-total]').getByText('100', { exact: true }).waitFor()
  }
  finally { await noJs.close() }
  assert.deepEqual(errors, [])
  if (destination) writeFileSync(join(destination, 'usage-manifest.json'), JSON.stringify({
    browser: engine.name(), version: browser.version(), os: release(), scheme, fixtureClock, viewports, resetAt,
  }, null, 2))
  console.log(`USAGE DRIVE: PASS (${engine.name()}, ${scheme})`)
}
finally {
  await browser.close()
  host.stop()
  rmSync(directory, { recursive: true, force: true })
}
