import { expect } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'

import { test } from '../support/kit'
import { advanceTicks, startSession } from '../support/helpers'
import { markSpawned, scopeFile, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { arrangeUnit, handoffRuns, modMonitor, quiet, spawnFile, stop, turn, unitBox } from '../support/auto-handoff'
import type { Unit } from '../support/auto-handoff'

/** A turn end that starts nothing, and the change after which the next turn end meets every condition. */
interface Row {
  name: string
  changes?: Options
  isDelegated?: boolean
  /** Runs the turn end that must start nothing. */
  act: (unit: Unit, $: Engine) => Promise<void>
  /** Makes the next turn end meet every condition; absent when no later turn end of the test can. */
  repair?: (unit: Unit) => void
}

/** The record of a long session with a flow, as the core's own turn end, which does not run beneath the layer here, leaves it. */
const longSession: Options['session'] = { flow: 'fix', isLong: true }

// why: it runs in its own environment, which gets this function's text alone, so a command tells how often it was asked.
/** A plugin outside the core that answers op 4's automatic handoff as unfinished, as the core does once its hook ran past its budget. */
const unfinishedHandoff: Plugin = { name: 'unfinished-handoff', tier: 'prepend', register: on => {
  const asked = { count: 0 }
  on('command.run', { command: 'automatic-calls' }, () => ({ text: String(asked.count) }))
  on('workingAgreement.step', (_$, e, next) => {
    if (e.form !== 'automatic') return next(e)
    asked.count += 1
    return { value: { kind: 'unfinished', why: 'timeout' } }
  })
} }

const rows: Row[] = [
  { name: 'an undelegated session', isDelegated: false, act: ({ world }, $) => turn($, world, 'a'), repair: ({ world }) => { seedDelegation(world, 'coord', [1]) } },
  {
    name: 'a delegation read that is unknown', changes: { failRead: path => path === scopeFile('coord') },
    act: ({ world }, $) => turn($, world, 'a'), repair: ({ options }) => { options.failRead = undefined },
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
    name: 'an unreadable mailbox file gating the unit\'s tools',
    act: ({ world }, $) => { world.files.set(`${unitBox}/new/c1.1.json`, '{'); return turn($, world, 'a') },
    // why: the act's turn quarantines the file into bad/, which the gate's strict read still lists.
    repair: ({ world }) => { world.files.delete(`${unitBox}/new/c1.1.json`); world.files.delete(`${unitBox}/bad/c1.1.json`) },
  },
]

/**
 * Reads the automatic-handoff gate lines the world logged.
 * @param world - The world.
 * @returns The lines.
 */
const heldLines = (world: World): World['logs'] => world.logs.filter(entry => entry.text.startsWith('working-agreement-delegation: no automatic handoff'))

/**
 * Reads the session the unit's spawn record names.
 * @param world - The world.
 * @returns The session id, undefined when none.
 */
const spawnedSession = (world: World): unknown => (JSON.parse(world.files.get(spawnFile) ?? '{}') as Record<string, unknown>).sessionId

/**
 * Builds a delegated unit in the chat a handoff's `/clear` moved to, as the core's carry-over leaves it: its record is carried from session
 * `old`, which its spawn record still names.
 * @param on - The test's hook registration.
 * @returns The world.
 */
function arrangeCarried(on: Parameters<typeof arrangeUnit>[0]): World {
  const { world } = arrangeUnit(on, ['next'], { unit: { carriedFrom: 'old' } })
  markSpawned(world, [1], 'old')
  return world
}

// contract: a delegated, unfinished, long unit whose turn ends with answer after a Stop listing only the mod's monitor starts an automatic handoff, which runs /handoff
test('a long delegated unit starts its handoff at a safe turn end with no person acting', async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: longSession })
  await turn($, world, 'w')
  expect(world.commands).toEqual(['handoff'])
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running', isAutomatic: true })
})

// contract: an automatic handoff that op 4 answers as unfinished is asked for once and logged as one that may have run or may still be running, never as held by a gate
test('an automatic handoff that may have run is asked for once and logged as such', { plugins: [unfinishedHandoff] }, async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: longSession })
  await turn($, world, 'a')
  expect(world.logs.filter(entry => entry.text.includes('automatic handoff')))
    .toEqual([{ text: 'working-agreement-delegation: the automatic handoff may have run, or may still be running: timeout', to: 'debug' }])
  const asked = await $.command.run({ command: 'automatic-calls', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(asked.text).toBe('1')
})

// contract: after a handoff, the layer's Stop alone, with no intake, tool call, turn end or tick before it, rebinds the spawn record to the new session
test('a handed-off unit is rebound by a Stop alone', async ($, on) => {
  const world = arrangeCarried(on)
  await stop($, quiet)
  expect(spawnedSession(world)).toBe('sid')
})

// contract: after a handoff, the layer's turn end alone, with no intake, tool call, Stop or tick before it, rebinds the spawn record to the new session
test('a handed-off unit is rebound by a turn end alone', async ($, on) => {
  const world = arrangeCarried(on)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'c' })
  await world.clock.settle()
  expect(spawnedSession(world)).toBe('sid')
})

// contract: after a handoff, the layer's tick alone, with no intake, tool call, Stop or turn end before it, rebinds the spawn record to the new session
test('a handed-off unit is rebound by a tick alone', async ($, on) => {
  const world = arrangeCarried(on)
  // why: the layer registers its tick at session.start, which arrangeUnit does not raise.
  await startSession($)
  expect(spawnedSession(world)).toBe('old')
  await advanceTicks(world, 1)
  expect(spawnedSession(world)).toBe('sid')
})

for (const row of rows) {
  // contract: a turn end that fails one safe-point condition the layer judges starts no handoff, though the session is long, and the next turn end that meets every condition does
  test(`no handoff starts by itself after ${row.name}, and the next safe turn end starts one`, async ($, on) => {
    const unit = arrangeUnit(on, ['next'], { session: longSession, ...row.changes }, row.isDelegated ?? true)
    await row.act(unit, $)
    expect(handoffRuns(unit.world)).toBe(0)
    row.repair?.(unit)
    await turn($, unit.world, 'b')
    expect(handoffRuns(unit.world)).toBe(1)
  })
}

for (const [name, act, gate, isDelegated] of [
  ['a Stop not quiet', ($: Engine, world: World) => turn($, world, 'a', { tasks: [modMonitor, { id: 'b1', type: 'shell', status: 'running', description: 'npm run dev' }], crons: [] }),
    'Stop not quiet (shell:npm run dev, crons 0)', true],
  ['an aborted turn', ($: Engine, world: World) => turn($, world, 'a', quiet, 'aborted'), 'turn ended with aborted', true],
  ['an undelegated session', ($: Engine, world: World) => turn($, world, 'a'), 'not delegated (no)', false],
  ['an unreadable mailbox file gating the unit\'s tools', ($: Engine, world: World) => { world.files.set(`${unitBox}/new/c1.1.json`, '{'); return turn($, world, 'a') },
    'records gate denies Write', true],
] as const) {
  // contract: a turn end of a long session with a flow that starts no handoff logs exactly one debug line naming the gate that held it
  test(`a turn end held by ${name} logs its gate at debug level`, async ($, on) => {
    const { world } = arrangeUnit(on, ['next'], { session: longSession }, isDelegated)
    await act($, world)
    expect(handoffRuns(world)).toBe(0)
    expect(heldLines(world)).toEqual([{ text: `working-agreement-delegation: no automatic handoff at this turn end: ${gate}`, to: 'debug' }])
  })
}

// contract: a turn end of a session that is not long logs no automatic-handoff gate
test('a session that is not long logs no gate at its turn end', async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'a')
  expect(heldLines(world)).toEqual([])
})

// contract: a turn end of a long session with no flow logs no automatic-handoff gate
test('a long session with no flow logs no gate at its turn end', async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: { flow: null, isLong: true } })
  await turn($, world, 'a')
  expect(heldLines(world)).toEqual([])
})
