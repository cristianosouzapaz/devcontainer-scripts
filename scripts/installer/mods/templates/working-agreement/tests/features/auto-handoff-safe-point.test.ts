import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { pushedCloseOut } from '../support/builders'
import { test } from '../support/kit'
import { runFlowCommand } from '../support/helpers'
import { createWorld, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { arrangeUnit, continuation, deliver, handoffRuns, handoffTurn, modMonitor, quiet, spawnFile, turn, unitBox } from '../support/auto-handoff'
import type { Unit } from '../support/auto-handoff'

/** A turn end that starts nothing, and the change after which the next turn end meets every condition. */
interface Row {
  name: string
  changes?: Options
  isDelegated?: boolean
  /** Runs the turn end that must start nothing. */
  act: (unit: Unit, $: Engine) => Promise<void>
  /** Makes the next turn end meet every condition; absent when no later turn end of the test can. */
  repair?: (unit: Unit, $: Engine) => Promise<void> | void
}

const rows: Row[] = [
  { name: 'an undelegated session', isDelegated: false, act: ({ world }, $) => turn($, world, 'a'), repair: ({ world }) => { seedDelegation(world, 'coord', [1]) } },
  {
    name: 'a delegation read that is unknown', changes: { failRead: path => path === scopeFile('coord') },
    act: ({ world }, $) => turn($, world, 'a'), repair: ({ options }) => { options.failRead = undefined },
  },
  { name: 'a turn aborted', act: ({ world }, $) => turn($, world, 'a', quiet, 'aborted') },
  { name: 'a turn ended with an error', act: ({ world }, $) => turn($, world, 'a', quiet, 'error') },
  { name: 'a session that is not long', act: ({ world, size }, $) => { size.tokens = 1000; return turn($, world, 'a') }, repair: ({ size }) => { size.tokens = 160000 } },
  {
    name: 'a handoff failed', changes: { session: { flow: 'fix', handoff: { state: 'failed', reason: 'turn interrupted' } } },
    act: ({ world }, $) => turn($, world, 'a'), repair: async (_unit, $) => { await runFlowCommand($, 'handoff cancel') },
  },
  { name: 'the mod\'s monitor plus another background task', act: ({ world }, $) => turn($, world, 'a', { tasks: [modMonitor, { id: 'b1', type: 'shell', status: 'running', description: 'npm run dev' }], crons: [] }) },
  { name: 'a session cron', act: ({ world }, $) => turn($, world, 'a', { tasks: [modMonitor], crons: [{ id: 'c1', cron: '*/5 * * * *', prompt: 'check' }] }) },
  { name: 'no background task list', act: ({ world }, $) => turn($, world, 'a', { crons: [] }) },
  { name: 'no session cron list', act: ({ world }, $) => turn($, world, 'a', { tasks: [modMonitor] }) },
  { name: 'no Stop recorded for the turn', act: ({ world }, $) => turn($, world, 'a', null) },
  {
    name: 'a Monitor-tool task named like the mod\'s monitor that runs another command',
    act: ({ world }, $) => turn($, world, 'a', { tasks: [modMonitor, { ...modMonitor, id: 'b2', command: 'sleep 600' }], crons: [] }),
  },
  { name: 'the mod\'s monitor listed as a shell task', act: ({ world }, $) => turn($, world, 'a', { tasks: [{ ...modMonitor, type: 'shell' }], crons: [] }) },
  {
    name: 'an open cancel gating the unit\'s tools',
    act: ({ world }, $) => { deliver(world, 'c1', 'Stop.', 'cancel', 'cur'); return turn($, world, 'a') },
    repair: ({ world }) => { world.files.delete(`${unitBox}/cur/c1.1.json`) },
  },
]

/**
 * Reads the automatic-handoff gate lines the world logged.
 * @param world - The world.
 * @returns The lines.
 */
const heldLines = (world: World): World['logs'] => world.logs.filter(entry => entry.text.startsWith('working-agreement: no automatic handoff'))

// contract: a delegated, unfinished, long unit whose turn ends with answer after a Stop listing only the mod's monitor runs /handoff by itself; once skill.prompt arms it and its turn writes one document, the mod clears, submits only the continuation and rebinds the spawn record to the new session
test('a long delegated unit hands itself off at a safe turn end with no person acting', async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  expect(world.commands).toEqual(['handoff'])
  await handoffTurn($, world)
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(world.prompts).toEqual([continuation])
  expect((JSON.parse(world.files.get(spawnFile) ?? '{}') as Record<string, unknown>).sessionId).toBe('next')
})

// contract: the /handoff the mod runs, by itself or for a person, asks for the document to be written with the Write tool, the only write the mod takes as the document
test('the /handoff run asks for the document to be written with the Write tool, automatic and manual alike', async ($, on) => {
  const briefs: string[] = []
  on('command.run', { command: 'handoff' }, (_$, event, next) => { briefs.push(event.args); return next(event) })
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  expect((await runFlowCommand($, 'handoff cancel')).text).toContain('Handoff reset')
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  expect(briefs).toHaveLength(2)
  for (const brief of briefs) expect(brief).toContain('Write the handoff document with the Write tool')
})

for (const row of rows) {
  // contract: a turn end that fails one safe-point condition starts no handoff, and the next turn end that meets every condition does
  test(`nothing starts by itself after ${row.name}, and the next safe turn end starts the handoff`, async ($, on) => {
    const unit = arrangeUnit(on, ['next'], row.changes ?? {}, row.isDelegated ?? true)
    await row.act(unit, $)
    expect(handoffRuns(unit.world)).toBe(0)
    await row.repair?.(unit, $)
    await turn($, unit.world, 'b')
    expect(handoffRuns(unit.world)).toBe(1)
  })
}

for (const [name, act, gate, isDelegated] of [
  ['a Stop not quiet', ($: Engine, world: World) => turn($, world, 'a', { tasks: [modMonitor, { id: 'b1', type: 'shell', status: 'running', description: 'npm run dev' }], crons: [] }),
    'Stop not quiet (shell:npm run dev, crons 0)', true],
  ['an aborted turn', ($: Engine, world: World) => turn($, world, 'a', quiet, 'aborted'), 'turn ended with aborted', true],
  ['an undelegated session', ($: Engine, world: World) => turn($, world, 'a'), 'not delegated (no)', false],
] as const) {
  // contract: a turn end of a long session with a flow that starts no handoff logs exactly one debug line naming the gate that held it
  test(`a turn end held by ${name} logs its gate at debug level`, async ($, on) => {
    const { world } = arrangeUnit(on, ['next'], {}, isDelegated)
    await act($, world)
    expect(handoffRuns(world)).toBe(0)
    expect(heldLines(world)).toEqual([{ text: `working-agreement: no automatic handoff at this turn end: ${gate}`, to: 'debug' }])
  })
}

// contract: a turn end of a session that is not long logs no automatic-handoff gate
test('a session that is not long logs no gate at its turn end', async ($, on) => {
  const short = arrangeUnit(on)
  short.size.tokens = 1000
  await turn($, short.world, 'a')
  expect(heldLines(short.world)).toEqual([])
})

// contract: a turn end of a long session with no flow logs no automatic-handoff gate
test('a long session with no flow logs no gate at its turn end', async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: { isLong: true } })
  await turn($, world, 'a')
  expect(heldLines(world)).toEqual([])
})

// contract: a turn end while a handoff already runs starts no second handoff
test('a turn end while a handoff runs starts no second one', async ($, on) => {
  const { world } = arrangeUnit(on)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await turn($, world, 'a')
  expect(handoffRuns(world)).toBe(1)
})

// contract: a finished unit starts no handoff by itself however long its session
test('a finished unit starts no handoff by itself', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, contextUsage: () => ({ window: 1000000, tokens: 160000 }) })
  seedDelegation(world, 'coord', (pushedCloseOut.session as { issues: number[] }).issues)
  await turn($, world, 'a')
  expect(handoffRuns(world)).toBe(0)
})

// contract: a unit whose finished state cannot be read starts no handoff by itself, as an unknown delegation read does not
test('a unit whose finished state is unknown starts no handoff by itself', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, failing: 'gh api graphql -F owner={owner} -F name={repo} -f head=feat ', contextUsage: () => ({ window: 1000000, tokens: 160000 }) })
  seedDelegation(world, 'coord', (pushedCloseOut.session as { issues: number[] }).issues)
  await turn($, world, 'a')
  expect(handoffRuns(world)).toBe(0)
})
