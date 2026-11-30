import type { AddressInfo, Socket } from 'node:net'
import { connect, createServer } from 'node:net'

const offline = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="3">
  <title>Reconnecting to Harness</title>
  <style>
    :root { color-scheme: light dark; background: Canvas; color: CanvasText; font: 1rem system-ui, sans-serif; }
    body { display: grid; place-items: center; min-height: 100vh; margin: 0; }
    main { max-width: 30rem; padding: 1.5rem; }
    h1 { margin: 0 0 .5rem; font-size: 1.25rem; }
    p { margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <main>
    <h1>Reconnecting to Harness</h1>
    <p>Waiting for the SSH host. This window will reload when the connection returns.</p>
  </main>
</body>
</html>`
const offlineResponse = 'HTTP/1.1 503 Service Unavailable\r\n'
  + 'Connection: close\r\nCache-Control: no-store\r\nRetry-After: 3\r\nContent-Type: text/html; charset=utf-8\r\n'
  + `Content-Length: ${Buffer.byteLength(offline)}\r\n\r\n${offline}`

/** Keep Craft's origin bound while an OpenSSH forward is replaced. */
export async function openDesktopSshRoute() {
  const clients = new Set<Socket>()
  let destination: number | undefined
  const listener = createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client)
    client.once('close', () => clients.delete(client))
    client.on('error', () => client.destroy())
    if (destination === undefined) {
      client.end(offlineResponse, () => client.destroy())
      return
    }

    const upstream = connect({ host: '127.0.0.1', port: destination, allowHalfOpen: true })
    upstream.on('error', () => client.destroy())
    upstream.once('close', () => {
      if (!upstream.readableEnded) client.destroy()
    })
    client.once('close', () => upstream.destroy())
    client.pipe(upstream).pipe(client)
  })

  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', () => {
      listener.off('error', reject)
      resolve()
    })
  })

  function setTunnel(origin?: string): void {
    destination = origin === undefined ? undefined : Number(new URL(origin).port)
    for (const client of clients) client.destroy()
  }

  return {
    origin: `http://127.0.0.1:${(listener.address() as AddressInfo).port}`,
    setTunnel,
    close: (): Promise<void> => {
      setTunnel()
      return new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
    },
  }
}
