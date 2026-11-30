import type { CLI } from '@stacksjs/types'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { directOrigin } from '@harness/server/direct-environment'
import { ExitCode } from '@stacksjs/types'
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

function launchWindow(craftBin: string, args: string[]): void {
  const child = spawn(craftBin, args, {
    stdio: 'inherit',
    // Launch the GUI in its own process group to keep the parent's toolchain alive.
    detached: true,
  })

  child.on('error', (error) => {
    console.error(`Could not start Craft: ${error.message}`)
    process.exit(ExitCode.FatalError)
  })
  const close = () => {
    child.kill()
    process.exit(0)
  }
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? ExitCode.FatalError : 0)))
  process.on('SIGINT', close)
  process.on('SIGTERM', close)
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
    .action(async (options: { port?: number | string, craft?: string, width?: number, height?: number, tray?: boolean, remote?: boolean, connect?: string }) => {
      const remote = options.remote === true
      const origin = directOrigin(options.connect)
      if (options.connect !== undefined && !origin) {
        console.error('Enter an HTTP or HTTPS address such as https://harness.example.com. Enter the pairing code in the window.')
        process.exit(ExitCode.FatalError)
      }
      if (origin && (remote || options.tray)) {
        console.error('Use --connect without --remote or --tray.')
        process.exit(ExitCode.FatalError)
      }
      const craftBin = resolveCraft(options.craft || undefined)

      if (!craftBin) {
        console.error('Could not find the craft binary.')
        console.error('Build it with `cd ~/Code/Tools/craft/packages/zig && zig build`, or set CRAFT_BIN.')
        process.exit(ExitCode.FatalError)
      }

      const dimensions = ['--width', String(options.width ?? 1280), '--height', String(options.height ?? 820)]
      if (origin) {
        if (process.platform !== 'darwin') {
          console.error('Isolated Craft desktop connections require macOS 14 or later.')
          process.exit(ExitCode.FatalError)
        }
        // Older Craft binaries ignore unknown switches. Verify the isolation flag
        // exists before supplying a remote URL to a native process.
        const help = spawnSync(craftBin, ['--help'], { encoding: 'utf8', timeout: 5000 })
        if (help.status !== 0 || !/^\s*--external-webview <NAME>/mu.test(help.stdout)) {
          console.error('Set CRAFT_BIN to a Craft build that supports --external-webview.')
          process.exit(ExitCode.FatalError)
        }
        const storeKey = createHash('sha256').update(origin).digest('hex').slice(0, 32)
        launchWindow(craftBin, [
          '--external-webview', `harness-remote-${storeKey}`,
          '--url', origin,
          '--title', `Harness • ${new URL(origin).host}`,
          '--app-name', 'Harness Remote',
          '--frame-autosave', 'harness-remote',
          ...dimensions,
        ])
        return
      }

      const port = Number(options.port ?? 3789)
      const { serve } = await import('@harness/server')
      const { engine, access, markWindowSpawned } = await serve({
        port,
        remote,
        craftExecutable: craftBin,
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
      launchWindow(craftBin, [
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
    })
}
