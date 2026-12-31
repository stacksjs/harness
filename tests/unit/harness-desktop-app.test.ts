import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { joinPaths, loginShellPath } from '../../app/Desktop/shell-path'
import { renderHarnessTemplate } from '../../packages/server/src/views'

const folder = mkdtempSync(join(tmpdir(), 'harness-shell-'))
function shell(name: string, body: string): string {
  const path = join(folder, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
afterEach(() => { for (const name of ['chatty', 'hangs']) rmSync(join(folder, name), { force: true }) })

test('reads the PATH a login shell sets, past whatever its profile prints', async () => {
  const path = shell('chatty', 'echo "Welcome back"; PATH="/opt/agents:/usr/bin"; export PATH; [ "$1" = -ilc ] && eval "$2"; echo bye')
  expect(await loginShellPath(path)).toBe('/opt/agents:/usr/bin')
})

test('starts without that PATH when the shell hangs, is missing, or is not set', async () => {
  expect(await loginShellPath(shell('hangs', 'exec sleep 30'), 100)).toBe('')
  expect(await loginShellPath(join(folder, 'none'))).toBe('')
  expect(await loginShellPath('')).toBe('')
})

test('joins PATH values in order without repeating a folder', () => {
  expect(joinPaths('/a:/b', undefined, '/b::/c')).toBe('/a:/b:/c')
})

test('keeps STX runtime caches inside HARNESS_DATA_DIR instead of writing .stx into cwd', async () => {
  const launcher = readFileSync(resolve(import.meta.dir, '../../app/Desktop/launcher.ts'), 'utf8')
  expect(launcher).toContain('STX_DIR: join(dataDir, \'storage/framework/stx\')')

  const scratchCwd = mkdtempSync(join(tmpdir(), 'harness-stx-cwd-'))
  const dataDir = mkdtempSync(join(tmpdir(), 'harness-stx-data-'))
  const savedCwd = process.cwd()
  const savedDataDir = process.env.HARNESS_DATA_DIR
  const savedStxDir = process.env.STX_DIR
  try {
    delete process.env.STX_DIR
    process.env.HARNESS_DATA_DIR = dataDir
    process.chdir(scratchCwd)

    const template = join(scratchCwd, 'sample.stx')
    writeFileSync(template, '<div class="text-sm">Buddy</div>')
    const html = await renderHarnessTemplate(template, {}, { autoShell: false })
    expect(html).toContain('Buddy')

    const { savePersistedMemos } = await import('@stacksjs/stx/persisted-memo')
    savePersistedMemos()

    const env: Record<string, string | undefined> = process.env
    expect(env.STX_DIR).toBe(join(resolve(dataDir), 'storage/framework/stx'))
    expect(existsSync(join(scratchCwd, '.stx'))).toBe(false)
  }
  finally {
    process.chdir(savedCwd)
    if (savedDataDir === undefined) delete process.env.HARNESS_DATA_DIR
    else process.env.HARNESS_DATA_DIR = savedDataDir
    if (savedStxDir === undefined) delete process.env.STX_DIR
    else process.env.STX_DIR = savedStxDir
    rmSync(scratchCwd, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})
