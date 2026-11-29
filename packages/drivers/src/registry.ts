/**
 * The driver registry.
 *
 * Adding a provider is one import and one entry — no orchestration, contract or
 * client change. A `driverKind` with no driver resolves to `null` rather than
 * throwing, so a session recorded against a provider this build does not ship
 * surfaces as unavailable instead of crashing the server at hydrate time.
 *
 * Every kind in the contract has a registered driver and an availability probe.
 */

import type { DriverKind } from '@harness/contract'
import type { Driver } from './types'
import { CursorDriver, GrokDriver, OpenCodeDriver } from './acp'
import { ClaudeDriver } from './claude'
import { CodexDriver } from './codex'
import { KiroDriver } from './kiro'

export const registry: Record<DriverKind, Driver> = {
  claude: ClaudeDriver,
  codex: CodexDriver,
  cursor: CursorDriver,
  grok: GrokDriver,
  opencode: OpenCodeDriver,
  kiro: KiroDriver,
}

export function resolveDriver(kind: DriverKind): Driver | null {
  return registry[kind] ?? null
}

/** Every registered kind, for a startup probe sweep. */
export function driverKinds(): DriverKind[] {
  return Object.keys(registry) as DriverKind[]
}
