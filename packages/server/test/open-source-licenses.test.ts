import { expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { licenseCatalogView, readLicenseCatalog } from '../src/open-source-licenses'
import { renderHarnessTemplate } from '../src/views'

it('reads installed runtime versions and complete package notices without exposing host paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-license-test-'))
  async function fixture(path: string, manifest: object, notice?: string) {
    const folder = join(root, path)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'package.json'), JSON.stringify(manifest))
    if (notice) await writeFile(join(folder, 'LICENSE.md'), notice)
  }

  try {
    const text = 'First line\n\n  Full attribution for authors. <script>Literal text</script>\n'
    await fixture('.', { name: 'harness', dependencies: { sample: '*' }, devDependencies: { ignored: '*' } })
    await fixture('packages/server', { dependencies: { sample: '*' } })
    await fixture('packages/client', { dependencies: { sample: '*' } })
    await fixture('node_modules/sample', { name: 'sample', version: '2.0.0', license: 'MIT', dependencies: { 'extra-package': '*' } }, text)
    await fixture('packages/server/node_modules/sample', { name: 'sample', version: '1.0.0', license: 'ISC' }, 'An older edition.')
    await fixture('node_modules/extra-package', { name: 'extra-package', version: '3.0.0', license: 'BSD-2-Clause' })
    await fixture('node_modules/ignored', { name: 'ignored', version: '1.0.0' }, 'Development only')
    const catalog = await readLicenseCatalog(root)
    expect(catalog.map(item => item.id)).toEqual(['extra-package@3.0.0', 'sample@1.0.0', 'sample@2.0.0'])

    const from = '/s/123?workspace=456#turn-7'
    const list = await licenseCatalogView(catalog, new URLSearchParams({ from, q: 'sample MIT' }))
    const link = list.entries.find(entry => entry.id === 'sample@2.0.0')!
    expect(link.surfaces).toBe('App and framework, Workspace client')
    const selected = await licenseCatalogView(catalog, new URL(link.href, 'http://harness.local').searchParams)
    expect(selected.notices).toEqual([{ name: 'LICENSE.md', text }])
    expect(new URL(selected.aboutHref, 'http://harness.local').searchParams.get('from')).toBe(from)
    expect(selected.query).toBe('sample MIT')
    expect(JSON.stringify(selected)).not.toContain(root)
    const template = join(import.meta.dir, '../../../resources/views/harness-licenses.stx')
    const html = await renderHarnessTemplate(template, { ...selected, __stx_inject_css: false })
    expect(html).toContain('&lt;script&gt;Literal text&lt;/script&gt;')
    expect(html).not.toContain('<script>Literal text</script>')
    expect((await licenseCatalogView(catalog, new URLSearchParams({ package: 'extra-package@3.0.0' }))).notices).toEqual([])

    const missing = await licenseCatalogView(catalog, new URLSearchParams({ package: '../LICENSE.md', from: '//other.example' }))
    expect(missing.missing).toBe(true)
    expect(missing.from).toBe('/')
    expect(missing.notices).toEqual([])
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
})
