import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { isLoopbackHost, readLocalToken } from '@harness/server'
import { openPreviewForward, pairPreviewForward, previewHost } from '../Support/preview-forward'

export default function (cli: CLI) {
  cli.command('harness:forward <session> <port>', 'Forward a running thread preview to this machine')
    .option('--url <url>', 'Harness host origin', { default: 'http://127.0.0.1:3789' })
    .option('--local-port <port>', 'Local port, or 0 to select a free port', { default: '0' })
    .option('--token-file <path>', 'File containing an existing Harness device token')
    .option('--pair', 'Enter a one-time code and pair for this forward')
    .action(async (session: string, port: string, options: { url: string, localPort: string, tokenFile?: string, pair?: boolean }) => {
      try {
        const origin = previewHost(options.url)
        if (options.tokenFile && options.pair) throw new Error('Choose either --pair or --token-file.')
        const token = options.pair ? await pairPreviewForward(origin, prompt('Harness pairing code') ?? '')
          : options.tokenFile || isLoopbackHost(new URL(origin).hostname) ? await readLocalToken(options.tokenFile) : null
        if (!token) throw new Error('Use --pair or provide a Harness token file.')
        const forward = await openPreviewForward({ origin, sessionId: Number(session), port: Number(port), token, localPort: Number(options.localPort) })
        console.log(`Forwarding thread ${session} port ${port} at ${forward.url}. Press Ctrl+C to stop.`)
        const stop = async () => {
          process.removeListener('SIGINT', stop)
          process.removeListener('SIGTERM', stop)
          await forward.close()
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      }
      catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
}
