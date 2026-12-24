import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { callModTool, holdSpawnLock } from '../support/helpers'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { mailBox, readBox, unitAt, followEpoch } from '../support/mail'
import { tickMs } from '../../hooks/core/timing'
import { rebindIssues } from '../../hooks/core/rebind'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import type { CloseOrigin } from '../../hooks/core/spawn-record'
import { createModuleHarness, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { buildScope, common, coordinatorHost, createTestPort, listStrayRecords, markSpawned, records, root, scopeFile, testEpoch, makeUnitBoxes } from '../support/world'
import type { Options, World } from '../support/world'
import { hostWaitMs, namedAgent, spawnPastHostWait, spawnLockFile, invalidRecord, createdCut, keptCut, reflogCheck, runAs, serveUnit, createAgent, repository, createSpawnWorld, herdrRuns, unitArgvs, flagValue, seedVerifies, spawnCheap, readSpawnRecord, wroteAhead, unreadableCur, closeWorkspace, unreadMailbox, listFailsAfterLevelWrite, readCoordinatorBox, runTick, readMail } from '../support/spawn'
import type { Agent } from '../support/spawn'

/** A read fault on a spawn record that a test turns on, and the world whose spawn lock it consults once the test sets it. */
interface LockedFault { isOn: boolean; world?: World }

/** A read fault on a spawn record by whether the spawn lock is held, and the world option that applies it. */
interface LockedReadFault { fault: LockedFault; options: Options }

/** When the standing closes these tests seed were dispatched. */
const standingSince = '2026-01-01T00:00:00.000Z'

// contract: two live coordinators covering a unit with different targets leave the target unknown: escalate_unit and the sweep say not escalated, naming the conflict, and close nothing
test('conflicting targets of two live coordinators refuse escalate_unit and the sweep, naming the conflict', async ($, on) => {
  const { world } = await spawnCheap($, on)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  world.files.set(scopeFile('other'), buildScope('other', [12], coordinatorHost, { model: 'opus' }))
  const conflict = 'the live coordinators covering it publish conflicting escalation targets (other: opus, sid: default)'
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: expect.stringContaining(`escalate_unit refused: ${conflict}`), isError: true })
  await seedVerifies(world, ['fail', 'fail'])
  await runTick(world)
  expect(readCoordinatorBox(world)).toEqual([expect.objectContaining({ body: expect.stringContaining(`#12 not escalated (two consecutive red Verifies): ${conflict}`) })])
  expect(herdrRuns(world, 'workspace close')).toEqual([])
})

for (const [fault, seed, why] of [
  ['a covering coordinator of unknown liveness', (world: World) => { world.files.set(scopeFile('other'), buildScope('other', [12], null, { model: 'haiku' })) }, 'coordinator other: '],
  ['an unreadable scope', (world: World) => { world.files.set(scopeFile('bad'), '{') }, 'the delegation scopes cannot be read: '],
] as const) {
  // contract: beside a scope that cannot be read or a covering coordinator of unknown liveness, the live coordinator's target is unknown: escalate_unit and the sweep say not escalated, naming it, and close nothing
  test(`${fault} beside a live coordinator refuses escalate_unit and the sweep, naming it`, async ($, on) => {
    const { world } = await spawnCheap($, on)
    await $.session.start({ cwd: root, surface: null, isInteractive: false })
    seed(world)
    expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: expect.stringContaining(`escalate_unit refused: ${why}`), isError: true })
    await seedVerifies(world, ['fail', 'fail'])
    await runTick(world)
    expect(readCoordinatorBox(world)).toEqual([expect.objectContaining({ body: expect.stringContaining(`#12 not escalated (two consecutive red Verifies): ${why}`) })])
    expect(herdrRuns(world, 'workspace close')).toEqual([])
    expect(unitArgvs(world)).toHaveLength(1)
  })
}

// contract: a spawn during a target conflict keeps a pending escalation request, even when its own coordinator's model is the unit's, and the sweep applies it once the conflict ends
test('a spawn during conflicting targets keeps a pending escalation request, which the sweep applies once the conflict ends', async ($, on) => {
  const state = { model: 'sonnet' }
  const { world, agent, workspaces } = await spawnCheap($, on, { model: 'sonnet', effort: 'high', reason: 'routine' }, { configModel: () => state.model })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  world.files.set(scopeFile('other'), buildScope('other', [12], coordinatorHost, { model: 'opus' }))
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), escalation: 'a design decision' }))
  workspaces.length = 0
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  agent.isWorking = false
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'sonnet', escalation: 'a design decision' })
  await runTick(world)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'sonnet', escalation: 'a design decision' })
  state.model = 'opus'
  await runTick(world)
  expect(flagValue(unitArgvs(world).at(-1), '--model')).toBe('opus')
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'opus', effort: 'high' })
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('escalation')
})

// contract: model identity is the exact string: an alias against a full-id target escalates once, writing the full id, and then reads as raised
test('a unit spawned on an alias escalates once to the full-id target, then stays raised', async ($, on) => {
  const { world } = await spawnCheap($, on, { model: 'opus', effort: 'high', reason: 'hard' }, { configModel: 'claude-opus-4-1' })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await seedVerifies(world, ['fail', 'fail'])
  await runTick(world)
  expect(unitArgvs(world)).toHaveLength(2)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'claude-opus-4-1', effort: 'high' })
  await seedVerifies(world, ['fail', 'fail'])
  await runTick(world)
  expect(unitArgvs(world)).toHaveLength(2)
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'claude-opus-4-1' })
  expect((await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).text).toContain('is already the escalation target')
  expect(herdrRuns(world, 'workspace close')).toHaveLength(1)
})

// contract: the recorded model survives an escalation request written while the unit works, a handoff's rebind and a reload, and a later spawn passes it with the request kept
test('the recorded model survives an escalation request, a rebind and a reload, and a later spawn passes it', async ($, on) => {
  const { world, agent, workspaces } = await spawnCheap($, on)
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'haiku', effort: 'low', escalation: 'r' })
  expect(await rebindIssues(createTestPort(world), [12], String(readSpawnRecord(world, 12).sessionId), 'handed-off')).toMatchObject([{ kind: 'rebound' }])
  await reloadModule(createModuleHarness(world))
  expect(readSpawnRecord(world, 12)).toMatchObject({ model: 'haiku', effort: 'low', sessionId: 'handed-off' })
  // why: a spawn after the reload reads the persisted record, so its start passes the recorded level and keeps the request.
  workspaces.length = 0
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  const argv = unitArgvs(world).at(-1)
  expect([flagValue(argv, '--model'), flagValue(argv, '--effort'), argv?.includes('handed-off')]).toEqual(['haiku', 'low', true])
  expect(readSpawnRecord(world, 12)).toMatchObject({ escalation: 'r' })
})

// contract: an escalation failure notice that was sent is not sent again when its record cannot be cleared
test('an escalation failure notice whose record clear fails after its send is not sent again', async ($, on) => {
  const fault = { isOn: false }
  const box: { world?: World } = {}
  const resumeFault = listFailsAfterLevelWrite(fault)
  // why: the resume fails, so the notice is kept on the record; its clear after the send fails, as a disk fault that starts once the coordinator's mailbox holds the notice would.
  const { world, agent } = await spawnCheap($, on, undefined, { ...resumeFault, renameFails: target => resumeFault.renameFails?.(target) === true
    || target === `${records}/spawn/12.json` && [...box.world?.files.keys() ?? []].some(path => path.startsWith(`${records}/mail/coordinator-sid/new/`)) })
  box.world = world
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  agent.isWorking = false
  await runTick(world)
  await runTick(world)
  await runTick(world)
  expect(readCoordinatorBox(world)).toEqual([expect.objectContaining({ kind: 'inform', author: 'mod', issue: 12, body: expect.stringContaining('`spawn 12` restarts it on the account\'s default model, effort high.') })])
  expect(readSpawnRecord(world, 12)).toMatchObject({ escalationUndelivered: expect.stringContaining('`spawn 12` restarts it on the account\'s default model, effort high.') })
})

// contract: an escalation failure notice whose first send to the coordinator's mailbox fails is sent again at a later tick
test('an escalation failure notice whose first send fails reaches the coordinator\'s mailbox at a later tick', async ($, on) => {
  const fault = { isOn: false }
  const mailFault = { isOn: false }
  const resumeFault = listFailsAfterLevelWrite(fault)
  const { world, agent } = await spawnCheap($, on, undefined, { ...resumeFault,
    renameFails: target => resumeFault.renameFails?.(target) === true || mailFault.isOn && target.startsWith(`${records}/mail/coordinator-sid/`) })
  mailFault.isOn = true
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  agent.isWorking = false
  await runTick(world)
  mailFault.isOn = false
  await runTick(world)
  expect(readCoordinatorBox(world)).toEqual([expect.objectContaining({ kind: 'inform', author: 'mod', issue: 12, body: expect.stringContaining('`spawn 12` restarts it on the account\'s default model, effort high.') })])
})

// contract: an escalation whose close wait gets a malformed workspace list did not finish, never says the session was closed, raises no level and keeps its dispatched close
test('an escalation whose close wait reads a malformed workspace list did not finish and raises no level', async ($, on) => {
  const closed = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, { failRun: argv => {
    const line = argv.join(' ')
    if (line.startsWith('herdr workspace close')) {
      closed.isOn = true
      return { exitCode: 0, stdout: '{}' }
    }
    return closed.isOn && line.startsWith('herdr workspace list') ? { exitCode: 0, stdout: '{}' } : undefined
  } })
  expect(await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })).toEqual({ text: expect.stringContaining('escalate_unit did not finish (#12\'s close unconfirmed: '
    + 'the unit host\'s list became unreadable while it waited for workspace:w10 to close, so its level was not raised'), isError: true })
  expect(readSpawnRecord(world, 12)).toMatchObject({ effort: 'low', closeDispatched: { handle: 'workspace:w10', origin: 'escalate' } })
})

/**
 * Spawns issue 12 red twice below the top level, with issue 11 also in scope and its spawn record set as given.
 * @param $ - The test's engine.
 * @param on - The test's hook registration.
 * @param record - Issue 11's spawn record text.
 * @param options - The world options.
 * @returns The world.
 */
async function spawnBesideRed($: Engine, on: On, record: string, options: Options = {}): Promise<World> {
  const { world } = await spawnCheap($, on, undefined, options)
  await seedVerifies(world, ['fail', 'fail'])
  world.files.set(scopeFile('sid'), buildScope('sid', [11, 12]))
  world.files.set(`${records}/spawn/11.json`, record)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  return world
}

// contract: a persistently unreadable spawn record is told to the coordinator once, never kept on that record, and the sweep still escalates the next unit
test('an unreadable spawn record at the tick is told to the coordinator once, and the next unit is escalated', async ($, on) => {
  const record = invalidRecord.replace('unit-12', 'unit-11')
  const world = await spawnBesideRed($, on, record)
  await runTick(world)
  await runTick(world)
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
  expect(world.notifications.filter(text => text.includes('#11'))).toEqual([])
  expect(readCoordinatorBox(world).filter(each => (each as { issue: number }).issue === 11)).toEqual([expect.objectContaining({
    body: expect.stringMatching(/^#11: the spawn record .*11\.json is unreadable: .*; not escalated$/) })])
  expect(world.files.get(`${records}/spawn/11.json`)).toBe(record)
})

/**
 * Builds a read fault on an issue's spawn record that fails, while it is on, only the reads made with or only those made without this
 * process holding the spawn lock.
 * @param issue - The issue.
 * @param isLocked - Whether the reads under the spawn lock fail, else those outside it.
 * @returns The fault, which the test points at its world, and its failRead option.
 */
function failSpawnReads(issue: number, isLocked: boolean): LockedReadFault {
  const fault: LockedFault = { isOn: false }
  const isHeld = (): boolean => !!fault.world?.hostLocks.queues.get(spawnLockFile)?.some(ticket => ticket.isLocked && ticket.id !== 'holder')
  return { fault, options: { failRead: path => fault.isOn && path === `${records}/spawn/${issue}.json` && isHeld() === isLocked } }
}

/**
 * Runs the tick a module harness's session start registered, moving the clock while it runs, as the coordinator's tick does.
 * @param harness - The harness.
 */
async function runHarnessTick(harness: ModuleHarness): Promise<void> {
  const ticking = harness.tick()
  await harness.world.clock.advance(tickMs)
  await harness.world.clock.advance(31000)
  await ticking
}

// contract: a spawn record whose read outside the spawn lock fails across ticks is told to the coordinator once per load, never written, and the next unit is still escalated
test('a transient read fault of a spawn record at the tick is told once per load, leaves the record unchanged, and the next unit is escalated', async ($, on) => {
  const { fault, options } = failSpawnReads(11, false)
  const { world } = await spawnCheap($, on, undefined, options)
  fault.world = world
  await seedVerifies(world, ['fail', 'fail'])
  world.files.set(scopeFile('sid'), buildScope('sid', [11, 12]))
  const record = JSON.stringify({ isStarted: true, isPrompted: true, mode: 'default', sessionId: 'unit-11', model: 'haiku', effort: 'low', reason: 'a typo fix' })
  world.files.set(`${records}/spawn/11.json`, record)
  fault.isOn = true
  const harness = createModuleHarness(world)
  await reloadModule(harness)
  await runHarnessTick(harness)
  await runHarnessTick(harness)
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
  const told = expect.objectContaining({ issue: 11, body: expect.stringMatching(/^#11: the spawn record .*11\.json is unreadable: .*; not escalated$/) })
  const readEleven = (): unknown[] => readCoordinatorBox(world).filter(each => (each as { issue: number }).issue === 11)
  expect(readEleven()).toEqual([told])
  await reloadModule(harness)
  await runHarnessTick(harness)
  expect(readEleven()).toEqual([told, told])
  expect(world.files.get(`${records}/spawn/11.json`)).toBe(record)
})

// contract: an escalation clear whose read of the record under the spawn lock fails at the tick leaves the record unchanged and is told to the coordinator once
test('an escalation clear whose locked read fails at the tick leaves the record unchanged and tells the coordinator once', async ($, on) => {
  const { fault, options } = failSpawnReads(12, true)
  const { world } = await spawnCheap($, on, undefined, options)
  fault.world = world
  const topLevel = { ...readSpawnRecord(world, 12), model: 'default', effort: 'high' }
  const before = JSON.stringify({ ...topLevel, escalation: 'r' })
  world.files.set(`${records}/spawn/12.json`, before)
  fault.isOn = true
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await runTick(world)
  await runTick(world)
  expect(readCoordinatorBox(world)).toEqual([expect.objectContaining({ issue: 12,
    body: expect.stringContaining(`its escalation request could not be cleared (the spawn record ${records}/spawn/12.json is unreadable`) })])
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: a unit whose unit session cannot be read while the sweep judges its Verify runs is told not escalated, naming the read, and the sweep still escalates the next unit
test('a unit whose unit session cannot be read is told at the tick, and the next unit is still escalated', async ($, on) => {
  const record = JSON.stringify({ isStarted: true, isPrompted: true, mode: 'default', sessionId: 'unit-11', model: 'haiku', effort: 'low', reason: 'a typo fix' })
  const fault = { isArmed: false, reads: 0 }
  // why: the layer pruning's read of every spawn record, the unit listing's read, the liveness sweep's standing-close read of the unlisted unit and the escalation sweep's own read pass succeed, and the unit-session read that judges its Verify runs fails.
  const world = await spawnBesideRed($, on, record, { failRead: path => fault.isArmed && path === `${records}/spawn/11.json` && ++fault.reads > 4 })
  fault.isArmed = true
  await runTick(world)
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
  expect(readCoordinatorBox(world).filter(each => (each as { issue: number }).issue === 11)).toEqual([expect.objectContaining({
    body: expect.stringMatching(/^#11: #11's Verify evidence is unreadable: the spawn record .*11\.json is unreadable: .*; not escalated$/) })])
  expect(world.files.get(`${records}/spawn/11.json`)).toBe(record)
})

// contract: a throw while the sweep judges one unit, outside its evidence reads, is told to the coordinator for that unit alone, and the sweep still escalates the next unit
test('a unit whose host check throws at the tick is told not escalated, and the next unit is still escalated', async ($, on) => {
  const fault = { isOn: false, isArmed: false, reads: 0 }
  const record = JSON.stringify({ isStarted: true, isPrompted: true, mode: 'default', sessionId: 'unit-11', model: 'haiku', effort: 'low', reason: 'a typo fix', escalation: 'r' })
  // why: the first unit carries a coordinator request, so the sweep's next herdr environment read after reading its record is that unit's host check; the layer pruning's read of every spawn record comes first, so its read is passed over.
  const world = await spawnBesideRed($, on, record, { ...failEnvironment(fault), failRead: path => {
    if (fault.isArmed && path === `${records}/spawn/11.json` && ++fault.reads === 2) { fault.isArmed = false; fault.isOn = true }
    return false
  } })
  fault.isArmed = true
  await runTick(world)
  expect(herdrRuns(world, 'agent start')).toHaveLength(2)
  expect(readCoordinatorBox(world).filter(each => (each as { issue: number }).issue === 11)).toEqual([expect.objectContaining({
    body: expect.stringMatching(/^#11: the escalation sweep could not finish for it \(.+\); not escalated$/) })])
  expect(world.files.get(`${records}/spawn/11.json`)).toBe(record)
})

// contract: a session mirror that cannot be read leaves every unit's Verify evidence unreadable, so the sweep tells the coordinator about each unit and escalates none
test('a broken session mirror at the tick is told for every unit, and no unit is escalated', async ($, on) => {
  const record = JSON.stringify({ isStarted: true, isPrompted: true, mode: 'default', sessionId: 'unit-11', model: 'haiku', effort: 'low', reason: 'a typo fix' })
  const world = await spawnBesideRed($, on, record)
  const identity = { branch: 'fix/11-a-typo', issues: [11] }
  world.files.set(`${records}/s/unit-11.json`, JSON.stringify({ ...world.sessions.get('sid'), role: undefined, sessionId: 'unit-11', info: {}, unit: identity,
    units: [{ identity, skills: [], verifyRuns: [], runs: [] }] }))
  const path = `${records}/s/broken.json`
  world.files.set(path, '{')
  await runTick(world)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  const unreadable = (issue: number): unknown => expect.objectContaining({ issue,
    body: expect.stringMatching(new RegExp(`^#${issue}: .*the session mirror ${path} is unreadable: not JSON.*; not escalated$`)) })
  expect(readCoordinatorBox(world)).toEqual([unreadable(11), unreadable(12)])
})

// contract: an escalation failure notice of an outcome that changed the unit, whose record cannot be written, is warned to the coordinator once, with the notice, and still reaches it
test('an escalation failure notice that cannot be recorded warns the coordinator once and still reaches it', async ($, on) => {
  const fault = { isOn: false, renames: 0 }
  // why: once the escalation's close is confirmed, which clears its dispatched close, every write of the spawn record fails, so its level and then its kept notice cannot be recorded.
  const { world, agent } = await spawnCheap($, on, undefined, {
    failRun: argv => { if (argv.join(' ').startsWith('herdr workspace close')) fault.isOn = true; return undefined },
    renameFails: target => fault.isOn && target === `${records}/spawn/12.json` && ++fault.renames > 1 })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  agent.isWorking = false
  await runTick(world)
  await runTick(world)
  await runTick(world)
  expect(readCoordinatorBox(world).filter(each => /^The coordinator could not record #12's escalation failure notice on its spawn record .*The notice: #12's session was closed for its escalation/
    .test(String((each as { body?: unknown }).body)))).toHaveLength(1)
  expect(readCoordinatorBox(world)).toContainEqual(expect.objectContaining({ kind: 'inform', author: 'mod', issue: 12,
    body: expect.stringMatching(/^#12's session was closed for its escalation/) }))
})

// contract: a refused escalation changed nothing, so its notice reaches the coordinator once per load and is never kept on the record, and a recurrence after a clean sweep is told again
test('a refused escalation at the tick is told to the coordinator once, never kept, and told again after a clean sweep', async ($, on) => {
  const { world, agent } = await spawnCheap($, on)
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  agent.isWorking = true
  await callModTool($, 'escalate_unit', { number: 12, reason: 'a design decision' })
  const before = world.files.get(`${records}/spawn/12.json`)
  holdSpawnLock(world)
  agent.isWorking = false
  await runTick(world)
  await runTick(world)
  const refused = expect.objectContaining({ issue: 12, body: expect.stringContaining('#12 not escalated: another spawn holds the lock') })
  // why: the stall check's liveness notices share the mailbox; this contract is the escalation's notices alone.
  const readEscalations = (): unknown[] => readCoordinatorBox(world).filter(each => (each as { body: string }).body.includes('not escalated'))
  expect(readEscalations()).toEqual([refused])
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
  agent.isWorking = true
  await runTick(world)
  agent.isWorking = false
  await runTick(world)
  expect(readEscalations()).toEqual([refused, refused])
})

// contract: a spawn that loses its spawn lock before the host start, having written nothing, is refused, never stopped
test('a spawn that loses its lock before the host start, having changed nothing, is refused', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const slow = { isOn: false }
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrDelayMs: args => slow.isOn && args[0] === 'workspace' && args[1] === 'list' ? 4000 : 0 }, checkout)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  closeWorkspace(workspaces, checkout)
  slow.isOn = true
  const spawning = callModTool($, 'spawn', { number: 12 })
  // why: the slow list stays inside herdr's own 5 s deadline, so the lock is lost while it still runs.
  await world.clock.advance(3000)
  expect(world.hostLocks.kill(`${records}/locks/spawn`, 'sid')).toBe(true)
  slow.isOn = false
  await world.clock.advance(10000)
  expect(await spawning).toEqual({ text: '[working-agreement-delegation] spawn refused: #12\'s session was not started: this process lost the spawn lock before the host start, '
    + 'so nothing was changed; spawn it again', isError: true })
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

/**
 * Makes the next read of the herdr environment throw once the fault is on, as an engine whose environment read fails once does.
 * @param fault - Whether the fault is on, changed by the test and cleared by the failed read.
 * @returns The world option.
 */
const failEnvironment = (fault: { isOn: boolean }): Options => ({ envFails: name => {
  if (!fault.isOn || name !== 'HERDR_PANE_ID') return false
  fault.isOn = false
  return true
} })

/**
 * Seeds issue 12's live unit in workspace w5, its spawn record naming the session spawn derives for it.
 * @param on - The test's hook registration.
 * @param options - The world options.
 * @param agent - The unit session.
 * @param record - The spawn record's fields beside the started flag and the session id.
 * @returns The world.
 */
async function createLiveUnit(on: On, options: Options, agent: Agent, record: Record<string, unknown>): Promise<World> {
  const world = createSpawnWorld(on, [{ id: 'w5', label: 'wa-spawn:12', path: '/wt/12-spawn-a-unit', agent: runAs(agent, 12) }], { 12: {} }, options,
    repository({ '/wt/12-spawn-a-unit': { branch: '12-spawn-a-unit' } }), agent)
  await world.ready
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ mailEpoch: testEpoch(12), isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 12), path: '/wt/12-spawn-a-unit', ...record }))
  makeUnitBoxes(world, 12)
  return world
}

/**
 * Makes herdr's worktree open or create fail, as a host that opens no workspace does.
 * @param workspaces - The open workspaces.
 * @param after - What runs once that failure was answered.
 * @returns The world's herdr reply.
 */
const failWorktree = (workspaces: HerdrWorkspace[], after: () => void = () => undefined): NonNullable<Options['herdrReply']> => {
  const server = serveUnit(workspaces)
  return args => {
    if (args[0] !== 'worktree') return server(args)
    after()
    return { exitCode: 1, stdout: JSON.stringify({ error: { code: 'git_failed', message: 'cannot open the worktree' } }) }
  }
}

// contract: a live unit's spawn whose record cannot take the id of its start assignment is refused and writes no mail
test('a live unit whose spawn record cannot take its start assignment\'s id is refused and is sent nothing', async ($, on) => {
  const world = await createLiveUnit(on, { renameFails: target => target === `${records}/spawn/12.json` }, createAgent(), { isPrompted: false })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: '[working-agreement-delegation] spawn refused: rename failed', isError: true })
  expect(readMail(world, 12)).toEqual([])
})

// contract: a live unit's spawn that fails after it wrote its start assignment ahead stops, naming the recorded message, never refused
test('a live unit whose spawn record fails after its start assignment was written ahead stops, naming the recorded message', async ($, on) => {
  const box: { world?: World } = {}
  const renames = { count: 0 }
  const world = await createLiveUnit(on, { renameFails: target => target === `${records}/spawn/12.json` && !!box.world && readMail(box.world, 12).length > 0
    && ++renames.count >= 1 }, { ...createAgent(), isLive: true, issue: 12 }, { isPrompted: false })
  box.world = world
  const spawned = await callModTool($, 'spawn', { number: 12 })
  const id = readMail(world, 12)[0]?.id
  expect(spawned).toEqual({ text: `[working-agreement-delegation] spawn stopped: rename failed; before that, this spawn ${wroteAhead(world)}; `
    + 'a later spawn waits for this same message and never sends a second one; check unit_read 12 before spawning again', isError: true })
  expect(readSpawnRecord(world, 12)).toMatchObject({ assignId: id })
})

// contract: a live unit's spawn whose start assignment send throws did not finish, since the message may have been delivered, never refused
test('a live unit whose start assignment send throws did not finish', async ($, on) => {
  const world = await createLiveUnit(on, { linkFails: target => /\/mail\/12_[0-9a-f]{16}\/new\//.test(target) ? 'ln: No space left on device' : undefined },
    createAgent(), { isPrompted: false })
  const spawned = await callModTool($, 'spawn', { number: 12 })
  const message = `#12's start assignment (message ${String(readSpawnRecord(world, 12).assignId)})`
  expect(spawned).toEqual({ text: `[working-agreement-delegation] spawn did not finish (${message} was being written to its mailbox when it failed: ln: No space left on device; this `
    + `spawn already recorded the id of ${message} in its spawn record): it may have done part of its work; check ${followEpoch(world, mailBox(12))} and unit_read 12 before retrying`, isError: true })
})

// contract: a live unit whose mailbox cannot be read, its session id already recorded, is refused: nothing was sent or written
test('a live unit whose mailbox cannot be read and whose record names its session is refused, its record unchanged', async ($, on) => {
  const world = await createLiveUnit(on, { listFails: directory => /\/mail\/12_[0-9a-f]{16}(\/|$)/.test(directory) }, createAgent(), { isPrompted: false, assignId: 'a1' })
  world.files.set(`${mailBox(12)}/cur/a1.1.json`, JSON.stringify({ v: 1, id: 'a1', kind: 'assign' }))
  const before = world.files.get(`${records}/spawn/12.json`)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: `[working-agreement-delegation] spawn refused: #12's session runs, but ${unreadMailbox(world, 'is in it (message a1)')}`,
    isError: true })
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: an over-long start assignment for a unit with a pending close is refused before any write, its spawn record byte-identical
test('an over-long start assignment for a unit whose close is pending is refused and leaves its spawn record as it was', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await callModTool($, 'spawn', { number: 12 })
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), isClosing: true }))
  const before = world.files.get(`${records}/spawn/12.json`)
  expect(await callModTool($, 'spawn', { number: 12, instructions: 'x'.repeat(9000) })).toEqual({ text: expect.stringMatching(new RegExp('^\\[working-agreement-delegation\\] spawn refused: '
    + 'the start assignment is \\d+ characters, over the 8000 a message carries: put the rest in an issue comment and send its URL$')), isError: true })
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
})

// contract: a live unit's pending close is dropped by a recorded write, and a later failure, its start assignment's write, stops naming the drop, never refused
test('a live unit whose pending close was dropped stops on a later failure, naming the drop', async ($, on) => {
  // why: an unprompted live unit gets its start assignment after the drop, so failing that write is a failure that follows the drop.
  const world = await createLiveUnit(on, { linkFails: target => /\/mail\/12_[0-9a-f]{16}\/new\//.test(target) ? 'ln: No space left on device' : undefined },
    createAgent(), { isPrompted: false, isClosing: true })
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain('ln: No space left on device')
  expect(spawned.text).toContain('dropped #12\'s pending close from its spawn record')
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('isClosing')
})

// contract: a spawn record read that throws before the start stops naming the resume message written ahead, leaves the record byte-identical and starts no session
test('a resume whose spawn record read throws before the start stops naming its resume message and leaves the record as it was', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const fault = { isOn: false, isArmed: false }
  // why: spawn looks for the session's saved conversation right before the start reads the record it restores on a failed start.
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { failRead: path => fault.isOn && path === `${records}/spawn/12.json`, envFails: name => {
    if (fault.isArmed && name === 'CLAUDE_CONFIG_DIR') fault.isOn = true
    return false
  } }, checkout)
  await callModTool($, 'spawn', { number: 12 })
  closeWorkspace(workspaces, checkout)
  const before = world.files.get(`${records}/spawn/12.json`)
  fault.isArmed = true
  const resumed = await callModTool($, 'spawn', { number: 12 })
  fault.isOn = false
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
  expect(resumed).toEqual({ text: '[working-agreement-delegation] spawn stopped: no implementation for fs.read; before that, this spawn wrote #12\'s resume message (message '
    + `${String(readMail(world, 12).find(mail => mail.kind === 'inform')?.id)}) to its mailbox; check unit_read 12 and plan before spawning again`, isError: true })
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: a spawn record write that fails just before the host start stops naming the resume message written ahead, never did not finish, and no session start runs
test('a resume whose spawn record cannot be written before the host start stops naming its resume message and starts no session', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const fault = { isOn: false }
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { renameFails: target => fault.isOn && target === `${records}/spawn/12.json` }, checkout)
  await callModTool($, 'spawn', { number: 12 })
  closeWorkspace(workspaces, checkout)
  const before = world.files.get(`${records}/spawn/12.json`)
  fault.isOn = true
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: '[working-agreement-delegation] spawn stopped: rename failed; before that, this spawn wrote #12\'s resume message '
    + `(message ${String(readMail(world, 12).find(mail => mail.kind === 'inform')?.id)}) to its mailbox; check unit_read 12 and plan before spawning again`, isError: true })
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(before)
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: a herdr environment read that throws before the spawn lock is refused: nothing was changed
test('a spawn whose herdr environment read throws before the lock is refused, nothing changed', async ($, on) => {
  const fault = { isOn: false }
  const world = createSpawnWorld(on, [], { 12: {} }, failEnvironment(fault))
  await world.ready
  fault.isOn = true
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned).toEqual({ text: '[working-agreement-delegation] spawn refused: no implementation for env.get; nothing was changed; spawn it again', isError: true })
  expect(world.files.has(`${records}/spawn/12.json`)).toBe(false)
})

// contract: a branch creation that fails before the spawn changed anything is refused, naming git's error
test('a spawn whose branch cannot be created is refused, naming git\'s error', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun: argv => argv.includes('update-ref') ? { exitCode: 1, stderr: 'fatal: update-ref failed' } : undefined })
  await world.ready
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain('spawn refused: #12\'s branch feat/12-spawn-a-unit could not be created (fatal: update-ref failed)')
  expect(listStrayRecords(world)).toEqual([])
})

// contract: after a failed host start, a workspace listing that holds no workspace list leaves the start unresolved: did not finish, never refused
test('a failed host start whose workspace listing is malformed did not finish', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const armed = { isOn: false }
  const server = failWorktree(workspaces, () => { armed.isOn = true })
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrReply: args => armed.isOn && args[0] === 'workspace' && args[1] === 'list' ? '{}' : server(args) })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: '[working-agreement-delegation] spawn did not finish (#12\'s session start was under way when it failed: '
    + `herdr answered workspace list without a workspace list; ${keptCut}, then ${wroteAhead(world)}): it may have done part of its work; check unit_read 12 and plan, and ${reflogCheck} before retrying`,
  isError: true })
})

// contract: after a failed host start with no workspace, a worktree list that cannot be read leaves the start unresolved, naming git worktree list
test('a failed host start with no workspace and an unreadable worktree list did not finish, naming git worktree list', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const armed = { isOn: false }
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrReply: failWorktree(workspaces, () => { armed.isOn = true }),
    failRun: argv => armed.isOn && argv[0] !== 'herdr' && argv.includes('worktree') && argv.includes('list') ? { exitCode: 1, stderr: 'fatal: cannot list worktrees' } : undefined })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: '[working-agreement-delegation] spawn did not finish (#12\'s session start was under way when it failed: '
    + 'the host\'s start said: herdr worktree create: exit 1: cannot open the worktree, and no workspace is listed for it now; `git worktree list` could not be read to find '
    + `a checkout of feat/12-spawn-a-unit; ${keptCut}, then ${wroteAhead(world)}): it may have done part of its work; check unit_read 12 and plan, and ${reflogCheck} before retrying`, isError: true })
})

// contract: after a failed host start with no workspace, a checkout that existed before is described as found, never as created by this attempt
test('a failed host start on a checkout that existed before says the checkout exists, never that this attempt created it', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrReply: failWorktree(workspaces) }, repository({ '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }))
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: '[working-agreement-delegation] spawn stopped: #12\'s session was not started: no workspace is listed for '
    + 'it now (herdr worktree open: exit 1: cannot open the worktree), and a checkout of feat/12-spawn-a-unit exists at /wt/feat/12-spawn-a-unit, which this call did not create; '
    + `before that, this spawn ${wroteAhead(world)}; a later spawn opens that checkout`, isError: true })
})

// contract: a failed host start whose worktree create left a checkout stops, naming the checkout this attempt created and the branch it cut
test('a failed host start whose worktree create added a checkout stops, naming the checkout it created', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { herdrReply: failWorktree(workspaces, () => {
    checkout.worktrees = { ...checkout.worktrees, '/wt/feat/12-spawn-a-unit': { branch: 'feat/12-spawn-a-unit' } }
  }) }, checkout)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: '[working-agreement-delegation] spawn stopped: #12\'s session was not started: no workspace is listed for '
    + 'it now (herdr worktree create: exit 1: cannot open the worktree), and a checkout of feat/12-spawn-a-unit exists at /wt/feat/12-spawn-a-unit, created by this attempt; '
    + `before that, this spawn ${createdCut}, then ${wroteAhead(world)}; a later spawn opens that checkout`, isError: true })
})

// contract: a unit whose checkout the host created is recorded with the path the host named, so the cap counts it though git cannot list worktrees after the start
test('a started unit whose worktree list fails after its host created the checkout still holds a slot at the cap', async ($, on) => {
  const armed = { isOn: false }
  const running = [1, 2, 3].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 12: {}, 13: {} }, { failRun: argv => {
    if (argv.join(' ').startsWith('herdr worktree create')) armed.isOn = true
    return armed.isOn && argv[0] !== 'herdr' && argv.includes('worktree') && argv.includes('list') ? { exitCode: 1, stderr: 'fatal: cannot list worktrees' } : undefined
  } })
  await world.ready
  markSpawned(world, [1, 2, 3], 'sid', issue => `/wt/${issue}`)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  armed.isOn = false
  expect(await callModTool($, 'spawn', { number: 13 })).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
})

// contract: a started unit whose spawn record cannot take the checkout its host created stops, naming that untracked checkout, since no host lookup would find the unit
test('a started unit whose spawn record cannot name its new checkout stops, naming the checkout', async ($, on) => {
  const armed = { isOn: false }
  createSpawnWorld(on, [], { 12: {} }, {
    failRun: argv => { if (argv.join(' ').startsWith('herdr worktree create')) armed.isOn = true; return undefined },
    writeFails: path => armed.isOn && path.startsWith(`${records}/spawn/`) ? `EIO: i/o error, write '${path}'` : undefined,
  })
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain("#12's session started, but its spawn record could not name its checkout ")
  expect(spawned.text).toContain('the cap does not count it; close its workspace (listed by `herdr workspace list`) before spawning #12 again, or a second session opens on its checkout')
})

// contract: a started unit whose spawn record fails once to name its new checkout is named by the ack's record write, so the cap still counts it
test('a started unit whose spawn record fails once to name its new checkout is recorded with it and holds a slot at the cap', async ($, on) => {
  const armed = { isOn: false, faults: 0 }
  const running = [1, 2, 3].map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: namedAgent(issue) }))
  const world = createSpawnWorld(on, running, { 12: {}, 13: {} }, {
    failRun: argv => { if (argv.join(' ').startsWith('herdr worktree create')) armed.isOn = true; return undefined },
    writeFails: (path, text) => {
      // why: every attempt of the checkout's record write fails, whatever the store's retry count, while the ack's write, which records isPrompted, lands and names the checkout.
      if (!armed.isOn || !path.startsWith(`${records}/spawn/`) || text.includes('"isPrompted":true')) return undefined
      armed.faults += 1
      return `EIO: i/o error, write '${path}'`
    },
  })
  await world.ready
  markSpawned(world, [1, 2, 3], 'sid', issue => `/wt/${issue}`)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  armed.isOn = false
  expect(armed.faults).toBeGreaterThanOrEqual(1)
  expect(readSpawnRecord(world, 12).path).toBe('/wt/feat/12-spawn-a-unit')
  expect(await callModTool($, 'spawn', { number: 13 })).toEqual({ text: expect.stringContaining('the cap is 4'), isError: true })
})

// contract: a resume whose spawn record cannot name its new checkout and whose session takes no resume message stops, naming the unrecorded checkout
test('a resume that takes no resume message and whose spawn record cannot name its new checkout stops, naming the checkout', async ($, on) => {
  const armed = { isOn: false, faults: 0 }
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {
    failRun: argv => { if (argv.join(' ').startsWith('herdr worktree create')) armed.isOn = true; return undefined },
    writeFails: path => {
      // why: the fault holds until the spawn returns, so every attempt of the checkout's record write fails, however many tries it makes.
      if (!armed.isOn || !path.startsWith(`${records}/spawn/`)) return undefined
      armed.faults += 1
      return `EIO: i/o error, write '${path}'`
    },
  }, repository(), agent)
  await world.ready
  markSpawned(world, [12])
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: 'a1' }))
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(121000)
  const spawned = await spawning
  expect(armed.faults).toBeGreaterThanOrEqual(1)
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain("#12's session started, but its spawn record could not name its checkout ")
  expect(spawned.text).toContain('the cap does not count it; close its workspace (listed by `herdr workspace list`) before spawning #12 again, or a second session opens on its checkout')
})

// contract: a resume whose spawn record cannot name its new checkout and whose session takes no mail already waiting stops, never refused, since its started session runs
test('a resume that takes no waiting mail and whose spawn record cannot name its new checkout stops, naming the checkout', async ($, on) => {
  const armed = { isOn: false, faults: 0 }
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const base = repository()
  // why: the unit's branch already exists, so the spawn cuts nothing and only its started session can make the answer a stop rather than a refusal.
  const checkout = { ...base, graph: base.graph && { ...base.graph, refs: { ...base.graph.refs, 'feat/12-spawn-a-unit': 'm0' } } }
  const world = createSpawnWorld(on, [], { 12: {} }, {
    failRun: argv => { if (argv.join(' ').startsWith('herdr worktree create')) armed.isOn = true; return undefined },
    writeFails: path => {
      if (!armed.isOn || !path.startsWith(`${records}/spawn/`)) return undefined
      armed.faults += 1
      return `EIO: i/o error, write '${path}'`
    },
  }, checkout, agent)
  await world.ready
  markSpawned(world, [12])
  world.files.set(`${records}/spawn/12.json`, JSON.stringify({ ...readSpawnRecord(world, 12), assignId: 'a1' }))
  const inform = { v: 2, id: crypto.randomUUID(), kind: 'inform', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 1,
    created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: 'News.', refs: [], author: 'agent', options: [] }
  world.files.set(`${mailBox(12)}/new/${inform.id}.1.json`, JSON.stringify(inform))
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(121000)
  const spawned = await spawning
  expect(armed.faults).toBeGreaterThanOrEqual(1)
  expect(spawned.isError).toBe(true)
  expect(spawned.text.startsWith('[working-agreement-delegation] spawn stopped:')).toBe(true)
  expect(spawned.text).toContain("#12's session started, but its spawn record could not name its checkout ")
})

for (const [name, before] of [['no spawn record', undefined],['a hand-formatted spawn record', '{\n  "isStarted": false,\n  "note": "kept"\n}\n']] as const) {
  // contract: a start that opened no workspace puts the spawn record back as its write-ahead left it: no start recorded, the assign's id kept, its mail waiting
  test(`a failed host start on a unit with ${name} records no start and keeps its assign waiting under the recorded id`, async ($, on) => {
    const workspaces: HerdrWorkspace[] = []
    const world = createSpawnWorld(on, workspaces, { 7: { title: 'feat(mod): parent work' } }, { herdrReply: failWorktree(workspaces) })
    await world.ready
    if (before !== undefined) world.files.set(`${records}/spawn/7.json`, before)
    expect(await callModTool($, 'spawn', { number: 7 })).toEqual({ text: '[working-agreement-delegation] spawn stopped: #7\'s session was not started: no workspace is listed for '
      + `it now (herdr worktree create: exit 1: cannot open the worktree), and no checkout of feat/7-parent-work exists; before that, this spawn ${wroteAhead(world, 7)}; `
      + 'a later spawn waits for this same message and never sends a second one; check unit_read 7 before spawning again', isError: true })
    expect(readSpawnRecord(world, 7).isStarted).toBeFalsy()
    expect(readBox(world, mailBox(7), 'new').map(mail => mail.id)).toEqual([readSpawnRecord(world, 7).assignId])
  })
}

// contract: an ack timeout's answer names the branch this spawn cut and the session it started, beside the message it waited for
test('an ack timeout names the branch this spawn cut', async ($, on) => {
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, repository(), agent)
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(121000)
  const spawned = await spawning
  const id = readMail(world, 12)[0]?.id
  expect(spawned).toEqual({ text: `[working-agreement-delegation] spawn stopped: #12 did not acknowledge its start assignment (message ${id}) within 120 s of its session\'s `
    + 'start: its session took no mail, so it does not work on the issue. Read it with unit_read; a later spawn waits for this same message and never sends a '
    + `second one; before that, this spawn ${createdCut}, then started #12's session; check it with ${reflogCheck}, then spawn again once the cause is fixed`, isError: true })
})

// contract: a start that outlasts the host's wait, whose agent rename then fails, is still the unit once its session acks its assign: a failed rename is cosmetic
test('a start that outlasts the host\'s wait and whose agent rename fails still ends as the unit', async ($, on) => {
  const agent: Agent = { ...createAgent(), isSlow: true }
  const renames = { count: 0 }
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun: argv => {
    if (!argv.join(' ').startsWith('herdr agent rename')) return undefined
    renames.count += 1
    return { exitCode: 1, stderr: 'rename refused' }
  } }, repository(), agent)
  expect(await spawnPastHostWait($, world)).toEqual({ text: expect.stringContaining('started'), isError: false })
  expect(renames.count).toBeGreaterThan(0)
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('already runs'), isError: false })
})

// contract: a resume in the unit's open workspace whose agent start fails opens no worktree and keeps the checkout its spawn record names
test('a resume whose agent start fails keeps the recorded checkout', async ($, on) => {
  const open = [{ id: 'w12', label: 'wa-spawn:12', path: '/wt/12' }]
  const world = createSpawnWorld(on, open, { 12: {} }, {}, repository({ '/wt/12': { branch: 'feat/12-spawn-a-unit' } }), { ...createAgent(), isSlow: true })
  await world.ready
  markSpawned(world, [12], 'unit-12', () => '/wt/12')
  expect(await spawnPastHostWait($, world)).toEqual({ text: '#12 resumed on feat/12-spawn-a-unit, base not recorded: check with `git reflog show feat/12-spawn-a-unit | tail -1` (the entry may have expired), '
    + 'in default mode, the account\'s default model, no effort override (session unit-12); its start assignment is closed, so no message was sent.', isError: false })
  expect(herdrRuns(world, 'worktree ')).toEqual([])
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
  expect(readSpawnRecord(world, 12).path).toBe('/wt/12')
})

// contract: an escalation whose resume fails on its record write before the host start stops naming the close, the level and the resume message it wrote ahead, never "nothing was changed"
test('an escalation whose resume cannot write the spawn record stops, naming the close, the recorded level and the resume message', async ($, on) => {
  const fault = { isArmed: false, renames: 0 }
  // why: the escalation writes its dispatched close, clears it once the close is confirmed and writes its level, so the fourth write is the resume's.
  const { world } = await spawnCheap($, on, undefined, { renameFails: target => fault.isArmed && target === `${records}/spawn/12.json` && ++fault.renames >= 4 })
  fault.isArmed = true
  const escalated = await callModTool($, 'escalate_unit', { number: 12, reason: 'r' })
  const inform = readMail(world, 12).find(mail => mail.kind === 'inform')
  expect(escalated).toEqual({ text: '[working-agreement-delegation] escalate_unit stopped: #12\'s escalation to the account\'s default model, effort high was recorded (coordinator '
    + `request: r), but its session was closed: rename failed; before that, this spawn wrote #12's resume message (message ${String(inform?.id)}) to its mailbox; check `
    + 'unit_read 12 and plan before spawning again. `spawn 12` restarts it on the account\'s default model, effort high.', isError: true })
})

// contract: a resume whose mailbox cannot be read opens no workspace and starts no session, and says why
test('a resume whose mailbox cannot be read opens no workspace and starts no session', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const agent = createAgent()
  const fault = { isOn: false }
  const world = createSpawnWorld(on, workspaces, { 12: {} }, unreadableCur(fault), checkout, agent)
  await callModTool($, 'spawn', { number: 12 })
  const assign = readBox(world, mailBox(12), 'cur')[0]?.id
  closeWorkspace(workspaces, checkout)
  Object.assign(agent, { isAbsent: true, isLive: false })
  fault.isOn = true
  const resuming = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(hostWaitMs + 1000)
  const resumed = await resuming
  fault.isOn = false
  expect(resumed).toEqual({ text: `[working-agreement-delegation] spawn refused: #12's session was not started: ${unreadMailbox(world, `was answered (message ${assign})`)}`, isError: true })
  expect(herdrRuns(world, 'worktree open')).toEqual([])
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: an ack timeout whose pane list is no list closes no workspace and did not finish, never a false close
test('an ack timeout whose pane list is malformed closes no workspace and did not finish', async ($, on) => {
  const armed = { isOn: false }
  const agent: Agent = { ...createAgent(), isDeaf: true }
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun: argv => armed.isOn && argv.join(' ').startsWith('herdr pane list') ? { exitCode: 0, stdout: '{}' } : undefined },
    repository(), agent)
  const spawning = callModTool($, 'spawn', { number: 12 })
  await world.clock.advance(119000)
  armed.isOn = true
  await world.clock.advance(2000)
  expect(await spawning).toEqual({ text: '[working-agreement-delegation] spawn did not finish (#12\'s session start was under way when it failed: herdr answered pane list of '
    + `workspace w10 without a pane list; ${keptCut}, then ${wroteAhead(world)}, `
    + `then recorded in its spawn record that the unit has not taken it): it may have done part of its work; check unit_read 12 and plan, and ${reflogCheck} before retrying`,
  isError: true })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
})

// contract: a resume whose owed-mail read fails sends no inform telling the unit to go on, starts no session, and is refused
test('a resume whose owed mail cannot be read sends no go-on inform, starts no session and is refused', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const fault = { isArmed: false, lists: 0 }
  // why: the resume's first look at the unit's read mail fails, before any message is written.
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { listFails: directory => fault.isArmed && /\/mail\/12_[0-9a-f]{16}\/cur$/.test(directory) && ++fault.lists === 1 }, checkout)
  await callModTool($, 'spawn', { number: 12 })
  closeWorkspace(workspaces, checkout)
  fault.isArmed = true
  const resumed = await callModTool($, 'spawn', { number: 12 })
  fault.isArmed = false
  expect(resumed.isError).toBe(true)
  expect(resumed.text).toContain('[working-agreement-delegation] spawn refused: ')
  expect(resumed.text).toMatch(/could not (?:list|be read)/)
  expect(readMail(world, 12).map(mail => mail.kind)).toEqual(['assign'])
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

// contract: a repository root read that fails is never reported as being outside a git repository
test('a spawn whose repository root read fails is refused without saying it is outside a git repository', async ($, on) => {
  const fault = { isOn: false }
  const world = createSpawnWorld(on, [], { 12: {} }, { beforeRun: argv => {
    if (fault.isOn && argv.includes('--show-toplevel')) throw new Error('Resource temporarily unavailable')
  } })
  await world.ready
  fault.isOn = true
  const spawned = await callModTool($, 'spawn', { number: 12 })
  fault.isOn = false
  expect(spawned).toEqual({ text: '[working-agreement-delegation] spawn refused: the repository root could not be read: git could not run: no implementation for process.spawn; '
    + 'nothing was changed; spawn it again', isError: true })
  expect(spawned.text).not.toContain('not in a git repository')
})

// contract: a spawn record rename the lock holder never answers may have landed: the spawn did not finish, never refused as unwritten
test('a resume whose spawn record rename is cut mid-call did not finish', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const checkout = repository()
  const fault = { isOn: false }
  // why: the holder ends during the fenced rename, so its answer never comes.
  const world = createSpawnWorld(on, workspaces, { 12: {} }, { renameFails: target => {
    if (fault.isOn && target === `${records}/spawn/12.json`) {
      fault.isOn = false
      world.hostLocks.kill(spawnLockFile, 'sid')
    }
    return false
  } }, checkout)
  await callModTool($, 'spawn', { number: 12 })
  closeWorkspace(workspaces, checkout)
  fault.isOn = true
  const resumed = await callModTool($, 'spawn', { number: 12 })
  fault.isOn = false
  expect(resumed).toEqual({ text: `[working-agreement-delegation] spawn did not finish (#12's spawn record was being written when it failed: the lock holder ended before it answered `
    + `the rename of ${records}/spawn/12.json, so whether it was written is unknown; this spawn already wrote #12's resume message (message `
    + `${String(readMail(world, 12).find(mail => mail.kind === 'inform')?.id)}) to its mailbox): it may have done part of its work; check ${records}/spawn/12.json before retrying`, isError: true })
  expect(herdrRuns(world, 'agent start')).toHaveLength(1)
})

/**
 * Steps the world's clock, settling before and after each step, so a close that waits on the listing reaches its deadline.
 * @param world - The world.
 * @param count - How many steps.
 * @param ms - Each step's length.
 */
async function stepClock(world: World, count: number, ms = 1000): Promise<void> {
  if (!count) return
  await world.clock.settle()
  await world.clock.advance(ms)
  await world.clock.settle()
  await stepClock(world, count - 1, ms)
}

/**
 * Puts a dispatched close on issue 12's spawn record, as a close left unconfirmed by the tool of that origin leaves it.
 * @param world - The world.
 * @param origin - The call that dispatched it.
 * @returns The record's text as written.
 */
function standClose(world: World, origin: CloseOrigin): string {
  const text = JSON.stringify({ ...readSpawnRecord(world, 12), closeDispatched: { since: standingSince, handle: 'workspace:w10', origin } })
  world.files.set(`${records}/spawn/12.json`, text)
  return text
}

/**
 * Lists the herdr commands a world ran from a given call on, as text.
 * @param world - The world.
 * @param from - How many herdr calls ran before.
 * @returns The command lines.
 */
const herdrSince = (world: World, from: number): string[] => world.herdrCalls.slice(from).map(call => call.argv.join(' '))

for (const [origin, recovery] of [['merge', 'run merge_child for #12\'s branch again'], ['retire', 'retire_unit 12 retries it'], ['escalate', 'escalate_unit 12 retries it']] as const) {
  // contract: a spawn that finds another tool's close dispatched and unconfirmed while herdr still lists the workspace is refused, naming that tool as the retry, and closes, starts and writes nothing
  test(`spawn refuses a unit whose ${origin} close stands unconfirmed while its workspace is listed, changing nothing`, async ($, on) => {
    const { world } = await spawnCheap($, on)
    const record = standClose(world, origin)
    const from = world.herdrCalls.length
    const spawned = await callModTool($, 'spawn', { number: 12 })
    expect(spawned).toEqual({ text: expect.stringContaining(`#12's close is unconfirmed since ${standingSince}; ${recovery}; nothing changed`), isError: true })
    expect(spawned.text).toContain('spawn refused')
    expect(herdrSince(world, from).filter(line => /^herdr (workspace close|agent start|worktree)/.test(line))).toEqual([])
    expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
  })
}

// contract: a spawn that finds its own close dispatched and unconfirmed with the workspace listed retries that close once and, once herdr drops the workspace, clears it and starts the unit
test('spawn retries its own standing close and starts the unit once herdr drops the workspace', async ($, on) => {
  const { world } = await spawnCheap($, on)
  standClose(world, 'spawn')
  const from = world.herdrCalls.length
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(herdrSince(world, from).filter(line => line.startsWith('herdr workspace close'))).toEqual([expect.stringMatching(/^herdr workspace close w10\b/)])
  expect(herdrSince(world, from).filter(line => line.startsWith('herdr agent start'))).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('closeDispatched')
})

// contract: a retried close of spawn's own that herdr keeps listing past the wait stops the spawn as unconfirmed, starts nothing, and keeps the dispatched close with its first since
test('spawn whose retried close stays listed stops as unconfirmed and keeps the dispatched close as first written', async ($, on) => {
  // why: herdr answers the close but keeps the workspace and its session, as a close it ignored does.
  const { world } = await spawnCheap($, on, undefined, { failRun: argv => argv.join(' ').startsWith('herdr workspace close') ? { exitCode: 0, stdout: '{}' } : undefined })
  standClose(world, 'spawn')
  const from = world.herdrCalls.length
  const answer: { value?: { text: string; isError: boolean } } = {}
  const spawning = callModTool($, 'spawn', { number: 12 }).then(value => { answer.value = value })
  await stepClock(world, 40)
  await spawning
  expect(answer.value?.isError).toBe(true)
  expect(answer.value?.text).toContain(`#12's close is unconfirmed since ${standingSince}: workspace:w10 was still listed 30 s after \`herdr workspace close w10\``)
  expect(answer.value?.text).toContain('spawn 12 retries it')
  expect(answer.value?.text).not.toContain('spawn refused')
  expect(herdrSince(world, from).filter(line => line.startsWith('herdr workspace close'))).toHaveLength(1)
  expect(herdrSince(world, from).filter(line => /^herdr (agent start|worktree)/.test(line))).toEqual([])
  expect(readSpawnRecord(world, 12).closeDispatched).toEqual({ since: standingSince, handle: 'workspace:w10', origin: 'spawn' })
})

// contract: a spawn that finds a close dispatched and unconfirmed but cannot read herdr's workspace list is refused, naming the read, and closes, starts and writes nothing
test('spawn with a standing close and an unreadable workspace list is refused, changing nothing', async ($, on) => {
  const fault = { isOn: false }
  const { world } = await spawnCheap($, on, undefined, { failRun: argv => fault.isOn && argv.join(' ').startsWith('herdr workspace list') ? { exitCode: 1, stderr: 'herdr: socket closed' } : undefined })
  const record = standClose(world, 'merge')
  const from = world.herdrCalls.length
  fault.isOn = true
  const spawned = await callModTool($, 'spawn', { number: 12 })
  fault.isOn = false
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain('spawn refused')
  expect(spawned.text).toContain('#12\'s herdr workspace and session')
  expect(spawned.text).toContain('socket closed')
  expect(spawned.text).toContain('nothing started')
  expect(herdrSince(world, from).filter(line => /^herdr (workspace close|agent start|worktree)/.test(line))).toEqual([])
  expect(world.files.get(`${records}/spawn/12.json`)).toBe(record)
})

// contract: a spawn that finds a close dispatched and unconfirmed whose workspace herdr no longer lists clears it, whatever tool dispatched it, closes nothing and starts the unit
test('spawn clears a standing close whose workspace is gone and starts the unit', async ($, on) => {
  const { world, agent, workspaces } = await spawnCheap($, on)
  standClose(world, 'merge')
  Object.assign(agent, { isWorking: false, isLive: false })
  workspaces.length = 0
  const from = world.herdrCalls.length
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(herdrSince(world, from).filter(line => line.startsWith('herdr workspace close'))).toEqual([])
  expect(herdrSince(world, from).filter(line => line.startsWith('herdr agent start'))).toHaveLength(1)
  expect(readSpawnRecord(world, 12)).not.toHaveProperty('closeDispatched')
})

// contract: a standing close spawn cleared once its workspace was gone is not put back when the start then fails and the record is restored
test('a failed host start after spawn cleared a standing close restores the record without it', async ($, on) => {
  const workspaces: HerdrWorkspace[] = []
  const world = createSpawnWorld(on, workspaces, { 7: { title: 'feat(mod): parent work' } }, { herdrReply: failWorktree(workspaces) })
  await world.ready
  world.files.set(`${records}/spawn/7.json`, JSON.stringify({ isStarted: false, closeDispatched: { since: standingSince, handle: 'workspace:w3', origin: 'spawn' } }))
  const spawned = await callModTool($, 'spawn', { number: 7 })
  expect(spawned).toEqual({ text: expect.stringContaining('#7\'s session was not started: no workspace is listed for it now'), isError: true })
  expect(herdrRuns(world, 'workspace close')).toEqual([])
  expect(readSpawnRecord(world, 7)).not.toHaveProperty('closeDispatched')
  expect(readSpawnRecord(world, 7).isStarted).toBeFalsy()
  expect(readBox(world, mailBox(7), 'new').map(mail => mail.id)).toEqual([readSpawnRecord(world, 7).assignId])
})
