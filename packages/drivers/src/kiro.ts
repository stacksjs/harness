import type { Driver, ProviderModel } from './types'
import { createAcpDriver } from './acp'
import { probeBinary, runQuiet } from './cli-driver'

// CLI arguments and configuration keys follow T3 Code's Kiro ACP v3 adapter
// at 431da7f4e55b82b386e68a9f32c543fac2efedf5. Login stays in the Kiro CLI.
const binary = 'kiro-cli'
const defaultModelId = 'default'
const compactMethod = '_kiro/session/compact'
const transport = createAcpDriver({
  kind: 'kiro',
  binary,
  acpArgs: () => ['acp', '--agent-engine=v3', '--auth-method=cli'],
  sessionBehavior: {
    oneTimeAutoApproval: true,
    createUpdateFilter: () => {
      // Identity Center fetches its account configuration around session start.
      // Only the opening notification identifies the internal tool.
      const cloudConfigCalls = new Set<string>()
      return (params) => {
        const update = params?.update
        if (!params?.sessionId || !update?.toolCallId) return false
        const type = update.sessionUpdate
        if (type !== 'tool_call' && type !== 'tool_call_update' && type !== 'tool_call_content_chunk') return false
        const key = JSON.stringify([params.sessionId, update.toolCallId])
        const metadata = update._meta as { kiro?: { toolId?: unknown } } | undefined
        if (type === 'tool_call' && metadata?.kiro?.toolId === 'fetch_cloud_config')
          cloudConfigCalls.add(key)
        if (!cloudConfigCalls.has(key)) return false
        if (update.status === 'completed' || update.status === 'failed')
          cloudConfigCalls.delete(key)
        return true
      }
    },
    compaction: {
      method: compactMethod,
      advertised: (result) => {
        const extensions = result?.agentCapabilities?._meta?.kiro?.extensionMethods
        return Array.isArray(extensions) && extensions.includes(compactMethod)
      },
    },
    configure: (config) => [
      { configId: 'autopilot', value: config.autoApprove ? 'on' : 'off' },
      ...(config.model && config.model !== defaultModelId ? [{ configId: 'model', value: config.model }] : []),
    ],
  },
})

function readJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
  }
  catch {
    // A CLI diagnostic is not an auth or catalog response.
  }
}

function model(id: string, name: string, isDefault: boolean): ProviderModel {
  return { id, name, isDefault, reasoningEfforts: [], speedTiers: [] }
}

function modelCatalog(output: string): ProviderModel[] {
  const response = readJson(output)
  const defaultId = typeof response?.default_model === 'string' ? response.default_model : 'auto'
  const listed = new Map<string, string>()
  for (const item of Array.isArray(response?.models) ? response.models : []) {
    if (typeof item?.model_id !== 'string' || !item.model_id.trim()) continue
    if (!listed.has(item.model_id)) listed.set(item.model_id, typeof item.model_name === 'string' && item.model_name.trim() ? item.model_name : item.model_id)
  }
  const models = [model(defaultModelId, listed.get(defaultId) ?? 'Kiro default', true)]
  for (const [id, name] of listed) {
    if (id !== defaultId && id !== defaultModelId) models.push(model(id, name, false))
  }
  return models
}

export const KiroDriver: Driver = {
  ...transport,
  async probe(config, options) {
    const executable = config.binaryPath ?? binary
    const installed = await probeBinary(executable, config.home)
    if (installed.status !== 'ready') return installed

    // Identity Center writes a Profile block after its first JSON line.
    const auth = await runQuiet(executable, ['whoami', '--format', 'json'], config.home)
    const account = readJson(auth.output.trimStart().split('\n', 1)[0] ?? '')
    if (account?.account === null)
      return { ...installed, status: 'unauthenticated', message: 'Run `kiro-cli login` to connect your account.' }
    if (!auth.ok || !account)
      return { ...installed, status: 'failed', message: 'Could not read the Kiro CLI account.' }

    // Listing models while signed out opens a login flow. Probe only after
    // whoami succeeds and expose only the catalog, never identity details.
    if (!options?.includeModels) return installed
    const available = await runQuiet(executable, ['chat', '--list-models', '--format', 'json'], config.home)
    return { ...installed, models: modelCatalog(available.ok ? available.output : '') }
  },
}
