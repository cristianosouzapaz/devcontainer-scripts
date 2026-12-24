import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { callModTool } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld } from '../support/world'

// contract: a coordinator's issue_comment that is no delegated record passes the layer's guards on to the core, whose tool posts it
test('a coordinator\'s issue_comment passes the layer and is posted by the core', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { gh: github.gh, session: coordinator })
  const outcome = await callModTool($, 'issue_comment', { number: 7, body: 'Decision.' })
  expect(outcome.isError).toBe(false)
  expect(outcome.text).toMatch(/^\[working-agreement\] .*#issuecomment-1/)
})
