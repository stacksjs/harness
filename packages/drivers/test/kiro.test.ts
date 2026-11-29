import type { ProviderEvent } from '../src/types'
import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runConformance } from '../src/conformance'
import { KiroDriver } from '../src/kiro'

const fixture = `
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2).join(' ')
const home = process.env.HOME
const account = await Bun.file(join(home, 'account.json')).json()
const record = entry => appendFileSync(join(home, 'calls.jsonl'), JSON.stringify(entry) + '\\n')
record(args)

if (args === '--version') console.log('kiro-cli 2.27.0')
else if (args === 'whoami --format json') {
  if (account === 'signed-out') {
    console.log('{"account":null}')
    process.exitCode = 1
  }
  else if (account === 'broken') {
    console.log('Could not read the account')
    process.exitCode = 1
  }
  else console.log('{"accountType":"IdentityCenter","email":"fixture@example.invalid"}\\nProfile: fixture')
}
else if (args === 'chat --list-models --format json') {
  if (!account.models) throw new Error('Catalog was called without a signed-in account')
  console.log(JSON.stringify(account))
}
else if (args === 'acp --agent-engine=v3 --auth-method=cli') {
  const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }))
  const sessionId = 'kiro-native-fixture'
  const chunk = text => send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
  } } })
  const success = id => send({ id, result: { stopReason: 'end_turn' } })
  let promptId
  let activeModel = 'auto'
  let activeEffort = 'medium'
  const configOptions = () => [
    { id: 'model', type: 'select', currentValue: activeModel },
    { id: 'effortLevel', type: 'select', currentValue: activeEffort, options: [
      { value: 'medium' },
      { group: 'More', options: [{ value: 'high' }, { value: 'xhigh' }] },
    ] },
  ]
  const advertise = () => send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'config_option_update', configOptions: configOptions(),
  } } })
  createInterface({ input: process.stdin }).on('line', (line) => {
    const frame = JSON.parse(line)
    const { id, method, params, result } = frame
    record(frame)
    if (method === 'initialize') {
      const extensionMethods = account.compaction ? ['_kiro/session/compact'] : []
      send({ id, result: { protocolVersion: 1, agentCapabilities: { _meta: { kiro: { extensionMethods } } } } })
    }
    else if (method === 'session/new') {
      if (account.cloudConfig) {
        send({ method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: 'fixture-tool', status: 'in_progress',
          _meta: { kiro: { toolId: 'fetch_cloud_config' } },
          rawInput: { private: 'fixture account configuration' },
        } } })
      }
      send({ id, result: { sessionId, ...(account.reasoning ? { configOptions: configOptions() } : {}) } })
    }
    else if (method === 'session/load' && params.sessionId === sessionId) {
      chunk('history already shown')
      send({ id, result: {} })
    }
    else if (method === 'session/load') send({ id, error: { code: -32602, message: 'Unknown conversation' } })
    else if (method === 'session/set_config_option') {
      if (account.reasoning && params.configId === 'model') {
        send({ id, result: {} })
        setTimeout(() => {
          activeModel = params.value
          activeEffort = 'medium'
          advertise()
        }, 70)
      }
      else if (account.reasoning && params.configId === 'effortLevel') {
        if (account.reasoning === 'reject') send({ id, error: { code: -32602, message: 'Effort unavailable' } })
        else {
          activeEffort = params.value
          send({ id, result: { configOptions: configOptions() } })
        }
      }
      else send({ id, result: {} })
    }
    else if (method === '_kiro/session/compact' && params.sessionId === sessionId) {
      chunk('private compaction summary')
      if (account.compaction !== 'wait') send({ id, result: { success: account.compaction === 'confirmed' } })
    }
    else if (method === 'session/prompt') {
      if (account.cloudConfig) {
        const toolUpdate = update => send({ method: 'session/update', params: { sessionId, update: {
          toolCallId: 'fixture-tool', ...update,
        } } })
        toolUpdate({ sessionUpdate: 'tool_call_content_chunk', content: [{ type: 'text', text: 'private fixture' }] })
        toolUpdate({ sessionUpdate: 'tool_call_update', status: 'completed' })
        toolUpdate({ sessionUpdate: 'tool_call', status: 'in_progress', title: 'Read fixture' })
        toolUpdate({ sessionUpdate: 'tool_call_update', status: 'completed' })
      }
      if (params.prompt[0]?.text.includes('approve')) {
        promptId = id
        const options = [{ optionId: 'remember', kind: 'allow_always', name: 'Always allow' }]
        if (params.prompt[0].text === 'approve once') options.push({ optionId: 'once', kind: 'allow_once', name: 'Allow once' })
        send({ id: 'permission', method: 'session/request_permission', params: {
          sessionId, toolCall: { title: 'Review fixture edits' }, options,
        } })
      }
      else {
        chunk('ok')
        success(id)
      }
    }
    else if (id === 'permission') {
      chunk(result.outcome.optionId ?? 'cancelled')
      success(promptId)
    }
  })
}
else throw new Error('Unexpected Kiro CLI invocation')
`

function testCli() {
  const root = mkdtempSync(join(tmpdir(), 'harness-kiro-'))
  const binaryPath = join(root, 'kiro-cli')
  writeFileSync(binaryPath, `#!${process.execPath}\n${fixture}`, { mode: 0o755 })
  const home = (name: string, account: unknown) => {
    const path = join(root, name)
    mkdirSync(path)
    writeFileSync(join(path, 'account.json'), JSON.stringify(account))
    return { binaryPath, home: path, workspacePath: root }
  }
  return { root, home, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function calls(home: string) {
  const log = join(home, 'calls.jsonl')
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}

const available = {
  default_model: 'auto',
  models: [{ model_id: 'auto', model_name: 'Auto' }, { model_id: 'fixture-sonnet', model_name: 'Fixture Sonnet' }],
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const result: ProviderEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

it('uses native Kiro status and skips model discovery for an unconfirmed login', async () => {
  const cli = testCli()
  try {
    const ready = cli.home('ready', available)
    const out = cli.home('signed-out', 'signed-out')
    const broken = cli.home('broken', 'broken')
    const probe = await KiroDriver.probe(ready, { includeModels: true })
    expect(probe).toMatchObject({
      status: 'ready',
      models: [{ id: 'default', name: 'Auto', isDefault: true }, { id: 'fixture-sonnet', name: 'Fixture Sonnet', isDefault: false }],
    })
    expect(JSON.stringify(probe)).not.toContain('fixture@example.invalid')
    expect(await KiroDriver.probe(out, { includeModels: true })).toMatchObject({ status: 'unauthenticated' })
    expect(await KiroDriver.probe(broken, { includeModels: true })).toMatchObject({ status: 'failed' })
    expect(calls(out.home)).toEqual(['--version', 'whoami --format json'])
    expect(calls(broken.home)).toEqual(['--version', 'whoami --format json'])
    expect(await KiroDriver.probe({ ...ready, binaryPath: join(cli.root, 'missing') })).toMatchObject({ status: 'unavailable' })
  }
  finally { cli.cleanup() }
})

it('keeps Identity Center account setup out of the transcript and preserves ordinary tools', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, cloudConfig: true })
  const instance = await KiroDriver.create(config)
  try {
    expect(await collect(instance.startTurn({ text: 'read the fixture' }))).toEqual([
      { type: 'session-bound', providerSessionId: 'kiro-native-fixture' },
      { type: 'tool-call-begin', callId: 'fixture-tool', toolName: 'Read fixture', args: {} },
      { type: 'tool-call-end', callId: 'fixture-tool', ok: true },
      { type: 'assistant-delta', text: 'ok' },
      { type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0 },
    ])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('lists reasoning for known non-default models only', async () => {
  const cli = testCli()
  try {
    const config = cli.home('account', {
      ...available,
      default_model: 'claude-sonnet-4.6',
      models: [
        { model_id: 'claude-sonnet-4.6' },
        { model_id: 'claude-opus-5.5' },
        { model_id: 'future-model' },
      ],
    })
    expect((await KiroDriver.probe(config, { includeModels: true })).models).toMatchObject([
      { id: 'default', isDefault: true, reasoningEfforts: [] },
      { id: 'claude-opus-5.5', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'medium' },
      { id: 'future-model', reasoningEfforts: [] },
    ])
  }
  finally { cli.cleanup() }
})

it.each(['accept', 'reject'])('honors Kiro model advertisements when they %s reasoning changes', async (reasoning) => {
  const cli = testCli()
  const config = cli.home('account', { ...available, default_model: 'account-default', reasoning })
  const instance = await KiroDriver.create(config)
  try {
    const providerSessionId = 'kiro-native-fixture'
    const selections = [
      { model: 'claude-opus-5.5', effort: 'high' },
      { model: 'claude-sonnet-4.6', effort: 'low' },
      { model: 'default' },
    ]
    for (const modelSelection of selections) {
      const events = await collect(instance.startTurn({ text: 'Continue', modelSelection, providerSessionId }))
      expect(events.at(-1)?.type).toBe('turn-complete')
    }
    const frames = calls(config.home)
    expect(frames.filter(entry => entry.method === 'session/set_config_option' || entry.method === 'session/prompt')
      .map(entry => entry.method === 'session/prompt' ? entry.params.sessionId : [entry.params.configId, entry.params.value])).toEqual([
      ['autopilot', 'off'], ['model', 'claude-opus-5.5'], ['effortLevel', 'high'], providerSessionId,
      ['model', 'claude-sonnet-4.6'], providerSessionId,
      ['model', 'account-default'], providerSessionId,
    ])
    expect(frames.filter(entry => entry.method === 'session/load')).toHaveLength(1)
    expect(frames.filter(entry => entry.method === 'session/new')).toHaveLength(0)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('uses the selected model and supervised posture and resumes without repeating history', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create({ ...config, model: 'fixture-sonnet' })
  const resumed = await KiroDriver.create({ ...config, model: 'fixture-sonnet' })
  try {
    const events: ProviderEvent[] = []
    for await (const event of instance.startTurn({ text: 'approve once' })) {
      events.push(event)
      if (event.type === 'approval-request') {
        expect(event.choices?.map(choice => choice.id)).toEqual(['acp:once', 'cancel'])
        await instance.respondApproval(event.requestId, true)
      }
    }
    expect(events.map(event => event.type)).toEqual(['session-bound', 'approval-request', 'assistant-delta', 'turn-complete'])
    expect(events[2]).toEqual({ type: 'assistant-delta', text: 'once' })
    const continued = []
    for await (const event of resumed.startTurn({ text: 'continue', providerSessionId: 'kiro-native-fixture', requireResume: true }))
      continued.push(event)
    expect(continued).toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    const requests = calls(config.home)
    expect(requests).toContain('acp --agent-engine=v3 --auth-method=cli')
    expect(requests.filter(entry => entry.method === 'session/new')).toHaveLength(1)
    expect(requests.filter(entry => entry.method === 'session/set_config_option').map(({ params }) => [params.configId, params.value]))
      .toEqual([['autopilot', 'off'], ['model', 'fixture-sonnet'], ['autopilot', 'off'], ['model', 'fixture-sonnet']])
  }
  finally {
    await instance.stop()
    await resumed.stop()
    cli.cleanup()
  }
})

it('never grants a persistent Kiro permission automatically', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create({ ...config, autoApprove: true })
  try {
    const events: ProviderEvent[] = []
    for await (const event of instance.startTurn({ text: 'approve with only a persistent choice' })) {
      events.push(event)
      if (event.type === 'approval-request') {
        expect(event.choices).toMatchObject([{ id: 'acp:remember', scope: 'always' }, { id: 'cancel' }])
        await instance.respondApproval(event.requestId, false)
      }
    }
    expect(events).toContainEqual({ type: 'assistant-delta', text: 'cancelled' })
    expect(calls(config.home).filter(entry => entry.method === 'session/set_config_option').map(({ params }) => [params.configId, params.value]))
      .toEqual([['autopilot', 'on']])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('passes driver conformance through the scripted Kiro transport', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  try {
    const report = await runConformance({
      ...KiroDriver,
      probe: options => KiroDriver.probe({ ...options, ...config }),
      create: options => KiroDriver.create({ ...options, ...config }),
    }, cli.root)
    expect(report.cases.filter(test => !test.ok)).toEqual([])
    expect(report.passed).toBe(true)
  }
  finally { cli.cleanup() }
})

it('ends the turn if the executable disappears after discovery', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create(config)
  try {
    rmSync(config.binaryPath)
    const events = []
    for await (const event of instance.startTurn({ text: 'continue' })) events.push(event)
    expect(events).toEqual([{ type: 'error', message: `Could not start ${config.binaryPath}.` }])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('compacts the loaded Kiro conversation and keeps its next prompt in the same session', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, compaction: 'confirmed' })
  const instance = await KiroDriver.create(config)
  try {
    const providerSessionId = 'kiro-native-fixture'
    expect(await collect(instance.compact!(providerSessionId))).toEqual([
      { type: 'turn-complete', contextCompacted: true, tokensIn: 0, tokensOut: 0, costMicros: 0 },
    ])
    expect(await collect(instance.startTurn({ text: 'continue', providerSessionId })))
      .toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    const frames = calls(config.home).filter(entry => entry.method)
    expect(frames.map(entry => entry.method)).toEqual([
      'initialize', 'session/load', '_kiro/session/compact', 'session/set_config_option', 'session/prompt',
    ])
    expect(frames[2].params).toEqual({ sessionId: providerSessionId })
    expect(frames[4].params.sessionId).toBe(providerSessionId)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it.each([
  { name: 'missing advertisement', mode: undefined, id: 'kiro-native-fixture', result: 'error', requested: false },
  { name: 'negative confirmation', mode: 'refused', id: 'kiro-native-fixture', result: 'error', requested: true },
  { name: 'missing native conversation', mode: 'confirmed', id: 'expired', result: 'resume-unavailable', requested: false },
])('does not claim compaction with $name', async ({ mode, id, result, requested }) => {
  const cli = testCli()
  const config = cli.home('account', { ...available, compaction: mode })
  const instance = await KiroDriver.create(config)
  try {
    expect(await collect(instance.compact!(id))).toMatchObject([{ type: result }])
    const methods = calls(config.home).flatMap(entry => entry.method ? [entry.method] : [])
    expect(methods.includes('_kiro/session/compact')).toBe(requested)
    expect(methods).not.toContain('session/new')
    expect(methods).not.toContain('session/prompt')
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('stops an unconfirmed compaction and can reopen the same native conversation', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, compaction: 'wait' })
  const instance = await KiroDriver.create(config)
  try {
    const providerSessionId = 'kiro-native-fixture'
    const events = collect(instance.compact!(providerSessionId))
    let started = false
    for (let tries = 0; tries < 100 && !started; tries++) {
      await Bun.sleep(20)
      started = calls(config.home).some(entry => entry.method === '_kiro/session/compact')
    }
    expect(started).toBe(true)
    await instance.interrupt()
    expect(await events).toEqual([])
    expect(await collect(instance.startTurn({ text: 'continue', providerSessionId })))
      .toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    expect(calls(config.home).filter(entry => entry.method === 'session/load')).toHaveLength(2)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})
