/**
 * Drive Harness with an installed Pi CLI and a loopback-only fixture model.
 *
 * HARNESS_PI_BINARY=/absolute/path/to/pi HARNESS_SCREENSHOT_DIR=/tmp/harness-pi \
 *   bun --config=/dev/null scripts/drive-pi.ts
 */
import type { Driver } from '../packages/drivers/src/types'
import type { ServeOptions } from '../packages/server/src/server'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { registry } from '../packages/drivers/src/registry'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/index'

const binary = process.env.HARNESS_PI_BINARY
if (!binary) throw new Error('Set HARNESS_PI_BINARY to an installed Pi executable.')

// Prevent the signed-out fixture from discovering ambient model credentials.
const hostEnvironment = new Set(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'SHELL', 'SystemRoot', 'USERPROFILE'])
for (const key of Object.keys(process.env)) {
  if (!hostEnvironment.has(key) && !key.startsWith('HARNESS_') && !key.startsWith('PLAYWRIGHT_')) delete process.env[key]
}

const root = await mkdtemp(join(tmpdir(), 'harness-pi-browser-'))
const project = join(root, 'project')
mkdirSync(project)
const marker = join(project, 'marker.txt')
const interruptedMarker = join(project, 'interrupted.txt')
const home = join(root, 'agent')
let endpointCalls = 0
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const body = await request.json()
    if (!String(request.url).endsWith('/chat/completions') || body.model !== 'scratch') {
      return new Response('Unexpected synthetic request', { status: 400 })
    }
    endpointCalls += 1
    const prompt = JSON.stringify(body.messages.findLast((message: { role: string }) => message.role === 'user')?.content ?? '')
    const continuing = prompt.includes('Continue after Stop.')
    const end = continuing || body.messages.at(-1)?.role === 'tool'
    const delta = end
      ? { role: 'assistant', content: continuing ? 'Continued on Pi.' : 'Fixture done.' }
      : { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + endpointCalls, type: 'function',
        function: { name: 'write', arguments: JSON.stringify({
          path: prompt.includes('Wait for approval before Stop.') ? interruptedMarker : marker,
          content: 'verified private fixture',
        }) } }] }
    const frame = (value: object, finishReason: string | null) => ({ id: 'completion-fixture', model: 'scratch', object: 'chat.completion.chunk',
      created: 1, choices: [{ index: 0, delta: value, finish_reason: finishReason }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })
    return new Response('data: ' + JSON.stringify(frame(delta, null)) + '\n\n' +
      'data: ' + JSON.stringify(frame({}, end ? 'stop' : 'tool_calls')) + '\n\n' +
      'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  },
})

await Bun.write(join(home, 'models.json'), JSON.stringify({
  providers: { 'local-fixture': { baseUrl: server.url + 'v1', api: 'openai-completions', apiKey: 'synthetic-fixture',
    models: [{ id: 'scratch', name: 'Fixture', input: ['text'], reasoning: true, contextWindow: 8000,
      maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } },
}))

const signedOut = join(root, 'signed-out')
const dbPath = join(root, 'test.sqlite')
{
  using db = new Database(dbPath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT)')
  db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT)')
}
// Use the real registered adapter and two isolated Pi accounts. Other installed
// providers are irrelevant to this drive and may hold host credentials.
const driver: Driver = {
  ...registry.pi,
  probe: (config, options) => registry.pi.probe({ ...config, binaryPath: config.binaryPath ?? binary, home: config.home ?? signedOut }, options),
}
const options: ServeOptions = { port: 0, databasePath: dbPath, resolveDriver: kind => kind === 'pi' ? driver : null }
let host = await serve(options)
const at = 1770000000000
const profile = derivedId('pi-fixture-profile')
const workspace = derivedId('pi-fixture-workspace')
const browserName = process.env.HARNESS_BROWSER === 'webkit' ? 'webkit' : 'chromium'
const browser = await (browserName === 'webkit' ? webkit : chromium).launch()
const viewport = { width: 1280, height: 800 }
const appearances = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const captureDir = process.env.HARNESS_SCREENSHOT_DIR
if (captureDir) mkdirSync(captureDir, { recursive: true })
const page = await browser.newPage({ viewport, colorScheme: appearances, hasTouch: true })
const shot = (name: string) => captureDir && page.screenshot({ path: join(captureDir, name + '.png'), animations: 'disabled' })
const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
const sizes = async (label: string) => {
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(100)
    const horizontal = await page.evaluate(() => (document.scrollingElement?.scrollWidth ?? 0) > innerWidth)
    assert.equal(horizontal, false, label + ' horizontally overflows at ' + width)
    await shot(label + '-' + width + 'x' + height)
  }
}
const settingsUrl = () => 'http://127.0.0.1:' + host.server.port + '/settings/providers?from=/?workspace=' + workspace
const picker = page.getByRole('dialog', { name: 'Agent and model' })
const message = page.getByRole('textbox', { name: 'Message', exact: true })
const writePrompt = 'Please write the harmless fixture marker.'
const reply = 'Fixture done.'
const errors: string[] = []
page.on('pageerror', error => errors.push(error.message))
try {
  await host.engine.dispatch({ id: 'pi-fixture-profile', at, command: { type: 'profile.create', name: 'Pi parity' } })
  await host.engine.dispatch({ id: 'pi-fixture-workspace', at, command: { type: 'workspace.add', profileId: profile, path: project } })
  await host.engine.dispatch({ id: 'pi-fixture-trust', at, command: { type: 'workspace.trust', workspaceId: workspace, trusted: true } })
  {
    using db = new Database(dbPath)
    db.query('INSERT INTO provider_instances (id, profile_id, driver_kind, binary_path, resolved_home, config) VALUES (?, ?, ?, ?, ?, ?)')
      .run(1, profile, 'pi', binary, home, JSON.stringify({ name: 'Work' }))
  }
  await page.goto(settingsUrl())
  await page.locator('[data-agent-row="pi"]').getByRole('button', { name: 'Open Pi', exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('Use /login in Pi to connect a model provider.').waitFor()
  await page.getByRole('list', { name: 'Project provider accounts' }).getByText('Pi · Work', { exact: true }).waitFor()
  await sizes('providers')

  await page.setViewportSize(viewport)
  await page.goto('http://127.0.0.1:' + host.server.port + '/?workspace=' + workspace)
  await page.locator('[data-model-picker-trigger]').click()
  await picker.getByRole('button', { name: 'Pi · Work', exact: true }).click()
  await picker.locator('[data-draft-model-option]').filter({ hasText: 'Fixture' }).click()
  await picker.locator('[data-draft-model-options]').getByRole('button', { name: 'High', exact: true }).click()
  await sizes('model-picker')
  const done = picker.getByRole('button', { name: 'Done', exact: true })
  assert.ok((await done.boundingBox())!.height >= 44)
  await done.click()
  await message.fill(writePrompt)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.waitForURL(url => /^\/s\/\d+$/u.test(url.pathname))
  const sessionId = Number(new URL(page.url()).pathname.slice(3))
  const deny = page.locator('[data-deny]:visible')
  await deny.waitFor({ timeout: 15000 })
  assert.match(await page.locator('[data-approval-detail]:visible').innerText(), /marker\.txt/u)
  await shot('approval-phone')
  assert.equal(existsSync(marker), false)
  await deny.click()
  await page.getByText(reply, { exact: true }).waitFor()
  const persisted = host.engine.current.sessions.get(sessionId)!
  assert.equal(persisted.providerInstanceId, 1)
  assert.equal(persisted.model, 'local-fixture/scratch')
  assert.equal(persisted.reasoningEffort, 'high')
  const native = persisted.providerSessionId
  assert.ok(existsSync(native))
  assert.equal(existsSync(marker), false)

  host.stop()
  host = await serve(options)
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + sessionId)
  await page.getByText(reply, { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-model-picker-label]')?.textContent?.includes('High'))
  await message.fill('Write it once more.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.locator('[data-approve]:visible').click({ timeout: 15000 })
  await page.getByText(reply, { exact: true }).nth(1).waitFor()
  assert.equal(await readFile(marker, 'utf8'), 'verified private fixture')
  assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, native)
  assert.equal(endpointCalls, 4)

  await message.fill('Wait for approval before Stop.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await deny.waitFor()
  assert.match(await page.locator('[data-approval-detail]:visible').innerText(), /interrupted\.txt/u)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await deny.waitFor({ state: 'hidden' })
  await message.fill('Continue after Stop.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Continued on Pi.', { exact: true }).waitFor()
  assert.equal(existsSync(interruptedMarker), false)
  assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, native)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ browserName, appearances, checks: ['signed-out', 'catalog selection', 'reasoning', 'deny', 'restart and resume', 'allow', 'stop and continue'], endpointCalls }))
}
finally {
  await browser.close()
  host.stop()
  server.stop(true)
  await rm(root, { recursive: true, force: true })
}
