export const kiroCliFixture = `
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
  const sessionId = account.scratchRoot && process.cwd().startsWith(account.scratchRoot)
    ? 'kiro-native-scratch' : 'kiro-native-fixture'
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
