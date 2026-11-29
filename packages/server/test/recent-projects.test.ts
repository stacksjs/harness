import { expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { recentProjects } from '../src/recent-projects'

it('discovers recent projects from native history without importing sessions', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-recent-projects-')))
  const now = Date.now()
  try {
    const repo = join(root, 'repository')
    const folder = join(root, 'folder')
    const alias = join(root, 'alias')
    const registered = join(root, 'registered')
    const old = join(root, 'old')
    const external = join(root, 'external')
    for (const directory of [join(repo, '.git'), folder, registered, old, external]) mkdirSync(directory, { recursive: true })
    symlinkSync(repo, alias, 'junction')
    function history(file: string, row: object, age: number): string {
      const path = join(root, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(row) + '\n')
      utimesSync(path, new Date(now - age), new Date(now - age))
      return path
    }
    history('claude/project/repository.jsonl', { type: 'user', cwd: alias, message: 'private prompt' }, 2_000)
    history('claude/project/registered.jsonl', { type: 'user', cwd: registered }, 0)
    history('claude/project/old.jsonl', { type: 'user', cwd: old }, 31 * 86_400_000)
    history('codex/2026/11/29/repository.jsonl', { type: 'session_meta', payload: { cwd: repo } }, 1_000)
    history('codex/2026/11/29/deleted.jsonl', { type: 'session_meta', payload: { cwd: join(root, 'deleted') } }, 0)
    history('pi/folder.jsonl', { type: 'session', cwd: folder }, 0)
    const other = history('outside/external.jsonl', { type: 'session', cwd: external }, 0)
    symlinkSync(other, join(root, 'pi', 'linked.jsonl'))
    writeFileSync(join(root, 'pi', 'broken.jsonl'), '{malformed}\n')

    const result = await recentProjects([
      { provider: 'claude', directories: [join(root, 'claude')] },
      { provider: 'codex', directories: [join(root, 'codex')] },
      { provider: 'pi', directories: [join(root, 'pi')] },
    ], new Set([registered]), now)
    expect(result.incomplete).toBe(true)
    expect(result.projects.map(({ path, name, providers, git }) => ({ path, name, providers, git }))).toEqual([
      { path: repo, name: 'repository', providers: ['claude', 'codex'], git: true },
      { path: folder, name: 'folder', providers: ['pi'], git: false },
    ])
    expect(JSON.stringify(result)).not.toContain('private prompt')
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})
