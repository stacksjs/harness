import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { directOrigin } from '@harness/server/direct-environment'

export async function readDesktopOrigin(path: string): Promise<string | undefined> {
  try {
    const raw = (await readFile(path, 'utf8')).trim()
    const origin = directOrigin(raw)
    if (!origin) throw new Error('The saved desktop address is invalid. Run harness:desktop --local to reset it.')
    return origin
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function saveDesktopOrigin(path: string, address: string): Promise<void> {
  const origin = directOrigin(address)
  if (!origin) throw new Error('Enter an HTTP or HTTPS host address.')
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + crypto.randomUUID() + '.tmp'
  try {
    await writeFile(temporary, origin + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  }
  finally {
    await rm(temporary, { force: true })
  }
}
