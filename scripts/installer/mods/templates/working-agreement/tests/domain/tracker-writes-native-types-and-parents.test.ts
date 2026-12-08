import { expect } from 'claude-code/testing'

import { callModTool } from '../support/helpers'
import { createIssueGithub, ticket, values } from '../support/issue-github'
import { test } from '../support/kit'
import { complete, createTrackerWorld, writes } from '../support/tracker-writes'
import { createWorld } from '../support/world'

const nativeTypes = ['Task', 'Bug', 'Feature']

for (const [type, native] of [['fix', 'Bug'], ['feat', 'Feature'], ['chore', 'Task']] as const) {
  test(`issue_edit sets the native type ${native} for type ${type} by default and reads it back`, async ($, on) => {
    const github = createIssueGithub({ issues: { 7: { labels: complete } }, issueTypes: nativeTypes })
    createTrackerWorld(on, github)
    const outcome = await callModTool($, 'issue_edit', { number: 7, type })
    expect(outcome.isError).toBe(false)
    expect(github.issues.get(7)?.issueType).toBe(native)
    expect(outcome.text).toContain(`native type ${native}`)
  })
}

test('issue_create sets the default native type and reads it back', async ($, on) => {
  const github = createIssueGithub({ issueTypes: nativeTypes })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_create', ticket)
  expect(outcome.text).toContain('with native type Feature')
  expect(github.issues.get(101)?.issueType).toBe('Feature')
})

test('issues.nativeTypes overrides the default native type', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } }, issueTypes: [...nativeTypes, 'Chore'] })
  createTrackerWorld(on, github, { nativeTypes: { chore: 'Chore' } })
  expect((await callModTool($, 'issue_edit', { number: 7, type: 'chore' })).isError).toBe(false)
  expect(github.issues.get(7)?.issueType).toBe('Chore')
})

test('a native type the repository lacks is skipped and named, and the write still succeeds', async ($, on) => {
  const github = createIssueGithub({ issueTypes: ['Bug'] })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_create', ticket)
  expect(outcome.isError).toBe(false)
  expect(outcome.text).toContain('native type Feature skipped: the repository does not offer it')
  expect(github.calls.find(args => args[1] === 'create')).not.toContain('--type')
})

test('issue_create with a parent and no milestone takes the parent\'s milestone', async ($, on) => {
  const github = createIssueGithub({ issues: { 419: { labels: complete, milestone: '4.4.3' } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_create', ticket)
  expect(outcome.isError).toBe(false)
  expect(github.issues.get(101)?.milestone).toBe('4.4.3')
  expect(outcome.text).toContain('milestone 4.4.3 (from #419)')
})

test('an explicit milestone wins over the parent\'s', async ($, on) => {
  const github = createIssueGithub({ issues: { 419: { labels: complete, milestone: '4.4.3' } } })
  createTrackerWorld(on, github)
  await callModTool($, 'issue_create', { ...ticket, milestone: '4.5.0' })
  expect(values(github.calls.find(args => args[1] === 'create') ?? [], '--milestone')).toEqual(['4.5.0'])
})

test('issue_edit setting a parent gives an issue without a milestone the parent\'s, and leaves one that has a milestone unchanged', async ($, on) => {
  const github = createIssueGithub({ issues: { 5: { labels: complete, milestone: '4.4.3' }, 7: { labels: complete }, 8: { labels: complete, milestone: '4.5.0' } } })
  createTrackerWorld(on, github)
  const inherited = await callModTool($, 'issue_edit', { number: 7, parent: 5 })
  expect(inherited.text).toContain('milestone 4.4.3 (from #5)')
  expect(github.issues.get(7)).toMatchObject({ parent: 5, milestone: '4.4.3' })
  expect((await callModTool($, 'issue_edit', { number: 8, parent: 5 })).isError).toBe(false)
  expect(github.issues.get(8)).toMatchObject({ parent: 5, milestone: '4.5.0' })
})

test('issue_edit re-sending an unchanged parent after removeMilestone leaves the milestone unset', async ($, on) => {
  const github = createIssueGithub({ issues: { 5: { labels: complete, milestone: '4.4.3' }, 7: { labels: complete, parent: 5 } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, parent: 5 })
  expect(outcome.isError).toBe(false)
  expect(github.issues.get(7)?.milestone).toBeUndefined()
  expect(values(github.calls.find(args => args[1] === 'edit') ?? [], '--milestone')).toEqual([])
})

test('issue_edit refuses, naming the read, when the issue cannot be read, and writes nothing', async ($, on) => {
  const github = createIssueGithub({ issues: { 5: { labels: complete, milestone: '4.4.3' } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 9, parent: 5 })
  expect(outcome.text).toContain('issue_edit refused: cannot read #9')
  expect(writes(github)).toEqual([])
})

test('issue_create does not inherit a closed parent milestone, names it, and falls back to issues.milestone', async ($, on) => {
  const github = createIssueGithub({ issues: { 419: { labels: complete, milestone: '4.4.2' } }, milestones: [{ title: '4.4.2', state: 'closed', description: '', dueOn: null }] })
  createTrackerWorld(on, github, { milestone: '4.4.3' })
  const outcome = await callModTool($, 'issue_create', ticket)
  expect(outcome.isError).toBe(false)
  expect(values(github.calls.find(args => args[1] === 'create') ?? [], '--milestone')).toEqual(['4.4.3'])
  expect(outcome.text).toContain('parent #419\'s milestone 4.4.2 is closed, not inherited')
})

test('issue_edit does not inherit a closed parent milestone, sets none, and names it', async ($, on) => {
  const github = createIssueGithub({ issues: { 5: { labels: complete, milestone: '4.4.2' }, 7: { labels: complete } }, milestones: [{ title: '4.4.2', state: 'closed', description: '', dueOn: null }] })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, parent: 5 })
  expect(outcome.isError).toBe(false)
  expect(github.issues.get(7)).toMatchObject({ parent: 5 })
  expect(github.issues.get(7)?.milestone).toBeUndefined()
  expect(outcome.text).toContain('parent #5\'s milestone 4.4.2 is closed, not inherited')
})

for (const [tool, fields] of [['issue_create', { ...ticket, parent: 420 }], ['issue_edit', { number: 7, parent: 420 }]] as const) {
  test(`${tool} refuses, naming the read, when the parent's milestone cannot be read, and writes nothing`, async ($, on) => {
    const github = createIssueGithub({ issues: { 7: { labels: complete } } })
    createTrackerWorld(on, github)
    const outcome = await callModTool($, tool, fields)
    expect(outcome.text).toContain(`${tool} refused: cannot read the milestone of parent #420`)
    expect(writes(github)).toEqual([])
  })
}

for (const [tool, fields] of [['issue_create', ticket], ['issue_edit', { number: 7, parent: 419 }]] as const) {
  test(`${tool} refuses, naming the milestone, when the state of the parent's milestone is unreadable, and writes nothing`, async ($, on) => {
    const github = createIssueGithub({ issues: { 7: { labels: complete }, 419: { labels: complete, milestone: '4.4.2' } } })
    createWorld(on, { branch: 'feat' }, { gh: args => {
      const answer = github.gh(args)
      if (!(args.at(-1) ?? '').includes('issue(number:419){state stateReason') || !answer?.stdout) return answer
      const read = JSON.parse(answer.stdout) as { data: { repository: { issue: Record<string, unknown> } } }
      return { stdout: JSON.stringify({ data: { repository: { issue: { ...read.data.repository.issue, milestone: { title: '4.4.2' } } } } }) }
    } })
    const outcome = await callModTool($, tool, fields)
    expect(outcome.text).toContain(`${tool} refused: cannot read the milestone of parent #419: the state of milestone 4.4.2 is unreadable`)
    expect(writes(github)).toEqual([])
  })
}

test('issue_edit re-sending an unchanged parent sends no parent to gh and names no parent change', async ($, on) => {
  const github = createIssueGithub({ issues: { 5: { labels: complete }, 7: { labels: complete, parent: 5 } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, parent: 5, priority: 'low' })
  expect(outcome.isError).toBe(false)
  expect(github.calls.filter(args => args.includes('--parent'))).toEqual([])
  expect(outcome.text).toContain('label priority::low added')
  expect(outcome.text).not.toContain('parent')
  expect(github.issues.get(7)?.parent).toBe(5)
})

// contract: a failed issue_create, which may still have made the issue, names the native type it skipped
test('a failed issue_create names the native type it skipped', async ($, on) => {
  const github = createIssueGithub({ issueTypes: ['Bug'] })
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'create' ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : github.gh(args) })
  const outcome = await callModTool($, 'issue_create', ticket)
  expect(outcome.text).toContain('gh issue create may have been written')
  expect(outcome.text).toContain('native type Feature skipped: the repository does not offer it')
})

test('a failed issue_edit names the native type it skipped', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete } }, issueTypes: ['Bug'] })
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'edit' ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : github.gh(args) })
  const outcome = await callModTool($, 'issue_edit', { number: 7, type: 'feat' })
  expect(outcome.text).toContain('gh issue edit failed')
  expect(outcome.text).toContain('native type Feature skipped: the repository does not offer it')
})

test('a failed reopen names the native type it skipped', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: complete, state: 'CLOSED' } }, issueTypes: ['Bug'] })
  createWorld(on, { branch: 'feat' }, { gh: args => args[0] === 'issue' && args[1] === 'reopen' ? { exitCode: 1, stderr: 'HTTP 422: Validation Failed' } : github.gh(args) })
  const outcome = await callModTool($, 'issue_edit', { number: 7, type: 'feat', state: 'open' })
  expect(outcome.text).toContain('gh issue reopen failed')
  expect(outcome.text).toContain('native type Feature skipped: the repository does not offer it')
})
