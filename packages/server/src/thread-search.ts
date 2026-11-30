import type { RepositoryPullRequest } from '@harness/contract'
import type { HarnessState, SessionState } from '@harness/engine'
import type { ThreadSearchUsage } from './thread-search-history'
import { assistantPromptText, threadDisplayTitle } from '@harness/contract'
import { basename } from 'node:path'
import { parsePullRequest } from './prompt-links'
import { THREAD_SEARCH_PICK_WINDOW_MS, threadSearchDecay } from './thread-search-history'

interface ThreadSearchDetail {
  label: 'You' | 'Agent' | 'Branch'
  parts: Array<{ text: string, matched?: true }>
}

interface ThreadSearchMatch {
  id: number
  title: string
  project: string
  pullRequest?: string
  excerpt?: string
  detail?: ThreadSearchDetail
  turnId?: number
}

const RESULT_LIMIT = 24
const MENTION_LIMIT = 5
const searchableVariants = /[‘’]|\p{Script=Latin}\p{M}+|(?=[\u0080-\uFFFF])\p{Script=Latin}/gu

function foldSearchText(text: string, removed?: Array<[offset: number, length: number]>): string {
  if (!/[\u0080-\uFFFF]/.test(text)) return text
  return text.replace(searchableVariants, (match, offset: number) => {
    const folded = match === '‘' || match === '’' ? "'" : match.normalize('NFD').replace(/\p{M}/gu, '')
    const length = match.length - folded.length
    if (length > 0) removed?.push([offset + folded.length, length])
    return folded
  })
}

export function threadSearchPickQuery(query: string): string {
  const cut = foldSearchText(query.trim()).toLowerCase().replace(/\s+/g, ' ').slice(0, 32)
  return (/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut).trim()
}

function threadSearchRank(session: SessionState, usage: ThreadSearchUsage | undefined, query: string, now: number) {
  let exact = 0
  let prefix = 0
  for (const pick of usage?.picks ?? []) {
    if (now - pick.at > THREAD_SEARCH_PICK_WINDOW_MS) continue
    if (pick.query === query) exact = Math.max(exact, pick.at)
    else if (query.length >= 3 && pick.query.startsWith(query)) prefix = Math.max(prefix, pick.at)
  }
  const recency = session.lastActivityAt === undefined ? 0 : threadSearchDecay(now - session.lastActivityAt)
  const opens = usage ? usage.score * threadSearchDecay(now - usage.openedAt) : 0
  return { exact, prefix, score: Math.min(2.5, 1 + recency + 0.5 * Math.log2(1 + opens)) }
}

function originalSearchOffset(offset: number, removed: ReadonlyArray<[number, number]>): number {
  // A decomposed accent occupies space in the original text but may be
  // absent from searchable text. Include it in the original character's range.
  for (const [at, length] of removed) {
    if (at > offset) break
    offset += length
  }
  return offset
}

function searchDetail(
  text: string,
  patterns: RegExp[],
  label: ThreadSearchDetail['label'],
): ThreadSearchDetail {
  const removed: Array<[number, number]> = []
  const folded = foldSearchText(text, removed)
  const ranges: Array<[number, number]> = []
  for (const pattern of patterns) {
    for (const hit of folded.matchAll(new RegExp(pattern.source, 'giu'))) {
      ranges.push([
        originalSearchOffset(hit.index, removed),
        originalSearchOffset(hit.index + hit[0].length, removed),
      ])
    }
  }

  const parts: ThreadSearchDetail['parts'] = []
  let cursor = 0
  for (const [start, end] of ranges.sort(([left], [right]) => left - right)) {
    if (end <= cursor) continue
    const last = parts.at(-1)
    if (start <= cursor && last?.matched) {
      last.text += text.slice(cursor, end)
    }
    else {
      if (start > cursor) parts.push({ text: text.slice(cursor, start) })
      parts.push({ text: text.slice(start, end), matched: true })
    }
    cursor = end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) })
  return { label, parts }
}

function messageExcerpt(text: string, patterns: RegExp[]): string | undefined {
  const folded = foldSearchText(text)
  if (!patterns.every(pattern => pattern.test(folded))) return undefined

  const first = patterns[0]!.exec(folded)!
  let offset = first.index
  let matchEnd = offset + first[0].length
  if (folded.length !== text.length) {
    const removed: Array<[number, number]> = []
    foldSearchText(text, removed)
    offset = originalSearchOffset(offset, removed)
    matchEnd = originalSearchOffset(matchEnd, removed)
  }
  const start = Math.max(0, offset - 36)
  const end = Math.min(text.length, Math.max(offset + 100, matchEnd))
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`
}

export function threadTitle(session: SessionState): string {
  return threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt)
}

export function searchThreadMentions(state: HarnessState, profileId: number, query: string, currentSession?: number): ThreadSearchMatch[] {
  const terms = foldSearchText(query.trim().slice(0, 120)).toLowerCase().split(/\s+/u).filter(Boolean)
  if (!state.profiles.has(profileId) || !terms.length) return []
  const exact = terms.join(' ')
  const matches: Array<ThreadSearchMatch & { rank: number, activity: number }> = []
  for (const session of state.sessions.values()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (workspace?.profileId !== profileId || !workspace.trusted || session.id === currentSession || session.navigation?.archivedAt) continue
    const title = threadTitle(session)
    const foldedTitle = foldSearchText(title).toLowerCase()
    const project = workspace.scratch ? 'No project' : basename(workspace.path) || workspace.path
    const subject = `${foldedTitle} ${foldSearchText(`${project} ${session.branch}`).toLowerCase()}`
    if (!terms.every(term => subject.includes(term))) continue
    const rank = foldedTitle === exact ? 0 : foldedTitle.startsWith(exact) ? 1
      : terms.every(term => foldedTitle.includes(term)) ? 2 : 3
    matches.push({ id: session.id, title, project, rank, activity: session.lastActivityAt ?? 0 })
  }
  return matches.sort((left, right) => left.rank - right.rank || right.activity - left.activity || right.id - left.id)
    .slice(0, MENTION_LIMIT).map(({ id, title, project }) => ({ id, title, project }))
}

export function searchThreads(
  state: HarnessState,
  profileId: number,
  query: string,
  history?: ReadonlyMap<number, ThreadSearchUsage>,
  now = Date.now(),
): ThreadSearchMatch[] {
  const subject = query.trim().slice(0, 120)
  const terms = foldSearchText(subject).split(/\s+/).filter(Boolean).slice(0, 12)
  if (!state.profiles.has(profileId) || terms.length === 0) return []
  const pullReference = parsePullRequest(subject)
  const pullNumber = pullReference?.number ?? Number(/^(?:(?:pr|pull(?: request)?)\s*)?#?\s*(\d+)$/iu.exec(subject)?.[1])
  const pullRepository = pullReference?.repository.toLowerCase()
  const searchPullRequests = Number.isSafeInteger(pullNumber) && pullNumber > 0
  const matchesPullRequest = (pull: RepositoryPullRequest) => pull.number === pullNumber
    && (!pullRepository || pull.repository.toLowerCase() === pullRepository)
  const patterns = terms.map(term => new RegExp(RegExp.escape(term), 'iu'))
  const matchesMetadata = (text: string) => {
    const folded = foldSearchText(text)
    return patterns.every(pattern => pattern.test(folded))
  }
  const matchMessages = terms.some(term => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2}|[\p{L}\p{N}]{3}/u.test(term))
  const pullRequests: ThreadSearchMatch[] = []
  const threads: ThreadSearchMatch[] = []
  const messages: ThreadSearchMatch[] = []

  const pickQuery = threadSearchPickQuery(subject)
  const candidates = []
  for (const session of [...state.sessions.values()].reverse()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (workspace?.profileId !== profileId || session.navigation?.archivedAt) continue
    candidates.push({ session, workspace, rank: threadSearchRank(session, history?.get(session.id), pickQuery, now) })
  }
  candidates.sort((left, right) =>
    right.rank.exact - left.rank.exact || right.rank.prefix - left.rank.prefix || right.rank.score - left.rank.score)

  for (const { session, workspace } of candidates) {
    const title = threadTitle(session)
    const project = workspace.scratch ? 'No project' : basename(workspace.path) || workspace.path
    const thread = { id: session.id, title, project }
    if (searchPullRequests) {
      const pullRequest = session.pullRequest && matchesPullRequest(session.pullRequest)
        ? session.pullRequest
        : session.linkedPullRequests?.find(matchesPullRequest)
      if (pullRequest) {
        pullRequests.push({ ...thread, pullRequest: `${pullRequest.repository}#${pullRequest.number}` })
        if (pullRequests.length >= RESULT_LIMIT) break
        continue
      }
    }
    if (threads.length < RESULT_LIMIT && matchesMetadata([title, project, session.branch].join(' '))) {
      const detail = session.branch && !matchesMetadata([title, project].join(' '))
        ? searchDetail(session.branch, patterns, 'Branch')
        : undefined
      threads.push(detail ? { ...thread, detail } : thread)
      if (!searchPullRequests && threads.length >= RESULT_LIMIT) break
      continue
    }
    if (!matchMessages || messages.length >= RESULT_LIMIT) continue
    for (let index = session.turns.length - 1; index >= 0; index--) {
      const turn = session.turns[index]!
      const prompt = messageExcerpt(assistantPromptText(turn.prompt), patterns)
      const excerpt = prompt ?? messageExcerpt(turn.response, patterns)
      if (excerpt === undefined) continue
      const detail = searchDetail(excerpt, patterns, prompt !== undefined && turn.role === 'user' ? 'You' : 'Agent')
      messages.push({ ...thread, excerpt, detail, turnId: turn.id })
      break
    }
  }
  return pullRequests.concat(threads, messages).slice(0, RESULT_LIMIT)
}
