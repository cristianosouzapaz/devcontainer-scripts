import { expect } from 'claude-code/testing'

import { callModTool, settleWhileClockRuns } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, readBox } from '../support/mail'
import { createSpawnWorld, readSpawnRecord } from '../support/spawn'

// contract: a spawn whose worktree open timed out with no workspace listed says none is listed now, never that its host opened none, and puts its spawn record back
test('a spawn whose worktree open timed out says no workspace is listed for it now', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const world = createSpawnWorld(on, workspaces, { 7: { title: 'feat(mod): parent work' } },
    { failRun: argv => argv[0] === 'herdr' && argv[1] === 'worktree' ? { isHung: true } : undefined })
  const outcome = await settleWhileClockRuns(world, callModTool($, 'spawn', { number: 7 }))
  expect(outcome.text).toContain('no workspace is listed for it now')
  expect(outcome.text).not.toContain('opened no workspace')
  expect(readSpawnRecord(world, 7).isStarted).toBeFalsy()
  expect(readBox(world, mailBox(7), 'new').map(mail => mail.id)).toEqual([readSpawnRecord(world, 7).assignId])
})
