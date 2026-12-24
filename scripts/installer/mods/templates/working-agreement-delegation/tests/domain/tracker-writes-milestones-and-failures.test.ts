import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { callModTool } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

test('the coordinator cannot call milestone', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { gh: github.gh, session: coordinator })
  const outcome = await callModTool($, 'milestone', { action: 'create', title: '4.4.4' })
  expect(outcome.deny).toContain('coordinator')
  expect(github.milestones).toEqual([])
})
