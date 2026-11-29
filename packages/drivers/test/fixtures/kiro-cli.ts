export const kiroCliFixture = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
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
  const originalId = account.scratchRoot && process.cwd().startsWith(account.scratchRoot)
    ? 'kiro-native-scratch' : 'kiro-native-fixture'
  let sessionId = originalId
  const historyPath = join(home, 'native-history.json')
  const readHistories = () => existsSync(historyPath) ? JSON.parse(readFileSync(historyPath, 'utf8')) : {}
  const persist = histories => writeFileSync(historyPath, JSON.stringify(histories))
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
      const sessionCapabilities = account.fork ? { fork: { _meta: { kiro: { messageId: true } } } } : {}
      send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities, _meta: { kiro: { extensionMethods } } } } })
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
    else if (method === 'session/load' && (params.sessionId === originalId || Object.hasOwn(readHistories(), params.sessionId))) {
      sessionId = params.sessionId
      chunk('history already shown')
      send({ id, result: {} })
    }
    else if (method === 'session/load') send({ id, error: { code: -32602, message: 'Unknown conversation' } })
    else if (method === 'session/fork') {
      const histories = readHistories()
      const history = histories[params.sessionId]
      const boundary = history?.findIndex(turn => turn.id === params._meta?.kiro?.messageId)
      if (boundary === undefined || boundary < 0) {
        send({ id, error: { code: -32602, message: 'Unknown fork boundary' } })
        return
      }
      const forkId = 'kiro-native-fork'
      histories[forkId] = history.slice(0, boundary + 1)
      persist(histories)
      send({ id, result: { sessionId: forkId } })
    }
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
      if (account.fork) {
        const histories = readHistories()
        const history = histories[sessionId] ??= []
        if (params.prompt[0].text === 'Recall fork context.')
          chunk('Native history: ' + history.map(turn => turn.text).join(' / '))
        const update = (sessionUpdate, fields) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } })
        if (history.length) {
          update('agent_message_chunk', {
            content: { type: 'text', text: 'late duplicate from native replay' },
            _meta: { kiro: { replay: true } },
          })
        }
        const userMessageId = sessionId + '-turn-' + (history.length + 1)
        history.push({ id: userMessageId, text: params.prompt[0].text })
        persist(histories)
        update('session_info_update', { _meta: { kiro: { kind: 'user_message_id_assigned', userMessageId } } })
      }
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
        if (params.prompt[0]?.text !== 'Recall fork context.') chunk('ok')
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
