import { expect } from 'claude-code/testing'

import { handoffResumeLead } from '../../hooks/features/handoff'
import { runChecked, test, withTestTimeout } from './kit'
import { endTurn, runFlowCommand, startSkill } from './helpers'
import { checkedPrompts, promptFaults } from './prompt-invariant'
import { createTestPort, createWorld } from './world'
import { handoffTurnText } from './world'

test('a test without its own timeout gets the support default, beside its other options', () => {
  expect(withTestTimeout({})).toEqual({ timeoutMs: 20_000 })
  expect(withTestTimeout({ plugins: [] })).toEqual({ plugins: [], timeoutMs: 20_000 })
  expect(withTestTimeout({ timeoutMs: undefined })).toEqual({ timeoutMs: 20_000 })
})

test('a test that sets its own timeout keeps it', () => {
  expect(withTestTimeout({ timeoutMs: 1_000 })).toEqual({ timeoutMs: 1_000 })
})

// contract: the kit fails a test in which the mod submits a prompt other than the handoff's continuation through a direct port, and the engine fake checks the mod's own prompt, submitted as the user, ahead of any answer a test gives it
test('a prompt of the mod other than the handoff\'s continuation fails the test, and the engine fake checks the mod\'s prompt before any test answer', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true }, { promptAnswer: () => ({ drop: 'dropped by the test' }) })
  const direct = await runChecked(() => createTestPort(world).submitPrompt('x')).then(() => '', (error: unknown) => String(error))
  // why: the fault this case raised on purpose is cleared, so the wrapper around this test judges only what follows.
  promptFaults.length = 0
  const handoff = await runChecked(async () => {
    await runFlowCommand($, 'handoff')
    await world.clock.settle()
    await startSkill($, 'handoff')
    await $.turn.start({ text: handoffTurnText(world), turnId: 't' })
    await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
    await endTurn($)
    await world.clock.settle()
  }).then(() => '', (error: unknown) => String(error))
  expect({ direct: direct.includes('other than the handoff\'s continuation: x'), handoff, checked: checkedPrompts })
    .toEqual({ direct: true, handoff: '', checked: [`${handoffResumeLead}/tmp/handoff.md. Read it first, then follow its suggested skills.`] })
})
