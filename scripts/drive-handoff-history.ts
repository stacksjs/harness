/** Reproduce an omitted history read with installed Claude Code and a local model fixture. */
import type { DriverConfig, ProviderEvent } from '../packages/drivers/src/types'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { ClaudeDriver } from '../packages/drivers/src/claude'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const binaryPath = Bun.which('claude')
assert.ok(binaryPath, 'Install Claude Code for this drive.')
const root = mkdtempSync(join(tmpdir(), 'harness-handoff-history-'))
const databasePath = join(root, 'fixture.sqlite')
const projectPath = join(root, 'project')
const home = join(root, 'claude')
const omitted = 'A' + '🧪'.repeat(6000)
const firstText = omitted.slice(0, 1023)
const prompt = 'Recover the omitted history.'
const reply = 'Recovered the saved history through the tool.'
const calls: string[] = []
let messageCount = 0
let checkedPrompt = false
const model = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/v1/messages/count_tokens') return Response.json({ input_tokens: 100 })
    if (path !== '/v1/messages') return new Response(null, { status: 404 })
    const body = await request.json() as {
      model: string
      stream?: boolean
      messages: Array<{ content: string | Array<{ type: string, content?: unknown }> }>
      tools?: Array<{ name: string }>
    }
    const name = body.tools?.find(tool => tool.name.endsWith('__read_thread_history'))?.name
    const historyResults = body.messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
      .filter(block => block.type === 'tool_result').map(block => JSON.stringify(block.content))
    const result = historyResults.find(block => block.includes(firstText))
    const requestMessages = JSON.stringify(body.messages)
    const toolUse = name && !result && requestMessages.includes(prompt)
    if (toolUse) {
      assert.ok(requestMessages.includes('Recent omitted IDs: 1:reply.'))
      assert.ok(!requestMessages.includes(firstText))
      checkedPrompt = true
    }
    if (result) calls.push(result)
    const content = toolUse
      ? { type: 'tool_use', id: 'toolu_history_fixture', name, input: { itemId: '1:reply' } }
      : { type: 'text', text: result ? reply : 'The fixture has no history result yet.' }
    const stopReason = toolUse ? 'tool_use' : 'end_turn'
    const usage = { input_tokens: 100, output_tokens: 20 }
    const response = { id: 'msg_fixture_' + ++messageCount, role: 'assistant', type: 'message', model: body.model, content: [content], stop_reason: stopReason, stop_sequence: null, usage }
    if (!body.stream) return Response.json(response)
    const events = [
      { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: toolUse ? { ...content, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: toolUse ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } : { type: 'text_delta', text: content.text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  },
})
// The native CLI only sees the local model fixture and a disposable account directory.
Object.assign(process.env, { ANTHROPIC_API_KEY: 'fixture-api-key', ANTHROPIC_BASE_URL: model.url.origin, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', DISABLE_TELEMETRY: '1' })
delete process.env.ANTHROPIC_AUTH_TOKEN
delete process.env.CLAUDE_CODE_USE_BEDROCK
delete process.env.CLAUDE_CODE_USE_VERTEX
delete process.env.CLAUDE_CODE_USE_FOUNDRY
const configure = (config: DriverConfig) => ({ ...config, binaryPath, home })
const browserType = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const captures = process.env.HARNESS_SCREENSHOT_DIR
let host: Awaited<ReturnType<typeof serve>> | undefined
let browser: Awaited<ReturnType<typeof browserType.launch>> | undefined
try {
  mkdirSync(projectPath)
  if (captures) mkdirSync(captures, { recursive: true })
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  }
  host = await serve({
    port: 0,
    databasePath,
    resolveDriver: (kind) => {
      if (kind === 'claude') return { ...ClaudeDriver, probe: (config, options) => ClaudeDriver.probe(configure(config), options), create: config => ClaudeDriver.create(configure(config)) }
      if (kind !== 'codex') return null
      return {
        kind: 'codex',
        async probe() { return { status: 'ready' } },
        async create() {
          return {
            async *startTurn(): AsyncIterable<ProviderEvent> {
              yield { type: 'assistant-delta', text: omitted }
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            },
            async interrupt() {},
            async respondApproval() {},
            async stop() {},
          }
        },
      }
    },
  })
  const workspaceId = derivedId('history-project')
  const sessionId = derivedId('history-session')
  const at = 1770000000000
  await host.engine.dispatch({ id: 'history-project', at, command: { type: 'workspace.register', path: projectPath, trusted: true } })
  await host.engine.dispatch({ id: 'history-session', at, command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  browser = await browserType.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme, reducedMotion: 'reduce' })
  await page.clock.setFixedTime(at)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(20000)
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.locator('[data-prompt]').fill('Save a long response.')
  await page.locator('[data-send]').click()
  await page.getByText(omitted, { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
  await page.locator('[data-model-picker-trigger]').click()
  const picker = page.getByRole('dialog', { name: 'Agent and model' })
  await picker.getByRole('button', { name: /^Claude Code/u }).click()
  await picker.getByRole('button', { name: 'Provider default', exact: true }).click()
  await page.locator('[data-prompt]').fill(prompt)
  await page.locator('[data-send]').click()
  const handoff = page.locator('[data-turn="2"]')
  const approval = handoff.locator('[data-approval]').filter({ hasText: 'Read saved conversation history' })
  await approval.getByRole('button', { name: 'Allow', exact: true }).click()
  await handoff.getByText(reply, { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
  assert.ok(checkedPrompt && calls.length > 0)
  await page.reload()
  await handoff.getByText(reply, { exact: true }).waitFor()
  await handoff.getByText('Read saved conversation history', { exact: true }).first().waitFor()
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    await handoff.scrollIntoViewIfNeeded()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    if (captures) await page.screenshot({ path: join(captures, `handoff-history-${width}x${height}.png`), animations: 'disabled' })
  }
  assert.deepEqual(errors, [])
  console.log(`HANDOFF HISTORY DRIVE: PASS (${browserType.name()}, ${colorScheme})`)
}
finally {
  await browser?.close()
  host?.stop()
  model.stop(true)
  rmSync(root, { recursive: true, force: true })
}
