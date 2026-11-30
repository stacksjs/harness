import process from 'node:process'
import { environmentProbePath, tailnetHttpsOrigin } from '@harness/server/direct-environment'

type ServeConfig = {
  TCP?: Record<string, { HTTPS?: boolean }>
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>
  AllowFunnel?: Record<string, boolean>
  Foreground?: Record<string, ServeConfig>
}

export function tailscalePort(value: string | number = 443): number {
  const port = /^\d{1,5}$/u.test(String(value)) ? Number(value) : 0
  if (port < 1 || port > 65535) throw new Error('Enter a valid Tailscale HTTPS port.')
  return port
}

async function run(executable: string, args: string[]): Promise<string> {
  const command = Bun.spawn([executable, ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
  })
  const [stdout, stderr, status] = await Promise.all([new Response(command.stdout).text(), new Response(command.stderr).text(), command.exited])
  if (status !== 0) throw new Error(stderr.trim().replace(/tskey-[a-z0-9_-]+/giu, '[redacted]').slice(0, 400) || 'Tailscale did not respond successfully.')
  return stdout
}

function route(config: ServeConfig | null, authority: string, port: number, target: string): boolean {
  if (!config) return false
  if (Array.isArray(config) || typeof config !== 'object') throw new Error('Tailscale returned an invalid Serve configuration.')
  const conflicts = [config, ...Object.values(config.Foreground ?? {})].some((entry) => {
    const tcp = entry.TCP?.[String(port)]
    return (tcp && !tcp.HTTPS)
      || Object.entries(entry.AllowFunnel ?? {}).some(([key, enabled]) => enabled && key.endsWith(':' + port))
      || Object.entries(entry.Web ?? {}).some(([key, site]) =>
        key.endsWith(':' + port) && site.Handlers?.['/']
        && (entry !== config || key !== authority || site.Handlers['/'].Proxy !== target))
  })
  if (conflicts) throw new Error(`Tailscale port ${port} already exposes another route. Choose a different HTTPS port.`)
  return config.TCP?.[String(port)]?.HTTPS === true && config.Web?.[authority]?.Handlers?.['/']?.Proxy === target
}

export async function ensureTailscaleHttps(localPort: number, port: number): Promise<string> {
  const target = `http://127.0.0.1:${localPort}`
  const ready = await fetch(target + environmentProbePath, { redirect: 'error', signal: AbortSignal.timeout(4000) }).catch(() => null)
  if (ready?.status !== 204 || ready.headers.get('x-harness-route-ready') !== '1')
    throw new Error('Start a pairing-enabled Harness host on the local port first.')
  const executable = Bun.which(process.platform === 'win32' ? 'tailscale.exe' : 'tailscale')
  if (!executable) throw new Error('Install Tailscale and sign in on the Harness host.')
  const status = JSON.parse(await run(executable, ['status', '--json'])) as {
    BackendState?: string
    Self?: { DNSName?: string, CapMap?: Record<string, unknown> }
  } | null
  if (status?.BackendState !== 'Running') throw new Error('Connect Tailscale on the Harness host.')
  const dns = status.Self?.DNSName?.replace(/\.$/u, '')
  const origin = dns && tailnetHttpsOrigin(`${dns}:${port}`)
  if (!origin) throw new Error('Enable MagicDNS and HTTPS certificates on your tailnet.')
  if (status.Self?.CapMap && !Object.hasOwn(status.Self.CapMap, 'https'))
    throw new Error('Enable HTTPS certificates on your tailnet.')
  const authority = `${new URL(origin).hostname}:${port}`
  const inspect = async () => route(JSON.parse(await run(executable, ['serve', 'status', '--json'])), authority, port, target)
  if (!await inspect()) {
    await run(executable, ['serve', '--bg', `--https=${port}`, '--set-path=/', target])
    if (!await inspect()) throw new Error('Tailscale did not publish the route. Check HTTPS certificates and Serve permissions.')
  }
  return origin
}
