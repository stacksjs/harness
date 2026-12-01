import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createAndroidEmulator } from 'craft-native/android'
import { serve } from '../packages/server/src/index'

const apkArgument = process.argv[2]
const artifactsArgument = process.argv[3]
if (!apkArgument || !artifactsArgument)
  throw new Error('Usage: bun --config=/dev/null scripts/drive-android-startup.ts <debug-apk> <artifacts-directory>')

const apk = resolve(apkArgument)
const artifacts = resolve(artifactsArgument)
const sdkRoot = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
const sdkmanager = Bun.which('sdkmanager')
const avdmanager = Bun.which('avdmanager')
assert.ok(sdkRoot && sdkmanager && avdmanager, 'The Android SDK and command-line tools are required.')
assert.ok(await Bun.file(apk).exists(), 'The Android debug APK is required.')
mkdirSync(artifacts, { recursive: true })

const root = mkdtempSync(join(tmpdir(), 'harness-android-startup-'))
const project = join(root, 'Android smoke fixture')
mkdirSync(project)
const database = join(root, 'harness.sqlite')
{
  using db = new Database(database)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT NOT NULL)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT NOT NULL)')
}

const host = await serve({ port: 0, databasePath: database })
const abort = new AbortController()
function stop() { abort.abort() }
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

try {
  await host.engine.dispatch({ id: 'android-smoke-project', at: Date.now(), command: {
    type: 'workspace.register', path: project, trusted: true,
  } })
  const url = 'http://127.0.0.1:' + host.server.port
  const warm = await host.server.fetch(new Request(url))
  assert.equal(warm.status, 200)
  await warm.arrayBuffer()

  const architecture = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64'
  const device = await createAndroidEmulator({
    sdkRoot, sdkmanager, avdmanager, artifactsDirectory: artifacts,
    image: 'system-images;android-35;default;' + architecture,
    acceleration: 'hardware', signal: abort.signal,
  })
  try {
    const adb = (...args: string[]) => execFileSync(device.adb, ['-s', device.serial, ...args], {
      env: device.env, timeout: 30_000,
    })
    const appId = 'com.stacksjs.harness'
    adb('reverse', 'tcp:3789', 'tcp:' + host.server.port)
    adb('install', apk)
    adb('shell', 'am', 'start', '-W', '-n', appId + '/.MainActivity')

    const hierarchy = '/sdcard/harness-startup.xml'
    const readHierarchy = () => {
      adb('shell', 'uiautomator', 'dump', hierarchy)
      return adb('shell', 'cat', hierarchy).toString()
    }
    const recordedState = async (name: string, matches: (tree: string) => boolean) => {
      const deadline = Date.now() + 60_000
      let tree = ''
      try {
        while (Date.now() < deadline) {
          abort.signal.throwIfAborted()
          tree = readHierarchy()
          if (matches(tree)) return tree
          await Bun.sleep(1000)
        }
        throw new Error('Timed out waiting for Android state ' + name)
      }
      finally {
        writeFileSync(join(artifacts, name + '.xml'), tree)
        writeFileSync(join(artifacts, name + '.png'), adb('exec-out', 'screencap', '-p'))
      }
    }
    const editor = (tree: string) => tree.match(/<node\b[^>]*\bclass="android\.widget\.EditText"[^>]*>/u)?.[0]
    const tree = await recordedState('android-startup', tree =>
      tree.includes('Android smoke fixture') && tree.includes('New thread') && editor(tree) !== undefined)
    console.log('PASS installed Android APK opened the Harness fixture workspace.')

    const bounds = editor(tree)?.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/u)
    assert.ok(bounds, 'The composer must expose its tap bounds to Android accessibility.')
    const [, left, top, right, bottom] = bounds.map(Number)
    adb('shell', 'input', 'tap', String(Math.floor((left + right) / 2)), String(Math.floor((top + bottom) / 2)))
    const keyboardVisible = () => /\bmInputShown=true\b/u.test(adb('shell', 'dumpsys', 'input_method').toString())
    await recordedState('android-composer-focused', tree => editor(tree)?.includes('focused="true"') === true && keyboardVisible())

    const draft = 'Android native draft'
    const hasDraft = (tree: string) => editor(tree)?.includes('text="' + draft + '"') === true
    adb('shell', 'input', 'text', draft.replaceAll(' ', '%s'))
    await recordedState('android-composer-keyboard-open', tree => hasDraft(tree) && keyboardVisible())
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    await recordedState('android-composer-keyboard-closed', tree => hasDraft(tree) && !keyboardVisible())
    console.log('PASS the software keyboard opened and Android Back preserved the draft.')
  }
  finally { await device.dispose() }
}
finally {
  host.stop()
  rmSync(root, { recursive: true, force: true })
  process.off('SIGTERM', stop)
  process.off('SIGINT', stop)
}
