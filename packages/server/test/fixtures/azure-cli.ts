import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function fixtureAzureCli(bin: string, directory: string) {
  const azureFailure = join(directory, 'azure-unavailable')
  const historyFailure = join(directory, 'history-unavailable')
  writeFileSync(join(bin, 'az'), `#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const opt = flag => argv[argv.indexOf(flag) + 1]
const output = data => process.stdout.write(JSON.stringify(data))
const fail = () => process.exit(1)
if (existsSync(${JSON.stringify(azureFailure)}) || opt('--organization') !== 'https://dev.azure.com/atlas'
  || opt('--detect') !== 'false' || process.env.AZURE_EXTENSION_USE_DYNAMIC_INSTALL !== 'no') fail()
const pullProject = '12345678-abcd-1111-aaaa-123456789000'
const pullRepo = '12345678-abcd-2222-bbbb-123456789000'
const workItem = (id, project = 'Field Notes') => ({ id, relations: [{ rel: 'ArtifactLink',
  url: 'vstfs:///Git/PullRequestId/' + encodeURIComponent(pullProject + '/' + pullRepo + '/14') }], fields: {
  'System.TeamProject': project, 'System.Title': id === 42 ? 'Restore field notes' : 'Archive the map',
  'System.State': id === 42 ? 'Doing' : 'Shipped', 'System.CreatedDate': '2026-11-01T00:00:00Z',
  'System.ChangedDate': '2026-11-20T00:00:00Z', 'System.CreatedBy': { displayName: 'Fixture Reporter' },
  'System.AssignedTo': { uniqueName: 'reviewer@example.test' }, 'System.Description': '<div>Restored &amp; ready</div><p>Keep the draft.</p>',
  'System.CommentCount': 2, 'System.Tags': 'Mobile; Offline',
} })
if (argv[0] === 'boards' && argv.slice(1, 3).join(' ') === 'work-item show') {
  const id = Number(opt('--id'))
  output(workItem(id, id === 99 ? 'Other Project' : 'Field Notes'))
} else if (argv[0] === 'repos' && argv.slice(1, 3).join(' ') === 'pr show' && opt('--id') === '14') {
  output({ pullRequestId: 14, title: 'Preserve the field draft', status: 'completed',
    repository: { name: 'Notebook', id: pullRepo, project: { name: 'Field Notes', id: pullProject } } })
} else if (argv[0] === 'devops' && opt('--route-parameters') === 'project=Field Notes') {
  const resource = opt('--resource')
  switch (resource) {
    case 'workitemtypes': output({ value: [{ states: [{ name: 'Shipped', category: 'Completed' }] }] }); break
    case 'wiql': {
      const { query } = JSON.parse(readFileSync(opt('--in-file'), 'utf8'))
      if (!query.includes("[System.TeamProject] = 'Field Notes'") || !argv.some(value => value.startsWith('$top='))) fail()
      output({ workItems: [{ id: query.includes("[System.State] IN ('Shipped')") ? 43 : 42 }] })
      break
    }
    case 'workitemsbatch': {
      const { ids } = JSON.parse(readFileSync(opt('--in-file'), 'utf8'))
      output({ value: ids.map(id => workItem(id)) })
      break
    }
    case 'updates': {
      if (!argv.includes('id=42')) fail()
      const update = (id, changed, fields) => ({ id, workItemId: 42,
        revisedBy: { displayName: 'Fixture Editor' }, revisedDate: '9999-01-01T00:00:00Z',
        fields: { 'System.ChangedDate': { newValue: changed }, ...fields },
      })
      if (argv.includes('$skip=100')) {
        if (existsSync(${JSON.stringify(historyFailure)})) fail()
        output({ value: [
          update(101, '2026-11-20T14:00:00Z', {
            'System.State': { oldValue: 'Doing', newValue: 'Shipped' },
            'System.Title': { oldValue: 'Field draft', newValue: 'Restore field notes' },
          }),
          update(102, '2026-11-20T14:10:00Z', {
            'System.State': { oldValue: 'Shipped', newValue: 'Doing' },
            'System.Tags': { oldValue: 'Draft; Offline', newValue: 'Mobile; Offline' },
            'System.AssignedTo': { oldValue: { displayName: 'Sam', uniqueName: 'sam@example.test' },
              newValue: { displayName: 'Riley', uniqueName: 'reviewer@example.test' } },
          }),
          { ...update(103, '2026-11-21T00:00:00Z', {
            'System.Title': { oldValue: 'Field draft', newValue: 'Other project event' },
          }), workItemId: 99 },
        ] })
      } else {
        output({ value: Array.from({ length: 100 }, (_, index) => update(index + 1, '2026-11-19T00:00:00Z',
          index === 1 ? { 'System.State': { oldValue: 'New', newValue: 'Doing' } } : {})) })
      }
      break
    }
    case 'comments': {
      if (!argv.includes('workItemId=42')) fail()
      const older = argv.includes('continuationToken=next-42')
      output({ continuationToken: older ? null : 'next-42', comments: [{
        id: older ? 1 : 2, workItemId: 42, text: older ? '<p>Earlier board note.</p>' : '<p>Latest board note.</p>',
        createdDate: older ? '2026-11-18T00:00:00Z' : '2026-11-20T00:00:00Z', createdBy: { displayName: 'Fixture Reviewer' },
      }] })
      break
    }
    default: fail()
  }
} else fail()
`, { mode: 0o700 })
  return { azureFailure, historyFailure }
}
