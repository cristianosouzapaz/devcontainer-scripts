import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { tickGateRuns } from '../../hooks/core/gate-runs'
import { temporaryExpiryMs } from '../../hooks/core/timing'
import type { GateRunEnqueue, GateRunKind, GateRunRead, GateRunSettled } from '../../types'
import { noFlow } from '../support/builders'
import { advanceTicks, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { gatedCheckout, gateOptions, tipA } from '../support/parallel-worktrees'
import { createTestPort, createWorld, records } from '../support/world'
import type { World } from '../support/world'

/** A gate run request under the layer's `<gateId>:<step>` key. */
const request: GateRunEnqueue = { key: 'g1:0', target: 'c1', base: 'p1', root: '/par', origin: { branch: 'a', issues: [2] }, isFailSlow: false }

/**
 * Names a run's record as the core files it.
 * @param runId - The run.
 * @returns The path.
 */
const runFile = (runId: string): string => `${records}/gates/${encodeURIComponent(runId)}.json`

/**
 * Builds a settled outcome that ended as given, with an unknown effect, an unwritten evidence write and one command.
 * @param end - How it ended.
 * @returns The outcome.
 */
const settledAs = (end: GateRunKind): GateRunSettled => ({ end, effect: { kind: 'unknown', check: 'git worktree list' },
  evidenceUnwritten: [{ tree: 't1', error: 'disk full' }], text: 'the gate text',
  commands: [{ argv: ['test/run.sh'], outcome: 'pass', reused: false, tail: 'ok', log: '/logs/1.log' }], ci: null, slot: null, start: 'started' })

/**
 * Writes a settled run record, as a gate run that ended leaves it.
 * @param world - The world.
 * @param runId - The run.
 * @param settled - Its outcome, or any value a record on disk may hold.
 * @param settledAt - When it settled.
 */
function writeSettled(world: World, runId: string, settled: unknown, settledAt = world.clock.now()): void {
  world.files.set(runFile(runId), JSON.stringify({ v: 1, runId, key: runId, request, owner: { load: 'gone', host: null }, beat: 0, state: 'settled', settled, settledAt }))
}

/**
 * Reads a run through op 2 until it is no longer pending, one core tick of the world's clock apart, or the ticks run out.
 * @param $ - The engine, loaded with the caller plugin.
 * @param world - The world.
 * @param runId - The run.
 * @param left - How many more ticks to let pass.
 * @returns Op 2's answer then.
 */
async function awaitSettled($: Engine, world: World, runId: string, left = 10): Promise<GateRunRead> {
  const read = await callNoun($, 'verifyRun', { runId }) as GateRunRead
  if (read.kind !== 'pending' || !left) return read
  await advanceTicks(world, 1)
  return awaitSettled($, world, runId, left - 1)
}

// contract: op 3 answers the same run for the same key, keeping one record, which op 2 reads as pending until it settles, so a caller that enqueued and lost its own write before recording the run gets that run again; another key is another run
test('op 3 answers the same run for the same key, and another run for another key', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  const port = createTestPort(world)
  const first = await port.enqueueGateRun(request)
  expect(first).toEqual({ kind: 'enqueued', runId: expect.any(String) })
  const record = world.files.get(runFile(first.kind === 'enqueued' ? first.runId : ''))
  expect(await port.readGateRun(first.kind === 'enqueued' ? first.runId : '')).toMatchObject({ kind: 'pending' })
  expect(await port.enqueueGateRun(request)).toEqual(first)
  expect(world.files.get(runFile(first.kind === 'enqueued' ? first.runId : ''))).toBe(record)
  expect(await port.enqueueGateRun({ ...request, key: 'g1:1' })).not.toEqual(first)
})

// contract: op 3 answers unknown, never refused, when the run's record cannot be read back after its create, since the run may be enqueued; the same key then answers that run
test('op 3 answers unknown when its create cannot be confirmed, and the same key answers the run', async (_$, on) => {
  const fault = { isOn: true }
  const world = createWorld(on, { branch: 'main' }, { failRead: path => fault.isOn && path === runFile('g1:0') })
  await world.ready
  const port = createTestPort(world)
  expect(await port.enqueueGateRun(request)).toMatchObject({ kind: 'unknown', why: expect.stringContaining('gate run record') })
  fault.isOn = false
  expect(await port.enqueueGateRun(request)).toEqual({ kind: 'enqueued', runId: 'g1:0' })
})

// contract: op 2 reads each settled end of a run as recorded, with its effect, its unwritten evidence and each command's fields
test('op 2 reads every settled end of a run as recorded', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  const ends: GateRunKind[] = [{ kind: 'pass' }, { kind: 'red', redArgv: ['test/run.sh'] }, { kind: 'not-verified', cause: 'exit-75' },
    { kind: 'not-verified', cause: 'deadline' }, { kind: 'not-verified', cause: 'other' }, { kind: 'did-not-finish', reason: 'its runner stopped' }, { kind: 'refused', why: 'no config' }]
  for (const [index, end] of ends.entries()) {
    writeSettled(world, `g${index}:0`, settledAs(end))
    expect(await createTestPort(world).readGateRun(`g${index}:0`)).toEqual({ kind: 'settled', run: settledAs(end) })
  }
})

// contract: op 2 answers absent for a run never enqueued, and for a settled run once the tick pruned it a day after its settle; a younger settled run is kept
test('op 2 answers absent for an unknown run and for one pruned a day after it settled', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  const port = createTestPort(world)
  expect(await port.readGateRun('g9:0')).toEqual({ kind: 'absent' })
  writeSettled(world, 'g1:0', settledAs({ kind: 'pass' }), world.clock.now() - temporaryExpiryMs - 1)
  writeSettled(world, 'g2:0', settledAs({ kind: 'pass' }))
  await tickGateRuns(port)
  expect(await port.readGateRun('g1:0')).toEqual({ kind: 'absent' })
  expect(await port.readGateRun('g2:0')).toMatchObject({ kind: 'settled' })
})

// contract: op 2 answers unreadable for a settled record whose end is outside the closed union, never a settled run
test('op 2 reads a settled record with an unknown end as unreadable', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  writeSettled(world, 'g1:0', settledAs({ kind: 'merged' } as unknown as GateRunKind))
  expect(await createTestPort(world).readGateRun('g1:0')).toMatchObject({ kind: 'unreadable', why: expect.stringContaining('not a known end') })
})

// contract: a run another plugin's hook enqueued through op 3 stays pending, with no command started, once that hook answered; the core's own tick starts it, and op 2 then answers it settled as a pass, its command run once
test('a run enqueued from another plugin\'s hook starts on the core\'s tick and settles', { plugins: [nounCaller] }, async ($, on) => {
  const gate: GateRunEnqueue = { ...request, target: tipA }
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions })
  const countCommands = (): number => world.runs.filter(run => run.startsWith('["./check"')).length
  await startSession($)
  expect(await callNoun($, 'enqueueRun', gate)).toEqual({ kind: 'enqueued', runId: gate.key })
  await world.clock.settle()
  expect({ run: await callNoun($, 'verifyRun', { runId: gate.key }), commands: countCommands() }).toEqual({ run: { kind: 'pending' }, commands: 0 })
  expect(await awaitSettled($, world, gate.key)).toMatchObject({ kind: 'settled', run: { end: { kind: 'pass' } } })
  expect(countCommands()).toBe(1)
})
