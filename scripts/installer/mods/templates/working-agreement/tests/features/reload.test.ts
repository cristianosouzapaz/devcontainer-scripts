import { expect } from 'claude-code/testing'
import type { Next } from 'claude-code'
import type { ProcessState } from '../../types'

import type { EnginePort } from '../../hooks/core/engine-port'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { readFault } from '../../hooks/core/fault-registry'
import { updateProcessState } from '../../hooks/core/process-state'
import { reread } from '../../hooks/core/pane-view'
import { temporaryPath } from '../../hooks/core/record-store'
import { mirrorSession, readSession, updateSession } from '../../hooks/core/session-records'
import { publishLockPath } from '../../hooks/core/session-publish'
import { registrationBoundMs } from '../../hooks/core/timing'
import { withVerifyTurn } from '../../hooks/core/verify-queue'

import { createEmptySession } from '../../hooks/domain/records'
import { startHandoff } from '../../hooks/features/handoff'
import { handleFlowCommand } from '../../hooks/handlers/flow-command'
import { handleMailPromptSubmit } from '../../hooks/handlers/mail'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { handleStop } from '../../hooks/handlers/worktree'
import { coordinator, diagnoseRuns, diagnosisComment } from '../support/builders'
import { inside } from '../support/helpers'
import { test } from '../support/kit'
import { mailNudge, unitSession, mailBox, unitAt } from '../support/mail'
import { childCheckout, parChild } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { common, coordinatorHost, createGate, createTestPort, createWorld, markSpawned, records, scopeFile } from '../support/world'
import type { World } from '../support/world'

/** One minute, in milliseconds. */
const minuteMs = 60000
/** The words a unit's stop names when its turn sent its coordinator nothing. */
const noMessage = 'with no message to its coordinator'
/** Why a stop after a reload cannot tell whether its turn sent a message. */
const unvouched = 'the mod reloaded since this turn\'s start could be observed and cannot tell whether this turn sent a message'
/** The start of the reason a handoff fails when the process that ran it ended. */
const processFailure = 'a handoff was running and has no continuation in this process (the session\'s previous process ended)'

/**
 * Builds a coordinator world whose issue 12 runs in a spawned unit, and moves the world to the unit's own session.
 * @param on - The test's hook registration.
 * @returns The world, in the unit's session.
 */
function arrangeUnit(on: Parameters<typeof createWorld>[0]): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: () => '{}' })
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
  return world
}

/**
 * Builds unit `a` of issue 1, at Integrate, delegated by a running coordinator `coord`.
 * @param on - The test's hook registration.
 * @returns The world.
 */
function arrangeDelegatedChild(on: Parameters<typeof createWorld>[0]): World {
  const world = createWorld(on, childCheckout(), { ...parChild(), herdrEnv: inside })
  world.files.set(scopeFile('coord'), JSON.stringify({ v: 1, sessionId: 'coord', issues: [1], coversCreated: false, host: coordinatorHost }))
  markSpawned(world, [1])
  return world
}

/**
 * Builds a Fix world whose diagnosis waits for its approval, so an approval keeps a start while a turn runs.
 * @param on - The test's hook registration.
 * @returns The world.
 */
function arrangeApproval(on: Parameters<typeof createWorld>[0]): World {
  return createWorld(on, { branch: 'fix' }, {
    session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
    unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  })
}

/**
 * Leaves a message from the coordinator unread in the unit's mailbox.
 * @param world - The world.
 * @param ageMs - How long ago it was sent.
 */
function seedUnreadMail(world: World, ageMs: number): void {
  world.files.set(`${mailBox(12)}/new/m1.1.json`, JSON.stringify({ v: 2, id: 'm1', kind: 'assign', from: 'coordinator-sid', to: unitAt(12), issue: 12, in_reply_to: '', seq: 1,
    created_at: new Date(world.clock.now() - ageMs).toISOString(), expects: '', attempt: 1, body: 'work on it', refs: [], author: 'agent', options: [] }))
}

/**
 * Moves the clock in steps, letting the work each step wakes settle before the next.
 * @param world - The world.
 * @param steps - How many steps.
 * @param stepMs - How long each is.
 * @returns Once moved.
 */
async function advanceBy(world: World, steps: number, stepMs: number): Promise<void> {
  if (steps === 0) return
  await world.clock.advance(stepMs)
  await world.clock.settle()
  await advanceBy(world, steps - 1, stepMs)
}

/**
 * Reads the sequence a temporary path ends with.
 * @param path - The path.
 * @returns The sequence.
 */
const readSequence = (path: string): number => Number(path.split('-').at(-1))

/**
 * Starts the main loop's turn, as the engine does after a prompt entered.
 * @param harness - The direct-dispatch harness.
 * @param turnId - The turn.
 * @returns Once the turn start settled.
 */
const startTurn = (harness: ModuleHarness, turnId = nextTurnId(harness)): Promise<unknown> =>
  handleTurnStart(harness.port, { text: 'go', turnId } as never, (async () => ({ turnId })) as unknown as Next<'turn.start'>)

/**
 * Ends the main loop's turn as the engine does.
 * @param harness - The direct-dispatch harness.
 * @param turnId - The turn.
 * @param isAborted - Whether the user interrupted it.
 * @returns Once the turn's end settled.
 */
async function completeTurn(harness: ModuleHarness, turnId = harness.turns.last, isAborted = false): Promise<void> {
  await handleTurnComplete(harness.port, { reason: isAborted ? 'aborted' : 'answer', answer: '', durationMs: 0, isAborted, turnId } as never,
    (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await harness.world.clock.settle()
}

/**
 * Allocates a temporary path in one module.
 * @param harness - The direct-dispatch harness.
 * @param isOld - Whether the replaced module allocates.
 * @returns The path.
 */
function allocate(harness: ModuleHarness, isOld: boolean): Promise<string> {
  const run = (): Promise<string> => temporaryPath(harness.port, '/d')
  return isOld ? harness.asOldModule(run) : run()
}

/**
 * Allocates temporary paths in one module a number of times, so the next allocation of two modules shares a sequence.
 * @param harness - The direct-dispatch harness.
 * @param isOld - Whether the replaced module allocates.
 * @param times - How many.
 * @returns Once allocated.
 */
async function allocateTimes(harness: ModuleHarness, isOld: boolean, times: number): Promise<void> {
  if (times <= 0) return
  await allocate(harness, isOld)
  await allocateTimes(harness, isOld, times - 1)
}

/**
 * Raises the main agent's stop and reads its block.
 * @param harness - The direct-dispatch harness.
 * @returns The block's text, empty when the stop goes through.
 */
async function stop(harness: ModuleHarness): Promise<string> {
  const result = await handleStop(harness.port, { stop_hook_active: false, background_tasks: [] } as never, (async () => ({})) as unknown as Next<'classic.Stop'>)
  return (result as { block?: string }).block ?? ''
}

// group: Module state a reload starts over
// contract: a handoff running when the session's previous process ended is marked failed for that cause, never for a reload, naming the path its document was expected at
test('a handoff running when the previous process ended is marked failed for that cause', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', isDirty: true })
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port))
  await world.clock.settle()
  await newProcess(harness)
  const handoff = (await readSession(harness.port)).handoff
  const reason = handoff?.state === 'failed' ? handoff.reason : ''
  expect({ state: handoff?.state, cause: reason.startsWith(processFailure), path: /expected at \/tmp\/handoff-\S+\.md; /.test(reason) }).toEqual({ state: 'failed', cause: true, path: true })
})

// contract: two module loads that allocate a temporary record path in the same millisecond at the same sequence still get different paths
test('two module loads allocating a temporary path in the same millisecond get different paths', async (_$, on) => {
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await reloadModule(harness)
  const old = readSequence(await allocate(harness, true))
  const fresh = readSequence(await allocate(harness, false))
  await allocateTimes(harness, true, Math.max(old, fresh) - old)
  await allocateTimes(harness, false, Math.max(old, fresh) - fresh)
  const paths = [await allocate(harness, true), await allocate(harness, false)]
  expect(readSequence(paths[0]!)).toBe(readSequence(paths[1]!))
  expect(paths[0]).not.toBe(paths[1])
})

// group: Unknown process state
// contract: a process state of a shape this module does not know is unknown: never overwritten, and the record is left as it is
test('a process state of an unknown shape is left as it is', async (_$, on) => {
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await startTurn(harness)
  const foreign = { shape: 'v9', running: 't1' }
  world.processState.value = foreign
  await reloadModule(harness)
  seedUnreadMail(world, 6 * minuteMs)
  await harness.tick()
  await completeTurn(harness)
  expect(world.processState.value).toEqual(foreign)
})

// group: What the pane shows of a fault
// contract: a process state the mod cannot use is shown on the pane, naming the cause and what it leaves unknown, and the row clears once a read succeeds
test('a process state the mod cannot use is shown on the pane until a read succeeds', async (_$, on) => {
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  world.processState.value = { shape: 'v9' }
  await reread(harness.port, true)
  const row = world.views.at(-1)?.notes.find(note => note.key === 'Process')
  expect(row?.value).toContain('a value of a shape this module does not know')
  expect(row?.value).toContain('the Verify config ask and the turn-end asks it keeps are unknown')
  world.processState.value = undefined
  await reread(harness.port, true)
  expect((world.views.at(-1)?.notes ?? []).some(note => note.key === 'Process')).toBe(false)
})

// contract: A10 after a reload mid-turn: the new load did not see the turn start, so the turn end asks once more, saying it cannot tell whether the turn sent a message, then not again; a turn it saw start in the same state is not asked again
test('a turn end asked before a reload is asked once more, saying the mod cannot tell, and a later turn of that state is not', async (_$, on) => {
  const world = arrangeDelegatedChild(on)
  world.files.set(`${mailBox(1)}/cur/a1.1.json`, JSON.stringify({ v: 2, id: 'a1', kind: 'assign', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'do it', refs: [], author: 'agent', options: [] }))
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await startTurn(harness)
  expect(await stop(harness)).toContain(noMessage)
  expect(await stop(harness)).not.toContain(noMessage)
  await reloadModule(harness)
  const again = await stop(harness)
  expect(again).toContain(unvouched)
  expect(await stop(harness)).not.toContain('turn ends at')
  await completeTurn(harness)
  await startTurn(harness)
  expect(await stop(harness)).not.toContain(noMessage)
})

// group: The fix-first review of the upgrade and the races
// contract: the replaced module's mirror of an older snapshot never lands over the new module's newer mirror
test('the replaced module never mirrors an older session record over a newer one', async (_$, on) => {
  const world = arrangeUnit(on)
  const older = { snapshot: null as Awaited<ReturnType<EnginePort['readSessionState']>> | null }
  const harness = createModuleHarness(world, { readSessionState: async () => older.snapshot ?? world.directSessionState.readSessionState() })
  await newProcess(harness)
  await reloadModule(harness)
  const path = `${records}/s/${unitSession}.json`
  const before = await harness.port.readSessionState()
  await updateSession(harness.port, session => ({ ...session, isLong: true }))
  const newer = world.files.get(path)
  older.snapshot = before
  await harness.asOldModule(() => mirrorSession(harness.port, false))
  older.snapshot = null
  expect(world.files.get(path)).toBe(newer)
})

// contract: two first writes racing on an absent process state, both reading it absent before either lands, end with one generation: the loser's compare-and-set misses, runs again on the winner's state and keeps its generation, and the mirrors both publish are fenced on it
test('two first writes that both read an absent process state end with one generation, which fences the mirror', async (_$, on) => {
  const world = arrangeUnit(on)
  const host = { value: undefined as unknown, version: 0, reads: 0, misses: 0 }
  const both = createGate()
  /**
   * Runs a compare-and-set as the host does: reads the value and its version, waits until both writers have read, writes only if the
   * version did not move meanwhile, and runs the change again on the current value when it did.
   * @param change - Maps the stored value to the next state.
   * @param isFirst - Whether this is the call's first read, which waits for the other writer's.
   * @returns The state written.
   */
  const compareAndSet = async (change: (current: unknown) => ProcessState, isFirst = true): Promise<ProcessState> => {
    const seen = { value: host.value, version: host.version }
    if (isFirst) {
      host.reads += 1
      if (host.reads === 2) both.open()
      await both.promise
    }
    const next = change(seen.value === undefined ? undefined : JSON.parse(JSON.stringify(seen.value)))
    if (host.version !== seen.version) {
      host.misses += 1
      return compareAndSet(change, false)
    }
    Object.assign(host, { value: next, version: host.version + 1 })
    return next
  }
  const harness = createModuleHarness(world, { readProcessState: async () => host.value, updateProcessState: change => compareAndSet(change) })
  const [first, second] = await Promise.all([updateProcessState(harness.port, state => state), updateProcessState(harness.port, state => state)])
  await Promise.all([mirrorSession(harness.port, false), mirrorSession(harness.port, false)])
  const revision = JSON.parse(world.files.get(`${records}/s/${unitSession}.rev`) ?? '{}') as { generation?: string }
  expect({ misses: host.misses, second: second.generation, revision: revision.generation, held: (host.value as { generation?: string }).generation })
    .toEqual({ misses: 1, second: first.generation, revision: first.generation, held: first.generation })
  expect(first.generation).not.toBe('')
})

// contract: a registration whose bound wait a reload cancelled is not taken as registered: its own answer decides, a late failure included
test('a registration whose bound a reload cancelled waits for its own answer, and its late failure is shown', async (_$, on) => {
  const world = arrangeUnit(on)
  const gate: { reject: (error: Error) => void } = { reject: () => {} }
  const registered = new Promise<void>((_resolve, reject) => { gate.reject = reject })
  const base = createTestPort(world)
  const harness = createModuleHarness(world, { registerSurface: () => registered,
    clock: { sleep: (delayMs, signal) => delayMs === registrationBoundMs ? Promise.reject(new Error('the wait was cancelled: its module was replaced')) : base.clock.sleep(delayMs, signal) } })
  const started = newProcess(harness)
  await world.clock.settle()
  expect(readFault('tools')).toBeNull()
  gate.reject(new Error('registry closed'))
  await started
  await world.clock.settle()
  expect(readFault('tools')).toContain('registry closed')
})

// contract: a process state of this shape name that lacks a field this module needs is unknown and never overwritten
test('a process state missing a field is read as unknown and left as it is', async (_$, on) => {
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await startTurn(harness)
  const partial = { shape: 'v2', generation: 'g1', verifyAskedBlob: null }
  world.processState.value = partial
  await reloadModule(harness)
  seedUnreadMail(world, 6 * minuteMs)
  await harness.tick()
  await startTurn(harness, 't2')
  expect({ state: world.processState.value }).toEqual({ state: partial })
})

// contract: two module loads that open a Verify hold in the same millisecond at the same sequence name different holds
test('two module loads opening a Verify hold in the same millisecond name different holds', async (_$, on) => {
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await reloadModule(harness)
  const hold = async (): Promise<string> => {
    const held = await withVerifyTurn(harness.port, common, unitSession, async turn => turn.id,
      { call: 'verify', deadline: world.clock.now() + minuteMs, signal: new AbortController().signal, onMove: async () => {} })
    return held.kind === 'done' ? held.value : held.kind
  }
  const ids = [await harness.asOldModule(hold), await hold()]
  expect(ids[0]).not.toBe(ids[1])
})

// contract: a process state of a shape this module does not know is shown as cleared only by a restart of the session, never by a later read
test('a process state of an unknown shape is shown as needing a new process', async (_$, on) => {
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  world.processState.value = { shape: 'v9' }
  await reread(harness.port, true)
  const row = world.views.at(-1)?.notes.find(note => note.key === 'Process')?.value ?? ''
  expect({ isRestart: row.includes('only a new process clears this row: restart the session'), isRead: row.includes('until a read succeeds') })
    .toEqual({ isRestart: true, isRead: false })
})

// group: The session's publish lock
// contract: while another load of the session holds its publish lock past the deadline, a mirror publish writes nothing and its caller is told it waited; once the hold ends, a tick publishes the newer record
test('a mirror publish held past its deadline by another load writes nothing until a tick after the hold ends', async (_$, on) => {
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  const path = `${records}/s/${unitSession}.json`
  const before = world.files.get(path)
  const ticket = world.hostLocks.seed(publishLockPath(common, unitSession), `${unitSession}/publish-another-load`)
  const written = updateSession(harness.port, session => ({ ...session, isLong: true })).then(result => result?.kind === 'unmirrored' ? result.error : '')
  await advanceBy(world, 6, 10000)
  expect((await written).includes('waited')).toBe(true)
  expect(world.files.get(path)).toBe(before)
  world.hostLocks.end(publishLockPath(common, unitSession), ticket)
  await harness.tick()
  expect(JSON.parse(world.files.get(path) ?? '{}')).toMatchObject({ isLong: true })
})

// contract: a publish whose hold ends before its rename, as its holder process does, renames nothing, and the pane says the hold was lost
test('a publish whose hold is lost before its rename renames nothing', async (_$, on) => {
  const world = arrangeUnit(on)
  const path = `${records}/s/${unitSession}.json`
  const revision = `${records}/s/${unitSession}.rev`
  const held = { isArmed: false, gate: createGate(), reached: createGate() }
  const harness = createModuleHarness(world, {
    files: { ...world.boundaries.files, read: async file => {
      const text = await world.boundaries.files.read(file)
      if (held.isArmed && file === revision) {
        held.isArmed = false
        held.reached.open()
        await held.gate.promise
      }
      return text
    } },
  })
  await newProcess(harness)
  await updateSession(harness.port, session => ({ ...session, isLong: false }))
  held.isArmed = true
  const written = updateSession(harness.port, session => ({ ...session, isLong: true }))
  await held.reached.promise
  expect(world.hostLocks.kill(publishLockPath(common, unitSession), `${unitSession}/publish-`)).toBe(true)
  await world.clock.settle()
  held.gate.open()
  await written
  await reread(harness.port, true)
  expect({ isLong: (JSON.parse(world.files.get(path) ?? '{}') as { isLong?: boolean }).isLong, isLost: (world.views.at(-1)?.notes ?? []).some(note => note.key === 'Process' && note.value.includes('lost')) })
    .toEqual({ isLong: false, isLost: true })
})

// contract: every session publishes under one of 16 fixed stripe locks, so the lock files stay bounded; a hold on another stripe never delays a publish, while a hold on the session's own stripe does
test('a publish waits only on its own stripe of the 16 fixed publish locks', async (_$, on) => {
  const stripes = new Set(Array.from({ length: 200 }, (_, index) => publishLockPath(common, `session-${index}`)))
  const other = Array.from({ length: 64 }, (_, index) => `other-${index}`).find(id => publishLockPath(common, id) !== publishLockPath(common, unitSession)) ?? ''
  const world = arrangeUnit(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  const foreign = world.hostLocks.seed(publishLockPath(common, other), `${other}/publish-another-session`)
  const across = await updateSession(harness.port, session => ({ ...session, isLong: true }))
  const isFreeAcross = across?.kind !== 'unmirrored'
  world.hostLocks.end(publishLockPath(common, other), foreign)
  const own = world.hostLocks.seed(publishLockPath(common, unitSession), `${unitSession}/publish-another-load`)
  const within = updateSession(harness.port, session => ({ ...session, isLong: false })).then(result => result?.kind === 'unmirrored' ? result.error : '')
  await advanceBy(world, 6, 10000)
  const isHeldWithin = (await within).includes('waited')
  world.hostLocks.end(publishLockPath(common, unitSession), own)
  expect({ isBounded: stripes.size <= 16 && [...stripes].every(path => /\/locks\/publish-([0-9]|1[0-5])$/.test(path)), isFreeAcross, isHeldWithin })
    .toEqual({ isBounded: true, isFreeAcross: true, isHeldWithin: true })
})

// contract: a session write whose mirror publish fails under the publish lock is told to its caller as landed but unmirrored, with the write's error, and the pane shows the failed write, never a lock it could not take
test('a mirror write that fails under the publish lock is told to its caller as unmirrored, and on the pane', async (_$, on) => {
  const options: Parameters<typeof createWorld>[2] = { session: coordinator, herdrEnv: inside, herdrReply: () => '{}' }
  const world = createWorld(on, { branch: 'main' }, options)
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
  const harness = createModuleHarness(world)
  await newProcess(harness)
  options.renameFails = target => target === `${records}/s/${unitSession}.json`
  const written = await updateSession(harness.port, session => ({ ...session, isLong: true }))
  await reread(harness.port, true)
  const row = world.views.at(-1)?.notes.find(note => note.key === 'Process' && note.value.includes(`/s/${unitSession}.json`))?.value ?? ''
  expect({ told: written?.kind === 'unmirrored' && written.error.includes('rename failed'), isWrite: row.includes('failed under its publish lock'), isTake: row.includes('could not take') })
    .toEqual({ told: true, isWrite: true, isTake: false })
})

// contract: (pin, not a red: the behaviour was already right) a publish that renamed the revision beside the mirror but failed to rename the mirror leaves the fence ahead, and the next tick still writes the mirror
test('a mirror whose rename failed after its revision was renamed is written by the next tick', async (_$, on) => {
  const options: Parameters<typeof createWorld>[2] = { session: coordinator, herdrEnv: inside, herdrReply: () => '{}' }
  const world = createWorld(on, { branch: 'main' }, options)
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
  const harness = createModuleHarness(world)
  await newProcess(harness)
  const path = `${records}/s/${unitSession}.json`
  const revision = `${records}/s/${unitSession}.rev`
  options.renameFails = target => target === path
  await updateSession(harness.port, session => ({ ...session, isLong: true })).catch(() => undefined)
  const fence = world.files.get(revision)
  const isStale = !(JSON.parse(world.files.get(path) ?? '{}') as { isLong?: boolean }).isLong
  options.renameFails = undefined
  await harness.tick()
  expect({ isFenced: !!fence && fence === world.files.get(revision), isStale, isLong: (JSON.parse(world.files.get(path) ?? '{}') as { isLong?: boolean }).isLong })
    .toEqual({ isFenced: true, isStale: true, isLong: true })
})

for (const [name, text] of [['not JSON', '{'], ['no valid revision', '{"v":1}']] as const) {
  // contract: a mirror publish whose revision is not JSON or no valid revision writes nothing, neither the mirror nor a revision, as a fence that cannot be read is never taken for none
  test(`a mirror publish whose revision is ${name} writes nothing`, async (_$, on) => {
    const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: () => '{}' })
    markSpawned(world, [12], unitSession)
    world.seedChat(unitSession, createEmptySession(unitSession))
    world.chat.id = unitSession
    const harness = createModuleHarness(world)
    await newProcess(harness)
    const path = `${records}/s/${unitSession}.json`
    const revision = `${records}/s/${unitSession}.rev`
    await updateSession(harness.port, session => ({ ...session, isLong: false }))
    const mirror = world.files.get(path)
    world.files.set(revision, text)
    await updateSession(harness.port, session => ({ ...session, isLong: true })).catch(() => undefined)
    await mirrorSession(harness.port).catch(() => undefined)
    expect({ mirror: world.files.get(path), revision: world.files.get(revision) }).toEqual({ mirror, revision: text })
  })
}

// contract: (pin, not a red: the behaviour was already right) a publish whose publish lock cannot be taken, as when its host lock fails, writes nothing and says it could not take the lock, never that the lock was free
test('a publish whose lock cannot be taken writes nothing and says so', async (_$, on) => {
  const fault = { isArmed: false }
  const options: Parameters<typeof createWorld>[2] = { session: coordinator, herdrEnv: inside, herdrReply: () => '{}',
    beforeRun: argv => { if (fault.isArmed && argv[0] === 'mkdir' && (argv.at(-1) ?? '').endsWith('/locks')) throw new Error('read-only file system') } }
  const world = createWorld(on, { branch: 'main' }, options)
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
  const harness = createModuleHarness(world)
  await newProcess(harness)
  fault.isArmed = true
  const error = await updateSession(harness.port, session => ({ ...session, isLong: true })).then(result => result?.kind === 'unmirrored' ? result.error : '')
  fault.isArmed = false
  const isLong = (JSON.parse(world.files.get(`${records}/s/${unitSession}.json`) ?? '{}') as { isLong?: boolean }).isLong
  expect({ isLong, isRefused: error.includes('could not take its publish lock'), cause: error.includes('read-only file system') })
    .toEqual({ isLong: undefined, isRefused: true, cause: true })
})

// contract: with a flow view, /flow status prints each pane row once, in the pane's half, with its action under it, never again among the facts
test('/flow status prints a process fault once, with its action', async (_$, on) => {
  const world = arrangeApproval(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  world.processState.value = { shape: 'v9' }
  const lines = (await runStatus(harness)).split('\n')
  expect({ rows: lines.filter(line => line.includes('the mod cannot use its process state')).length,
    actions: lines.filter(line => line === `${' '.repeat(12)}→ restart the session (/exit, then claude --resume)`).length })
    .toEqual({ rows: 1, actions: 1 })
})

/**
 * Runs `/flow status` as the user types it, through the command's handler.
 * @param harness - The direct-dispatch harness.
 * @returns What the command answers.
 */
const runStatus = (harness: ModuleHarness): Promise<string> => handleFlowCommand(harness.port, { args: 'status', origin: { kind: 'user' } } as never)

// contract: after a reload while idle the load cannot rule out a running turn, so the first wake, though it took only an inform, is asked exactly once, with the wording that the mod cannot tell whether the turn sent a message
test('a reload while idle, then an inform wake, gives exactly one ask saying the mod cannot tell', async (_$, on) => {
  const world = arrangeDelegatedChild(on)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  await reloadModule(harness)
  world.files.set(`${mailBox(1)}/new/n1.1.json`, JSON.stringify({ v: 2, id: 'n1', kind: 'inform', from: 'coordinator-coord', to: unitAt(1), issue: 1, in_reply_to: '', seq: 1,
    created_at: '2026-11-03T00:00:00.000Z', expects: '', attempt: 1, body: 'FYI: the parent moved.', refs: [], author: 'agent', options: [] }))
  await handleMailPromptSubmit(harness.port, { prompt: mailNudge, permission_mode: 'default' } as never,
    (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)
  const asks = [await stop(harness), await stop(harness)].filter(block => block.includes('turn ends at'))
  expect({ count: asks.length, isWorded: asks[0]?.includes(unvouched) ?? false }).toEqual({ count: 1, isWorded: true })
})
