import type { HarnessEvent } from '@harness/contract'
import type { SessionState } from '@harness/engine'
import type { ThreadAttentionKind } from './browser-thread-attention'
import { threadTitle } from './thread-search'

export type ThreadAttention = {
  t: 'thread-attention'
  sessionId: number
  seq: number
} & ({ kind: ThreadAttentionKind, title: string } | { kind: 'clear' })

/** Project only live, actionable changes. Replay still uses the session event stream. */
export function threadAttention(event: HarnessEvent, session: SessionState): ThreadAttention | undefined {
  const frame = { t: 'thread-attention' as const, sessionId: session.id, seq: event.seq }
  const payload = event.payload
  if (session.navigation?.archivedAt || session.navigation?.snoozedUntil) {
    if (payload.type === 'session.navigation-changed') return { ...frame, kind: 'clear' }
    return
  }

  let kind: ThreadAttentionKind
  switch (payload.type) {
    case 'approval.requested':
      if (!session.pendingApprovals.some(request => request.approvalId === payload.approvalId)) return
      kind = 'approval'
      break
    case 'input.requested':
      if (!session.pendingInputs.some(request => request.requestId === payload.requestId)) return
      kind = 'input'
      break
    case 'turn.completed':
      if ((!session.followUps.held && session.followUps.entries.length)
        || session.turns.findLast(turn => turn.id === payload.turnId)?.automaticCompaction) return
      kind = 'complete'
      break
    case 'turn.failed':
    case 'session.failed':
      kind = 'failed'
      break
    case 'approval.resolved':
    case 'input.resolved':
      if (session.pendingApprovals.length || session.pendingInputs.length) return
      return { ...frame, kind: 'clear' }
    case 'turn.started':
    case 'turn.interrupted':
    case 'session.stopped':
      return { ...frame, kind: 'clear' }
    default:
      return
  }
  return { ...frame, kind, title: threadTitle(session) }
}
