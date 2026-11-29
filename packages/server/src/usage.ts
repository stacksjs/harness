import type { DriverKind } from '@harness/contract'
import type { HarnessState, SqliteStore } from '@harness/engine'
import { workspaceReturn } from './settings-location'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const periods = [{ value: 1, label: '24 hours' }, { value: 7, label: '7 days' },
  { value: 30, label: '30 days' }, { value: 90, label: '90 days' }] as const
const metrics = [{ id: 'cost', label: 'Cost' }, { id: 'tokens', label: 'Tokens' }, { id: 'limits', label: 'Limits' }] as const
const providers = new Map<DriverKind, string>([
  ['claude', 'Claude Code'], ['codex', 'Codex'], ['cursor', 'Cursor'], ['grok', 'Grok'], ['opencode', 'OpenCode'],
])

type ProfileOptions = Pick<HarnessState, 'profiles' | 'workspaces' | 'sessions'>

interface Totals {
  tokensIn: number
  tokensOut: number
  cost: number
  priced: number
  turns: number
}

function totals(): Totals {
  return { tokensIn: 0, tokensOut: 0, cost: 0, priced: 0, turns: 0 }
}

function amount(value: number | null): number {
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function add(target: Totals, tokensIn: number, tokensOut: number, cost: number): void {
  target.tokensIn += tokensIn
  target.tokensOut += tokensOut
  target.cost += cost
  target.turns++
  if (cost > 0) target.priced++
}

function timeZoneOf(zone: string | null): string {
  if (zone && zone.length <= 64) {
    try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone }
    catch {}
  }
  return new Intl.DateTimeFormat().resolvedOptions().timeZone
}

function timeline(period: number, now: number, timeZone: string) {
  const hourly = period === 1
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const dayLabel = new Intl.DateTimeFormat('en', { timeZone: 'UTC', month: 'short', day: 'numeric' })
  const hourLabel = new Intl.DateTimeFormat('en', { timeZone, hour: 'numeric', minute: '2-digit' })
  const hourDescription = new Intl.DateTimeFormat('en', {
    timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  })
  function calendarKey(at: number): number {
    const parts = day.formatToParts(at)
    const year = Number(parts.find(part => part.type === 'year')?.value)
    const month = Number(parts.find(part => part.type === 'month')?.value)
    const date = Number(parts.find(part => part.type === 'day')?.value)
    return Date.UTC(year, month - 1, date)
  }
  const midnight = calendarKey(now)
  const from = hourly ? now - DAY : midnight - (period - 1) * DAY
  const step = hourly ? HOUR : DAY
  const first = Math.floor(from / step) * step
  const last = hourly ? now : midnight
  const buckets = new Map<number, Totals & { label: string, description: string, providers: Map<DriverKind, Totals> }>()
  for (let at = first; at <= last; at += step) {
    const label = hourly ? hourLabel.format(at) : dayLabel.format(at)
    buckets.set(at, { ...totals(), label, description: hourly ? hourDescription.format(at) : label, providers: new Map() })
  }
  return {
    buckets,
    // Calendar dates are represented as UTC midnight keys. Actual local days
    // can start before or after those keys, including during DST transitions.
    readFrom: hourly ? from : from - DAY,
    bucketOf: (at: number) => hourly ? Math.floor(at / HOUR) * HOUR : calendarKey(at),
  }
}

export function usageWorkspace(store: SqliteStore, state: ProfileOptions, params: URLSearchParams, now = Date.now()) {
  const metric = metrics.find(option => option.id === params.get('metric'))?.id ?? 'cost'
  const period = periods.find(option => option.value === Number(params.get('period')))?.value ?? 30
  const breakdown = params.get('breakdown') === 'period' ? 'period' : 'model'
  const timeZone = timeZoneOf(params.get('tz'))
  const from = workspaceReturn(params.get('from'))
  const workspaceUrl = new URL(from, 'http://harness.local')
  const currentSession = state.sessions.get(Number(workspaceUrl.pathname.split('/')[2]))
  const requestedWorkspace = state.workspaces.get(currentSession?.workspaceId ?? Number(workspaceUrl.searchParams.get('workspace')))
  const requestedProfile = Number(params.get('profile'))
  const profile = state.profiles.has(requestedProfile) ? requestedProfile : 0
  const driver = params.get('provider') as DriverKind
  const provider = providers.has(driver) ? driver : ''
  const selectedModel = (params.get('model') ?? '').slice(0, 256)
  const activeModel = provider && selectedModel ? selectedModel : ''
  const limitProfile = profile || requestedWorkspace?.profileId || Number(workspaceUrl.searchParams.get('profile'))
    || state.profiles.keys().next().value || 0
  const limitWorkspace = requestedWorkspace?.profileId === limitProfile && requestedWorkspace.trusted && !requestedWorkspace.scratch
    ? requestedWorkspace.id
    : state.profiles.get(limitProfile)?.workspaceIds.find(id => {
        const workspace = state.workspaces.get(id)
        return workspace?.trusted && !workspace.scratch
      }) ?? 0

  const current = { metric, period: String(period), tz: timeZone, profile: String(profile), provider, model: activeModel, breakdown, from }
  function href(changes: Partial<Record<keyof typeof current, string>> = {}): string {
    const query = new URLSearchParams({ ...current, ...changes })
    for (const [key, value] of [...query]) {
      if (!value || (key === 'from' && value === '/')) query.delete(key)
    }
    return '/usage?' + query.toString()
  }

  const formattedNumber = new Intl.NumberFormat('en')
  const formattedCost = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 })
  const tokens = (n: number) => formattedNumber.format(n)
  const usd = (micros: number) => formattedCost.format(micros / 1_000_000)
  const all = totals()
  const distinctSessions = new Set<number>()
  const providerTotals = new Map<DriverKind, Totals & { sessions: Set<number> }>()
  const models = new Map<string, Totals & { provider: DriverKind, model: string }>()
  const { buckets, readFrom, bucketOf } = timeline(period, now, timeZone)
  if (metric !== 'limits') {
    const workspaceProfiles = new Map<number, number>()
    const sessions = new Map<number, { workspaceId: number, provider: DriverKind, model: string }>()
    for (const row of store.usageEvents(readFrom, now)) {
      if (row.type === 'workspace.added') {
        if (row.workspaceId !== null && row.profileId !== null) workspaceProfiles.set(row.workspaceId, row.profileId)
        continue
      }
      if (row.session_id === null) continue
      if (row.type === 'session.created') {
        if (row.workspaceId !== null && row.driverKind)
          sessions.set(row.session_id, { workspaceId: row.workspaceId, provider: row.driverKind, model: row.model ?? '' })
        continue
      }
      const session = sessions.get(row.session_id)
      if (!session) continue
      if (row.type === 'session.provider-switched' && row.driverKind) {
        session.provider = row.driverKind
        session.model = row.model ?? ''
      }
      if (row.type === 'turn.started' && row.model) session.model = row.model
      if (row.type !== 'turn.completed' || (profile && workspaceProfiles.get(session.workspaceId) !== profile)
        || (provider && session.provider !== provider) || (activeModel && session.model !== activeModel)) continue
      const bucket = buckets.get(bucketOf(row.at))
      if (!bucket) continue
      const inCount = amount(row.tokensIn)
      const outCount = amount(row.tokensOut)
      const cost = amount(row.cost)
      const key = JSON.stringify([session.provider, session.model])
      let model = models.get(key)
      if (!model) {
        model = { ...totals(), provider: session.provider, model: session.model }
        models.set(key, model)
      }
      let providerTotal = providerTotals.get(session.provider)
      if (!providerTotal) {
        providerTotal = { ...totals(), sessions: new Set() }
        providerTotals.set(session.provider, providerTotal)
      }
      let bucketProvider = bucket.providers.get(session.provider)
      if (!bucketProvider) {
        bucketProvider = totals()
        bucket.providers.set(session.provider, bucketProvider)
      }
      distinctSessions.add(row.session_id)
      providerTotal.sessions.add(row.session_id)
      for (const target of [all, bucket, model, providerTotal, bucketProvider]) add(target, inCount, outCount, cost)
    }
  }

  const metricValue = (total: Totals) => metric === 'cost' ? total.cost : total.tokensIn + total.tokensOut
  const formatMetric = (total: Totals) => metric === 'cost' ? usd(total.cost) : tokens(total.tokensIn + total.tokensOut)
  const peak = Math.max(1, ...[...buckets.values()].map(metricValue))
  const percentage = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 })
  const inputShare = all.tokensIn + all.tokensOut ? all.tokensIn / (all.tokensIn + all.tokensOut) : 0
  const providerRows = [...providerTotals.entries()].sort((a, b) => metricValue(b[1]) - metricValue(a[1]))
  const showMetric = (total: Totals) => metric === 'cost' && !total.priced ? 'Unavailable' : formatMetric(total)
  const trend = [...buckets.values()].map((bucket, index) => ({
    label: bucket.label,
    description: bucket.description + ', ' + formatMetric(bucket),
    showLabel: index === 0 || index === buckets.size - 1 || index === Math.floor((buckets.size - 1) / 2),
    segments: providerRows.flatMap(([id]) => {
      const total = bucket.providers.get(id)
      const height = total ? metricValue(total) / peak * 100 : 0
      return height > 0 ? [{ id, height }] : []
    }),
  }))
  return {
    metric, period, timeZone, profile, provider, activeModel, breakdown, from,
    metrics: metrics.map(option => ({ ...option, href: href({ metric: option.id }) })),
    periods: periods.map(option => ({ ...option, href: href({ period: String(option.value) }) })),
    profiles: [...state.profiles.values()].map(item => ({ id: item.id, name: item.name })),
    providers: [...providers].map(([id, name]) => ({ id, name })),
    refreshHref: href(),
    breakdownModes: [{ id: 'model', name: 'Model' }, { id: 'period', name: period === 1 ? 'Hour' : 'Day' }]
      .map(mode => ({ ...mode, href: href({ breakdown: mode.id }) })),
    modelResetHref: href({ model: '' }),
    limitsUrl: `/drivers?workspace=${limitWorkspace}&profile=${limitProfile}&usage=1`,
    totalLabel: metric === 'cost' ? 'Recorded cost' : 'Total tokens',
    total: showMetric(all),
    sessions: distinctSessions.size,
    trendLabel: (period === 1 ? 'Hourly' : 'Daily') + (metric === 'cost' ? ' recorded cost' : ' processed tokens'),
    inputWidth: inputShare * 100,
    outputWidth: all.tokensOut ? (1 - inputShare) * 100 : 0,
    tokenMix: percentage.format(inputShare) + ' input tokens',
    providerRows: providerRows.map(([id, total]) => ({
      id, name: providers.get(id) ?? id, value: showMetric(total), sessions: total.sessions.size,
    })),
    periodRows: [...buckets.values()].filter(total => total.turns).reverse().map(total => ({
      label: total.description, value: showMetric(total),
    })),
    input: tokens(all.tokensIn),
    output: tokens(all.tokensOut),
    turns: all.turns,
    unpriced: all.turns - all.priced,
    trend,
    models: [...models.values()].sort((a, b) => metricValue(b) - metricValue(a) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model))
      .map(model => ({
        model: model.model || 'Default model',
        provider: providers.get(model.provider) ?? model.provider,
        href: model.model ? href({ provider: model.provider, model: model.model }) : '',
        value: showMetric(model),
      })),
  }
}
