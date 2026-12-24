import { expect } from 'claude-code/testing'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { readMerger } from '../../hooks/core/merger'
import type { EnginePort } from '../../hooks/core/engine-port'
import { applyUserStep } from '../../hooks/core/noun-step'
import { handoffRunningRefusal } from '../../hooks/features/handoff'
import type { WorkingAgreementStep, WorkingAgreementStepArgs } from '../../types'
import { test } from '../support/kit'
import { createTestPort, createWorld } from '../support/world'
import type { World } from '../support/world'
import { arrangeUnit } from '../support/auto-handoff'
import { settle } from '../../hooks/lib/result'

/**
 * Arranges a delegated unit at Code whose session record holds whether the session is long.
 * @param on - The test's hook registrar.
 * @param isLong - Whether the record holds the session as long.
 * @returns The unit's world.
 */
function arrange(on: Parameters<typeof arrangeUnit>[0], isLong = true): World {
  return arrangeUnit(on, ['next'], { session: { flow: 'fix', isLong } }).world
}

/**
 * Builds a caller of op 4 on a port over the world's direct store whose slash commands the world records, as the engine records them.
 * @param world - The world.
 * @param overrides - Engine calls the test replaces.
 * @returns The caller, which runs what the core's hook on the op runs.
 */
async function buildStep(world: World, overrides: Partial<EnginePort> = {}): Promise<(args: WorkingAgreementStepArgs) => Promise<WorkingAgreementStep>> {
  await world.ready
  // why: the engine loads its own instance of the plugin, whose module memory and store the test's instance never reaches, so op 4 runs in-process on the test's instance.
  const port: EnginePort = { ...createTestPort(world), runSlashCommand: async (command, args) => { world.commands.push(command); world.commandArgs.push(args ?? '') }, ...overrides }
  return args => applyUserStep(port, args)
}

/**
 * Asks op 4's automatic form at the turn's end; the caller's own gates, such as the quiet Stop, are the layer's and passed.
 * @param world - The world.
 * @param turnId - The turn.
 * @param reason - How the turn ended.
 * @returns Op 4's answer.
 */
async function askAutomatic(world: World, turnId: string, reason = 'answer'): Promise<WorkingAgreementStep> {
  const step = await buildStep(world)
  const answer = await step({ form: 'automatic', turnId, reason })
  await world.clock.settle()
  return answer
}

// contract: op 4's automatic form starts a long delegated unit's handoff at a safe turn end: it answers started and runs /handoff
test('op 4 starts a long unit\'s handoff automatically', async (_$, on) => {
  const world = arrange(on)
  expect(await askAutomatic(world, 'w')).toEqual({ kind: 'started' })
  expect(world.commands).toEqual(['handoff'])
})

// contract: a person's /flow handoff applied through op 4 answers applied and runs /handoff
test('op 4 applies a person\'s handoff', async (_$, on) => {
  const world = arrange(on)
  const step = await buildStep(world)
  expect(await step({ form: 'apply', step: 'handoff', args: '' })).toMatchObject({ kind: 'applied' })
  await world.clock.settle()
  expect(world.commands).toEqual(['handoff'])
})

// contract: op 4's open form opens this session's Flow pane, once a call, and answers applied
test('op 4 opens the session\'s Flow pane', async (_$, on) => {
  const world = arrange(on)
  const step = await buildStep(world)
  expect(await step({ form: 'open' })).toEqual({ kind: 'applied', text: 'Flow pane opened.' })
  expect(world.opened.map(pane => pane.title)).toEqual(['Flow'])
})

// contract: op 4's handoff answers refused, having started nothing, while a handoff already runs
test('op 4 refuses a person\'s handoff while one already runs', async (_$, on) => {
  const world = arrange(on)
  const step = await buildStep(world)
  expect(await step({ form: 'apply', step: 'handoff', args: '' })).toMatchObject({ kind: 'applied' })
  await world.clock.settle()
  expect(await step({ form: 'apply', step: 'handoff', args: '' })).toEqual({ kind: 'refused', why: handoffRunningRefusal })
  expect(world.commands).toEqual(['handoff'])
})

// contract: op 4's handoff whose start could not write its record answers refused on the retry, naming cancel, and starts nothing more, since this load still holds its run
test('op 4 refuses a retry after a handoff whose record write failed', async (_$, on) => {
  const fault = { isArmed: true }
  const world = arrange(on)
  const step = await buildStep(world, { writeSessionState: async (value, version) => {
    if (fault.isArmed && value.handoff?.state === 'running') throw new Error('EIO: session store')
    return world.directSessionState.writeSessionState(value, version)
  } })
  await settle(step({ form: 'apply', step: 'handoff', args: '' }))
  fault.isArmed = false
  await world.clock.settle()
  expect(await step({ form: 'apply', step: 'handoff', args: '' })).toEqual({ kind: 'refused', why: handoffRunningRefusal })
  expect(world.commands).toEqual([])
})

// contract: how the turn ended, a core gate of the automatic handoff, holds op 4's automatic form, naming the gate, and starts nothing
test('op 4\'s automatic form is held by how the turn ended', async (_$, on) => {
  const world = arrange(on)
  expect(await askAutomatic(world, 'w', 'aborted')).toEqual({ kind: 'held', gate: 'turn ended with aborted', isWatched: true })
  expect(world.commands).toEqual([])
})

// contract: op 4's automatic form is held while the session is not long
test('op 4\'s automatic form is held for a session that is not long', async (_$, on) => {
  const world = arrange(on, false)
  expect(await askAutomatic(world, 'w')).toEqual({ kind: 'held', gate: 'session not long or without a flow', isWatched: false })
})

// contract: op 4's held answer always says whether the session is watched, from the session, whatever gate held it: a session that is not long is unwatched even under an earlier gate
test('op 4\'s held answer says whether the session is watched, whatever gate held it', async (_$, on) => {
  const world = arrange(on, false)
  expect(await askAutomatic(world, 'w', 'error')).toEqual({ kind: 'held', gate: 'turn ended with error', isWatched: false })
})

// contract: op 4's settle form clears a sent notice by its key and lists the key as reported, so a later carry-over counts it; a stale key answers stale and writes nothing
test('op 4 settles a notice by its key, lists it as reported, and leaves a stale key alone', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: { handoffNotice: { kind: 'continued', key: 'k1', document: '/tmp/h.md' } } })
  await world.ready
  const port = createTestPort(world)
  const before = new Map(world.files)
  expect(await port.applyUserStep({ form: 'settle', notice: 'k0' })).toEqual({ kind: 'stale' })
  expect(new Map(world.files)).toEqual(before)
  expect(await port.applyUserStep({ form: 'settle', notice: 'k1' })).toEqual({ kind: 'settled' })
  expect((await port.readFlow({ form: 'session', fields: ['handoff'] })).handoff).toMatchObject({ kind: 'found', value: { notice: null } })
  expect(await createFeaturePort(port).readReportedHandoffs('feature')).toContain('k1')
})

// contract: op 4's settle form clears a correction only while the session's handoff is still failed with that API error key
test('op 4 settles a correction only while its failure is still the session\'s', async (_$, on) => {
  const failed = { state: 'failed', reason: 'overloaded', apiError: { key: 'e1', kind: 'overloaded' } }
  const world = createWorld(on, { branch: 'feature' }, { session: { handoff: failed, handoffCorrection: { key: 'e1', kind: 'overloaded' } } as never })
  await world.ready
  const port = createTestPort(world)
  expect(await port.applyUserStep({ form: 'settle', correction: 'e2' })).toEqual({ kind: 'stale' })
  expect(await port.applyUserStep({ form: 'settle', correction: 'e1' })).toEqual({ kind: 'settled' })
  expect((await port.readFlow({ form: 'session', fields: ['handoff'] })).handoff).toMatchObject({ kind: 'found', value: { correction: null } })
})

// contract: op 4's settle form answers stale for a correction whose failure a retry replaced, and drops the session's correction field in that write
test('op 4 drops a correction whose failure was replaced, answering stale', async (_$, on) => {
  const running = { state: 'running', key: 'k2', isAutomatic: true, startedAt: 0, document: '/tmp/h.md', isRetry: true }
  const world = createWorld(on, { branch: 'feature' }, { session: { handoff: running, handoffCorrection: { key: 'e1', kind: 'overloaded' } } as never })
  await world.ready
  const port = createTestPort(world)
  expect(await port.applyUserStep({ form: 'settle', correction: 'e1' })).toEqual({ kind: 'stale' })
  expect((await port.readFlow({ form: 'session', fields: ['handoff'] })).handoff).toMatchObject({ kind: 'found', value: { correction: null } })
})

// contract: of two overlapping merger calls the last one made wins, so a withdrawal made while an older call still reads the session stands
test('op 4 keeps a withdrawal made while an older call was still reading', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await world.ready
  const port = createTestPort(world)
  const older = port.applyUserStep({ form: 'merger', by: 'the coordinator' })
  await port.applyUserStep({ form: 'merger', by: null })
  expect(await older).toMatchObject({ kind: 'applied' })
  expect(readMerger('sid', 'feature', world.clock.now())).toBeNull()
})

// contract: op 4's merger form keeps who merges this session's unit in memory, for this session and branch alone, until it is withdrawn or no longer renewed, and writes no record
test('op 4 keeps who merges the unit until it is withdrawn or no longer renewed', async (_$, on) => {
  const world = createWorld(on, { branch: 'feature' })
  await world.ready
  const port = createTestPort(world)
  const before = new Map(world.files)
  const read = (branch = 'feature'): string | null => readMerger('sid', branch, world.clock.now())
  expect(await port.applyUserStep({ form: 'merger', by: 'the coordinator' })).toEqual({ kind: 'applied', text: 'merge by the coordinator' })
  expect([read(), read('other')]).toEqual(['the coordinator', null])
  await world.clock.advance(150_000)
  expect(read()).toBe('the coordinator')
  await world.clock.advance(1)
  expect(read()).toBeNull()
  await port.applyUserStep({ form: 'merger', by: 'the coordinator' })
  await port.applyUserStep({ form: 'merger', by: null })
  expect(read()).toBeNull()
  expect(new Map(world.files)).toEqual(before)
})
