/**
 * Whether the installed provider CLI is a version Harness can actually drive.
 *
 * This is the other half of the provider release check. That one answers "is
 * there something newer"; this one answers "is what you have usable", which is
 * a different question with a different consequence. A CLI can be installed,
 * signed in, and advertise a model catalog, and still refuse every send: Codex
 * 0.141.0 reported a signed-in account and listed GPT-5.4-Mini, then returned
 * model-not-supported for both the host default and an explicit selection of
 * the model it had just advertised, while 0.171.0-alpha.13.2 completed the
 * same turn (recorded on P11, issue #23). Without an advisory the only way to
 * find that out is to send a prompt and read a failure that names the model
 * rather than the version.
 *
 * Ported from the pinned reference's providerCompatibility.ts, minus the parts
 * Harness has no use for yet: policies are a table here rather than server
 * configuration with a fallback, and a `broken` rating is reported rather than
 * refused at launch.
 */
import type { DriverKind } from '@harness/contract'

export type CompatibilityStatus = 'supported' | 'graceful' | 'unsupported' | 'broken' | 'unknown'

export interface CompatibilityPolicy {
  driver: DriverKind
  /** Evaluated in order; the first matching range decides. */
  ranges: Array<{ range: string, status: Exclude<CompatibilityStatus, 'unknown'> }>
  /** A stable version inside a supported range, offered as the thing to install. */
  recommendedVersion?: string
  recommendedRange?: string
}

export interface CompatibilityAdvisory {
  status: Exclude<CompatibilityStatus, 'supported'>
  message: string
  recommendedVersion?: string
  recommendedRange?: string
}

/**
 * What Harness knows about each CLI, and nothing it does not.
 *
 * A range belongs here only when a version in it has been observed to fail,
 * or when the reference pins one. Rating a version nobody has run would make
 * the advisory a guess wearing the clothes of a measurement.
 */
export const providerCompatibilityPolicies: CompatibilityPolicy[] = [
  {
    driver: 'codex',
    // 0.141.0 advertised a catalog it then refused. 0.171.0 is the first
    // stable release of the line whose prerelease completed Harness turns.
    ranges: [
      { range: '<0.171.0', status: 'unsupported' },
      { range: '>=0.171.0', status: 'supported' },
    ],
    recommendedVersion: '0.172.0',
    recommendedRange: '>=0.171.0',
  },
]

const stableVersion = /^\d+\.\d+\.\d+$/u
// `Bun.semver.satisfies` answers true for a range it cannot parse, the empty
// string included, so an unchecked typo in the table would rate every version
// as whatever that entry says. Ranges are validated here instead, the way the
// reference validates them in its schema.
const rangeToken = /^(?:\^|>=|>|<=|<|=)?v?\d+(?:\.\d+){0,2}$/u
function usableRange(range: string): boolean {
  const groups = range.split('||')
  return groups.every(group => {
    const tokens = group.trim().split(/\s+/u).filter(Boolean)
    return tokens.length > 0 && tokens.every(token => rangeToken.test(token))
  })
}
const versionToken = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?=\s|$)/u

const explanation: Record<Exclude<CompatibilityStatus, 'supported' | 'unknown'>, string> = {
  broken: 'This version of the CLI does not work with Harness.',
  unsupported: 'This version of the CLI is older than Harness supports, and sends may fail on models it advertises.',
  graceful: 'This version of the CLI works with Harness, with some features unavailable.',
}

/**
 * Rate an installed version against the table.
 *
 * A version that is not a plain `X.Y.Z` stays unrated. Prereleases and build
 * hashes are where a CLI's own line gets ahead of its published releases, and
 * the Codex build Harness drives today is one of them: calling it unsupported
 * because its number sorts below a stable release would be wrong, and saying
 * nothing is the honest answer for a version nobody has placed.
 */
export function providerCompatibility(
  kind: DriverKind,
  version: string | undefined,
  policies: readonly CompatibilityPolicy[] = providerCompatibilityPolicies,
): CompatibilityAdvisory | undefined {
  const policy = policies.find(entry => entry.driver === kind)
  if (!policy) return
  const reported = version && versionToken.exec(version.trim())?.[1]
  if (!reported || !stableVersion.test(reported)) return

  let status: CompatibilityStatus = 'unknown'
  for (const entry of policy.ranges) {
    if (!usableRange(entry.range)) continue
    if (Bun.semver.satisfies(reported, entry.range)) {
      status = entry.status
      break
    }
  }
  if (status === 'supported' || status === 'unknown') return

  const recommendation = policy.recommendedVersion ?? policy.recommendedRange
  return {
    status,
    message: recommendation ? `${explanation[status]} Use ${recommendation}.` : explanation[status],
    ...(policy.recommendedVersion ? { recommendedVersion: policy.recommendedVersion } : {}),
    ...(policy.recommendedRange ? { recommendedRange: policy.recommendedRange } : {}),
  }
}
