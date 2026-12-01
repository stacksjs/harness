import type { MobileConfig } from '@stacksjs/types'
import pkg from '../package.json'

const address = process.env.HARNESS_MOBILE_URL?.trim()
const url = address && URL.canParse(address) ? new URL(address) : undefined

if (address && (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash))
  throw new Error('HARNESS_MOBILE_URL must be an absolute HTTP(S) address without credentials, a query, or a fragment.')

const webShell = {
  appName: 'Harness',
  version: pkg.version,
  renderer: 'web',
  url: url?.href,
  appearance: 'system',
  backgroundColor: '#fafaf9',
  backgroundColorDark: '#121316',
} as const

export default {
  ios: {
    ...webShell,
    bundleId: 'com.stacksjs.harness',
    deploymentTarget: '16.0',
    deviceFamilies: ['iphone', 'ipad'],
    orientations: ['portrait', 'landscape-left', 'landscape-right'],
    capabilities: { localNetwork: true, clipboard: true, secureStorage: true, localNotifications: true },
  },
  android: {
    ...webShell,
    packageName: 'com.stacksjs.harness',
    capabilities: { localNetwork: true, secureStorage: true, localNotifications: true },
  },
} satisfies MobileConfig
