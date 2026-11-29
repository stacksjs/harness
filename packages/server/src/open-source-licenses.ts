import { readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { workspaceReturn } from './settings-location'

const catalogPath = '/settings/about/licenses'
const packageName = /^(?:@[a-z\d._-]+\/)?[a-z\d][a-z\d._-]*$/i
const noticeFile = /^(?:licen[cs]es?|copying|notice)(?:[._-][\w.-]+)?$/i

interface PackageManifest {
  name?: string
  version?: string
  license?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface LicenseEntry {
  id: string
  name: string
  version: string
  license: string
  surfaces: Set<string>
  files: Map<string, string>
}

async function readManifest(directory: string): Promise<PackageManifest | null> {
  try {
    return JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as PackageManifest
  }
  catch {
    return null
  }
}

async function installedPackage(from: string, name: string, resolutions: Map<string, Promise<string | null>>): Promise<string | null> {
  if (!packageName.test(name)) return null
  for (let directory = from; ; directory = dirname(directory)) {
    const path = join(directory, 'node_modules', name)
    let resolution = resolutions.get(path)
    if (!resolution) {
      resolution = realpath(path).catch(() => null)
      resolutions.set(path, resolution)
    }
    const installed = await resolution
    if (installed) return installed
    if (dirname(directory) === directory) return null
  }
}

export async function readLicenseCatalog(root: string): Promise<LicenseEntry[]> {
  const entries = new Map<string, LicenseEntry>()
  const visited = new Set<string>()
  const manifests = new Map<string, Promise<PackageManifest | null>>()
  const resolutions = new Map<string, Promise<string | null>>()

  async function visit(directory: string, surface: string, workspace = false): Promise<void> {
    const visitKey = directory + '\0' + surface
    if (visited.has(visitKey)) return
    visited.add(visitKey)
    let pending = manifests.get(directory)
    if (!pending) {
      pending = readManifest(directory)
      manifests.set(directory, pending)
    }
    const manifest = await pending
    if (!manifest) return

    const name = manifest.name
    if (!workspace && typeof name === 'string' && packageName.test(name) && !name.startsWith('@harness/')) {
      const version = typeof manifest.version === 'string' ? manifest.version : ''
      const id = version ? name + '@' + version : name
      let entry = entries.get(id)
      if (!entry) {
        entry = {
          id, name, version, license: typeof manifest.license === 'string' ? manifest.license : '',
          surfaces: new Set(), files: new Map(),
        }
        entries.set(id, entry)
      }
      if (entry.files.size === 0) {
        const files = await readdir(directory, { withFileTypes: true }).catch(() => [])
        for (const file of files) {
          if (file.isFile() && noticeFile.test(file.name))
            entry.files.set(file.name, join(directory, file.name))
        }
      }
      entry.surfaces.add(surface)
    }

    const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })
    for (const dependency of dependencies) {
      const resolved = await installedPackage(directory, dependency, resolutions)
      if (resolved) await visit(resolved, surface)
    }
  }

  await visit(root, 'App and framework', true)
  await visit(join(root, 'packages/server'), 'Host server', true)
  await visit(join(root, 'packages/drivers'), 'Provider adapters', true)
  await visit(join(root, 'packages/client'), 'Workspace client', true)
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true }))
}

export async function licenseCatalogView(catalog: readonly LicenseEntry[], params: URLSearchParams) {
  const from = workspaceReturn(params.get('from'))
  const query = (params.get('q') ?? '').trim().slice(0, 160)
  const selectedId = params.get('package')
  const selected = catalog.find(entry => entry.id === selectedId)
  const notices = []
  if (selected) {
    for (const [name, path] of [...selected.files].sort(([a], [b]) => a.localeCompare(b))) {
      const text = await readFile(path, 'utf8').catch(() => null)
      if (text) notices.push({ name, text })
    }
  }

  const href = (id?: string) => {
    const search = new URLSearchParams({ from })
    if (query) search.set('q', query)
    if (id) search.set('package', id)
    return catalogPath + '?' + search
  }
  const row = (entry: LicenseEntry) => ({
    id: entry.id,
    name: entry.name,
    version: entry.version,
    license: entry.license,
    surfaces: [...entry.surfaces].sort().join(', '),
    href: href(entry.id),
  })
  return {
    from, query, missing: selectedId !== null && !selected, listHref: href(),
    aboutHref: '/settings/about?' + new URLSearchParams({ from }),
    entries: selected || selectedId !== null ? [] : catalog.map(row),
    selected: selected ? row(selected) : null,
    notices,
  }
}
