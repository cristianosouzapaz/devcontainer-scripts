import { expect } from 'claude-code/testing'

import { callModTool, runFlowCommand } from '../support/helpers'
import { test } from '../support/kit'
import { mailBox } from '../support/mail'
import { createScene, delegate } from '../support/retire'
import type { Options } from '../support/world'

/** A world whose listing of the unit's read-mail box fails, with no proof of its absence. */
const curListFails: Options = { listFails: directory => directory === `${mailBox(12)}/cur` }

// contract: a mailbox box whose listing fails is counted as unknown in the retirement preview, naming the box and the cause, never as 0
test('a retirement preview names a mailbox box it cannot list as unknown, never 0', async ($, on) => {
  const { world } = await createScene(on, curListFails)
  delegate(world, [12])
  world.files.set(`${mailBox(12)}/new/a.1.json`, '{}')
  world.files.set(`${mailBox(12)}/cur/b.1.json`, '{}')
  const preview = (await runFlowCommand($, 'retire #12')).text ?? ''
  expect(preview).toContain('- 1 unread and 0 invalid message(s); the count of cur messages is unknown (no implementation for fs.list) in its mailbox, moved into the archive')
  expect(preview).not.toMatch(/\b0 read\b/)
})

// contract: a retirement whose mailbox box cannot be listed publishes its decision with that box's count unknown, never 0
test('a retirement with a mailbox box it cannot list keeps the unknown count in its published decision', async ($, on) => {
  const { world } = await createScene(on, curListFails)
  delegate(world, [12])
  world.files.set(`${mailBox(12)}/new/a.1.json`, '{}')
  world.files.set(`${mailBox(12)}/cur/b.1.json`, '{}')
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  const decision = world.runs.find(run => run.startsWith('gh issue comment 12 --body ## Delegated decision')) ?? ''
  expect(decision).toContain('1 unread and 0 invalid message(s); the count of cur messages is unknown (no implementation for fs.list) move into the archive')
  expect(decision).not.toMatch(/\b0 read\b/)
})
