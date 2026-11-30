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
  let typed = ''
  let scrollTop = 0
  let renderedLayout = ''
  const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const { pathname: path, searchParams } = new URL(request.url)
    if (path === '/typed') {
      typed = searchParams.get('value') ?? ''
      return new Response(null, { status: 204 })
    }
    if (path === '/scrolled') {
      scrollTop = Number(searchParams.get('top'))
      return new Response(null, { status: 204 })
    }
    if (path === '/state') {
      stateRequests++
      renderedLayout = searchParams.get('layout') ?? ''
      return new Response(changed ? 'red' : 'green')
    }
    if (path === '/redirect') return Response.redirect(outside.url.href)
    if (path !== '/') return new Response(null, { status: 404 })
    documents++
    return new Response(`<!doctype html><html style="background:green"><body style="height:2300px">
      <input aria-label="Fixture text" style="position:absolute;left:20px;top:40px">
      <script>
      const entry = document.querySelector('input');
      entry.addEventListener('input', () => fetch('/typed?value=' + encodeURIComponent(entry.value)));
      addEventListener('scroll', () => fetch('/scrolled?top=' + scrollY));
      setInterval(async () => {
        const layout = [innerWidth, innerHeight, matchMedia('(max-width: 600px)').matches, entry.value].join(':');
        document.documentElement.style.background = await fetch('/state?layout=' + encodeURIComponent(layout)).then(r => r.text());
      }, 200);
      fetch('/redirect').catch(() => {});
      new Image().src = ${JSON.stringify(outside.url.href)};
    </script></body></html>`, { headers: { 'content-type': 'text/html' } })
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
    const point = { x: 40 / 1024, y: 50 / 720 }
    await expect(browser.interact(id, { ...scope, deviceId: 'other' }, { type: 'click', ...point }))
      .rejects.toMatchObject({ status: 404 })
    await browser.interact(id, scope, { type: 'click', ...point })
    await browser.interact(id, scope, { type: 'text', text: 'hello π' })
    await browser.interact(id, scope, { type: 'key', key: 'ArrowRight' })
    await browser.interact(id, scope, { type: 'text', text: '!' })
    await browser.interact(id, scope, { type: 'scroll', ...point, dx: 0, dy: 300 })
    const inputDeadline = Date.now() + 5000
    while ((typed !== 'hello π!' || scrollTop !== 300) && Date.now() < inputDeadline) await Bun.sleep(50)
    expect(typed).toBe('hello π!')
    expect(scrollTop).toBe(300)
    changed = true
    const deadline = Date.now() + 7000
    let updated = initial
    while (Buffer.from(initial).equals(updated) && Date.now() < deadline) {
      await Bun.sleep(250)
      updated = await browser.frame(id, scope)
    }
    expect(Buffer.from(initial).equals(updated)).toBe(false)
    const size = { width: 390, height: 844 }
    const oldSize = { width: 1024, height: 720 }
    const resize = browser.interact(id, scope, { type: 'viewport', size })
    await Promise.all([resize, browser.frame(id, scope)])
    await expect(browser.interact(id, scope, { type: 'click', x: 0.5, y: 0.5, frame: oldSize }))
      .rejects.toMatchObject({ status: 409 })
    const resized = Date.now() + 5000
    while (renderedLayout !== '390:844:true:hello π!' && Date.now() < resized) await Bun.sleep(50)
    expect(renderedLayout).toBe('390:844:true:hello π!')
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
