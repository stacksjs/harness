import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { isIPv6 } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { environmentProbePath } from '@harness/server/direct-environment'

export function sshDestination(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 255 || /[\s\x00-\x1f]/u.test(value)) return
  const match = /^(?:([a-z0-9_][a-z0-9_.-]*)@)?(.+)$/iu.exec(value)
  const host = match?.[2]
  if (host && (/^[a-z0-9_][a-z0-9_.-]*$/iu.test(host) || isIPv6(host))) return value
}

export function sshHarnessPort(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return
  if (!/^\d{1,5}$/u.test(String(value))) return
  const port = Number(value)
  if (port > 0 && port <= 65535) return port
}

export function sshProjectPath(value: unknown): string | undefined {
  if (typeof value === 'string' && value.startsWith('/') && !/[\0\r\n]/u.test(value)) return value
}

export interface DesktopSshConnection {
  kind: 'ssh'
  host: string
  port: number
  project?: string
}

export function desktopSshConnection(value: unknown): DesktopSshConnection | undefined {
  if (!value || typeof value !== 'object' || !('host' in value)) return
  const host = sshDestination(value.host)
  const port = sshHarnessPort('port' in value ? value.port : 3789)
  const rawProject = 'project' in value ? value.project : undefined
  const project = sshProjectPath(rawProject)
  if (!host || !port || (rawProject !== undefined && !project)) return
  return { kind: 'ssh', host, port, ...(project && { project }) }
}

function remoteHarnessCommand(path: string, port: number): string {
  const directory = Buffer.from(path).toString('base64')
  // The login shell only parses a fixed POSIX script and plain arguments.
  // Decode the path inside /bin/sh so quotes in it never reach that shell.
  return `/bin/sh -c 'root=$(printf %s "$1" | base64 -d) && cd "$root" && exec ./buddy harness:ssh:serve --port "$2"' harness ${directory} ${port}`
}

export async function openDesktopSsh(host: string, remotePort: number, signal: AbortSignal, project?: string) {
  const executable = Bun.which('ssh')
  if (!executable) throw new Error('Install OpenSSH to connect to a Harness host over SSH.')
  const ssh = executable
  signal.throwIfAborted()
  const directory = await mkdtemp(join(tmpdir(), 'hssh-'))
  const control = join(directory, 'ctl')
  const errorLog = join(directory, 'ssh.log')
  let master: Bun.Subprocess
  try {
    master = Bun.spawn([ssh, '-M', '-S', control, '-E', errorLog, '-N', '-T', '-a', '-x',
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
      '-o', 'ClearAllForwardings=yes', '-o', 'ControlPersist=no', '-o', 'ForkAfterAuthentication=no',
      '-o', 'PermitLocalCommand=no', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
      '--', host], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })
  }
  catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  let remoteHost: { stdin: { end: () => unknown }, exited: Promise<number>, exitCode: number | null, kill: () => unknown } | undefined
  let closed: Promise<void> | undefined
  function close(): Promise<void> {
    return closed ??= (async () => {
      try {
        if (remoteHost && remoteHost.exitCode === null) {
          remoteHost.stdin.end()
          await Promise.race([remoteHost.exited, Bun.sleep(1500)])
        }
      }
      finally {
        master.kill()
        await master.exited
        if (remoteHost?.exitCode === null) remoteHost.kill()
        await remoteHost?.exited
        await rm(directory, { recursive: true, force: true })
      }
    })()
  }

  function controlCommand(command: string, options: string[] = []) {
    // The private socket identifies the host. Avoid inheriting other SSH
    // forwards when requesting the single listener Harness owns.
    return Bun.spawn([ssh, '-F', '/dev/null', '-S', control, '-O', command, ...options, '--', host], {
      stdin: 'ignore', stdout: 'ignore', stderr: command === 'check' ? 'ignore' : 'inherit', signal, timeout: 4000,
    }).exited
  }

  try {
    const deadline = Date.now() + 12_000
    let connected = false
    while (Date.now() < deadline && master.exitCode === null) {
      signal.throwIfAborted()
      if (await controlCommand('check') === 0) {
        connected = true
        break
      }
      await Bun.sleep(150)
    }
    if (!connected) {
      const detail = (await readFile(errorLog, 'utf8').catch(() => '')).trim()
      throw new Error('SSH could not connect. Verify the host key and sign in with OpenSSH first.' + (detail ? '\n' + detail : ''))
    }

    // OpenSSH acknowledges this exact listener over the private control socket
    // before we send HTTP or open the view. A competing bind fails the request.
    const reservation = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const port = reservation.port
    reservation.stop()
    if (await controlCommand('forward', ['-L', `127.0.0.1:${port}:127.0.0.1:${remotePort}`]) !== 0)
      throw new Error('SSH could not open the local Harness forward.')

    const origin = `http://127.0.0.1:${port}`
    async function hostReady() {
      const response = await fetch(origin + environmentProbePath, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        redirect: 'error',
      }).catch(() => null)
      signal.throwIfAborted()
      return response?.status === 204 && response.headers.get('x-harness-route-ready') === '1'
    }

    let ready = await hostReady()
    if (!ready && project && master.exitCode === null) {
      remoteHost = Bun.spawn([ssh, '-S', control, '-o', 'ControlMaster=no',
        '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'PermitLocalCommand=no',
        '-o', 'StdinNull=no', '-o', 'ForkAfterAuthentication=no', '-o', 'ClearAllForwardings=yes',
        '-T', '-a', '-x', '--', host, remoteHarnessCommand(project, remotePort)], {
        stdin: 'pipe', stdout: 'inherit', stderr: 'inherit',
      })
      const startDeadline = Date.now() + 65_000
      while (!ready && Date.now() < startDeadline && remoteHost.exitCode === null && master.exitCode === null) {
        await Bun.sleep(650)
        ready = await hostReady()
      }
    }
    if (!ready || master.exitCode !== null)
      throw new Error(`Start a Harness server with pairing enabled on the SSH host at port ${remotePort}, or provide an installed Harness project with --ssh-project.`)
    return { origin, close, exited: master.exited }
  }
  catch (error) {
    await close()
    throw error
  }
}
