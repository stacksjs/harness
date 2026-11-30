import type { Command } from '../packages/contract/src/index'
import type { Driver } from '../packages/drivers/src/types'
import type { Browser, Locator } from 'playwright-core'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const dir = mkdtempSync(join(tmpdir(), 'harness-subagents-'))
const databasePath = join(dir, 'fixture.sqlite')
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const releaseWorker = Promise.withResolvers<void>()
const providerSessionId = 'native-subagent-fixture'
const task = { taskId: 'check-notes', providerSessionId, parentCallId: 'launch-notes' }
const driver: Driver = {
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn({ text }) {
        yield { type: 'session-bound', providerSessionId }
        if (text === 'Have a worker check the notes.') {
          yield { type: 'subagent-update', update: { ...task, kind: 'started', title: 'Check the workspace notes' } }
          yield { type: 'tool-call-begin', parentCallId: task.parentCallId, callId: 'read-notes', toolName: 'Read', args: {} }
          yield { type: 'subagent-delta', parentCallId: task.parentCallId, text: 'Worker found two headings.' }
          yield { type: 'tool-call-end', callId: 'read-notes', ok: true }
          await releaseWorker.promise
          yield { type: 'subagent-update', update: { ...task, kind: 'changed', status: 'completed', summary: 'Checked both headings.' } }
        }
        yield { type: 'assistant-delta', text: 'The parent has finished.' }
        yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() {},
      async interrupt() { releaseWorker.resolve() },
      async stop() { releaseWorker.resolve() },
    }
  },
}
const host = await serve({ port: 0, databasePath, resolveDriver: () => driver })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const at = 1770000000000
const dispatch = (id: string, command: Command) => host.engine.dispatchInternal({ id, at, command })
const sessionId = derivedId('subagent-thread')
const url = `http://127.0.0.1:${host.server.port}/s/${sessionId}`
let browser: Browser | undefined
try {
  await dispatch('subagent-project', { type: 'workspace.register', path: dir, trusted: true })
  await dispatch('subagent-thread', { type: 'session.create', workspaceId: derivedId('subagent-project'), driverKind: 'claude' })

  // Warm the SSR and CSS paths separately from the navigation timeout.
  assert.equal((await fetch(url)).status, 200)
  browser = await engine.launch({ timeout: 120_000 })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(90_000)
  await page.clock.setFixedTime(at)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url, { waitUntil: 'commit', timeout: 90_000 })
  await page.locator('[data-composer][data-session-online="true"]').waitFor()

  const agent = page.locator('[data-subagent-task="check-notes"]')
  const reply = agent.locator('[data-subagent-reply]')
  const childTool = page.locator('[data-tool-call="read-notes"][data-parent-tool-call="launch-notes"]')
  async function capture(state: string, target: Locator) {
    for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
      await page.setViewportSize({ width, height })
      await target.scrollIntoViewIfNeeded()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth))
      if (output) await page.screenshot({
        path: join(output, `${engine.name()}-${colorScheme}-subagent-${state}-${width}x${height}.png`),
        animations: 'disabled',
      })
    }
  }

  await page.locator('[data-prompt]').fill('Have a worker check the notes.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await agent.getByText('Running', { exact: true }).waitFor()
  await childTool.waitFor()
  await agent.locator('summary').click()
  await reply.waitFor()
  assert.match(await reply.textContent() ?? '', /Worker found two headings/)
  assert.equal(await page.locator('[data-response]').getByText('Worker found two headings.').count(), 0)
  await capture('running', agent)

  releaseWorker.resolve()
  await page.locator('[data-response]').getByText('The parent has finished.').waitFor()
  await agent.getByText('Completed', { exact: true }).waitFor()
  await page.reload({ waitUntil: 'commit' })
  await agent.getByText('Completed', { exact: true }).waitFor()
  assert.equal(await agent.count(), 1)
  await agent.locator('summary').click()
  await agent.getByText('Checked both headings.').waitFor()
  await capture('completed', agent)
  assert.deepEqual(errors, [])
  console.log(`${engine.name()} ${colorScheme}: subagent updates, child replies, tool ancestry and reload verified`)
}
finally {
  releaseWorker.resolve()
  await browser?.close()
  host.stop()
  rmSync(dir, { recursive: true, force: true })
}
