import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { azureDevOpsIssueProject, issueUrl } from '@harness/contract'
import MarkdownIt from 'markdown-it'
import type { IssueActivityItem } from './issue-activity'
import type { AzureDevOpsIssueRepository } from './issue-repositories'
import type { IssueRelatedRequest, IssueScope } from './issue-workspace'
import { RepositoryPullRequestError } from './repository-pull-request'

const closedDefaults = ['Closed', 'Completed', 'Done', 'Removed', 'Resolved']
const closedCategories = new Set(['resolved', 'completed', 'removed'])
const fields = [
  'System.Id', 'System.Title', 'System.State', 'System.TeamProject', 'System.CreatedDate',
  'System.ChangedDate', 'System.CreatedBy', 'System.AssignedTo', 'System.Tags', 'System.CommentCount',
]
const dates = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
let markdown: InstanceType<typeof MarkdownIt> | undefined
const wiqlLiteral = (value: string) => "'" + value.replaceAll("'", "''") + "'"

type RawItem = { id?: unknown, fields?: Record<string, unknown> }
type Comment = { id?: number, workItemId?: number, text?: string, createdDate?: string, createdBy?: unknown, isDeleted?: boolean }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2_147_483_647
}

function time(value: unknown) {
  return typeof value === 'string' ? Date.parse(value) || 0 : 0
}

function dateLabel(value: number) {
  return value ? dates.format(value) : ''
}

function identity(value: unknown, key: 'uniqueName' | 'displayName') {
  const name = typeof value === 'string' ? value : record(value)?.[key]
  return typeof name === 'string' ? name.trim().slice(0, 160) : ''
}

function issueRow(repository: AzureDevOpsIssueRepository, item: RawItem | null, closed: ReadonlySet<string>) {
  const { id, fields } = item ?? {}
  if (!positive(id) || !fields || typeof fields['System.TeamProject'] !== 'string'
    || fields['System.TeamProject'].toLowerCase() !== repository.project.toLowerCase()
    || typeof fields['System.Title'] !== 'string' || typeof fields['System.State'] !== 'string') return null
  const assignee = identity(fields['System.AssignedTo'], 'uniqueName')
  const tags = fields['System.Tags']
  const labels = typeof tags === 'string'
    ? tags.split(';').map(name => name.trim()).filter(Boolean).slice(0, 30).map(name => ({ name: name.slice(0, 100), color: '', description: '' }))
    : []
  const status = fields['System.State']
  return {
    tracker: repository.tracker,
    sourceKey: repository.key,
    sourceLabel: 'Azure DevOps',
    repository: repository.name,
    number: id,
    url: issueUrl({ tracker: repository.tracker, host: repository.host, repository: repository.name, number: id }),
    title: fields['System.Title'].slice(0, 512),
    state: closed.has(status.toLowerCase()) ? 'closed' as const : 'open' as const,
    status,
    created: time(fields['System.CreatedDate']),
    updated: time(fields['System.ChangedDate']),
    author: identity(fields['System.CreatedBy'], 'displayName'),
    assignees: assignee ? [assignee] : [],
    labels,
  }
}

async function runAzure(repository: AzureDevOpsIssueRepository, signal: AbortSignal, args: string[]) {
  const az = Bun.which('az', { PATH: process.env.PATH })
  if (!az) throw new RepositoryPullRequestError('Install Azure CLI and its azure-devops extension, then sign in on this host.')
  signal.throwIfAborted()
  const child = Bun.spawn([az, ...args, '--only-show-errors', '--output', 'json'], { cwd: repository.path, env: { ...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', signal, timeout: 15_000 })
  const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited])
  signal.throwIfAborted()
  if (status !== 0) throw new RepositoryPullRequestError('Azure DevOps could not read work items. Check the host CLI sign-in and project access.')
  if (output.length > 8 * 1024 * 1024) throw new RepositoryPullRequestError('Azure DevOps returned too much data.')
  return record(JSON.parse(output))
}

async function invoke(repository: AzureDevOpsIssueRepository, signal: AbortSignal, resource: string,
  options: { route?: string[], query?: string[], select?: string, version?: string, body?: object } = {}) {
  const args = ['devops', 'invoke', '--detect', 'false', '--organization',
    'https://dev.azure.com/' + repository.organization, '--area', 'wit', '--resource', resource,
    '--api-version', options.version ?? '7.1', '--route-parameters', 'project=' + repository.project, ...(options.route ?? [])]
  if (options.query?.length) args.push('--query-parameters', ...options.query)
  if (options.select) args.push('--query', options.select)
  const temporary = options.body ? await mkdtemp(join(tmpdir(), 'harness-azure-boards-')) : ''
  try {
    if (temporary) {
      const file = join(temporary, 'request.json')
      await writeFile(file, JSON.stringify(options.body), { mode: 0o600 })
      args.push('--http-method', 'POST', '--in-file', file, '--media-type', 'application/json')
    }
    return await runAzure(repository, signal, args)
  }
  finally {
    if (temporary) await rm(temporary, { recursive: true, force: true })
  }
}

async function workItemStates(repository: AzureDevOpsIssueRepository, signal: AbortSignal) {
  const workflows = await invoke(repository, signal, 'workitemtypes', {
    select: '{value: value[].{states: (states || `[]`)[].{name: name, category: category}}}',
  })
  if (!Array.isArray(workflows?.value)) throw new RepositoryPullRequestError('Azure DevOps did not return work item workflow states.')
  const custom = new Set<string>()
  for (const type of workflows.value) {
    const states = record(type)?.states
    if (!Array.isArray(states)) continue
    for (const value of states) {
      const state = record(value)
      if (typeof state?.name === 'string' && state.name.length <= 100 && !/\p{Cc}/u.test(state.name)
        && typeof state.category === 'string' && closedCategories.has(state.category.toLowerCase())) custom.add(state.name)
    }
  }
  return [...(custom.size ? custom : closedDefaults)]
}

export async function listAzureDevOpsIssues(repository: AzureDevOpsIssueRepository, scope: IssueScope, signal: AbortSignal) {
  if (scope.involvement === 'mentioned' || (scope.assignee && scope.assignee !== '@me'
    && !/^[\w.+-]+@[\w.-]+$/u.test(scope.assignee))) return { rows: [], partial: false }
  const done = await workItemStates(repository, signal)
  const closed = new Set(done.map(state => state.toLowerCase()))
  const limit = scope.labels.length ? 1001 : scope.page * 20 + 1
  const sort = scope.sort === 'created' ? '[System.CreatedDate]' : '[System.ChangedDate]'
  const clauses = ['[System.TeamProject] = ' + wiqlLiteral(repository.project)]
  if (scope.state !== 'all') clauses.push('[System.State] ' + (scope.state === 'open' ? 'NOT IN' : 'IN') + ' (' + done.map(wiqlLiteral).join(', ') + ')')
  if (scope.involvement === 'assigned' || scope.assignee === '@me') clauses.push('[System.AssignedTo] = @Me')
  if (scope.involvement === 'authored') clauses.push('[System.CreatedBy] = @Me')
  if (scope.assignee && scope.assignee !== '@me') clauses.push('[System.AssignedTo] = ' + wiqlLiteral(scope.assignee))
  if (scope.search) clauses.push('[System.Title] CONTAINS ' + wiqlLiteral(scope.search))
  for (const label of scope.labels) clauses.push('[System.Tags] CONTAINS ' + wiqlLiteral(label))
  const result = await invoke(repository, signal, 'wiql', {
    query: ['timePrecision=true', '$top=' + limit],
    body: { query: 'SELECT [System.Id] FROM WorkItems WHERE ' + clauses.join(' AND ') + ' ORDER BY ' + sort + ' DESC, [System.Id] DESC' },
  })
  if (!Array.isArray(result?.workItems) && result?.workItems !== null) throw new RepositoryPullRequestError('Azure DevOps did not return readable search results.')
  const ids = [...new Set(((result?.workItems ?? []) as RawItem[]).slice(0, limit).map(row => row?.id).filter(positive))]
  const rows = []
  let partial = Boolean(scope.labels.length && ids.length === limit)
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200)
    const items = await invoke(repository, signal, 'workitemsbatch', { body: { ids: batch, fields, errorPolicy: 'Omit' } })
    if (!Array.isArray(items?.value)) throw new RepositoryPullRequestError('Azure DevOps did not return readable work items.')
    let found = 0
    for (const row of items.value) {
      const issue = issueRow(repository, row, closed)
      if (!issue || !batch.includes(issue.number)) continue
      found++
      if ((scope.state === 'all' || scope.state === issue.state)
        && scope.labels.every(label => issue.labels.some(tag => tag.name.toLowerCase() === label.toLowerCase()))) rows.push(issue)
    }
    partial ||= found !== batch.length
  }
  return { rows, partial }
}

function azureText(source: unknown, limit: number) {
  if (typeof source !== 'string') return ''
  const html = source.slice(0, limit)
  const withoutRawText = new HTMLRewriter().on('script, style, template', { element(node) { node.remove() } }).transform(html)
  const parts: string[] = []
  new HTMLRewriter().on('p, div, li, br, pre, h1, h2, h3, h4, tr', {
    element(node) {
      if (node.tagName === 'br') parts.push('\n')
      else node.onEndTag(() => { parts.push('\n') })
    },
  }).onDocument({ text(chunk) { parts.push(chunk.text) } }).transform(withoutRawText)
  return (markdown ??= new MarkdownIt()).utils.unescapeAll(parts.join('')).trim()
}

async function relatedPullRequests(repository: AzureDevOpsIssueRepository, relations: unknown, signal: AbortSignal) {
  const guid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu
  const targets = new Map<number, { project: string, repository: string }>()
  for (const relation of Array.isArray(relations) ? relations : []) {
    const artifact = record(relation)
    if (artifact?.rel !== 'ArtifactLink' || typeof artifact.url !== 'string'
      || !artifact.url.startsWith('vstfs:///Git/PullRequestId/')) continue
    try {
      const [project, repo, key, extra] = decodeURIComponent(artifact.url.slice('vstfs:///Git/PullRequestId/'.length)).split('/')
      const number = Number(key)
      if (extra === undefined && project && repo && guid.test(project) && guid.test(repo) && key && /^[1-9]\d*$/u.test(key) && positive(number))
        targets.set(number, { project: project.toLowerCase(), repository: repo.toLowerCase() })
    }
    catch { continue }
    if (targets.size === 10) break
  }
  const pulls: IssueRelatedRequest[] = []
  const jobs = [...targets]
  for (let offset = 0; offset < jobs.length; offset += 2) {
    const results = await Promise.all(jobs.slice(offset, offset + 2).map(async ([number, target]) => {
      const pull = await runAzure(repository, signal, ['repos', 'pr', 'show', '--detect', 'false',
        '--organization', 'https://dev.azure.com/' + repository.organization, '--id', String(number)]).catch(() => null)
      const repo = record(pull?.repository)
      const project = record(repo?.project)
      const scope = azureDevOpsIssueProject(repository.organization, project?.name)
      if (pull?.pullRequestId !== number || typeof pull.title !== 'string' || !scope || typeof repo?.name !== 'string'
        || !repo.name || /[\p{Cc}\p{Cs}\\/]|^\.+$/u.test(repo.name)
        || typeof repo.id !== 'string' || repo.id.toLowerCase() !== target.repository
        || typeof project?.id !== 'string' || project.id.toLowerCase() !== target.project) return null
      return {
        href: 'https://dev.azure.com/' + repository.organization + '/' + encodeURIComponent(scope.project)
          + '/_git/' + encodeURIComponent(repo.name) + '/pullrequest/' + number,
        label: pull.title.slice(0, 512) + ' #' + number,
        status: pull.isDraft === true ? 'Draft' : pull.status === 'completed' ? 'Merged' : pull.status === 'abandoned' ? 'Closed' : 'Open',
      }
    }))
    signal.throwIfAborted()
    for (const pull of results) if (pull) pulls.push(pull)
  }
  return pulls
}

export async function readAzureDevOpsIssue(repository: AzureDevOpsIssueRepository, number: number, cursor: string, signal: AbortSignal) {
  const route = ['workItemId=' + number]
  const [states, item] = await Promise.all([
    workItemStates(repository, signal),
    runAzure(repository, signal, ['boards', 'work-item', 'show', '--detect', 'false',
      '--organization', 'https://dev.azure.com/' + repository.organization, '--id', String(number), '--expand', 'relations']),
  ])
  const issue = issueRow(repository, item, new Set(states.map(state => state.toLowerCase())))
  if (!issue || issue.number !== number) throw new RepositoryPullRequestError('This work item is unavailable in the selected Azure DevOps project.')
  const raw = (item as RawItem).fields!
  const [comments, relatedRequests] = await Promise.all([
    invoke(repository, signal, 'comments', {
      version: '7.1-preview',
      route,
      query: ['$top=20', 'order=desc', 'api-version=7.1-preview.4', ...(cursor ? ['continuationToken=' + cursor] : [])],
    }).catch(() => null),
    relatedPullRequests(repository, item?.relations, signal),
  ])
  signal.throwIfAborted()
  const commentsAvailable = Array.isArray(comments?.comments)
  const activity: IssueActivityItem[] = commentsAvailable
    ? (comments!.comments as Comment[]).slice(0, 20).flatMap((comment): IssueActivityItem[] => comment && !comment.isDeleted
      && positive(comment.id) && comment.workItemId === number && typeof comment.text === 'string'
      ? [{ kind: 'comment', id: comment.id, dateLabel: dateLabel(time(comment.createdDate)),
          author: identity(comment.createdBy, 'displayName'), body: azureText(comment.text, 32_768) }] : []).reverse()
    : []
  const next = comments?.continuationToken
  return {
    ...issue,
    description: azureText(raw['System.Description'] ?? raw['Microsoft.VSTS.TCM.ReproSteps'], 65_536),
    dateLabel: dateLabel(issue.created),
    activity,
    activityAvailable: commentsAvailable || !positive(raw['System.CommentCount']),
    activityDegraded: false,
    commentTotal: positive(raw['System.CommentCount']) ? raw['System.CommentCount'] : activity.length,
    commentPage: 0,
    moreComments: false,
    olderActivity: typeof next === 'string' && /^[A-Za-z0-9_+/=:-]{1,1024}$/u.test(next) ? next : '',
    newerActivity: '',
    reactions: null,
    relatedRequests,
  }
}
