import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { tailscalePort } from '../../app/Support/tailscale'

test.skipIf(process.platform === 'win32')('publishes and reuses a private root without replacing another Serve route or Funnel', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-tailscale-'))
  const state = join(directory, 'serve.json')
  const calls = join(directory, 'mutations.log')
  const host = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: () => new Response(null, { status: 204, headers: { 'x-harness-route-ready': '1' } }),
  })
  try {
    const cli = join(directory, 'tailscale')
    const support = fileURLToPath(new URL('../../app/Support/tailscale.ts', import.meta.url))
    const target = `http://127.0.0.1:${host.port}`
    const authority = 'desk.example.ts.net:8443'
    const initial = { TCP: { '443': { HTTPS: true } }, Web: { 'desk.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:6000' } } } } }
    await writeFile(state, JSON.stringify(initial))
    await writeFile(calls, '')
    await writeFile(cli, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
const state = Bun.file(${JSON.stringify(state)})
if (args[0] === 'status') {
  console.log(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'desk.example.ts.net.', CapMap: { https: [] } } }))
}
else if (args.join(' ') === 'serve status --json') {
  console.log(await state.text())
}
else {
  if (args.join(' ') !== ${JSON.stringify(`serve --bg --https=8443 --set-path=/ ${target}`)}) process.exit(4)
  appendFileSync(${JSON.stringify(calls)}, 'publish\\n')
  const config = await state.json()
  config.TCP['8443'] = { HTTPS: true }
  config.Web[${JSON.stringify(authority)}] = { Handlers: { '/': { Proxy: args[4] } } }
  await Bun.write(state, JSON.stringify(config))
}
`, { mode: 0o700 })
    const connect = async () => {
      const child = Bun.spawn([
        process.execPath, '--config=/dev/null', '-e',
        `import { ensureTailscaleHttps } from ${JSON.stringify(support)}; console.log(await ensureTailscaleHttps(${host.port}, 8443))`,
      ], { env: { ...process.env, PATH: directory + delimiter + process.env.PATH }, stdout: 'pipe', stderr: 'pipe' })
      const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      return { out: out.trim(), error, code }
    }
    expect(await connect()).toMatchObject({ out: 'https://desk.example.ts.net:8443', code: 0 })
    expect(await connect()).toMatchObject({ out: 'https://desk.example.ts.net:8443', code: 0 })
    const configured = JSON.parse(await readFile(state, 'utf8'))
    expect(configured.Web['desk.example.ts.net:443']).toEqual(initial.Web['desk.example.ts.net:443'])
    await writeFile(state, JSON.stringify({ ...configured, AllowFunnel: { [authority]: true } }))
    expect(await connect()).toMatchObject({ code: 1, error: expect.stringContaining('already exposes another route') })
    configured.Web[authority].Handlers['/'].Proxy = 'http://127.0.0.1:4111'
    await writeFile(state, JSON.stringify(configured))
    expect(await connect()).toMatchObject({ code: 1, error: expect.stringContaining('already exposes another route') })
    expect(await readFile(calls, 'utf8')).toBe('publish\n')
    expect(tailscalePort()).toBe(443)
    expect(() => tailscalePort('65536')).toThrow('valid Tailscale HTTPS port')
  }
  finally {
    host.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
