import { expect } from 'claude-code/testing'

import { runFlowCommand } from '../support/helpers'
import { createIssueGithub } from '../support/issue-github'
import type { IssueGithub } from '../support/issue-github'
import { test } from '../support/kit'
import { createTrackerWorld } from '../support/tracker-writes'

/**
 * Runs `/flow setup-labels` in a tracker world over this gh and this issues config.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param github - The fake GitHub.
 * @param gh - The world's gh.
 * @param issues - The issues config.
 * @returns The command's text.
 */
async function setUp($: Parameters<typeof runFlowCommand>[0], on: Parameters<typeof createTrackerWorld>[0], github: IssueGithub, gh: IssueGithub['gh'], issues: object): Promise<string> {
  createTrackerWorld(on, { ...github, gh }, issues)
  return (await runFlowCommand($, 'setup-labels')).text ?? ''
}

// contract: /flow setup-labels creates delegated-review through the layer's hook, once, after the core's own labels, which do not hold it
test('/flow setup-labels creates delegated-review through the layer\'s hook', async ($, on) => {
  const github = createIssueGithub()
  const text = await setUp($, on, github, github.gh, {})
  const creates = github.calls.filter(args => args[0] === 'label' && args[1] === 'create').map(args => args[2])
  expect({ core: /Labels set up: [^\n]*delegated-review/.test(text), layer: text.includes('Layer label set up: delegated-review'), last: creates.at(-1),
    count: creates.filter(name => name === 'delegated-review').length }).toEqual({ core: false, layer: true, last: 'delegated-review', count: 1 })
})
