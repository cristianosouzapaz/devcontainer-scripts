import { expect } from 'claude-code/testing'

import { pushedCloseOut } from '../support/builders'
import { callModTool, endTurn, readFlowStatus, startSession } from '../support/helpers'
import { createIssueGithub, ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'

/**
 * Builds a GitHub whose issue tools write as the fake does, and whose every reread of an issue and every issue search fails.
 * @returns The world's gh answer.
 */
function createRereadFailingGithub(): NonNullable<Options['gh']> {
  const tools = createIssueGithub()
  return args => {
    if (args[0] === 'api' && /^(repos\/\{owner\}\/\{repo\}\/issues\/\d+$|search\/issues\?)/.test(args[1] ?? '')) return { exitCode: 1, stderr: 'HTTP 502' }
    return tools.gh(args)
  }
}

// contract: a turn that wrote an issue through an issue tool ends with no audit: no note on the pane, and the PR step reached though GitHub cannot reread the issue
test('a turn that wrote an issue through an issue tool ends with no audit, and a failing reread holds nothing back', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, gh: createRereadFailingGithub() })
  await startSession($)
  expect((await callModTool($, 'issue_create', ticket)).isError).toBe(false)
  await endTurn($)
  await world.clock.settle()
  expect(world.views.at(-1)?.notes ?? []).toEqual([])
  expect(await readFlowStatus($)).toContain('✓ PR #5')
})
