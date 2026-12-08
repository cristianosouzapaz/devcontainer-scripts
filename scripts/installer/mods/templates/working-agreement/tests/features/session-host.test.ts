import { expect } from 'claude-code/testing'

import { judgeSession, stampHost } from '../../hooks/core/host'
import { readSessionLiveness } from '../../hooks/core/session-host'
import { tickMs } from '../../hooks/core/timing'
import { readUnitSession } from '../../hooks/core/spawn-record'
import { createEmptySession } from '../../hooks/domain/records'
import type { SessionRecord } from '../../hooks/domain/records'
import { coordinator, guarded } from '../support/builders'
import { readScope } from '../support/delegation'
import { readFlowStatus, runFlowCommand, startSession } from '../support/helpers'
import { test } from '../support/kit'
import { unitSession } from '../support/mail'
import { createModuleHarness, newProcess } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildScope, buildStat, coordinatorHost, createTestPort, createWorld, records, scopeFile, testEpoch } from '../support/world'
import type { Options, World } from '../support/world'

/** Where the unit session's host record lives. */
const hostFile = `${records}/host/${unitSession}.json`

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

// contract: a unit session whose start acknowledgement timed out records its process by its first tick, and its coordinator judges it live
test('a unit whose start acknowledgement timed out records its host by its first tick and is judged live', async (_$, on) => {
  const world = arrange(on)
  const harness = await startUnit(world)
  expect(JSON.parse(world.files.get(hostFile) ?? 'null')).toEqual({ ...coordinatorHost, pid: harness.pid, pidStart: String(harness.pid * 10) })
  expect(await readSessionLiveness(createTestPort(world), unitSession)).toBe('live')
})

// contract: a unit session started again under an id a retired unit used records its new process by its first tick, and its coordinator judges it live
test('a unit session reusing a retired session id records its new host by its first tick and is judged live', async (_$, on) => {
  const world = arrange(on)
  // why: the retired session's mirror and host record stay under the id the new session reuses; its process ended.
  world.files.set(`${records}/s/${unitSession}.json`, JSON.stringify({ ...createEmptySession(unitSession), unit: { branch: 'fix/12-x', issues: [12] } }))
  world.files.set(hostFile, JSON.stringify({ ...coordinatorHost, pid: 250, pidStart: '2500' }))
  world.files.set(`${records}/retired/12-20261202T100000Z.json`, JSON.stringify({ v: 1, issue: 12, sessionId: unitSession }))
  const harness = await startUnit(world)
  expect(JSON.parse(world.files.get(hostFile) ?? 'null')).toEqual({ ...coordinatorHost, pid: harness.pid, pidStart: String(harness.pid * 10) })
  expect(await readSessionLiveness(createTestPort(world), unitSession)).toBe('live')
})

// contract: a unit session on an engine that refuses to read its own process's /proc files records its process by its first tick, and its coordinator judges it live
test('a unit whose engine refuses reads of its own /proc files records its host by its first tick and is judged live', async (_$, on) => {
  // why: Claude Code 2.1.334 rejects a $.fs.read of any file under the engine's own /proc/<pid>/, /proc/self/ included, with UNHELD, while another process's stat reads as before.
  const world = arrange(on, { isOwnProcRefused: true })
  // why: the unit has declared its flow, so its spawn record names a unit session readUnitSession can judge.
  const identity = { branch: 'fix/12-x', issues: [12] }
  const record: SessionRecord = { v: 1, sessionId: unitSession, unit: identity, units: [{ identity, skills: [], verifyRuns: [], runs: [] }], info: {}, blocked: { edits: 0 }, gh: 'unknown', isLong: false }
  world.seedChat(unitSession, record)
  const harness = await startUnit(world)
  expect(JSON.parse(world.files.get(hostFile) ?? 'null')).toEqual({ ...coordinatorHost, pid: harness.pid, pidStart: String(harness.pid * 10) })
  const port = createTestPort(world)
  expect(await readSessionLiveness(port, unitSession)).toBe('live')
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

// contract: a session whose own process identity cannot be read shows a Host fault naming why, and the fault clears once a tick reads it
test('a session whose own process identity cannot be read shows a Host fault until a tick reads it', async ($, on) => {
  const refused = { isOn: true }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, isOwnProcRefused: true,
    failRun: argv => refused.isOn && argv[0] === 'cat' ? { exitCode: 1, stderr: 'cat: refused' } : undefined })
  await startSession($)
  await world.clock.advance(tickMs)
  expect(await readFlowStatus($)).toContain('process identity is incomplete: its stat line cannot be read (cat: refused)')
  refused.isOn = false
  await world.clock.advance(tickMs)
  expect(await readFlowStatus($)).not.toContain('process identity is incomplete')
})

// contract: a resumed session whose own process identity cannot be read removes the host record its ended process left, so it is judged unknown, never gone
test('a resumed session that cannot read its own identity drops its stale host record and is judged unknown, never gone', async (_$, on) => {
  const world = arrange(on, { isOwnProcRefused: true, failRun: argv => argv[0] === 'cat' ? { exitCode: 1, stderr: 'cat: refused' } : undefined })
  // why: the session's previous process, pid 250, ended, so its /proc folder is gone.
  world.files.set(hostFile, JSON.stringify({ ...coordinatorHost, pid: 250, pidStart: '2500' }))
  await startUnit(world)
  expect(world.files.has(hostFile)).toBe(false)
  expect(await readSessionLiveness(createTestPort(world), unitSession)).toBe('unknown')
})

// contract: a session that read its own process identity once keeps its host record when a later read of it fails in the same load
test('a session keeps its host record and shows no Host fault when a read of its identity fails after one succeeded', async ($, on) => {
  const failing = { isOn: false }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator,
    failRun: argv => failing.isOn && argv[0] === 'readlink' ? { exitCode: 1, stderr: 'readlink: timed out' } : undefined })
  await startSession($)
  await world.clock.advance(tickMs)
  const file = `${records}/host/sid.json`
  expect(JSON.parse(world.files.get(file) ?? 'null')).toEqual(coordinatorHost)
  failing.isOn = true
  await world.clock.advance(tickMs)
  expect(JSON.parse(world.files.get(file) ?? 'null')).toEqual(coordinatorHost)
  expect(await readFlowStatus($)).not.toContain('process identity is incomplete')
})

// contract: a child's read of the session's own stat line that names another process gives no identity, never that process's
test('a session whose child read of its stat line names another process records no host', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, isOwnProcRefused: true })
  world.files.set(`/proc/${coordinatorHost.pid}/stat`, buildStat(coordinatorHost.pid + 1, coordinatorHost.pidStart))
  expect(await stampHost(createTestPort(world))).toBeNull()
})

// contract: judging another session's process spawns no child, even where the engine refuses reads of its own /proc files
test('judging another session from a process whose own /proc files are refused runs no cat', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, isOwnProcRefused: true })
  world.ownPid.value = 301
  world.chat.id = unitSession
  expect(await judgeSession(createTestPort(world), 'sid', async () => coordinatorHost)).toBe('live')
  expect(world.runs.filter(run => run.startsWith('cat '))).toEqual([])
})

// contract: a session whose engine refuses reads of its own /proc files reads its stat line through a child at most once per load
test('a session whose engine refuses reads of its own /proc files runs cat once across its ticks', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, isOwnProcRefused: true })
  await startSession($)
  await world.clock.advance(tickMs)
  await world.clock.advance(tickMs)
  await world.clock.advance(tickMs)
  expect(world.runs.filter(run => run.startsWith('cat /proc/'))).toHaveLength(1)
  expect(JSON.parse(world.files.get(`${records}/host/sid.json`) ?? 'null')).toEqual(coordinatorHost)
})

// contract: a session whose pid namespace cannot be read shows a Host fault naming the read's own error
test('a session whose pid namespace read fails shows a Host fault naming the readlink error', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator,
    failRun: argv => argv[0] === 'readlink' ? { exitCode: 1, stderr: 'readlink: permission denied' } : undefined })
  await startSession($)
  await world.clock.advance(tickMs)
  expect(await readFlowStatus($)).toContain('its pid namespace cannot be read (readlink: permission denied)')
})
