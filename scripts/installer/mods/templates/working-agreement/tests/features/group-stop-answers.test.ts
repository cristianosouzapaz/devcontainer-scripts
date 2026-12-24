import { expect } from 'claude-code/testing'

import type { GateRunEnqueue } from '../../types'
import { buildChangedCheckout, noFlow } from '../support/builders'
import { driveGateRun } from '../support/gate-runs'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, tipA } from '../support/parallel-worktrees'
import { common, createTestPort, createWorld } from '../support/world'
import type { World } from '../support/world'

/** A group stop's report of a group it could not prove gone, as the scripts print it after their line's keyword. */
const report = '4242 members 4243 survive SIGKILL (not permitted)'
/** How every answer words that report. */
const worded = 'process group 4242 was not proven gone: members 4243 survive SIGKILL (not permitted)'
const verifyFile = JSON.stringify({ always: [['./check']] })
/** The gate of child `a`'s tip over `par`'s, as op 3 takes it. */
const gate: GateRunEnqueue = { key: 'g1:0', target: tipA, base: 'p1', root: '/par', origin: { branch: 'a', issues: [2] }, isFailSlow: true }

/**
 * Moves the clock a second at a time until a tool call settles, so a teardown that starts once the call's work ends meets its deadlines.
 * @param world - The world.
 * @param call - The tool call.
 * @returns The call's result text.
 */
async function stepUntil(world: World, call: Promise<{ result?: unknown }>): Promise<string> {
  const state: { result: string | null } = { result: null }
  void call.then(value => { state.result = String(value.result) }, (error: unknown) => { state.result = String(error) })
  const step = async (left: number): Promise<void> => {
    if (state.result !== null || !left) return
    await world.clock.advance(1000)
    await step(left - 1)
  }
  await step(60)
  return state.result ?? 'not settled'
}

/**
 * Runs the merge gate to its end.
 * @param world - The world.
 * @returns What its outcome says, or its state as JSON when it never settled.
 */
async function readGateText(world: World): Promise<string> {
  const read = await driveGateRun(world, createTestPort(world), gate)
  return read.kind === 'settled' ? read.run.text : JSON.stringify(read)
}

/**
 * Tells whether the world spawned the run's own command.
 * @param world - The world.
 * @returns Whether it did.
 */
const ranCheck = (world: World): boolean => world.runs.includes(JSON.stringify(['./check']))

// group: A lock refused for a dead run's group
// contract: a Verify whose holder prints group-unknown and ends without locked runs no command and answers with the pgid and the known-limits recovery, never as a holder that ended before it held the lock
test('a Verify refused for a dead run\'s group runs no command and names it', async ($, on) => {
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile })
  world.hostLocks.next = { groupUnknown: report }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__verify' }))
  expect(result).toContain(worded)
  expect(result).toContain('known-limits/runtime.md')
  expect(result).not.toContain('ended before it held the lock')
  expect(ranCheck(world)).toBe(false)
})

// contract: a Run whose holder prints group-unknown and ends without locked runs no command and answers with the pgid and the known-limits recovery
test('a Run refused for a dead run\'s group runs no command and names it', async ($, on) => {
  const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7 })
  world.hostLocks.next = { groupUnknown: report }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] }))
  expect(result).toContain(worded)
  expect(result).toContain('known-limits/runtime.md')
  expect(result).not.toContain('ended before it held the lock')
  expect(ranCheck(world)).toBe(false)
})

// contract: a merge gate whose holder prints group-unknown and ends without locked runs no command and names the pgid and the known-limits recovery in its outcome, never a holder that ended before it held the lock
test('a merge gate refused for a dead run\'s group runs no command and names it', async (_$, on) => {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions })
  world.hostLocks.next = { groupUnknown: report }
  const text = await readGateText(world)
  expect(text).toContain(worded)
  expect(text).toContain('known-limits/runtime.md')
  expect(text).not.toContain('ended before it held the lock')
  expect(ranCheck(world)).toBe(false)
})

// contract: a Verify whose holder refuses a slot, then takes another, runs its command and carries the refused slot's line in its answer
test('a Verify whose holder refused a slot runs and names it', async ($, on) => {
  const pointer = `${common}/working-agreement/locks/verify.s0.kg`
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile })
  world.hostLocks.next = { refusedSlots: [`${report} (pointer ${pointer})`] }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__verify' }))
  expect(result).toContain('Verify passed')
  expect(result).toContain(`${worded} (pointer ${pointer})`)
  expect(result).toContain('known-limits/runtime.md')
  expect(ranCheck(world)).toBe(true)
})

// group: A group the holder's cleanup could not prove gone
// contract: a Verify whose holder's cleanup could not prove its group gone appends that to its result, naming the pgid
test('a Verify whose holder\'s group survived says so on its result', async ($, on) => {
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile })
  world.hostLocks.next = { groupSurvived: report }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__verify' }))
  expect(result).toContain('Verify passed')
  expect(result).toContain(`whether its command still runs is unknown: ${worded}`)
})

// contract: a Run whose holder's cleanup could not prove its group gone appends that to its result, naming the pgid
test('a Run whose holder\'s group survived says so on its result', async ($, on) => {
  const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7 })
  world.hostLocks.next = { groupSurvived: report }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] }))
  expect(result).toContain(`whether its command still runs is unknown: ${worded}`)
})

// contract: a merge gate whose holders' cleanup could not prove its group gone appends that to its outcome once, naming the pgid
test('a merge gate whose holder\'s group survived says so in its outcome', async (_$, on) => {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions })
  world.hostLocks.next = { groupSurvived: report }
  const text = await readGateText(world)
  expect(text).toContain(`whether its command still runs is unknown: ${worded}`)
  // why: the gate's Verify slot and its parent's lock both run the gate's kill group, so each reports the group; the outcome names it once.
  expect(text.split(worded)).toHaveLength(2)
})

// group: A run's own group stop
// contract: a run whose own group stop reports a survivor answers that whether its command still runs is unknown, naming the pgid
test('a run whose group stop reports a survivor names the group', async ($, on) => {
  const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7,
    failRun: argv => argv[3] === 'verify-kill' ? { exitCode: 1, stderr: `${report}\n` } : undefined })
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] }))
  expect(result).toContain(`whether its command still runs is unknown: ${worded}`)
})
