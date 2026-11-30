import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { readLocalToken } from '@harness/server'
import { toTerminal } from 'ts-qr-codes'
import { dispatch } from '../Support/dispatch'
import { boot, commandId } from '../Support/engine'

/**
 * Pair a device, and take that pairing back.
 *
 * Pairing goes through the running server rather than the store directly: the
 * code lives in that process's memory and is meant to be short-lived, so a
 * second process minting its own would issue codes nothing will ever accept.
 *
 * Revoking goes straight to the log, so it still works when the server is down
 * — which is exactly the situation a lost phone creates.
 */

async function mintCode(url: string, address?: string): Promise<void> {
  const token = await readLocalToken()
  if (!token) {
    console.error('No local token found. Is the server running with `--remote`?')
    process.exit(1)
  }

  const response = await fetch(`${url}/pair/new`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, ...(address && { 'content-type': 'application/json' }) },
    body: address ? JSON.stringify({ address }) : undefined,
  }).catch(() => null)

  if (!response) {
    console.error(`Could not reach the harness server at ${url}.`)
    console.error('Start it with `./buddy harness:serve --remote`.')
    process.exit(1)
  }

  const result = await response.json().catch(() => null)
  if (!response.ok || !result) {
    console.error(result?.error || 'The Harness host could not create a pairing invitation.')
    process.exit(1)
  }

  const { code, expiresAt, link } = result as { code: string, expiresAt: number, link?: string }
  const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000))
  console.log('')
  console.log(`    ${code}`)
  console.log('')
  if (link) {
    console.log(`  Open this link on the other device. Valid for ${minutes} minutes, once.`)
    console.log(`  ${link}`)
    if (process.stdout.isTTY) console.log(toTerminal(link))
  }
  else {
    console.log(`  Open the host’s network address on the other device and enter the code. Valid for ${minutes} minutes, once.`)
  }
}

export default function (cli: CLI) {
  cli
    .command('harness:pair', 'Create a one-time pairing invitation for another device')
    .option('--url <url>', 'Local Harness server URL', { default: 'http://127.0.0.1:3789' })
    .option('--address <address>', 'Reachable address to include in the link and QR code')
    .action(async (options: { url: string, address?: string }) => {
      await mintCode(options.url.replace(/\/$/, ''), options.address)
    })

  cli
    .command('harness:devices', 'List the devices paired with this harness')
    .action(async () => {
      const engine = await boot()
      const devices = [...engine.current.devices.values()]

      if (devices.length === 0) {
        console.log('No devices are paired.')
        console.log('Run `./buddy harness:serve --remote` and pair one from a phone.')
        return
      }

      for (const device of devices) {
        const when = new Date(device.pairedAt).toISOString().slice(0, 16).replace('T', ' ')
        console.log(`  ${device.id}  ${device.name.padEnd(28)}  paired ${when}`)
      }
    })

  cli
    .command('harness:revoke <deviceId>', "Withdraw a device's access")
    .option('--url [url]', 'Server websocket URL', { default: 'ws://127.0.0.1:3789/ws' })
    .action(async (deviceId: string, options: { url: string }) => {
      const engine = await boot()
      const device = engine.current.devices.get(deviceId)
      if (!device) {
        console.error(`No device with id ${deviceId}. Run \`./buddy harness:devices\` to list them.`)
        process.exit(1)
      }

      // Through the running server when there is one, so it stops honouring
      // the token immediately and drops the socket that device already holds.
      // Writing straight to the log instead would leave that process with a
      // projection where the device is still paired.
      const result = await dispatch({
        id: commandId('revoke'),
        at: Date.now(),
        command: { type: 'device.revoke', deviceId },
      }, options.url)

      console.log(`revoked ${device.name} (${deviceId})`)
      if (result.via === 'log')
        console.log('  (no server was running; this applies when one next starts)')
    })
}
