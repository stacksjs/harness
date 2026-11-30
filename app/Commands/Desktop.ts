import type { CLI } from '@stacksjs/types'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { directOrigin } from '@harness/server/direct-environment'
import { ExitCode } from '@stacksjs/types'
import { openDesktopSsh, sshDestination, sshHarnessPort, sshProjectPath } from '../Support/desktop-ssh'
import { readDesktopOrigin, saveDesktopOrigin } from '../Support/desktop-startup'
import { lanAddress } from '../Support/network'

/**
 * The desktop surface: a Craft window over the same server the web app uses.
 *
 * One process, one execution boundary. The window is a client like any other —
 * it renders the same SSR views and speaks the same socket, so a session
 * started here is visible in a browser and on a phone.
 *
 * `--web-sidebar-material` is the mode stx's sidebar was written for: AppKit
 * draws the real macOS sidebar material and the web UI sits on top of it, so
 * the profile rail gets native translucency without reimplementing the sidebar
 * natively.
 */
function resolveCraft(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.CRAFT_BIN,
    join(process.cwd(), 'node_modules/.bin/craft'),
    // The local Zig checkout, which is where the upstream fixes harness
    // depends on (§10) actually live until they ship in a release.
    join(homedir(), 'Documents/Projects/craft/packages/zig/zig-out/bin/craft'),
    join(homedir(), 'Code/Tools/craft/packages/zig/zig-out/bin/craft'),
  ].filter((c): c is string => Boolean(c))
  return candidates.find(c => existsSync(c)) ?? Bun.which('craft')
}

function openWindow(craftBin: string, args: string[]) {
  const child = spawn(craftBin, args, {
    stdio: 'inherit',
    // Keep the window in its own process group.
    detached: true,
  })
  let interrupted = false
  const close = () => { child.kill() }
  const interrupt = () => {
    interrupted = true
    close()
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  const exited = new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve(interrupted ? 0 : (code ?? (signal ? ExitCode.FatalError : 0))))
  }).finally(() => {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  })
  return { exited, close, wasInterrupted: () => interrupted }
}

// Craft reserves this result for the configured native menu action.
const returnFromRemote = 42

function openRemoteWindow(craftBin: string, origin: string, dimensions: string[], canReturn: boolean, environment?: { key: string, label: string }) {
  const storeKey = createHash('sha256').update(environment?.key ?? origin).digest('hex').slice(0, 32)
  return openWindow(craftBin, [
    '--external-webview', `harness-remote-${storeKey}`,
    '--url', origin,
    '--title', `Harness • ${environment?.label ?? new URL(origin).host}`,
    '--app-name', 'Harness Remote',
    '--frame-autosave', 'harness-remote',
    ...(canReturn ? ['--external-return-label', 'Open Local Environment'] : []),
    ...dimensions,
  ])
}

function checkRemoteWindow(craftBin: string): boolean {
  if (process.platform !== 'darwin' || Number.parseInt(release(), 10) < 23) throw new Error('Isolated Craft desktop connections require macOS 14 or later.')
  // Older Craft binaries ignore unknown switches.
  const help = spawnSync(craftBin, ['--help'], { encoding: 'utf8', timeout: 5000 })
  if (help.status !== 0 || !/^\s*--external-webview <NAME>/mu.test(help.stdout))
    throw new Error('Set CRAFT_BIN to a Craft build that supports --external-webview.')
  return /^\s*--external-return-label <LABEL>/mu.test(help.stdout)
}

export default function (cli: CLI) {
  cli
    .command('harness:desktop', 'Open the harness desktop window')
    .option('-p, --port [port]', 'Port for the embedded server', { default: 3789 })
    .option('--craft [path]', 'Path to the craft binary', { default: '' })
    .option('--width [width]', 'Window width', { default: 1280 })
    .option('--height [height]', 'Window height', { default: 820 })
    .option('--tray', 'Show a system tray icon', { default: false })
    .option('--remote', 'Also accept paired devices, so a phone can drive this window', { default: false })
    .option('--connect <origin>', 'Open an existing host in an isolated desktop window')
    .option('--ssh <host>', 'Connect to a Harness server through an OpenSSH host or alias')
    .option('--ssh-project <path>', 'Installed Harness project on the SSH host to start if needed')
    .option('--ssh-harness-port <port>', 'Harness server port on the SSH host', { default: 3789 })
    .option('--local', 'Clear the saved remote address and start the local environment', { default: false })
    .action(async (options: { port?: number | string, craft?: string, width?: number, height?: number, tray?: boolean, remote?: boolean, connect?: string, local?: boolean, ssh?: string, sshProject?: string, sshHarnessPort?: string | number }) => {
      const remote = options.remote === true
      const address = directOrigin(options.connect)
      const sshHost = sshDestination(options.ssh)
      const sshPort = sshHarnessPort(options.sshHarnessPort ?? 3789)
      const sshProject = sshProjectPath(options.sshProject)
      if (options.sshProject !== undefined && (!sshHost || !sshProject)) {
        console.error('Use --ssh-project with --ssh and an absolute project path on the remote host.')
        process.exit(ExitCode.FatalError)
      }
      if (options.ssh !== undefined && (!sshHost || !sshPort || options.connect !== undefined || options.local || remote || options.tray)) {
        console.error('Enter an OpenSSH host or alias and a valid Harness port. Use --ssh on its own.')
        process.exit(ExitCode.FatalError)
      }
      const preferencePath = process.env.HARNESS_DESKTOP_STARTUP_FILE || join(process.cwd(), 'storage/private/desktop-startup')
      if (options.local && options.connect !== undefined) {
        console.error('Choose either --local or --connect.')
        process.exit(ExitCode.FatalError)
      }
      if (options.connect !== undefined && !address) {
        console.error('Enter an HTTP or HTTPS address such as https://harness.example.com. Enter the pairing code in the window.')
        process.exit(ExitCode.FatalError)
      }
      if (options.local) await rm(preferencePath, { force: true })
      let origin = sshHost ? undefined : (address ?? await readDesktopOrigin(preferencePath))
      let oneShot = Boolean(address)
      if (origin && (remote || options.tray)) {
        console.error('Use --local to start a host with --remote or --tray.')
        process.exit(ExitCode.FatalError)
      }
      const craftBin = resolveCraft(options.craft || undefined)

      if (!craftBin) {
        console.error('Could not find the craft binary.')
        console.error('Build it with `cd ~/Code/Tools/craft/packages/zig && zig build`, or set CRAFT_BIN.')
        process.exit(ExitCode.FatalError)
      }

      const dimensions = ['--width', String(options.width ?? 1280), '--height', String(options.height ?? 820)]
      if (sshHost && sshPort) {
        const canReturn = checkRemoteWindow(craftBin)
        const controller = new AbortController()
        const interrupt = () => controller.abort()
        process.once('SIGINT', interrupt)
        process.once('SIGTERM', interrupt)
        let tunnel: Awaited<ReturnType<typeof openDesktopSsh>> | undefined
        let code: number
        try {
          tunnel = await openDesktopSsh(sshHost, sshPort, controller.signal, sshProject)
          console.log(`SSH connected to ${sshHost}. Enter a pairing code from that Harness host if prompted.`)
          const window = openRemoteWindow(craftBin, tunnel.origin, dimensions, canReturn, { key: `ssh:${sshHost}:${sshPort}`, label: sshHost })
          let tunnelDropped = false
          void tunnel.exited.then(() => {
            tunnelDropped = true
            window.close()
          })
          code = await window.exited
          if (tunnelDropped && !controller.signal.aborted) {
            console.error('The SSH connection closed.')
            code = ExitCode.FatalError
          }
        }
        catch (error) {
          if (!controller.signal.aborted) throw error
          code = 0
        }
        finally {
          process.off('SIGINT', interrupt)
          process.off('SIGTERM', interrupt)
          await tunnel?.close()
        }
        if (!canReturn || code !== returnFromRemote) process.exit(code)
        // SSH is a one-off route. Returning to the local workspace leaves any
        // saved direct connection in place.
      }

      for (;;) {
        if (origin) {
          const canReturn = checkRemoteWindow(craftBin)
          const code = await openRemoteWindow(craftBin, origin, dimensions, canReturn).exited
          if (!canReturn || code !== returnFromRemote) process.exit(code)
          // An explicit native return starts the local workspace. Opening a
          // different host once via --connect leaves any saved host unchanged.
          if (!oneShot) await rm(preferencePath, { force: true })
          oneShot = false
        }

        const port = Number(options.port ?? 3789)
        const { serve } = await import('@harness/server')
        let window: ReturnType<typeof openWindow> | undefined
        let destination: string | undefined
        let restarting = false
        let restartTimer: ReturnType<typeof setTimeout> | undefined
        const { engine, access, markWindowSpawned, stop } = await serve({
          port,
          remote,
          craftExecutable: craftBin,
          switchDesktopEnvironment: process.platform === 'darwin' ? async (target) => {
            if (restarting || !window) throw new Error('The desktop window is restarting.')
            restarting = true
            try {
              checkRemoteWindow(craftBin)
              await saveDesktopOrigin(preferencePath, target)
              destination = target
              restartTimer = setTimeout(() => window?.close(), 250)
            }
            catch (error) {
              restarting = false
              throw error
            }
          } : undefined,
          // Bound to every interface only when there is something to let in.
          ...(remote ? { hostname: '0.0.0.0' } : {}),
        })
        console.log(`harness server on http://127.0.0.1:${port} — ${engine.current.profiles.size} profile(s)`)

        if (access) {
          const { code } = access.openPairing()
          console.log('')
          console.log(`  Pair a phone: open http://${lanAddress() ?? '127.0.0.1'}:${port}/ and enter  ${code}`)
          console.log(`  Five minutes, once. Another: ./buddy harness:pair`)
        }

        // Marked immediately before the spawn, so the reported cold start covers
        // the window and its page — not this command's own startup, which the
        // user pays once and which tells us nothing about page weight.
        markWindowSpawned()
        window = openWindow(craftBin, [
          // The window authenticates through a one-time token in the URL; the
          // server swaps it for a cookie and redirects, so it does not linger.
          '--url', access ? `http://127.0.0.1:${port}/?token=${access.localToken}` : `http://127.0.0.1:${port}/`,
          '--title', 'harness',
          // The menu bar's name (craft v0.0.77+). Before this flag existed the
          // same effect took a symlink named `harness` in a temp dir, so that
          // NSProcessInfo.processName read right.
          '--app-name', 'harness',
          // Keep composer drafts and appearance preferences across app restarts.
          '--persistent-storage',
          // AppKit remembers the frame under this key; width/height below are
          // first-launch defaults, not overrides.
          '--frame-autosave', 'harness',
          ...dimensions,
          // The web UI draws the sidebar; AppKit draws the material behind it.
          '--web-sidebar-material',
          // Matches the aside's width in the view, so the material lines up with
          // the rendered sidebar rather than showing a seam.
          '--web-sidebar-width', '280',
          // The full bridge — and with it tray polling — is gated on this flag
          // host-side, so asking for a tray also turns on the surface that
          // drives it.
          ...(options.tray ? ['--system-tray'] : []),
        ])
        let code: number
        try {
          code = await window.exited
        }
        finally {
          clearTimeout(restartTimer)
          stop()
        }
        if (!destination || window.wasInterrupted()) process.exit(code)
        origin = destination
      }
    })
}
