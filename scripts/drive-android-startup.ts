import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createAndroidEmulator } from 'craft-native/android'
import type { ProviderEvent } from '../packages/drivers/src/types'
import { serve } from '../packages/server/src/index'

const apkArgument = process.argv[2]
const artifactsArgument = process.argv[3]
const withOfflineFile = process.argv.includes('--offline-file')
if (!apkArgument || !artifactsArgument)
  throw new Error('Usage: bun --config=/dev/null scripts/drive-android-startup.ts <debug-apk> <artifacts-directory> [--offline-file]')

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

const draft = 'Android native draft'
const requestId = 'android-fixture-approval'
const tool = 'Read Android fixture'
const file = 'fixture.txt'
const reply = 'The Android fixture turn completed.'
const offlineDraft = 'Android offline follow-up'
const offlineReply = 'The Android queued message completed.'
const offlineFile = 'HarnessOfflineFixture.txt'
const offlineContents = 'An attachment selected on Android with the host stopped.'
const offlineFiles: string[] = []
const approval = Promise.withResolvers<boolean>()
const prompts: string[] = []
const decisions: Array<{ id: string, allowed: boolean }> = []
const startHost = (port = 0) => serve({
  port,
  databasePath: database,
  resolveDriver: kind => kind === 'claude' ? {
    kind,
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn({ text }): AsyncIterable<ProviderEvent> {
          const [prompt] = text.split('\n', 1)
          assert.ok(prompt)
          prompts.push(prompt)
          if (text === draft) {
            yield { type: 'approval-request', requestId, toolName: tool, args: { file_path: file } }
            if (await approval.promise)
              yield { type: 'assistant-delta', text: reply }
          }
          else {
            assert.equal(prompt, offlineDraft)
            if (withOfflineFile) {
              const document = text.split('- ')[1]
              assert.ok(document, 'The queued turn must deliver the attachment path.')
              offlineFiles.push(await Bun.file(JSON.parse(document)).text())
            } else assert.equal(text, offlineDraft)
            yield { type: 'assistant-delta', text: offlineReply }
          }
          yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval(id, allowed) {
          decisions.push({ id, allowed })
          approval.resolve(allowed)
        },
        async interrupt() { approval.resolve(false) },
        async stop() { approval.resolve(false) },
      }
    },
  } : null,
})
let host = await startHost()
const abort = new AbortController()
function stop() { abort.abort() }
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

try {
  await host.engine.dispatch({ id: 'android-smoke-project', at: Date.now(), command: {
    type: 'workspace.register', path: project, trusted: true,
  } })
  const port = host.server.port
  assert.ok(port, 'The Android fixture host must bind a port.')
  const url = 'http://127.0.0.1:' + port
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
    adb('reverse', 'tcp:3789', 'tcp:' + port)
    adb('install', apk)
    if (withOfflineFile) {
      const local = join(root, offlineFile)
      const devicePath = '/sdcard/Download/' + offlineFile
      await Bun.write(local, offlineContents)
      adb('shell', 'mkdir', '-p', '/sdcard/Download')
      adb('push', local, devicePath)
      adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file://' + devicePath)
    }
    adb('shell', 'am', 'start', '-W', '-n', appId + '/.MainActivity')

    const hierarchy = '/sdcard/harness-startup.xml'
    const readHierarchy = () => {
      adb('shell', 'uiautomator', 'dump', hierarchy)
      return adb('shell', 'cat', hierarchy).toString()
    }
    const recordedState = async (name: string, matches: (tree: string) => boolean, { captureScreen = true } = {}) => {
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
        if (captureScreen) writeFileSync(join(artifacts, name + '.png'), adb('exec-out', 'screencap', '-p'))
      }
    }
    const editor = (tree: string) => tree.match(/<node\b[^>]*\bclass="android\.widget\.EditText"[^>]*>/u)?.[0]
    const button = (tree: string, label: string) => [...tree.matchAll(/<node\b[^>]*\bclass="android\.widget\.Button"[^>]*>/gu)]
      .map(([node]) => node)
      .find(node => node.includes('text="' + label + '"') && node.includes('enabled="true"'))
    const named = (tree: string, label: string) => [...tree.matchAll(/<node\b[^>]*>/gu)].map(([node]) => node)
      .find(node => node.includes('text="' + label + '"') || node.includes('content-desc="' + label + '"'))
    const documentsOpen = (tree: string) => /package="[^"]*documentsui"/u.test(tree)
    const tap = (node: string | undefined, label: string) => {
      const bounds = node?.match(/\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/u)
      assert.ok(bounds, label + ' must expose its tap bounds to Android accessibility.')
      const left = Number(bounds[1])
      const top = Number(bounds[2])
      const right = Number(bounds[3])
      const bottom = Number(bounds[4])
      assert.ok(right > left && bottom > top, label + ' must be visible.')
      adb('shell', 'input', 'tap', String(Math.floor((left + right) / 2)), String(Math.floor((top + bottom) / 2)))
    }
    const tree = await recordedState('android-startup', tree =>
      tree.includes('Android smoke fixture') && tree.includes('New thread') && editor(tree) !== undefined)
    console.log('PASS installed Android APK opened the Harness fixture workspace.')

    tap(editor(tree), 'Composer')
    const keyboardVisible = () => /\bmInputShown=true\b/u.test(adb('shell', 'dumpsys', 'input_method').toString())
    await recordedState('android-composer-focused', tree => editor(tree)?.includes('focused="true"') === true && keyboardVisible())

    const hasDraft = (tree: string) => editor(tree)?.includes('text="' + draft + '"') === true
    adb('shell', 'input', 'text', draft.replaceAll(' ', '%s'))
    await recordedState('android-composer-keyboard-open', tree => hasDraft(tree) && Boolean(button(tree, 'Send')) && keyboardVisible())
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    const compose = await recordedState('android-composer-keyboard-closed', tree =>
      hasDraft(tree) && Boolean(button(tree, 'Send')) && !keyboardVisible())
    console.log('PASS the software keyboard opened and Android Back preserved the draft.')

    tap(button(compose, 'Send'), 'Send')
    const pending = await recordedState('android-turn-approval', tree =>
      tree.includes(tool) && tree.includes('Requested action. ' + file) && Boolean(button(tree, 'Allow')))
    assert.deepEqual(prompts, [draft])
    assert.deepEqual(decisions, [])
    tap(button(pending, 'Allow'), 'Allow')
    await recordedState('android-turn-completed', tree => tree.includes(reply) && !button(tree, 'Allow')
      && [...host.engine.current.sessions.values()].some(session => session.turns.some(turn => turn.status === 'complete' && turn.response === reply)))
    assert.equal(host.engine.current.sessions.size, 1)
    const [session] = host.engine.current.sessions.values()
    assert.ok(session)
    assert.equal(session.turns.length, 1)
    assert.equal(session.turns[0]?.prompt, draft)
    assert.deepEqual(prompts, [draft])
    assert.deepEqual(decisions, [{ id: requestId, allowed: true }])
    console.log('PASS installed Android APK sent one prompt, allowed the fixture request, and rendered the completed reply.')

    host.stop()
    const disconnected = await recordedState('android-offline-disconnected', tree =>
      tree.includes('Host disconnected.') && Boolean(button(tree, 'Retry connection')) && editor(tree) !== undefined)
    let composeOffline = disconnected
    if (withOfflineFile) {
      tap(named(disconnected, 'Attach files'), 'Attach files')
      let picker = await recordedState('android-offline-file-picker', tree => documentsOpen(tree)
        && Boolean(named(tree, offlineFile) || named(tree, 'Show roots')))
      if (!named(picker, offlineFile)) {
        tap(named(picker, 'Show roots'), 'Document locations')
        const locations = await recordedState('android-offline-file-locations', tree => Boolean(named(tree, 'Downloads')))
        tap(named(locations, 'Downloads'), 'Downloads')
        picker = await recordedState('android-offline-file-downloads', tree => Boolean(named(tree, offlineFile)))
      }
      tap(named(picker, offlineFile), offlineFile)
      const selected = await recordedState('android-offline-file-selected', tree => tree.includes('Waiting for the host')
        || (documentsOpen(tree) && Boolean(named(tree, 'Open'))))
      if (documentsOpen(selected)) tap(named(selected, 'Open'), 'Open selected document')
      composeOffline = await recordedState('android-offline-file-composer', tree => tree.includes(offlineFile) && tree.includes('Waiting for the host'))
    }
    tap(editor(composeOffline), 'Composer')
    await recordedState('android-offline-composer', tree => editor(tree)?.includes('focused="true"') === true && keyboardVisible())
    adb('shell', 'input', 'text', offlineDraft.replaceAll(' ', '%s'))
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    const offline = await recordedState('android-offline-ready', tree =>
      editor(tree)?.includes('text="' + offlineDraft + '"') === true && Boolean(button(tree, 'Queue')) && !keyboardVisible())
    tap(button(offline, 'Queue'), 'Queue')
    const hasUnsyncedDraft = (tree: string) =>
      tree.includes(offlineDraft) && tree.includes('Waiting to sync') && tree.includes('Host disconnected.')
      && (!withOfflineFile || tree.includes(offlineFile))
    await recordedState('android-offline-queued', hasUnsyncedDraft)
    assert.deepEqual(prompts, [draft])

    const processId = adb('shell', 'pidof', appId).toString().trim()
    assert.ok(processId)
    adb('shell', 'input', 'keyevent', 'KEYCODE_HOME')
    await recordedState('android-offline-background', tree => tree.includes('<node') && !tree.includes('package="' + appId + '"'), { captureScreen: false })
    adb('shell', 'am', 'start', '-W', '-n', appId + '/.MainActivity')
    await recordedState('android-offline-resumed', hasUnsyncedDraft)
    assert.equal(adb('shell', 'pidof', appId).toString().trim(), processId)
    assert.deepEqual(prompts, [draft])

    host = await startHost(port)
    await recordedState('android-offline-delivered', tree => tree.includes(offlineReply) && !tree.includes('Waiting to sync')
      && !tree.includes('Host disconnected.')
      && host.engine.current.sessions.get(session.id)?.turns.at(-1)?.status === 'complete')
    assert.equal(host.engine.current.sessions.size, 1)
    const recovered = host.engine.current.sessions.get(session.id)
    assert.deepEqual(recovered?.turns.map(turn => [turn.prompt, turn.response]), [[draft, reply], [offlineDraft, offlineReply]])
    assert.deepEqual(prompts, [draft, offlineDraft])
    if (withOfflineFile) {
      assert.deepEqual(offlineFiles, [offlineContents])
      assert.deepEqual(recovered?.turns.at(-1)?.attachments?.map(file => file.name), [offlineFile])
      console.log('PASS Android selected the offline file in the system picker and delivered its exact bytes.')
    }
    assert.deepEqual(decisions, [{ id: requestId, allowed: true }])
    console.log('PASS installed Android APK retained a queued message in the background and delivered it once after the host restarted.')
  }
  finally { await device.dispose() }
}
finally {
  host.stop()
  rmSync(root, { recursive: true, force: true })
  process.off('SIGTERM', stop)
  process.off('SIGINT', stop)
}
