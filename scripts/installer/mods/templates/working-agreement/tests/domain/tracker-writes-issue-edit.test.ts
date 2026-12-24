import { expect } from 'claude-code/testing'

import { callModTool } from '../support/helpers'
import { createIssueGithub, defaultIssueLabels, ticket, values } from '../support/issue-github'
import { test } from '../support/kit'
import { complete, createTrackerWorld, writes } from '../support/tracker-writes'
import { createWorld } from '../support/world'
import { issueToolSchemas } from '../../hooks/domain/issue-fields'

// contract: issue_create and issue_edit carry no decision fields, since a delegated decision is posted with issue_comment before the write; an edit sending reason is refused as issue_close's field and writes nothing
test('issue_create and issue_edit take no decision fields', async ($, on) => {
  for (const tool of ['issue_create', 'issue_edit'] as const) {
    expect(['alternatives', 'reason', 'cost'].filter(key => Object.hasOwn(issueToolSchemas[tool].properties, key))).toEqual([])
  }
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, title: 'fix(mod): x', reason: 'The ticket is complete.' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('reason is not a field of issue_edit.')
  expect(writes(github)).toEqual([])
})

test('issue_edit removes a blocked-by dependency and names the removal on read-back', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, blockedBy: [3, 4] } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeBlockedBy: [3] })
  expect(outcome.isError).toBe(false)
  expect(github.issues.get(7)?.blockedBy).toEqual([4])
  expect(outcome.text).toContain('no longer blocked by #3')
})

test('issue_edit removes the parent, the milestone, a label and an assignee and names each removal', async ($, on) => {
  const github = createIssueGithub({ labels: [...defaultIssueLabels, 'needs-design'], issues: { 7: { labels: [...complete, 'needs-design'], assignees: ['me', 'alice'], parent: 5, milestone: '4.4.3' } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeParent: true, removeMilestone: true, removeLabels: ['needs-design'], removeAssignees: ['alice'] })
  expect(outcome.isError).toBe(false)
  expect(github.issues.get(7)).toMatchObject({ parent: null, labels: complete, assignees: ['me'] })
  expect(github.issues.get(7)?.milestone).toBeUndefined()
  for (const removal of ['label needs-design removed','assignee alice removed', 'parent #5 removed', 'milestone 4.4.3 removed']) expect(outcome.text).toContain(removal)
})

test('issue_edit refuses removing the last assignee, naming the reason, before writing', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, assignees: ['me'] } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeAssignees: ['@me'] })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('removeAssignees would leave #7 with no assignee, which every issue needs')
  expect(github.issues.get(7)?.assignees).toEqual(['me'])
  expect(writes(github)).toEqual([])
})

test('issue_edit replaces the last assignee in one call and names only what the read-back shows', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, assignees: ['alice'] } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, assignees: ['bob'], removeAssignees: ['alice'] })
  expect(outcome.isError).toBe(false)
  expect(github.issues.get(7)?.assignees).toEqual(['bob'])
  expect(outcome.text).toContain('Edited #7: assignee alice removed')
})

test('a removal the read-back still shows is a stop that names it', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, blockedBy: [3], parent: 5, milestone: '4.4.3' } } })
  createTrackerWorld(on, github)
  github.faults.isEditIgnored = true
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeBlockedBy: [3], removeParent: true, removeMilestone: true })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('issue_edit stopped: ')
  for (const left of ['still blocked by #3', 'parent is #5, not unset', 'milestone is 4.4.3, not unset']) expect(outcome.text).toContain(left)
})

test('a failed edit names each removal as applied or not applied', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, blockedBy: [3, 4] } } })
  createWorld(on, { branch: 'feat' }, { gh: args => {
    if (args[0] !== 'issue' || args[1] !== 'edit') return github.gh(args)
    const issue = github.issues.get(7)
    if (issue) issue.blockedBy = [4]
    return { exitCode: 1, stderr: 'HTTP 502' }
  } })
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeBlockedBy: [3, 4] })
  expect(outcome.text).toContain('issue_edit stopped: #7: no longer blocked by #3 applied; no longer blocked by #4 not applied')
})

for (const [name, fields, fragment] of [
  ['parent with removeParent', { parent: 5, removeParent: true }, 'parent and removeParent contradict'],
  ['milestone with removeMilestone', { milestone: '4.4.3', removeMilestone: true }, 'milestone and removeMilestone contradict'],
  ['the same blocker added and removed', { blockedBy: [3], removeBlockedBy: [3] }, '#3 is in both blockedBy and removeBlockedBy'],
  ['the same label added and removed', { labels: ['wayfinder:map'], removeLabels: ['wayfinder:map'] }, 'wayfinder:map is in both labels and removeLabels'],
  ['the same login added and removed', { assignees: ['Alice'], removeAssignees: ['alice'] }, 'Alice is in both assignees and removeAssignees'],
  ['a triage label in removeLabels', { removeLabels: ['ready-for-agent'] }, 'removeLabels cannot remove ready-for-agent: triage, type and priority'],
  ['a type label in removeLabels', { removeLabels: ['type::fix'] }, 'removeLabels cannot remove type::fix'],
  ['a priority label in removeLabels', { removeLabels: ['priority::high'] }, 'removeLabels cannot remove priority::high'],
  ['a wayfinder label in removeLabels', { removeLabels: ['wayfinder:map'] }, 'removeLabels cannot remove wayfinder:map: a decision issue\'s wayfinder label is the user\'s to change, on GitHub'],
] as const) {
  // contract: an edit that both adds and removes the same thing, or removes a triage, type, priority or wayfinder label, is refused before any write, naming what clashes or who changes it
  test(`issue_edit refuses ${name} before writing`, async ($, on) => {
    const github = createIssueGithub({ issues: { 7: { labels: complete } } })
    createTrackerWorld(on, github)
    const outcome = await callModTool($, 'issue_edit', { number: 7, ...fields })
    expect(outcome.isError || outcome.deny !== undefined).toBe(true)
    expect(outcome.deny ?? outcome.text).toContain(fragment)
    expect(writes(github)).toEqual([])
  })
}

test('issue_edit refuses removing @me when the gh login cannot be read, and writes nothing', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, assignees: ['me', 'alice'] } } })
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'api' && args[1] === 'user' ? { exitCode: 1, stderr: 'HTTP 401: Bad credentials' } : github.gh(args) })
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeAssignees: ['@me'] })
  expect(outcome.text).toContain('removeAssignees names @me, but the gh login cannot be read')
  expect(writes(github)).toEqual([])
})

test('issue_edit names every change it applied', async ($, on) => {
  const github = createIssueGithub({ issues: { 5: { labels: complete }, 7: { labels: complete } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, parent: 5, triage: 'needs-info', priority: 'low', kind: 'bug',
    sections: { Observed: 'x', Expected: 'y', Evidence: 'z', Impact: 'w' } })
  expect(outcome.isError).toBe(false)
  for (const change of ['parent #5', 'label needs-info added', 'label ready-for-agent removed', 'label priority::low added', 'label priority::high removed', 'body replaced']) {
    expect(outcome.text).toContain(change)
  }
})

test('issue_edit removing a label the issue lacks answers that nothing changed', async ($, on) => {
  const github = createIssueGithub({ labels: [...defaultIssueLabels, 'needs-design'], issues: { 7: { labels: complete } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeLabels: ['needs-design'] })
  expect(outcome.isError).toBe(false)
  expect(outcome.text).toContain('Edited #7: nothing changed')
})

for (const [tool, foreign, field] of [
  ['issue_create', { ...ticket, removeMilestone: true }, 'removeMilestone'],
  ['issue_edit', { number: 7, comment: 'x' }, 'comment'],
  ['issue_close', { number: 7, reason: 'completed', labels: ['x'] }, 'labels'],
  ['issue_comment', { number: 7, body: 'x', title: 'feat: x' }, 'title'],
] as const) {
  test(`${tool} refuses a field outside its schema and writes nothing`, async ($, on) => {
    const github = createIssueGithub({ issues: { 7: { labels: complete } } })
    createTrackerWorld(on, github)
    const outcome = await callModTool($, tool, foreign)
    expect(outcome.isError || outcome.deny !== undefined).toBe(true)
    expect(outcome.deny ?? outcome.text).toContain(`${field} is not a field of ${tool}`)
    expect(writes(github)).toEqual([])
  })
}

test('an issue tool called with an inherited property name such as constructor does not take it for a schema field', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'A note.', constructor: 'x' })
  expect(outcome.deny ?? outcome.text).not.toContain('is not a field of')
  expect(outcome.isError).toBe(false)
})

for (const [tool, fields] of [
  ['issue_create', { ...ticket, assignees: ['me'], labels: ['wayfinder:map'], milestone: '4.4.3' }],
  ['issue_edit', { number: 7, title: 'fix(mod): x', kind: 'bug', sections: { Observed: 'x', Expected: 'y', Evidence: 'z', Impact: 'w' }, type: 'fix', priority: 'high',
    triage: 'ready-for-agent', labels: ['wayfinder:map'], assignees: ['me'], milestone: '4.4.3', parent: 5, blockedBy: [3], removeBlockedBy: [4], removeAssignees: ['alice'] }],
  ['issue_close', { number: 7, reason: 'duplicate', duplicateOf: 3, comment: 'Same as #3.' }],
  ['issue_comment', { number: 7, body: 'A note.' }],
] as const) {
  test(`${tool} passes a complete, legitimate call with a key outside every issue tool's schema through the field check`, async ($, on) => {
    const github = createIssueGithub({ labels: [...defaultIssueLabels, 'wayfinder:map'], issues: { 3: { labels: complete }, 5: { labels: complete }, 7: { labels: complete, assignees: ['me', 'alice'], blockedBy: [4] } } })
    createTrackerWorld(on, github)
    const outcome = await callModTool($, tool, { ...fields, someEngineKey: 'x' })
    expect(outcome.deny ?? outcome.text).not.toContain('is not a field of')
    expect(outcome.isError).toBe(false)
  })
}

test('issue_edit adding a blocker that already blocks the issue names it as present, reads back and succeeds', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, blockedBy: [972] } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, blockedBy: [972, 978], kind: 'bug', sections: { Observed: 'x', Expected: 'y', Evidence: 'z', Impact: 'w' } })
  expect(outcome.isError).toBe(false)
  expect(github.issues.get(7)?.blockedBy).toEqual([972, 978])
  expect(outcome.text).toContain('already blocked by #972')
  expect(outcome.text).toContain('blocked by #978')
  expect(outcome.text).toContain('body replaced')
  expect(outcome.text).not.toContain('stopped')
})

test('issue_edit with a new blocker named twice adds it once and succeeds', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, blockedBy: [978, 978] })
  expect(outcome.isError).toBe(false)
  const edited = github.calls.find(args => args[1] === 'edit') ?? []
  expect(values(edited, '--add-blocked-by')).toEqual(['978'])
  expect(github.issues.get(7)?.blockedBy).toEqual([978])
})

for (const [name, fields, fragment] of [
  ['removing a blocker that does not block the issue', { removeBlockedBy: [5] }, 'not blocked by #5'],
  ['removing the parent of an issue with none', { removeParent: true }, 'no parent'],
] as const) {
  test(`issue_edit ${name} is a no-op it names, and succeeds`, async ($, on) => {
    const github = createIssueGithub({ issues: { 7: { labels: complete } } })
    createTrackerWorld(on, github)
    const outcome = await callModTool($, 'issue_edit', { number: 7, ...fields })
    expect(outcome.isError).toBe(false)
    expect(outcome.text).toContain(fragment)
    const edit = github.calls.find(args => args[1] === 'edit') ?? []
    expect(edit).not.toContain('--remove-blocked-by')
    expect(edit).not.toContain('--remove-parent')
  })
}
