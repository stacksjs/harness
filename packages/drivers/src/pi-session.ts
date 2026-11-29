import type { PiRecord } from './pi-rpc'
import type { DriverConfig, ProviderEvent, ProviderInstance, StartTurnInput } from './types'
import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { EventQueue } from './event-queue'
import { piBinary, piEnvironment } from './pi-discovery'
import { PiConnection, piRecord } from './pi-rpc'
import { createPiToolPolicy } from './pi-tool-policy'
import { PREVIEW_THREAD_ENV } from './preview-owner'

interface PiProcess {
  connection: PiConnection
  policy: Awaited<ReturnType<typeof createPiToolPolicy>>
  sessionFile: string
  baselineModel?: string
  baselineThinking?: string
  appliedModel?: string
  appliedThinking?: string
}

interface PiTurn {
  events: EventQueue
  approvals: Set<string>
  interrupted: boolean
  prompting: boolean
  finalizing: boolean
  modelFailed: boolean
  tokensIn: number
  tokensOut: number
  costMicros: number
  completion: PromiseWithResolvers<void>
}

function nonnegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function sessionFile(value: unknown): string | undefined {
  const path = piRecord(value)?.sessionFile
  return typeof path === 'string' && isAbsolute(path) && path.endsWith('.jsonl') ? resolve(path) : undefined
}

function modelId(state: PiRecord | undefined): string | undefined {
  const model = piRecord(state?.model)
  if (typeof model?.provider === 'string' && typeof model.id === 'string') return `${model.provider}/${model.id}`
}

/** A persistent Pi subprocess using its native session file and blocking tool hook. */
export class PiSession implements ProviderInstance {
  private child?: PiProcess
  private turn?: PiTurn
  private disposed = false

  constructor(private readonly config: DriverConfig) {}

  async *startTurn(input: StartTurnInput): AsyncGenerator<ProviderEvent> {
    if (this.disposed || this.turn) {
      yield { type: 'error', message: 'The Pi session is closed or already running a turn.' }
      return
    }
    const turn: PiTurn = {
      events: new EventQueue(),
      approvals: new Set(),
      interrupted: false,
      prompting: false,
      finalizing: false,
      modelFailed: false,
      tokensIn: 0,
      tokensOut: 0,
      costMicros: 0,
      completion: Promise.withResolvers<void>(),
    }
    this.turn = turn
    try {
      // Open in parallel with the event consumer. Pi may need an approval before
      // a turn settles, including when its prompt response is delayed.
      const operation = this.prompt(input, turn)
      yield* turn.events
      await operation
    }
    finally {
      if (!turn.events.closed) await this.interrupt()
      if (this.turn === turn) this.turn = undefined
    }
  }

  async interrupt(): Promise<void> {
    const turn = this.turn
    if (!turn || turn.events.closed || turn.interrupted) return
    turn.interrupted = true
    const child = this.child
    if (!child || !turn.prompting) {
      this.finish(turn)
      return
    }
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      for (const id of turn.approvals) {
        await child.connection.send({ type: 'extension_ui_response', id, cancelled: true })
      }
      await child.connection.request('abort', {}, 2000)
      await Promise.race([
        turn.completion.promise,
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, 2000)
        }),
      ])
    }
    catch {
      // An ambiguous abort closes the connection before any further prompt.
    }
    finally {
      clearTimeout(deadline)
      if (!turn.events.closed && child === this.child) await this.closeProcess()
      this.finish(turn)
    }
  }

  async respondApproval(requestId: string, allow: boolean): Promise<void> {
    const turn = this.turn
    const child = this.child
    if (!child || !turn || turn.interrupted || !turn.approvals.delete(requestId)) return
    await child.connection.send({ type: 'extension_ui_response', id: requestId, confirmed: allow })
  }

  async stop(): Promise<void> {
    this.disposed = true
    if (this.turn) {
      this.turn.interrupted = true
      this.finish(this.turn)
    }
    await this.closeProcess()
  }

  private async prompt(input: StartTurnInput, turn: PiTurn): Promise<void> {
    let child: PiProcess
    try {
      child = await this.openProcess(input.providerSessionId, turn)
    }
    catch {
      if (turn.interrupted) this.finish(turn)
      else if (input.providerSessionId) this.finish(turn, { type: 'resume-unavailable' })
      else this.finish(turn, { type: 'error', message: 'Could not start Pi with the Harness tool policy. Check the Pi installation and workspace trust.' })
      return
    }
    if (turn.interrupted || this.disposed) return
    try {
      turn.events.push({ type: 'session-bound', providerSessionId: child.sessionFile })
      await this.applySelection(child, input)
      if (turn.interrupted || this.disposed) return
      turn.prompting = true
      const response = piRecord(await child.connection.request('prompt', { message: input.text }))
      if (response?.disposition === 'handled' && !turn.finalizing) this.settle(turn)
    }
    catch (error) {
      this.finish(turn, turn.interrupted ? undefined : {
        type: 'error',
        message: error instanceof Error ? error.message : 'Pi could not send the prompt.',
      })
      // A request timeout can be an accepted prompt whose acknowledgment was lost.
      if (turn.prompting && child === this.child) await this.closeProcess()
    }
  }

  private async applySelection(child: PiProcess, input: StartTurnInput): Promise<void> {
    const model = input.modelSelection?.model ?? this.config.model
    const effort = input.modelSelection ? input.modelSelection.effort : this.config.reasoningEffort
    const inheritsModel = !model || model === 'default'
    // Restore the original selection after an explicit override. Leave Pi free
    // to choose its current model when the user has never overridden it.
    const target = inheritsModel ? child.appliedModel && child.baselineModel : model
    const level = effort ?? (inheritsModel && child.appliedThinking ? child.baselineThinking : undefined)
    const state = piRecord(await child.connection.request('get_state'))
    if (target && (modelId(state) !== target || (!level && child.appliedThinking))) {
      const separator = target.indexOf('/')
      if (separator <= 0 || separator === target.length - 1) throw new Error('Choose a Pi model with its provider.')
      await child.connection.request('set_model', { provider: target.slice(0, separator), modelId: target.slice(separator + 1) })
    }
    // set_model chooses its own thinking default before an explicit override.
    if (level) await child.connection.request('set_thinking_level', { level })
    child.appliedModel = inheritsModel ? undefined : model
    child.appliedThinking = effort
  }

  private async openProcess(requestedId: string | undefined, turn: PiTurn): Promise<PiProcess> {
    if (this.child && (requestedId === undefined || requestedId === this.child.sessionFile)) return this.child
    await this.closeProcess()
    if (this.disposed || turn.interrupted) throw new Error('Pi stopped during startup.')
    if (requestedId && (sessionFile({ sessionFile: requestedId }) !== requestedId || !(await stat(requestedId)).isFile()))
      throw new Error('The saved Pi session file is unavailable.')
    const policy = await createPiToolPolicy(this.config.autoApprove === true)
    let connection: PiConnection | undefined
    let loaded = false
    try {
      if (this.disposed || turn.interrupted) throw new Error('Pi stopped during startup.')
      connection = new PiConnection({
        binary: piBinary(this.config),
        args: ['--mode', 'rpc', ...(requestedId ? ['--session', requestedId] : []), '--extension', policy.path],
        cwd: this.config.workspacePath,
        env: { ...piEnvironment(this.config), [PREVIEW_THREAD_ENV]: this.config.previewOwner },
        onEvent: (event) => {
          if (policy.ready(event)) loaded = true
          else if (connection && connection === this.child?.connection) this.receive(event, this.child)
        },
        onClose: () => {
          if (connection !== this.child?.connection) return
          this.child = undefined
          void policy.dispose().catch(() => {})
          if (this.turn?.prompting) this.finish(this.turn, { type: 'error', message: 'Pi disconnected while processing the prompt.' })
        },
      })
      const state = piRecord(await connection.request('get_state', {}, 5000))
      const path = sessionFile(state)
      if (!loaded || !path || (requestedId && requestedId !== path) || this.disposed || turn.interrupted)
        throw new Error('Pi did not reopen the expected session with the Harness tool policy.')
      this.child = {
        connection, policy, sessionFile: path, baselineModel: modelId(state),
        baselineThinking: typeof state?.thinkingLevel === 'string' ? state.thinkingLevel : undefined,
      }
      return this.child
    }
    catch (error) {
      await connection?.close()
      await policy.dispose()
      throw error
    }
  }

  private receive(event: PiRecord, child: PiProcess): void {
    const turn = this.turn
    if (!turn?.prompting || turn.events.closed) return
    switch (event.type) {
      case 'message_update': {
        const update = piRecord(event.assistantMessageEvent)
        if (!turn.interrupted && update?.type === 'text_delta' && typeof update.delta === 'string')
          turn.events.push({ type: 'assistant-delta', text: update.delta })
        break
      }
      case 'message_end': {
        const message = piRecord(event.message)
        if (message?.role !== 'assistant') break
        const usage = piRecord(message.usage)
        turn.tokensIn += nonnegative(usage?.input) + nonnegative(usage?.cacheRead) + nonnegative(usage?.cacheWrite)
        turn.tokensOut += nonnegative(usage?.output)
        turn.costMicros += Math.round(nonnegative(piRecord(usage?.cost)?.total) * 1_000_000)
        turn.modelFailed = message.stopReason === 'error' || message.stopReason === 'aborted'
        break
      }
      case 'tool_execution_start':
        if (!turn.interrupted && typeof event.toolCallId === 'string' && typeof event.toolName === 'string')
          turn.events.push({ type: 'tool-call-begin', callId: event.toolCallId, toolName: event.toolName, args: event.args })
        break
      case 'tool_execution_end':
        if (!turn.interrupted && typeof event.toolCallId === 'string')
          turn.events.push({ type: 'tool-call-end', callId: event.toolCallId, ok: event.isError !== true })
        break
      case 'extension_ui_request': {
        const request = child.policy.approval(event)
        if (request && !turn.interrupted) {
          turn.approvals.add(request.requestId)
          turn.events.push({ type: 'approval-request', ...request })
        }
        else if (typeof event.id === 'string' && ['confirm', 'editor', 'input', 'select'].includes(String(event.method))) {
          void child.connection.send({ type: 'extension_ui_response', id: event.id, cancelled: true }).catch(() => {})
        }
        break
      }
      case 'agent_settled':
        this.settle(turn, event.aborted === true)
        break
    }
  }

  private settle(turn: PiTurn, aborted = false): void {
    if (turn.finalizing) return
    turn.finalizing = true
    if (turn.interrupted) this.finish(turn)
    else if (turn.modelFailed || aborted) this.finish(turn, { type: 'error', message: 'Pi could not complete the response. Check its selected model and login.' })
    else this.finish(turn, { type: 'turn-complete', tokensIn: turn.tokensIn, tokensOut: turn.tokensOut, costMicros: turn.costMicros })
  }

  private finish(turn: PiTurn, event?: ProviderEvent): void {
    for (const requestId of turn.approvals) turn.events.push({ type: 'approval-cancelled', requestId })
    turn.approvals.clear()
    turn.events.finish(event)
    turn.completion.resolve()
  }

  private async closeProcess(): Promise<void> {
    const child = this.child
    this.child = undefined
    if (!child) return
    await child.connection.close()
    await child.policy.dispose()
  }
}
