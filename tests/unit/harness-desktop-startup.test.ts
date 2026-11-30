import { expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDesktopOrigin, saveDesktopOrigin } from '../../app/Support/desktop-startup'

test('the desktop startup preference stores only a normalized host address', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-desktop-startup-'))
  const path = join(root, 'desktop-startup')
  try {
    expect(await readDesktopOrigin(path)).toBeUndefined()
    await saveDesktopOrigin(path, 'https://HARNESS.example/')
    expect(await readDesktopOrigin(path)).toBe('https://harness.example')
    await expect(saveDesktopOrigin(path, 'https://harness.example/pair#code=fixture')).rejects.toThrow('host address')
    expect(await readFile(path, 'utf8')).toBe('https://harness.example\n')
    await Promise.all([
      saveDesktopOrigin(path, 'http://host-a.example:8181'),
      saveDesktopOrigin(path, 'http://host-b.example:9191'),
    ])
    expect(['http://host-a.example:8181', 'http://host-b.example:9191']).toContain(await readDesktopOrigin(path))
    expect(await readdir(root)).toEqual(['desktop-startup'])
    await writeFile(path, 'corrupt')
    await expect(readDesktopOrigin(path)).rejects.toThrow('harness:desktop --local')
  }
  finally { await rm(root, { recursive: true, force: true }) }
})
