import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { readOwnScope } from '../../hooks/core/delegation'
import { addCreatedIssue } from '../../hooks/core/delegation-write'
import { tickMs } from '../../hooks/core/timing'
import { coordinator } from '../support/builders'
import { callModTool, readFlowReport, readPromptContext, readStatusRow, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, createTestPort, createWorld, scopeFile } from '../support/world'
import type { World } from '../support/world'

/** The coordinator's own scope file. */
const scope = scopeFile('sid')
/** The start of the notice the user gets when the coordinator cannot read its scope. */
const notice = 'this coordinator cannot read its scope: the delegation scope'

/**
 * Builds a coordinator world whose own scope file holds the given text.
 * @param on - The test's hook registration.
 * @param text - The scope file's text.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], text: string): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  world.files.set(scope, text)
  return world
}

for (const [name, text, defect] of [
  ['that is not JSON', '{', 'not JSON'],
  ['that is no valid scope', JSON.stringify({ v: 2 }), 'not a valid delegation scope'],
  ['that names another session', buildScope('other', [3]), 'it names session other'],
] as const) {
  // contract: an own scope that cannot be read as this session's scope throws naming the file, and /flow delegate leaves it byte-for-byte unchanged
  test(`an own scope ${name} is unreadable, and /flow delegate refuses naming it and leaves it unchanged`, async ($, on) => {
    const world = arrange(on, text)
    await world.ready
    await expect(readOwnScope(createTestPort(world))).rejects.toThrow(`the delegation scope ${scope} is unreadable: `)
    const reply = (await runFlowCommand($, 'delegate 5')).text ?? ''
    expect(reply).toContain(scope)
    expect(reply).toContain(defect)
    expect(reply).toContain('nothing was changed')
    expect(reply).not.toContain('did not finish')
    expect(reply).not.toContain('Delegating #5')
    expect(world.files.get(scope)).toBe(text)
  })
}

for (const [name, call] of [
  ['/flow delegate stop', ($: Engine) => runFlowCommand($, 'delegate stop')],
  ['spawn', ($: Engine) => callModTool($, 'spawn', { number: 3 })],
  ['skip_unit', ($: Engine) => callModTool($, 'skip_unit', { number: 3, step: 'diagnose', reason: 'r', alternatives: 'a', cost: 'low' })],
] as const) {
  // contract: an action an unreadable own scope grants refuses before it changes anything, saying so, never that it did not finish
  test(`${name} on an unparsable own scope refuses naming it and says nothing was changed`, async ($, on) => {
    const world = arrange(on, '{')
    await world.ready
    const reply = (await call($)).text ?? ''
    expect(reply).toContain(`the delegation scope ${scope} is unreadable: not JSON`)
    expect(reply).toContain('nothing was changed')
    expect(reply).not.toContain('did not finish')
    expect(world.files.get(scope)).toBe('{')
  })
}

// contract: a created issue never widens an own scope that cannot be read; the file stays byte-for-byte unchanged
test('a created issue leaves an unparsable own scope unchanged and throws naming it', async (_$, on) => {
  const world = arrange(on, '{')
  await world.ready
  await expect(addCreatedIssue(createTestPort(world), 7)).rejects.toThrow(scope)
  expect(world.files.get(scope)).toBe('{')
})

// contract: an own scope proven missing keeps today's negative: this session delegates nothing, and /flow delegate creates it
test('an own scope proven missing delegates nothing, and /flow delegate creates it', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await world.ready
  expect(await readOwnScope(createTestPort(world))).toBeNull()
  expect((await runFlowCommand($, 'delegate 5')).text).toContain('Delegating #5')
  expect(world.files.get(scope)).toBeDefined()
})

// contract: an unreadable own scope raises one notification per distinct failure at the coordinator's tick, a second tick raising none, and the next prompt and /flow report's Delegating row both name it
test('a tick with an unreadable own scope notifies once, a second tick does not notify again, and the prompt and /flow report show the fault', async ($, on) => {
  const world = arrange(on, '{')
  await startSession($)
  await world.clock.advance(tickMs)
  await world.clock.settle()
  const told = (): string[] => world.notifications.filter(text => text.startsWith(notice))
  expect(told()).toEqual([expect.stringMatching(new RegExp(`^${notice} ${scope} is unreadable: not JSON.*; check ${scope}; its units are not checked for stalls, escalated or closed until it reads$`))])
  await world.clock.advance(tickMs)
  await world.clock.settle()
  expect(told()).toHaveLength(1)
  expect(await readPromptContext($)).toContain(`Delegating: unreadable · the delegation scope ${scope} is unreadable`)
  expect(readStatusRow(await readFlowReport($), 'Delegating')).toContain(`the delegation scope ${scope} is unreadable`)
})

// contract: a git common directory git cannot name leaves the role unknown, so the tick notifies once, naming the read, rather than skipping the coordinator's checks in silence
test('a tick whose git common directory cannot be read notifies once that the role is unknown', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, failRun: argv => argv.includes('--git-common-dir') ? { exitCode: 128, stderr: 'fatal: detected dubious ownership' } : undefined })
  await startSession($)
  await world.clock.advance(tickMs)
  await world.clock.settle()
  await world.clock.advance(tickMs)
  await world.clock.settle()
  expect(world.notifications.filter(text => text.includes('the git common directory is unreadable'))).toEqual([
    'whether this session is a coordinator is unknown: the git common directory is unreadable: fatal: detected dubious ownership; the discovery walk answered: unreadable /repo/.git; '
      + 'check `git rev-parse --git-common-dir`; '
      + 'its units are not checked for stalls, escalated or closed until it reads'])
})
