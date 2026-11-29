import type { PiRecord } from './pi-rpc'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const STATUS_KEY = 'harness-tool-policy'

// The blocking tool_call hook and confirmation flow are adapted from
// packages/provider-pi/src/server/mcpExtensionSource.ts in T3 Code at
// 431da7f4e55b82b386e68a9f32c543fac2efedf5. See T3CODE-LICENSE.md.
const extensionSource = (stamp: string, fullAccess: boolean) => `
import { createHash } from 'node:crypto'

const READ_ONLY = new Set(['read', 'grep', 'find', 'ls', 'tool_search'])

function summarize(input: unknown) {
  const json = JSON.stringify(input, null, 2) ?? ''
  if (json.length <= 4000) return json
  const hash = createHash('sha256').update(json, 'utf16le').digest('hex')
  return json.slice(0, 4000) + '\\n[Input truncated. SHA-256: ' + hash + ']'
}

export default function harnessPolicy(pi) {
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setStatus(${JSON.stringify(STATUS_KEY)}, ${JSON.stringify(stamp)})
  })
  pi.on('tool_call', async (event, ctx) => {
    if (${fullAccess}) return
    const builtin = pi.getAllTools().find(tool => tool.name === event.toolName)?.sourceInfo?.source === 'builtin'
    if (builtin && READ_ONLY.has(event.toolName)) return
    const approved = await ctx.ui.confirm(
      ${JSON.stringify(stamp + ':')} + event.toolName,
      summarize(event.input),
      { signal: ctx.signal },
    )
    if (!approved) return { block: true, reason: 'Tool call declined in Harness.' }
  })
}
`

export async function createPiToolPolicy(fullAccess = false) {
  const stamp = randomUUID()
  const dir = await mkdtemp(join(tmpdir(), 'harness-pi-policy-'))
  const path = join(dir, 'policy.ts')
  const dispose = () => rm(dir, { recursive: true, force: true })
  try {
    await writeFile(path, extensionSource(stamp, fullAccess), { mode: 0o600, flag: 'wx' })
  }
  catch (error) {
    await dispose()
    throw error
  }
  return {
    path,
    ready: (event: PiRecord) => event.type === 'extension_ui_request' && event.method === 'setStatus'
      && event.statusKey === STATUS_KEY && event.statusText === stamp,
    approval(event: PiRecord) {
      if (event.type !== 'extension_ui_request' || event.method !== 'confirm' || typeof event.id !== 'string'
        || typeof event.title !== 'string' || !event.title.startsWith(stamp + ':')) return undefined
      const toolName = event.title.slice(stamp.length + 1)
      if (!toolName) return undefined
      const detail = typeof event.message === 'string' ? event.message : ''
      return { requestId: event.id, toolName, args: { input: detail }, ...(detail ? { detail } : {}) }
    },
    dispose,
  }
}
