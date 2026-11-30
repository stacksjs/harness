import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeBinary, runQuiet } from '../src/cli-driver'

it.skipIf(process.platform === 'win32')('collects CLI output after the launcher exits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-cli-probe-'))
  const binary = join(dir, 'provider')
  try {
    // A wrapper can exit while its worker still owns the stdout pipe.
    writeFileSync(binary, "#!/bin/sh\n(sleep 0.2; printf 'provider 1.2.3\\n') &\nexit 0\n", { mode: 0o755 })
    expect(await runQuiet(binary, [])).toEqual({ ok: true, output: 'provider 1.2.3\n' })
    expect(await probeBinary(binary)).toEqual({ status: 'ready', version: 'provider 1.2.3', binaryPath: binary })
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
