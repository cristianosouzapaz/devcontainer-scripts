import { expect } from 'claude-code/testing'

import { readLayerLiveness } from '../../hooks/core/delegation-host'
import { judgeSession } from '../../hooks/core/host-judge'
import { tickMs } from '../../hooks/core/timing'
import { readUnitSession } from '../../hooks/core/spawn-record'
import { createEmptySession } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import { coordinator, guarded } from '../support/builders'
import { readScope } from '../support/delegation'
import { runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { unitSession } from '../support/mail'
import { createModuleHarness, newProcess } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildScope, buildStat, coordinatorHost, createTestPort, createWorld, records, scopeFile, testEpoch } from '../support/world'
import type { Options, World } from '../support/world'

/** Where the unit session's host record lives in the delegation layer's bucket. */
const hostFile = `${records}/dhost/${unitSession}.json`

/**
 * Builds a coordinator's world with issue 12 delegated and spawned as the unit session, whose spawn record says its start was never acknowledged.
 * @param on - The test's engine hooks.
 * @param options - The world's other options.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  // why: spawn's wait for the start acknowledgement timed out, so its record keeps isPrompted false.
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ isStarted: true, isPrompted: false, mode: 'auto', model: 'default', sessionId: unitSession, mailEpoch: testEpoch(12) }))
  world.seedChat(unitSession, createEmptySession(unitSession))
  return world
}

/**
 * Starts the unit's own session in a new process and runs its first tick.
 * @param world - The world.
 * @returns The harness the unit runs in.
 */
async function startUnit(world: World): Promise<ModuleHarness> {
  world.chat.id = unitSession
  const harness = createModuleHarness(world)
  await newProcess(harness)
  // why: the unit's process keeps running, so its /proc folder stays for its coordinator to read.
  world.files.set(`/proc/${harness.pid}/stat`, buildStat(harness.pid, String(harness.pid * 10)))
  await harness.tick()
  world.chat.id = 'sid'
  world.ownPid.value = coordinatorHost.pid
  return harness
}

// contract: a unit session on an engine that refuses to read its own process's /proc files records its process in the layer's dhost/ by its first tick, and its coordinator judges it live by that record and reads its unit session as live
test('a unit whose engine refuses reads of its own /proc files records its layer host by its first tick and is judged live', async (_$, on) => {
  // why: Claude Code 2.1.334 rejects a $.fs.read of any file under the engine's own /proc/<pid>/, /proc/self/ included, with UNHELD, while another process's stat reads as before.
  const world = arrange(on, { isOwnProcRefused: true })
  // why: the unit has declared its flow, so its spawn record names a unit session readUnitSession can judge.
  const identity = { branch: 'fix/12-x', issues: [12] }
  const record: SessionRecord = { v: 1, sessionId: unitSession, unit: identity, units: [{ identity, skills: [], verifyRuns: [], runs: [] }], info: {}, blocked: { edits: 0 }, gh: 'unknown', isLong: false }
  world.seedChat(unitSession, record)
  const harness = await startUnit(world)
  expect(JSON.parse(world.files.get(hostFile) ?? 'null')).toEqual({ ...coordinatorHost, pid: harness.pid, pidStart: String(harness.pid * 10) })
  const port = createTestPort(world)
  expect(await readLayerLiveness(port, unitSession)).toBe('live')
  expect((await readUnitSession(port, 12, { live: true })).isOk).toBe(true)
})

// contract: a coordinator on an engine that refuses to read its own process's /proc files records its process in its scope at /flow delegate, and another session judges it live
test('a coordinator whose engine refuses reads of its own /proc files keeps its host in its scope and is judged live', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, ...guarded(), isOwnProcRefused: true })
  await runFlowCommand($, 'delegate #3')
  const { host } = readScope(world) as { host?: typeof coordinatorHost }
  expect(host).toEqual(coordinatorHost)
  // why: a unit judges the scope's process from a process of its own, whose own /proc folder is the one its engine refuses.
  world.ownPid.value = 301
  world.chat.id = unitSession
  expect(await judgeSession(createTestPort(world), 'sid', async () => host)).toBe('live')
})

// contract: a session whose engine refuses reads of its own /proc files reads its stat line for the layer through a child at most once per load, its later ticks included, and its record in dhost/ names its process
test('the layer of a session whose engine refuses reads of its own /proc files runs cat once across its ticks', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, isOwnProcRefused: true })
  await startSession($)
  await world.clock.advance(tickMs)
  await world.clock.advance(tickMs)
  await world.clock.advance(tickMs)
  expect(world.runs.filter(run => run.startsWith('cat /proc/'))).toHaveLength(1)
  expect(JSON.parse(world.files.get(`${records}/dhost/sid.json`) ?? 'null')).toEqual(coordinatorHost)
})
