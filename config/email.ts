import type { EmailConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * Email defaults. Omitted keys inherit Stacks framework defaults and MAIL_* env vars.
 */
export default {
  from: {
    name: env.MAIL_FROM_NAME || 'Buddy',
    address: env.MAIL_FROM_ADDRESS || `hello@${env.MAIL_DOMAIN || 'buddy.sh'}`,
  },
  default: (env.MAIL_MAILER || env.MAIL_DRIVER || 'log') as 'ses' | 'sendgrid' | 'mailgun' | 'mailtrap' | 'smtp' | 'log' | 'capture',
} satisfies EmailConfig
