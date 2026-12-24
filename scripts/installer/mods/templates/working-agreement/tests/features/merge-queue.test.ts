import { expect } from 'claude-code/testing'

import { enqueueRun, readRun, tickGateRuns } from '../../hooks/core/gate-runs'
import { pruneRecords } from '../../hooks/core/pruning'
import { temporaryExpiryMs, tickMs } from '../../hooks/core/timing'
import type { GateRunEnqueue, GateRunRecord, ProcessHost } from '../../types'
import { noFlow } from '../support/builders'
import { driveGateRun } from '../support/gate-runs'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, tipA } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess, reloadModule, unloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildStat, coordinatorHost, createGate, createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'

/** The gate run every row enqueues or seeds: child `a`'s tip over `par`'s. */
const request: GateRunEnqueue = { key: 'g1:0', target: tipA, base: 'p1', root: '/par', origin: { branch: 'a', issues: [2] }, isFailSlow: true }
/** This kit process's identity, as a stamp names it once the world serves its /proc/self/stat. */
const ownHost: ProcessHost = { pidns: coordinatorHost.pidns, pid: 300, pidStart: '3000', bootId: coordinatorHost.bootId }

/**
 * Names a gate run's record.
 * @param runId - The run.
 * @returns The path.
 */
const runPath = (runId: string): string => `${records}/gates/${encodeURIComponent(runId)}.json`

/**
 * Reads a gate run's record as the world's disk holds it.
 * @param world - The world.
 * @param runId - The run.
 * @returns The record.
 * @throws When there is none.
 */
function readRunFile(world: World, runId = request.key): GateRunRecord {
  const text = world.files.get(runPath(runId))
  if (text === undefined) throw new Error(`no record of gate run ${runId}`)
  return JSON.parse(text) as GateRunRecord
}

/**
 * Seeds a gate run as another load left it.
 * @param world - The world.
 * @param change - The fields that differ from a pending run last beaten at the clock's zero.
 */
function seedRun(world: World, change: Partial<GateRunRecord> & Pick<GateRunRecord, 'owner'>): void {
  const { key, ...run } = request
  const runId = change.runId ?? key
  const record: GateRunRecord = { v: 1, runId, key: runId, request: run, beat: 0, state: 'pending', ...change }
  world.files.set(runPath(runId), JSON.stringify(record))
}

/**
 * Builds what op 2 answers for a run its core load did not finish.
 * @param reason - Why.
 * @returns The fields a row reads.
 */
const didNotFinish = (reason: string): object => ({ kind: 'settled', run: { end: { kind: 'did-not-finish', reason } } })

/**
 * Counts the gate commands the world spawned.
 * @param world - The world.
 * @returns How many.
 */
const countCommands = (world: World): number => world.runs.filter(run => run.startsWith('["./check"')).length

/**
 * Builds a world whose gate can run and that serves its process's identity.
 * @param on - The hook registrar.
 * @param extra - Further world options.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], extra: Options = {}): World {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, ...extra })
  world.files.set('/proc/self/stat', buildStat(ownHost.pid, ownHost.pidStart))
  return world
}

/**
 * Starts the core on the world and runs the gate at its tick until its command waits.
 * @param world - The world, whose spawn gate is closed.
 * @returns The harness of the load that runs the gate.
 */
async function startRunning(world: World): Promise<ModuleHarness> {
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await enqueueRun(harness.port, request)
  await harness.tick()
  expect(countCommands(world)).toBe(1)
  return harness
}

// contract: a running run whose stamp names a replaced load of this process settles did-not-finish once its heartbeat is stale, and the outcome its late runner then reaches never overwrites that
test('a stale run of a replaced load did not finish, and its late runner changes nothing', async (_$, on) => {
  const gate = createGate()
  const world = arrange(on, { spawnGate: gate.promise })
  const port = createTestPort(world)
  await enqueueRun(port, request)
  await tickGateRuns(port)
  await world.clock.settle()
  expect(countCommands(world)).toBe(1)
  world.files.set(runPath(request.key), JSON.stringify({ ...readRunFile(world), owner: { load: 'replaced-load', host: ownHost } }))
  await world.clock.advance(4 * tickMs)
  await tickGateRuns(port)
  expect(await readRun(port, request.key)).toMatchObject(didNotFinish('a plugin reload'))
  const settled = readRunFile(world)
  gate.open()
  await world.clock.advance(tickMs)
  expect(readRunFile(world)).toEqual(settled)
})

// contract: a gate that throws past every outcome it words itself settles not verified, naming the error, with its effect unknown and what to check, never did-not-finish
test('a runner that throws settles its run as not verified with an unknown effect', async (_$, on) => {
  // why: a run log directory that cannot be made throws out of the gate, past every outcome it words itself.
  const world = arrange(on, { failRun: argv => argv[0] === 'mkdir' && argv.at(-1)?.endsWith('/working-agreement/runs') ? { exitCode: 1, stderr: 'mkdir: read-only file system' } : undefined })
  expect(await driveGateRun(world, createTestPort(world), request)).toMatchObject({ kind: 'settled', run: { end: { kind: 'not-verified', cause: 'other' },
    effect: { kind: 'unknown', check: 'git worktree list' }, text: expect.stringContaining('the merge gate did not finish (mkdir: read-only file system)') } })
})

// contract: a run whose load was unloaded, its processes killed, stays pending while its heartbeat is fresh, then settles did-not-finish as a plugin reload, once, never by the signal that ended its command
test('a run whose load was unloaded is settled once as a plugin reload', async (_$, on) => {
  const world = arrange(on, { spawnGate: new Promise<void>(() => {}) })
  const harness = await startRunning(world)
  await unloadModule(harness)
  await harness.tick()
  expect(await readRun(harness.port, request.key)).toEqual({ kind: 'pending' })
  await world.clock.advance(4 * tickMs)
  await harness.tick()
  expect(await readRun(harness.port, request.key)).toMatchObject(didNotFinish('a plugin reload'))
  const settled = readRunFile(world)
  await harness.tick()
  expect(readRunFile(world)).toEqual(settled)
})

// contract: a run the replaced load still runs and beats is left alone by the new load; once the heartbeat goes stale it settles did-not-finish exactly once, whatever its late runner reaches
test('a run a replaced load still beats is left alone, and settled once when stale', async (_$, on) => {
  const gate = createGate()
  const world = arrange(on, { spawnGate: gate.promise })
  const harness = await startRunning(world)
  await reloadModule(harness)
  // why: the first heartbeat is stale by the new load's tick, so only the one the old load adds halfway keeps the run.
  await world.clock.advance(2 * tickMs)
  await harness.asOldModule(() => tickGateRuns(harness.port))
  await world.clock.advance(2 * tickMs)
  await harness.tick()
  expect(await readRun(harness.port, request.key)).toEqual({ kind: 'pending' })
  await world.clock.advance(4 * tickMs)
  await harness.tick()
  expect(await readRun(harness.port, request.key)).toMatchObject(didNotFinish('a plugin reload'))
  const settled = readRunFile(world)
  await harness.tick()
  gate.open()
  await world.clock.advance(tickMs)
  expect(readRunFile(world)).toEqual(settled)
})

// contract: a run of another session is judged by its owner's process alone, never by its heartbeat: one stamped by an earlier boot ended although it is fresh, one of a live process stays pending although it is stale
test('a run is judged by its stamp: an ended process is settled, a live one left alone', async (_$, on) => {
  const world = arrange(on)
  await world.clock.advance(4 * tickMs)
  seedRun(world, { runId: 'g-ended:0', owner: { load: 'x', host: { ...ownHost, bootId: 'earlier-boot' } }, beat: world.clock.now() })
  seedRun(world, { runId: 'g-live:0', owner: { load: 'x', host: coordinatorHost } })
  const port = createTestPort(world)
  await tickGateRuns(port)
  expect(await readRun(port, 'g-ended:0')).toMatchObject(didNotFinish('its process ended'))
  expect(await readRun(port, 'g-live:0')).toEqual({ kind: 'pending' })
})

// contract: a run whose owner's liveness cannot be judged reads as pending and stuck, with why and its record's path, and neither the tick nor a pruning that sweeps its bucket ever removes it
test('a run of unknown liveness is stuck, and neither the tick nor pruning removes it', async (_$, on) => {
  const world = arrange(on)
  seedRun(world, { owner: { load: 'x', host: { ...ownHost, pidns: 'pid:[9]' } } })
  const swept = `${records}/gates/.tmp-gone-1`
  world.files.set(swept, '{}')
  for (const path of [swept, runPath(request.key)]) world.modified.set(path, world.clock.now() - 2 * temporaryExpiryMs)
  const port = createTestPort(world)
  await world.clock.advance(4 * tickMs)
  await tickGateRuns(port)
  await pruneRecords(port)
  expect(world.files.has(swept)).toBe(false)
  expect(await readRun(port, request.key)).toEqual({ kind: 'pending', stuck: { why: 'its process runs in another pid namespace on this boot', path: runPath(request.key) } })
})

// contract: a run whose record names no process is never pending for good: it is left alone while its heartbeat is fresh and settles did-not-finish once it is stale
test('a run that names no process is settled once its heartbeat is stale', async (_$, on) => {
  const world = arrange(on)
  seedRun(world, { owner: { load: 'x', host: null } })
  const port = createTestPort(world)
  await tickGateRuns(port)
  expect(await readRun(port, request.key)).toEqual({ kind: 'pending' })
  await world.clock.advance(4 * tickMs)
  await tickGateRuns(port)
  expect(await readRun(port, request.key)).toMatchObject(didNotFinish('its record names no process and its heartbeat stopped'))
})
