import { expect } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { hostLockPath } from '../../hooks/core/record-paths'
import type { HostLockOutcome } from '../../hooks/core/host-lock'
import { verifyMergeTarget } from '../../hooks/core/merge-gate'
import { readVerifyLock, readVerifyQueue, waitCiIdle, withVerifyTurn } from '../../hooks/core/verify-queue'
import type { VerifyTurn } from '../../hooks/core/verify-queue'
import { setVerifySlots } from '../../hooks/core/verify-slots'
import type { QueueLine } from '../../hooks/domain/step-states'
import type { GateRunEnqueue } from '../../types'
import { buildChangedCheckout, noFlow } from '../support/builders'
import { driveGateRun } from '../support/gate-runs'
import { readFlowStatus } from '../support/helpers'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, tipA } from '../support/parallel-worktrees'
import { common, createTestPort, createWorld } from '../support/world'
import type { Options, World } from '../support/world'

/** A held turn's release: the work resolves once the test opens it. */
interface Release { opened: Promise<void>; open: () => void }

const changed = buildChangedCheckout()
const file = JSON.stringify({ always: [['check']] })
const approved: Options = { verifyFile: file, approvedConfig: file }
const lock = hostLockPath(common, 'verify')
const verify = { tool: 'mcp__working-agreement__verify' } as const
/** The gate of child `a`'s tip over `par`'s, as op 3 takes it. */
const gate: GateRunEnqueue = { key: 'g1:0', target: tipA, base: 'p1', root: '/par', origin: { branch: 'a', issues: [2] }, isFailSlow: true }

/**
 * Builds a direct-dispatch port for another session on the same repository.
 * @param world - The test world.
 * @param sid - The session id.
 * @returns The port.
 */
const sessionPort = (world: World, sid: string): EnginePort => ({ ...createTestPort(world), readSessionId: async () => sid })

/**
 * Reads a session's Queue line from one read of the lock list, as a position does.
 * @param port - The session's port.
 * @returns The line, or null.
 */
const readQueueLine = async (port: EnginePort): Promise<QueueLine | null> => readVerifyQueue(port, await readVerifyLock(port))

/**
 * Makes a release the test opens.
 * @returns The release.
 */
function makeRelease(): Release {
  const state: { open?: () => void } = {}
  const opened = new Promise<void>(resolve => { state.open = resolve })
  return { opened, open: () => state.open?.() }
}

/**
 * Queues a session for the Verify lock; once it holds, it marks itself started and works until released.
 * @param world - The test world.
 * @param sid - The session id.
 * @param started - The sessions whose work started.
 * @param release - Ends the work.
 * @returns How the hold ended.
 */
const hold = (world: World, sid: string, started: string[], release: Release): Promise<HostLockOutcome<void>> =>
  withVerifyTurn(sessionPort(world, sid), common, sid, async () => { started.push(sid); await release.opened },
    { call: 'verify', deadline: world.clock.now() + 600000, signal: new AbortController().signal, onMove: async () => {} })

/**
 * Finds the queue of the lock that keeps two gates of one parent apart.
 * @param world - The test world.
 * @returns Whether each ticket holds it, in queue order; empty when no gate asked for it.
 */
const readParentQueue = (world: World): boolean[] => ([...world.hostLocks.queues].find(([path]) => path.includes('/locks/gate-'))?.[1] ?? []).map(ticket => ticket.isLocked)

// group: Slots
// contract: with verifySlots 2, two sessions hold the Verify queue at once: both reach their work before either ends
test('two slots let two sessions hold the queue at once', async (_$, on) => {
  // why: these calls run in the test's own load of the mod, which no register configured, so the count is set there.
  setVerifySlots(2)
  const world = createWorld(on, { ...changed }, approved)
  const started: string[] = []
  const release = makeRelease()
  const holds = [hold(world, 'a', started, release), hold(world, 'b', started, release)]
  await world.clock.settle()
  expect(started.sort()).toEqual(['a', 'b'])
  release.open()
  expect((await Promise.all(holds)).map(each => each.kind)).toEqual(['done', 'done'])
})

// contract: with verifySlots 2, a third session waits, its row naming it waiting and both holders
test('a third session waits behind two holders, and its row names both', async (_$, on) => {
  // why: these calls run in the test's own load of the mod, which no register configured, so the count is set there.
  setVerifySlots(2)
  const world = createWorld(on, { ...changed }, approved)
  const started: string[] = []
  const release = makeRelease()
  const holds = [hold(world, 'a', started, release), hold(world, 'b', started, release)]
  await world.clock.settle()
  const third = hold(world, 'c', started, release)
  await world.clock.settle()
  expect(started).not.toContain('c')
  const line = await readQueueLine(sessionPort(world, 'c'))
  expect(line?.pane).toMatch(/^Verify waiting: 2 ahead \(holders: (?:#\d+ )?verify, (?:#\d+ )?verify\)$/)
  expect(line?.sidebar).toMatch(/^Verify waiting \(2 ahead, holders: (?:#\d+ )?verify, (?:#\d+ )?verify\)$/)
  release.open()
  await Promise.all([...holds, third])
  expect(started).toContain('c')
})

// contract: with no verifySlots set, a second session waits behind the first, as one slot does
test('with no option a second session waits behind the first', async (_$, on) => {
  setVerifySlots(undefined)
  const world = createWorld(on, { ...changed }, approved)
  const started: string[] = []
  const first = makeRelease()
  const second = makeRelease()
  const holds = [hold(world, 'a', started, first), hold(world, 'b', started, second)]
  await world.clock.settle()
  expect(started).toEqual(['a'])
  expect((await readQueueLine(sessionPort(world, 'b')))?.pane).toMatch(/^Verify waiting: 1 ahead \(holder: (?:#\d+ )?verify\)$/)
  first.open()
  second.open()
  await Promise.all(holds)
  expect(started).toEqual(['a', 'b'])
})

// contract: a session holding the second slot reads its own hold, never a wait
test('a session holding the second slot reads its own hold', async (_$, on) => {
  // why: these calls run in the test's own load of the mod, which no register configured, so the count is set there.
  setVerifySlots(2)
  const world = createWorld(on, { ...changed }, approved)
  const started: string[] = []
  const release = makeRelease()
  const holds = [hold(world, 'a', started, release), hold(world, 'b', started, release)]
  await world.clock.settle()
  expect(started).toEqual(['a', 'b'])
  expect(await readQueueLine(sessionPort(world, 'b'))).toBeNull()
  release.open()
  await Promise.all(holds)
})

// contract: two holders waiting for CI each keep their own marker, and each one's row reads waiting for CI
test('two holders waiting for CI keep their own markers', async (_$, on) => {
  // why: these calls run in the test's own load of the mod, which no register configured, so the count is set there.
  setVerifySlots(2)
  const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
  const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }] })
  const stop = new AbortController()
  const waitCi = (sid: string): Promise<HostLockOutcome<unknown>> => withVerifyTurn(sessionPort(world, sid), common, sid,
    (turn: VerifyTurn) => waitCiIdle(sessionPort(world, sid), turn, ['home'], { deadline: world.clock.now() + 600000, signal: stop.signal, onMove: async () => {} }),
    { call: 'verify', deadline: world.clock.now() + 600000, signal: new AbortController().signal, onMove: async () => {} })
  const holds = [waitCi('a'), waitCi('b')]
  await world.clock.settle()
  const holding = { kind: 'waiting', pane: 'Verify holds the queue, waiting for CI', sidebar: 'Verify waiting for CI' }
  expect(await readQueueLine(sessionPort(world, 'a'))).toEqual(holding)
  expect(await readQueueLine(sessionPort(world, 'b'))).toEqual(holding)
  stop.abort()
  await world.clock.advance(1000)
  await Promise.all(holds)
})

// contract: a holder that marks its CI wait removes the markers of holds that no longer hold a slot, as a killed session leaves them
test('a CI wait removes the markers of holds that ended', async (_$, on) => {
  setVerifySlots(2)
  const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
  const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }] })
  const stale = hostLockPath(common, 'verify.ci-dead-0-x-1')
  world.files.set(stale, 'dead/0-x-1 verify')
  const stop = new AbortController()
  const holding = withVerifyTurn(sessionPort(world, 'a'), common, 'a',
    (turn: VerifyTurn) => waitCiIdle(sessionPort(world, 'a'), turn, ['home'], { deadline: world.clock.now() + 600000, signal: stop.signal, onMove: async () => {} }),
    { call: 'verify', deadline: world.clock.now() + 600000, signal: new AbortController().signal, onMove: async () => {} })
  await world.clock.settle()
  expect(world.files.has(stale)).toBe(false)
  expect(await readQueueLine(sessionPort(world, 'a'))).toEqual({ kind: 'waiting', pane: 'Verify holds the queue, waiting for CI', sidebar: 'Verify waiting for CI' })
  stop.abort()
  await world.clock.advance(1000)
  await holding
})

// contract: while a held slot's ticket names no id, a CI wait sweeps no marker, since that holder could own any of them
test('a CI wait sweeps no marker while a holder names no id', async (_$, on) => {
  setVerifySlots(2)
  const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
  const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }] })
  world.hostLocks.seed(lock, '')
  const unclaimed = hostLockPath(common, 'verify.ci-other-0-x-1')
  world.files.set(unclaimed, 'other/0-x-1 verify')
  const stop = new AbortController()
  const holding = withVerifyTurn(sessionPort(world, 'a'), common, 'a',
    (turn: VerifyTurn) => waitCiIdle(sessionPort(world, 'a'), turn, ['home'], { deadline: world.clock.now() + 600000, signal: stop.signal, onMove: async () => {} }),
    { call: 'verify', deadline: world.clock.now() + 600000, signal: new AbortController().signal, onMove: async () => {} })
  await world.clock.settle()
  // why: the sweep runs as the hold writes its own marker, so the hold's CI wait row proves the sweep ran.
  expect(await readQueueLine(sessionPort(world, 'a'))).toEqual({ kind: 'waiting', pane: 'Verify holds the queue, waiting for CI', sidebar: 'Verify waiting for CI' })
  expect(world.files.has(unclaimed)).toBe(true)
  stop.abort()
  await world.clock.advance(1000)
  await holding
})

// group: The option's validation
// contract: /config denies verifySlots values of 0, -1 and 1.5, naming the rule, and takes 2
test('/config denies a slot count that is not an integer of at least 1', async ($, on) => {
  createWorld(on, { branch: 'feat' })
  on('config.set', (_$, e) => ({ value: e.value }))
  const change = { key: 'working-agreement.verifySlots', provider: { plugin: 'working-agreement', tier: 'user' }, previous: 1, origin: { kind: 'composer' } } as const
  for (const value of [0, -1, 1.5]) {
    const { deny } = await $.config.set({ ...change, value })
    expect(deny, String(value)).toContain('working-agreement.verifySlots must be an integer of at least 1')
  }
  expect(await $.config.set({ ...change, value: 2 })).toEqual({ value: 2 })
})

for (const value of [0, 1.5]) {
  // contract: a slot count standing in the options that is not an integer of at least 1 makes Verify refuse, naming the value and the option, and the mod stays loaded
  test(`Verify refuses a standing slot count of ${value}`, { options: { verifySlots: value } }, async ($, on) => {
    const world = createWorld(on, { ...changed }, approved)
    const result = String((await $.tool.call(verify)).result)
    expect(result).toContain(`working-agreement.verifySlots must be an integer of at least 1; it is ${value}.`)
    expect(world.hostLocks.holders).toEqual([])
    expect(await readFlowStatus($)).toContain('Verify')
  })

  // contract: a standing slot count that is not an integer of at least 1 makes run refuse, naming the value and the option
  test(`run refuses a standing slot count of ${value}`, { options: { verifySlots: value } }, async ($, on) => {
    const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7 })
    const result = String((await $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] })).result)
    expect(result).toContain(`working-agreement.verifySlots must be an integer of at least 1; it is ${value}.`)
    expect(world.hostLocks.holders).toEqual([])
  })

  // contract: a standing slot count that is not an integer of at least 1 makes the merge gate refuse, naming the value and the option, before it asks for a Verify slot
  test(`the merge gate refuses a standing slot count of ${value}`, async (_$, on) => {
    // why: the gate runs in the test's own load of the mod, which no register configured, so the count is set there.
    setVerifySlots(value)
    const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions })
    expect(await driveGateRun(world, createTestPort(world), gate)).toMatchObject({ kind: 'settled',
      run: { end: { kind: 'refused', why: expect.stringContaining(`working-agreement.verifySlots must be an integer of at least 1; it is ${value}.`) } } })
    expect(world.hostLocks.holders.some(holder => holder.lock === lock)).toBe(false)
  })
}

// group: The merge gate's parent lock
// contract: under verifySlots 2, two gates for the same parent never run together: the second's commands start only once the first released the parent's lock, and a gate waiting for that lock holds no Verify slot
test('two gates of one parent never run together, and the waiting one holds no slot', async (_$, on) => {
  // why: these calls run in the test's own load of the mod, which no register configured, so the count is set there.
  setVerifySlots(2)
  const release = makeRelease()
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, spawnGate: release.opened })
  const countCommands = (): number => world.runs.filter(run => run === '["./check"]').length
  const port = createTestPort(world)
  const first = verifyMergeTarget(port, gate, new AbortController().signal)
  await world.clock.settle()
  const second = verifyMergeTarget(port, gate, new AbortController().signal)
  await world.clock.settle()
  expect(readParentQueue(world)).toEqual([true, false])
  expect(world.hostLocks.queues.get(lock)?.map(ticket => ticket.isLocked)).toEqual([true])
  expect(countCommands()).toBe(1)
  release.open()
  const outcomes = await Promise.all([first, second])
  expect(countCommands()).toBe(2)
  expect(outcomes.map(outcome => outcome.text).join('\n')).not.toContain('worktree left')
})

/**
 * Asserts the slot advice a command end that judged no tree carries: a deadline hit names verifySlots with its value, and an exit of 75
 * names neither it nor a cause, only that the command's last lines say why.
 * @param end - How the command ended.
 * @param text - The answer's text.
 */
function expectSlotAdvice(end: 'exits 75' | 'hits its deadline', text: string): void {
  if (end === 'hits its deadline') {
    expect(text).toContain('working-agreement.verifySlots (now 2)')
    return
  }
  expect(text).toContain('exited 75; its last lines say why')
  expect(text).not.toContain('only per-test timeouts')
  expect(text).not.toContain('working-agreement.verifySlots')
}

for (const [end, options] of [['exits 75', { spawnCode: 75 }], ['hits its deadline', { spawnGate: new Promise<void>(() => {}) }]] as const) {
  // group: Verdicts
  // contract: a unit's Verify whose command exits 75 or hits its deadline records no pass, reads not verified in its answer and its status, writes no shared evidence, and does not count toward the two-red escalation; a deadline hit names verifySlots with its value, and an exit of 75 says its last lines say why, naming neither a cause nor verifySlots
  test(`a Verify whose command ${end} is not verified`, { options: { verifySlots: 2 } }, async ($, on) => {
    const config = JSON.stringify({ always: [['check']], timeoutMinutes: 0.01 })
    const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, ...options })
    const call = $.tool.call(verify)
    await world.clock.advance(60000)
    const result = String((await call).result)
    expect(result).toContain('Verify not verified')
    expectSlotAdvice(end, result)
    const unit = world.sessions.get('sid')?.units[0]
    expect(unit?.verifyRuns.map(run => run.outcome.kind)).not.toContain('pass')
    expect(unit?.redVerifies ?? 0).toBe(0)
    // why: the shared evidence lets other units reuse a run on this tree, so a run that judged nothing writes none.
    expect([...world.files.keys()].filter(path => path.startsWith(`${common}/working-agreement/v/`))).toEqual([])
    const status = (await readFlowStatus($)) ?? ''
    expect(status).toContain('not verified, ')
    expect(status).not.toMatch(/Verify\s.*failed/)
  })

  // contract: a run whose command exits 75 or hits its deadline records neither red nor green evidence; a deadline hit names verifySlots with its value, and an exit of 75 answers that the command exited 75 and its last lines say why, with no verifySlots advice
  test(`a run whose command ${end} records no evidence`, { options: { verifySlots: 2 } }, async ($, on) => {
    const config = JSON.stringify({ always: [['./check']], timeoutMinutes: 0.01 })
    const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, verifyFile: config, approvedConfig: config, ...options })
    const call = $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] })
    await world.clock.advance(60000)
    const result = String((await call).result)
    expect(result).toContain('not verified')
    expectSlotAdvice(end, result)
    if (end === 'exits 75') expect(result).toContain('not verified: the command exited 75; its last lines say why')
    expect(world.sessions.get('sid')?.units[0]?.runs ?? []).toEqual([])
  })
}

// contract: a merge gate whose command exits 75 names no verifySlots advice in its not-verified outcome, only that its last lines say why
test('a merge gate whose command exits 75 names no slot count', async (_$, on) => {
  setVerifySlots(undefined)
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, spawnCode: 75 })
  const read = await driveGateRun(world, createTestPort(world), gate)
  expect(read).toMatchObject({ kind: 'settled', run: { end: { kind: 'not-verified', cause: 'exit-75' }, slot: null, text: expect.stringContaining('exited 75; its last lines say why') } })
  expect(JSON.stringify(read)).not.toContain('working-agreement.verifySlots')
})

// contract: a merge gate whose Verify holder is retained keeps its parent's lock too, so no second gate of the parent rebuilds the worktree a retained holder may still use
test('a gate whose Verify holder is retained keeps its parent lock', async (_$, on) => {
  setVerifySlots(undefined)
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions })
  world.hostLocks.next = { isGroupPending: true }
  expect(await driveGateRun(world, createTestPort(world), gate)).toMatchObject({ kind: 'settled', run: { text: expect.stringMatching(/locks\/verify may still be held/) } })
  expect(readParentQueue(world)).toEqual([true])
})
