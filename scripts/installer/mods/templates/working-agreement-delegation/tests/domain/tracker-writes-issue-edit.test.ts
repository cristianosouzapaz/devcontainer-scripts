import { expect } from 'claude-code/testing'

import { callModTool } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { complete, createTrackerWorld, writes } from '../support/tracker-writes'

// contract: an agent's issue_edit that removes the delegated-review label an issue carries is refused by the layer, in any session and before any write: only the mod removes it
test('issue_edit refuses the delegated-review label in removeLabels before writing', async ($, on) => {
  const github = createIssueGithub({ issues: { 7: { labels: [...complete, 'delegated-review'] } } })
  createTrackerWorld(on, github)
  const outcome = await callModTool($, 'issue_edit', { number: 7, removeLabels: ['delegated-review'] })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('only the mod removes it')
  expect(writes(github)).toEqual([])
})
