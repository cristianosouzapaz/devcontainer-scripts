import { expect } from 'claude-code/testing'
import { mergeIssue } from '../../hooks/core/github-sync'
import { fail, succeed } from '../../hooks/lib/result'
import { noFlow } from '../support/builders'
import { createIssueGithub } from '../support/issue-github'
import { callModTool } from '../support/helpers'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

// contract: the issue sync's failed chain refresh keeps the last good chain beside the failure and reports it; a failed issue read still takes the chain read beside it, and an outage failing both keeps the last good facts whole
test('the issue sync keeps a failed chain refresh beside the last good chain, and takes a fresh chain beside a failed issue read', () => {
  const kept = mergeIssue({ title: 't', labels: [], ancestors: [40] }, { issue: succeed({ state: 'OPEN', title: 't', url: 'u', labels: [], parent: 50 }),
    comments: undefined, subIssues: undefined, ancestors: fail('the ancestor chain of #3 is unreadable (gh api graphql): HTTP 502') })
  expect(kept).toEqual({ info: expect.objectContaining({ parent: 50, ancestors: [40], ancestorsFailure: { error: 'the ancestor chain of #3 is unreadable (gh api graphql): HTTP 502' } }),
    error: 'the ancestor chain of #3 is unreadable (gh api graphql): HTTP 502' })
  const previous = { state: 'OPEN', title: 't', url: 'u', labels: [], parent: 40, ancestors: [40] }
  expect(mergeIssue(previous, { issue: fail('HTTP 502'), comments: undefined, subIssues: undefined, ancestors: succeed([50]) }).info).toEqual({ ...previous, ancestors: [50] })
  expect(mergeIssue(previous, { issue: fail('HTTP 502'), comments: undefined, subIssues: undefined, ancestors: fail('HTTP 503') }).info).toEqual(previous)
})

// contract: the writes under a nested spec of a session with no flow, as a coordinator's, are never held to a produced flow's Tickets guard
test('a session with no flow puts an issue under a nested spec, exempt from the Tickets guard', async ($, on) => {
  const github = createIssueGithub({ issues: { 1: {}, 30: { parent: 1 }, 5: { labels: ['ready-for-agent', 'type::feat', 'priority::medium'] } } })
  createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github.gh })
  const edited = await callModTool($, 'issue_edit', { number: 5, parent: 30 })
  expect(edited.text).not.toContain('/to-tickets')
  expect(github.issues.get(5)?.parent).toBe(30)
})
