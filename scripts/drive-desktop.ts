/**
 * Drive the terminal in a real macOS Craft window with native keyboard input.
 * From the repo root: bun --config=/dev/null scripts/drive-desktop.ts
 * CRAFT_BIN selects a compiled Craft executable. HARNESS_DESKTOP_SHELL=den
 * tests an installed Den shell. HARNESS_SCREENSHOT_DIR keeps the captures in
 * a chosen directory. Run in a GUI session with Accessibility permissions.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/index'

if (process.platform !== 'darwin') throw new Error('This drive requires a macOS GUI session.')

function isNativeExecutable(path: string): boolean {
  const result = Bun.spawnSync(['/usr/bin/file', '-bL', path], { stderr: 'ignore' })
  return result.exitCode === 0 && result.stdout.toString().startsWith('Mach-O')
}

function resolveCraftExecutable(candidate: string | null | undefined): string | undefined {
  if (!candidate || !existsSync(candidate)) return
  const path = resolve(candidate)
  if (isNativeExecutable(path)) return path

  // The drive copies Craft into a test bundle. Pantry's launcher uses paths
  // relative to its own installation and cannot be moved into that bundle.
  const pantry = Bun.which('pantry')
  if (!pantry) return
  const result = Bun.spawnSync([pantry, 'which', '--resolve', path], { stderr: 'ignore' })
  const target = result.stdout.toString().trim()
  if (result.exitCode === 0 && target && isNativeExecutable(target)) return target
}

const craft = process.env.CRAFT_BIN
  ? resolveCraftExecutable(process.env.CRAFT_BIN)
  : resolveCraftExecutable(Bun.which('craft'))
    ?? resolveCraftExecutable(join(homedir(), 'Code/Tools/craft/packages/zig/zig-out/bin/craft'))
if (!craft) throw new Error('Set CRAFT_BIN to the path of a compiled macOS Craft executable.')
const shell = process.env.HARNESS_DESKTOP_SHELL ?? 'system'
if (shell !== 'system' && shell !== 'den') throw new Error('HARNESS_DESKTOP_SHELL must be system or den.')

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-desktop-drive-')))
const output = process.env.HARNESS_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), 'harness-desktop-evidence-'))
const databasePath = join(dir, 'fixture.sqlite')
const projectDir = join(dir, 'fixture-project')
const helper = join(dir, 'desktop-drive')
const app = join(dir, 'Harness Desktop Drive.app')
const title = 'Harness Desktop Drive'
const executable = join(app, 'Contents/MacOS/craft')
const marker = join(projectDir, 'desktop-terminal-proof.txt')
let host: Awaited<ReturnType<typeof serve>> | undefined
let pid: number | undefined

function run(command: string, args: string[]) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 30_000 }).trim()
}

async function waitFor<T>(observe: () => T | Promise<T>, label: string, timeout = 20_000): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await observe()
    if (value) return value
    await Bun.sleep(200)
  }
  throw new Error(`Timed out waiting for ${label}.`)
}

function capture(windowId: string, name: string) {
  const path = join(output, name)
  run('/usr/sbin/screencapture', ['-x', '-l', windowId, path])
  run(helper, ['check-capture', path])
  console.log(`Captured ${path}`)
}

try {
  mkdirSync(output, { recursive: true })
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
  copyFileSync(craft, executable)
  writeFileSync(join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>craft</string>
  <key>CFBundleIdentifier</key><string>com.stacksjs.harness.desktop-drive</string>
  <key>CFBundleName</key><string>Harness Desktop Drive</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>`)
  run('/usr/bin/codesign', ['--force', '--sign', '-', app])
  run('/usr/bin/xcrun', ['swiftc', join(import.meta.dir, 'desktop-drive.swift'), '-o', helper])
  mkdirSync(projectDir)
  run('git', ['-C', projectDir, 'init', '-q'])
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  }
  host = await serve({ port: 0, databasePath })
  const workspaceId = derivedId('desktop-workspace')
  const sessionId = derivedId('desktop-session')
  await host.engine.dispatch({ id: 'desktop-workspace', at: Date.now(), command: { type: 'workspace.register', path: projectDir, trusted: true } })
  await host.engine.dispatch({ id: 'desktop-session', at: Date.now(), command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  if (shell === 'den') await host.engine.dispatch({ id: 'desktop-shell', at: Date.now(), command: { type: 'settings.update', changes: { terminalShell: shell } } })
  const base = 'http://127.0.0.1:' + host.server.port
  host.markWindowSpawned()
  const launched = run(helper, ['launch', app, '--url', base + '/s/' + sessionId, '--title', title, '--app-name', title,
    '--width', '1100', '--height', '760', '--web-sidebar-material', '--web-sidebar-width', '280'])
  pid = Number(launched)
  if (!/^\d+$/u.test(launched) || !Number.isSafeInteger(pid) || pid <= 1) throw new Error('Launch Services did not return the Craft process ID.')
  const owner = String(pid)
  const windowId = await waitFor(() => {
    try { return run(helper, ['window', owner]) }
    catch { return '' }
  }, 'the Craft fixture window')
  await waitFor(async () => {
    const result = await fetch(base + '/native-probe').then(response => response.json()) as { craft?: boolean, phase?: string }
    return result.craft && result.phase === 'mounted'
  }, 'the Craft workspace to mount', 45_000)
  capture(windowId, 'craft-workspace.png')
  run(helper, ['foreground', owner])
  run(helper, ['focus-page', owner])
  run(helper, ['toggle-terminal', owner])
  await Bun.sleep(1500)
  run(helper, ['foreground', owner])
  execFileSync('/usr/bin/osascript', {
    input: 'tell application "System Events" to keystroke "echo dt-$((40+5)) \\"$SHELL\\" > desktop-terminal-proof.txt"',
    timeout: 15_000,
  })
  run(helper, ['enter', owner])
  const executablePath = await waitFor(() => {
    if (!existsSync(marker)) return ''
    const proof = /^dt-45 (.+)$/u.exec(readFileSync(marker, 'utf8').trim())
    return proof?.[1] ?? ''
  }, 'the terminal command output')
  if (shell === 'den' && basename(executablePath) !== 'den') throw new Error('The terminal command ran under ' + executablePath)
  capture(windowId, 'craft-terminal.png')
  console.log(`DESKTOP DRIVE: PASS (${shell} shell ${executablePath}, Ctrl+backtick, marker dt-45)`)
}
finally {
  if (pid && Number.isSafeInteger(pid) && pid > 1) {
    try { process.kill(pid, 'SIGTERM') }
    catch {}
  }
  host?.stop()
  rmSync(dir, { recursive: true, force: true })
}
