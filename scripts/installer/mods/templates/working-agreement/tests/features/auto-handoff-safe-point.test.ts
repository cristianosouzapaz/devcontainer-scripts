import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { pushedCloseOut } from '../support/builders'
import { test } from '../support/kit'
import { raceFlowWrite } from '../support/concurrent-write'
import { readFlowStatus, runFlowCommand } from '../support/helpers'
import { nounCaller } from '../support/noun-caller'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'
import { arrangeUnit, continuation, handoffRuns, handoffTurn, quiet, turn } from '../support/auto-handoff'
import { askAutomatic, queueHandoff } from '../support/transient-handoff'

/** A turn end op 4 starts nothing at, with the gate it names, and the change after which the next turn end meets every condition of the core. */
interface Row {
  name: string
  gate: string
  changes?: Options
  /** How the held turn ends; with an answer when left out. */
  reason?: 'aborted' | 'error'
  /** The tokens in context at the held turn's end; a long session's when left out. */
  tokens?: number
  /** Makes the next turn end meet every condition; absent when it does by itself. */
  repair?: ($: Engine) => Promise<unknown>
}

const rows: Row[] = [
  { name: 'a turn aborted', gate: 'turn ended with aborted', reason: 'aborted' },
  { name: 'a turn ended with an error', gate: 'turn ended with error', reason: 'error' },
  { name: 'a session that is not long', gate: 'session not long or without a flow', tokens: 1000 },
  { name: 'a handoff failed', gate: 'handoff recorded', changes: { session: { flow: 'fix', handoff: { state: 'failed', reason: 'turn interrupted' } } },
    repair: $ => runFlowCommand($, 'handoff cancel') },
]

/**
 * Answers a context read as a long session's.
 * @returns The usage, past the token threshold of an automatic handoff.
 */
const readLongContext: Options['contextUsage'] = () => ({ window: 1000000, tokens: 160000 })

// contract: a handoff op 4 started at a long unit's quiet answered turn end clears the chat after its own /handoff turn wrote its document, and submits only the continuation
test('a handoff op 4 started clears and continues after its own /handoff turn', { plugins: [nounCaller] }, async ($, on) => {
  const world = await queueHandoff($, on)
  await handoffTurn($, world)
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(world.prompts).toEqual([continuation])
})

// contract: the /handoff the mod runs, by itself or for a person, asks for the document to be written with the Write tool, the only write the mod takes as the document
test('the /handoff run asks for the document to be written with the Write tool, automatic and manual alike', { plugins: [nounCaller] }, async ($, on) => {
  const briefs: string[] = []
  on('command.run', { command: 'handoff' }, (_$, event, next) => { briefs.push(event.args); return next(event) })
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  expect(await askAutomatic($, 'w')).toEqual({ kind: 'started' })
  await world.clock.settle()
  expect((await runFlowCommand($, 'handoff cancel')).text).toContain('Handoff reset')
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  expect(briefs).toHaveLength(2)
  for (const brief of briefs) expect(brief).toContain('Write the handoff document with the Write tool')
})

for (const row of rows) {
  // contract: op 4, asked at a turn end that fails one condition the core judges, starts no handoff and names that gate; asked at the next turn end that meets every one, it starts it
  test(`op 4 starts no handoff after ${row.name}, and starts it at the next safe turn end`, { plugins: [nounCaller] }, async ($, on) => {
    const { world, size } = arrangeUnit(on, ['next'], row.changes ?? {})
    const long = size.tokens
    size.tokens = row.tokens ?? long
    await turn($, world, 'a', quiet, row.reason)
    expect(await askAutomatic($, 'a', row.reason)).toMatchObject({ kind: 'held', gate: row.gate })
    expect(handoffRuns(world)).toBe(0)
    size.tokens = long
    await row.repair?.($)
    await turn($, world, 'b')
    expect(await askAutomatic($, 'b')).toEqual({ kind: 'started' })
    await world.clock.settle()
    expect(handoffRuns(world)).toBe(1)
  })
}

// contract: op 4, asked at a turn end while a person's handoff runs, starts no second handoff and says that one is under way
test('op 4 starts no second handoff while one runs', { plugins: [nounCaller] }, async ($, on) => {
  const { world } = arrangeUnit(on)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await turn($, world, 'a')
  expect(await askAutomatic($, 'a')).toMatchObject({ kind: 'held', gate: 'handoff under way' })
  expect(handoffRuns(world)).toBe(1)
})

// contract: op 4 starts no handoff for a finished unit, whose status says to start a new session, however long its session, and names that gate
test('op 4 starts no handoff for a finished unit', { plugins: [nounCaller] }, async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, contextUsage: readLongContext })
  await turn($, world, 'a')
  expect(await askAutomatic($, 'a')).toMatchObject({ kind: 'held', gate: 'unit finished or unknown' })
  expect(handoffRuns(world)).toBe(0)
  expect(await readFlowStatus($)).toContain('Start new session: /clear')
})

// contract: op 4 starts no handoff for a unit whose PR cannot be read, so that whether it is finished is unknown, and names that gate
test('op 4 starts no handoff for a unit whose finished state is unknown', { plugins: [nounCaller] }, async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, failing: 'gh api graphql -F owner={owner} -F name={repo} -f head=feat ', contextUsage: readLongContext })
  await turn($, world, 'a')
  expect(await askAutomatic($, 'a')).toMatchObject({ kind: 'held', gate: 'unit finished or unknown' })
  expect(handoffRuns(world)).toBe(0)
})

// why: a regression guard: it passed on the tree before /flow ran at once, whose record lock already ordered the two writes.
// contract: /flow handoff cancel run at its refusal boundary beside a concurrent tool write under the record lock resets the running handoff, and neither write is lost or torn
test('/flow handoff cancel at the turn end resets the handoff and keeps a concurrent tool write', async ($, on) => {
  const { world } = arrangeUnit(on)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running' })
  expect((await raceFlowWrite($, world, 'handoff cancel', 'turn-end')).text).toContain('Handoff reset')
  expect(world.sessions.get('sid')?.handoff).toBeUndefined()
})
