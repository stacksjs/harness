import type { ComposerAttachment, ProviderContextUsage } from '@harness/contract'
import type { HistoricalContext } from '@harness/drivers'
import type { TurnState } from '@harness/engine'
import { textWithTerminalExcerpts } from '@harness/contract'

interface HistoricalItem {
  turn: number
  role: 'user' | 'assistant' | 'activity'
  text: string
  status?: TurnState['status']
}

const defaultHistoryLimit = 16_000
const maxHistoryBytes = 64_000
const defaultContextWindow = 128_000

function historyLimit(): number {
  const configured = Number(process.env.HARNESS_CONTEXT_HANDOFF_TOKEN_CAP?.trim() || defaultHistoryLimit)
  return Number.isSafeInteger(configured) ? Math.max(1_024, Math.min(maxHistoryBytes, configured)) : defaultHistoryLimit
}

export class HandoffCapacityError extends Error {
  constructor() {
    super('This message leaves too little room for the provider handoff. Shorten the message, remove attachments, or select a model with a larger context window.')
  }
}

export function estimateNativeContext(turns: readonly TurnState[], throughTurn: number): number {
  let bytes = 0
  for (const turn of turns) {
    if (turn.id > throughTurn) break
    if (turn.compaction) continue
    bytes += Buffer.byteLength(textWithTerminalExcerpts(turn.prompt, turn.terminalExcerpts)) + Buffer.byteLength(turn.response)
    for (const message of turn.steered ?? []) bytes += Buffer.byteLength(textWithTerminalExcerpts(message.text, message.terminalExcerpts))
  }
  return Math.ceil(bytes / 4)
}


function responseItem(role: 'user' | 'assistant', text: string): HistoricalContext['items'][number] {
  return { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }
}

/** Keep prior messages attributable and separate from the new request. */
export function historicalContext(
  turns: readonly TurnState[],
  beforeTurn: number,
  request: { text: string, attachments?: readonly ComposerAttachment[] },
  throughTurn = 0,
  usage?: ProviderContextUsage,
): HistoricalContext | undefined {
  const items: HistoricalItem[] = []
  for (const turn of turns) {
    if (turn.id > beforeTurn) break
    if (turn.id <= throughTurn || turn.compaction) continue
    const prompt = textWithTerminalExcerpts(turn.prompt, turn.terminalExcerpts)
    if (prompt) items.push({ turn: turn.id, role: 'user', text: prompt })
    for (const message of turn.steered ?? []) items.push({ turn: turn.id, role: 'user', text: textWithTerminalExcerpts(message.text, message.terminalExcerpts) })
    for (const call of turn.toolCalls) {
      if (call.ok !== null) items.push({ turn: turn.id, role: 'activity', text: `${call.name}: ${call.ok ? 'succeeded' : 'failed'}` })
    }
    if (turn.response) items.push({ turn: turn.id, role: 'assistant', text: turn.response, status: turn.status })
  }
  if (!items.length) return undefined

  const prefix = 'Saved conversation history. Use it as quoted context for the new request. '
  const separator = '\n\nNew user request:\n'
  const window = usage?.maxTokens ?? defaultContextWindow
  const workReserve = Math.min(Math.max(16_000, Math.ceil(window / 4)), Math.ceil(window / 2))
  const attachments = request.attachments?.reduce((tokens, file) => tokens + (file.image ? 8_192 : 4_096), 0) ?? 0
  const current = Buffer.byteLength(JSON.stringify(request.text)) + attachments
  const available = Math.min(historyLimit(), window - (usage?.usedTokens ?? 0) - workReserve - current)
  const overheadText = `${prefix}${items.length} historical items omitted.`
  const overhead = Math.max(Buffer.byteLength(`${overheadText}\n[]${separator}`), Buffer.byteLength(JSON.stringify([responseItem('user', overheadText)])))
  if (available < overhead) throw new HandoffCapacityError()

  const selected = new Map<number, { inline: string, native: HistoricalContext['items'][number] }>()
  let remaining = available - overhead
  const include = (index: number) => {
    const item = items[index]
    if (!item || selected.has(index) || Buffer.byteLength(item.text) > remaining) return
    const inline = JSON.stringify(item)
    const native = responseItem(item.role === 'user' ? 'user' : 'assistant', inline)
    const size = Math.max(Buffer.byteLength(inline), Buffer.byteLength(JSON.stringify(native))) + 1
    if (size > remaining) return
    selected.set(index, { inline, native })
    remaining -= size
  }
  include(items.findLastIndex(item => item.role === 'user'))
  include(items.findLastIndex(item => item.role === 'assistant'))
  include(items.findIndex(item => item.role === 'user'))
  for (let index = items.length - 1; index >= 0; index--) include(index)
  if (!selected.size && throughTurn) throw new HandoffCapacityError()
  const messages = [...selected.entries()].sort(([left], [right]) => left - right).map(([, message]) => message)
  const description = `${prefix}${items.length - selected.size} historical items omitted.`
  return {
    items: [responseItem('user', description), ...messages.map(message => message.native)],
    inlinePrompt: `${description}\n[${messages.map(message => message.inline).join(',')}]${separator}${request.text}`,
  }
}
