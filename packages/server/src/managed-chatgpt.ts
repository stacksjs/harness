/**
 * Disconnecting a managed ChatGPT plan from the host.
 *
 * Connecting one already works from `buddy harness:provider-chatgpt-connect`,
 * and so does disconnecting, but a host with no terminal in front of it had no
 * way to end a connection it can see in Providers. The reference states the
 * consequence of disconnecting plainly, and it is the part worth getting right:
 * disconnecting stops running threads, keeps their history, and lets you
 * reconnect later. [Reference behaviour](https://github.com/pingdotgg/t3code/blob/431da7f4e55b82b386e68a9f32c543fac2efedf5/docs/user/providers-codex.md)
 *
 * The saved account and its host registration both survive, so reconnecting is
 * the same account rather than a new one. Only the session goes.
 */
import type { HarnessState } from '@harness/engine'

export interface ManagedDisconnect {
  /** Threads stopped because the credential they launched with is going away. */
  stopped: number[]
  /** Whether OpenAI confirmed the revocation. The host credential goes either way. */
  revoked: boolean
}

/**
 * The threads an account is still holding.
 *
 * A thread that already stopped or failed is left alone: its history is the
 * point of keeping it. Anything else is either mid-turn or idle with a live
 * provider instance behind it, and both would otherwise be left bound to a
 * credential that no longer exists, looking ready and unable to take a turn.
 */
export function accountThreads(state: HarnessState, profileId: number, accountId: number): number[] {
  const threads: number[] = []
  for (const session of state.sessions.values()) {
    if (session.providerInstanceId !== accountId) continue
    if (session.state === 'stopped' || session.state === 'failed') continue
    if (state.workspaces.get(session.workspaceId)?.profileId !== profileId) continue
    threads.push(session.id)
  }
  return threads
}

/**
 * Stop the account's threads, then drop the credential.
 *
 * The order is the behaviour, not an implementation detail. Revoking first
 * leaves a live turn to discover mid-flight that its token stopped working,
 * which surfaces as a provider authentication error on a thread the user did
 * not touch. Stopping first means each thread ends on a stop it can be told
 * about, and the credential goes once nothing is using it.
 *
 * A thread that refuses to stop does not hold up the disconnect. The user
 * asked for the connection to end, and a provider that will not shut down
 * cleanly is the strongest reason to take its credential away.
 */
export async function disconnectManagedChatGpt(options: {
  threads: readonly number[]
  stopThread: (sessionId: number) => Promise<void>
  signOut: () => Promise<{ revoked: boolean }>
}): Promise<ManagedDisconnect> {
  const stopped: number[] = []
  for (const sessionId of options.threads) {
    await options.stopThread(sessionId).then(() => stopped.push(sessionId), () => {})
  }
  const { revoked } = await options.signOut()
  return { stopped, revoked }
}
