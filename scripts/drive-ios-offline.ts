import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { ProviderEvent } from '../packages/drivers/src/types'
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { generateXcodeProject, resolveXcodegen } from '@stacksjs/actions/build/ios-toolchain'
import { prepareIosSimulatorDriver, serializeSimulatorSteps } from '@stacksjs/mobile/testing'
import { serve } from '../packages/server/src/index'

const [appArgument, artifactsArgument] = process.argv.slice(2)
if (!appArgument || !artifactsArgument)
  throw new Error('Usage: bun --config=/dev/null scripts/drive-ios-offline.ts <simulator-app> <artifacts-directory>')

const app = resolve(appArgument)
const artifacts = resolve(artifactsArgument)
const suppliedSimulator = process.env.HARNESS_IOS_SIMULATOR
const driverPath = process.env.CRAFT_IOS_DRIVER_SRC
const sourceDriver: Pick<typeof import('craft-native/ios'), 'initSimulatorDriver' | 'serializeSimulatorSteps'> | undefined =
  driverPath ? await import(pathToFileURL(resolve(driverPath)).href) : undefined
const serialize = sourceDriver?.serializeSimulatorSteps ?? serializeSimulatorSteps
const selectPhoto = { command: 'pickmedia', confirm: true, seconds: 40 } as const
assert.match(serialize([selectPhoto]), /pickmedia 0 confirm /u,
  'Use a Craft simulator driver with Photos confirmation, or set CRAFT_IOS_DRIVER_SRC to the fixed source.')
const abort = new AbortController()
function stop() { abort.abort() }
const bundleId = (await output(['/usr/libexec/PlistBuddy', '-c', 'Print CFBundleIdentifier', join(app, 'Info.plist')])).trim()
const xcodegen = await resolveXcodegen(process.cwd())
const root = mkdtempSync(join(tmpdir(), 'harness-ios-offline-'))
mkdirSync(artifacts, { recursive: true })

async function output(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'inherit', signal: abort.signal })
  const [text, status] = await Promise.all([new Response(child.stdout).text(), child.exited])
  assert.equal(status, 0, command.join(' '))
  return text
}

async function run(command: string[], options: { cwd?: string, timeout?: number } = {}): Promise<void> {
  console.log(command.join(' '))
  const child = Bun.spawn(command, {
    cwd: options.cwd ?? root, timeout: options.timeout, stdout: 'inherit', stderr: 'inherit', signal: abort.signal,
  })
  assert.equal(await child.exited, 0, command.join(' '))
}

const prompt = 'Restore this iOS attachment'
const reply = 'The iOS queued attachment arrived.'
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAQklEQVR4nGMoPrsTK7Iq2oYVkaqeYdSCUQuGgAXUMgiX+lELRi0YChZQyyBc6kctGLVgKFhALYNwqR+1YNSCIWABAEpwtlu9JLzZAAAAAElFTkSuQmCC', 'base64')
const project = join(root, 'iOS offline fixture')
const databasePath = join(root, 'harness.sqlite')
const delivered: Array<{ message: string, attachment: Uint8Array }> = []
let simulator: string | undefined
let ownedSimulator = false

mkdirSync(project)
{
  using db = new Database(databasePath)
  db.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL,
      type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT NOT NULL);
    CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT,
      at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT NOT NULL);
  `)
}

const startHost = (port = 0) => serve({
  port,
  databasePath,
  resolveDriver: kind => kind === 'claude' ? {
    kind,
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn({ text }): AsyncIterable<ProviderEvent> {
          const [message] = text.split('\n', 1)
          assert.equal(message, prompt)
          const path = text.split('- ')[1]
          assert.ok(path, 'The queued turn must deliver the attachment path to Claude.')
          const attachment = await Bun.file(JSON.parse(path)).bytes()
          delivered.push({ message, attachment })
          yield { type: 'assistant-delta', text: reply }
          yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  } : null,
})

let host: Awaited<ReturnType<typeof startHost>> | undefined
let control: ReturnType<typeof Bun.serve> | undefined

process.once('SIGTERM', stop)
process.once('SIGINT', stop)
try {
  host = await startHost()
  const port = host.server.port
  assert.ok(port)
  const origin = 'http://127.0.0.1:' + port
  await host.engine.dispatch({ id: 'ios-offline-project', at: Date.now(), command: {
    type: 'workspace.register', path: project, trusted: true,
  } })
  const workspaceId = [...host.engine.current.workspaces.keys()][0]!
  await host.engine.dispatch({ id: 'ios-offline-thread', at: Date.now(), command: {
    type: 'session.create', workspaceId, driverKind: 'claude',
  } })
  const sessionId = [...host.engine.current.sessions.keys()][0]!
  const thread = origin + '/s/' + sessionId
  assert.equal((await fetch(thread).then(response => response.text())).includes('data-prompt'), true)
  const steps: SimulatorStep[] = [
    { command: 'activate' },
    { command: 'expect', text: 'Start the conversation', seconds: 120 },
    { command: 'expectexact', text: 'Attach files', seconds: 30 },
    { command: 'net', state: 'offline' },
    { command: 'expect', text: 'Host disconnected.', seconds: 30 },
    { command: 'tapexact', text: 'Attach files' },
    { command: 'tree', name: 'ios-attachment-menu' },
    { command: 'tapexact', text: 'Photo Library' },
    selectPhoto,
    { command: 'expectexact', text: 'Offline fixture.png', seconds: 90 },
    { command: 'expectexact', text: 'Waiting for the host…', seconds: 90 },
    { command: 'tapexact', text: 'Message' },
    { command: 'type', text: prompt },
    { command: 'tapexact', text: 'Queue' },
    { command: 'expect', text: 'Waiting to sync', seconds: 30 },
    { command: 'shot', name: 'ios-offline-queued' },
    { command: 'background', seconds: 2 },
    { command: 'expect', text: 'Waiting to sync', seconds: 30 },
    { command: 'shot', name: 'ios-offline-resumed' },
    { command: 'terminate' },
    { command: 'net', state: 'online' },
    { command: 'launch' },
    { command: 'expect', text: reply, seconds: 120 },
    { command: 'absent', text: 'Waiting to sync' },
    { command: 'shot', name: 'ios-offline-delivered' },
  ]
  control = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/script') return new Response(serialize(steps))
      if (request.method === 'GET' && url.pathname === '/offline' && host) {
        host.stop()
        host = undefined
        return new Response('Fixture host stopped')
      }
      if (request.method === 'GET' && url.pathname === '/online' && !host) {
        host = await startHost(port)
        return new Response('Fixture host restored')
      }
      if (request.method === 'POST' && url.pathname === '/note') {
        console.log(await request.text())
        return new Response(null, { status: 204 })
      }
      if (request.method === 'POST' && url.pathname === '/save') {
        const name = url.searchParams.get('name') ?? ''
        if (/^[\w-]+\.(png|txt)$/u.test(name)) {
          await Bun.write(join(artifacts, name), request)
          return new Response(null, { status: 204 })
        }
      }
      return new Response(null, { status: 404 })
    },
  })
  const driver = { output: join(root, 'Driver'), projectName: 'CraftDriver', controlUrl: control.url.origin }
  if (sourceDriver) sourceDriver.initSimulatorDriver({ bundleId, ...driver })
  else prepareIosSimulatorDriver({ appName: 'Harness', bundleId, simulator: driver })
  generateXcodeProject(xcodegen, driver.output)
  console.log('Generated the XCTest project with Pantry XcodeGen ' + xcodegen.version)
  const testApp = join(root, basename(app))
  cpSync(app, testApp, { recursive: true })
  const config = Bun.file(join(testApp, 'craft.config.json'))
  const shell = await config.json()
  await Bun.write(config, JSON.stringify({ ...shell, devServerURL: thread, trustedOrigins: [origin] }))

  if (suppliedSimulator) {
    simulator = suppliedSimulator
  }
  else {
    const devices = JSON.parse(await output(['xcrun', 'simctl', 'list', 'devicetypes', '--json'])).devicetypes as Array<{ identifier: string, productFamily: string }>
    const phone = devices.find(device => device.productFamily === 'iPhone')
    assert.ok(phone, 'An iPhone Simulator device type is required.')
    simulator = (await output(['xcrun', 'simctl', 'create', 'Harness Offline QA', phone.identifier])).trim()
    ownedSimulator = true
  }
  await run(['xcrun', 'simctl', 'bootstatus', simulator, '-b'])
  await run(['xcrun', 'simctl', 'status_bar', simulator, 'override', '--time', '9:41', '--dataNetwork', 'wifi', '--wifiMode', 'active', '--wifiBars', '3', '--batteryState', 'discharging', '--batteryLevel', '100'])
  const image = join(root, 'Offline fixture.png')
  await Bun.write(image, photo)
  await run(['xcrun', 'simctl', 'addmedia', simulator, image], { timeout: 300_000 })
  await run(['xcrun', 'simctl', 'install', simulator, testApp])
  await run(['xcrun', 'simctl', 'launch', simulator, bundleId])
  await run(['xcodebuild', '-project', driver.projectName + '.xcodeproj', '-scheme', driver.projectName,
    '-destination', 'id=' + simulator, '-derivedDataPath', join(root, 'DerivedData'), '-resultBundlePath', join(artifacts, 'ios-offline.xcresult'),
    '-parallel-testing-enabled', 'NO', '-collect-test-diagnostics', 'never', '-jobs', '2', 'ONLY_ACTIVE_ARCH=YES', 'CODE_SIGNING_ALLOWED=NO', 'test'], { cwd: driver.output })

  assert.deepEqual(delivered.map(turn => turn.message), [prompt])
  const attachment = delivered[0]!.attachment
  assert.ok(host && attachment.length)
  const session = host.engine.current.sessions.get(sessionId)
  assert.ok(session)
  assert.equal(session.followUps.entries.length, 0)
  const turns = session.turns
  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.prompt, prompt)
  assert.equal(turns[0]?.response, reply)
  const files = turns[0]?.attachments ?? []
  assert.equal(files.length, 1)
  assert.ok(files[0]?.image)
  assert.equal(files[0]?.size, attachment.length)
  const received = join(root, 'received-image')
  await Bun.write(received, attachment)
  const dimensions = await output(['/usr/bin/sips', '-g', 'pixelWidth', '-g', 'pixelHeight', received])
  assert.match(dimensions, /pixelWidth: 32\b/u)
  assert.match(dimensions, /pixelHeight: 32\b/u)
  const captures = ['queued', 'resumed', 'delivered'].map(name => 'ios-offline-' + name + '.png')
  for (const name of captures)
    assert.ok((await Bun.file(join(artifacts, name)).stat()).size > 1024, 'Missing native capture: ' + name)
  await Bun.write(join(artifacts, 'manifest.json'), JSON.stringify({
    fixture: 'offline-iOS-photo',
    status: 'passed',
    revision: (await output(['git', 'rev-parse', 'HEAD'])).trim(),
    simulator,
    bundleId,
    deliveredTurns: delivered.length,
    attachmentBytes: attachment.length,
    attachmentSha256: new Bun.CryptoHasher('sha256').update(attachment).digest('hex'),
    captures,
  }, null, 2) + '\n')
  console.log('PASS installed iOS app queued a photo offline, survived Home and a process restart, and delivered one attachment after host restart.')
}
finally {
  control?.stop(true)
  host?.stop()
  if (ownedSimulator && simulator) {
    await Bun.spawn(['xcrun', 'simctl', 'shutdown', simulator]).exited
    await Bun.spawn(['xcrun', 'simctl', 'delete', simulator]).exited
  }
  rmSync(root, { recursive: true, force: true })
  process.off('SIGTERM', stop)
  process.off('SIGINT', stop)
}
