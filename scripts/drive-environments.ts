import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { environmentDescriptorPath } from '@harness/contract'
import { serve } from '../packages/server/src/server'

const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const directory = mkdtempSync(join(tmpdir(), 'harness-environments-'))

function fixtures(name: string): string {
  const path = join(directory, name + '.sqlite')
  using db = new Database(path)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT NOT NULL)')
  return path
}

const local = await serve({ port: 0, databasePath: fixtures('local') })
const remote = await serve({ port: 0, remote: true, databasePath: fixtures('remote'), localTokenPath: join(directory, 'token') })
const origin = 'http://127.0.0.1:' + local.server.port
const target = 'http://127.0.0.1:' + remote.server.port
const alternate = 'http://localhost:' + remote.server.port
const settings = origin + '/settings/environments'
const browser = await engine.launch()
try {
  const warmup = await local.server.fetch(new Request(settings))
  assert.ok(warmup.ok)
  await warmup.arrayBuffer()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(60_000)
  const newLink = async (address: string) => {
    const response = await fetch(target + '/pair/new', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + remote.access!.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ address }),
    })
    assert.equal(response.status, 200)
    return (await response.json()).link as string
  }
  await page.goto(settings + '#environmentState=' + crypto.randomUUID() + '&environment=' + crypto.randomUUID())
  await page.getByRole('alert').filter({ hasText: 'no matching request' }).waitFor()
  assert.equal(await page.locator('[data-saved-environment]').count(), 0)
  const input = page.getByRole('textbox', { name: 'Pairing link' })
  const review = page.getByRole('button', { name: 'Review pairing link' })
  await input.fill('https://example.invalid/pair#code=wrong')
  await review.click()
  await page.getByRole('alert').filter({ hasText: 'complete Harness pairing link' }).waitFor()
  for (const address of [target, alternate]) {
    const invitation = await newLink(address)
    await input.fill(invitation).catch(() => { throw new Error('Could not enter the fixture invitation.') })
    await review.click({ noWaitAfter: true })
    await page.getByText('After confirmation, return to ' + new URL(origin).host + ' to save this environment.').waitFor()
    assert.equal((await page.request.get(address + environmentDescriptorPath)).status(), 401)
    if (output && address === target)
      await page.screenshot({ path: join(output, 'consent.png'), mask: [page.getByLabel('Pairing code')], maskColor: '#72777f' })
    await page.getByRole('button', { name: 'Pair this device', exact: true }).click({ noWaitAfter: true })
    await page.waitForURL(settings)
    await page.getByRole('link', { name: address, exact: true }).waitFor()
    assert.equal((await page.request.get(address + environmentDescriptorPath)).status(), 200)
    assert.equal(await page.locator('[data-saved-environment]').count(), 1)
    const stored = await page.evaluate(() => JSON.stringify({ localStorage, sessionStorage }))
    assert.ok(!stored.includes(new URLSearchParams(new URL(invitation).hash.slice(1)).get('code')!), 'Pairing code stays out of the directory')
  }
  await page.reload()
  await page.getByRole('link', { name: target, exact: true }).waitFor()
  await page.getByRole('link', { name: alternate, exact: true }).waitFor()
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (output) await page.screenshot({ path: join(output, 'saved-' + viewport.width + 'x' + viewport.height + '.png') })
  }
  await page.getByRole('button', { name: 'Remove route ' + target, exact: true }).click()
  await page.getByRole('status').filter({ hasText: 'Route removed' }).waitFor()
  assert.equal(await page.getByRole('link', { name: target, exact: true }).count(), 0)
  assert.equal((await page.request.get(target + environmentDescriptorPath)).status(), 200)
  await page.getByRole('link', { name: alternate, exact: true }).click()
  await page.waitForURL(alternate + '/')
  await page.locator('[data-harness-shell]').waitFor()
  console.log('PASS', engine.name(), colorScheme, 'enrollment, verified route grouping, reload, removal and navigation')
}
finally {
  await browser.close()
  local.stop()
  remote.stop()
  rmSync(directory, { recursive: true, force: true })
}
