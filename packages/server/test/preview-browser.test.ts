import { expect, test } from 'bun:test'
import { PreviewBrowser, previewBrowserDestination } from '../src/preview-browser'

test('a host preview resolves only a registered loopback listener and retains the requested page', () => {
  const inventory = [{ url: 'http://127.0.0.1:32789/' }, { url: 'http://[::1]:5678/' }]
  expect(previewBrowserDestination('http://localhost:32789/page?filter=one#target', inventory)?.href)
    .toBe('http://127.0.0.1:32789/page?filter=one#target')
  expect(previewBrowserDestination('http://[::1]:5678/page', inventory)?.pathname).toBe('/page')
  for (const url of [
    'http://127.0.0.1:32790', 'http://[::1]:32789', 'http://127.0.0.2:32789',
    'http://user@localhost:32789', 'https://localhost:32789', 'http://example.com:32789',
  ]) expect(previewBrowserDestination(url, inventory)).toBeUndefined()
})

const executable = process.env.HARNESS_TEST_PREVIEW_CHROMIUM
test.skipIf(!executable)('captures changes from one isolated page and blocks requests to another listener', async () => {
  let outsideRequests = 0
  const outside = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    outsideRequests++
    return new Response('Outside the preview scope.')
  } })
  let documents = 0
  let stateRequests = 0
  let changed = false
  const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/state') {
      stateRequests++
      return new Response(changed ? 'red' : 'green')
    }
    if (path === '/redirect') return Response.redirect(outside.url.href)
    if (path !== '/') return new Response(null, { status: 404 })
    documents++
    return new Response(`<!doctype html><html style="background:green"><script>
      setInterval(async () => {
        document.documentElement.style.background = await fetch('/state').then(r => r.text());
      }, 200);
      fetch('/redirect').catch(() => {});
      new Image().src = ${JSON.stringify(outside.url.href)};
    </script></html>`, { headers: { 'content-type': 'text/html' } })
  } })
  const browser = new PreviewBrowser(executable!)
  const scope = { sessionId: 1, workspaceId: 2, deviceId: 'viewer', tokenHash: 'original' }
  try {
    const id = await browser.open(scope, site.url)
    const initial = await browser.frame(id, scope)
    expect([...initial.slice(0, 2)]).toEqual([0xFF, 0xD8])
    await expect(browser.frame(id, { ...scope, sessionId: 3 })).rejects.toMatchObject({ status: 404 })
    await expect(browser.frame(id, { ...scope, deviceId: 'other' })).rejects.toMatchObject({ status: 404 })
    await expect(browser.frame(id, { ...scope, tokenHash: 'renewed' })).rejects.toMatchObject({ status: 404 })
    changed = true
    const deadline = Date.now() + 7000
    let updated = initial
    while (Buffer.from(initial).equals(updated) && Date.now() < deadline) {
      await Bun.sleep(250)
      updated = await browser.frame(id, scope)
    }
    expect(Buffer.from(initial).equals(updated)).toBe(false)
    expect(documents).toBe(1)
    expect(stateRequests).toBeGreaterThan(0)
    expect(outsideRequests).toBe(0)
    await browser.close(id, scope)
    await expect(browser.frame(id, scope)).rejects.toMatchObject({ status: 404 })
  }
  finally {
    browser.stop()
    site.stop(true)
    outside.stop(true)
  }
}, 55_000)
