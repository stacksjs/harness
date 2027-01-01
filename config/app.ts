import type { AppConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * Core application metadata. Omitted keys (env, url, debug, key, locale, etc.)
 * inherit Stacks framework defaults and APP_* environment variables.
 */
export default {
  name: env.APP_NAME ?? 'Buddy',
  description: 'Run your coding agents, review their work, and keep your dependencies current.',
  timezone: 'America/Los_Angeles',
} satisfies AppConfig
