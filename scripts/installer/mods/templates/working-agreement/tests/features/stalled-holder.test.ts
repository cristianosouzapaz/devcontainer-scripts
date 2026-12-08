import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { mergeChildren } from '../../hooks/core/child-merge'
import { gateLoad } from '../../hooks/core/gate-record'
import { tickMergeGates } from '../../hooks/core/gate-runner'
import { RetainedHoldError, withHostLock } from '../../hooks/core/host-lock'
import type { HeldLock, HostLockOptions, HostLockOutcome } from '../../hooks/core/host-lock'
import { buildChangedCheckout, coordinator } from '../support/builders'
import { driveDirectGate, driveKitGate } from '../support/gates'
import { callModTool, inside, seedVerifyHolder } from '../support/helpers'
import type { FakeHolder, HolderControls } from '../support/host-locks'
import { test } from '../support/kit'
import { mailBox, unitAt } from '../support/mail'
import { gatedCheckout, gateOptions, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { common, createTestPort, createWorld, records, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'

/** A call started unawaited: whether it settled, and how. */
interface Watched<T> { isSettled: boolean; value?: T; error?: unknown }

/** Which port calls a faulty port hangs or fails. */
interface Fault { write?: 'hang'; exists?: 'hang' | 'fail'; now?: 'hang' | 'fail' }

/** A hold started unawaited, its holder holding the lock, and the work's held lock and its release. */
interface Hold<T> { outcome: Watched<HostLockOutcome<T>>; held: HeldLock; holder: FakeHolder; release: (value: T) => void }

/** The lock the direct tests hold. */
const lock = `${records}/locks/probe`
const source = `${records}/a`
const target = `${records}/a2`
const verifyLock = `${common}/working-agreement/locks/verify`
/** A request's answer deadline and request deadline, from its turn's start. */
const answerMs = 10000
const requestMs = 15000
/** A teardown's term deadline and kill deadline, from its start. */
const termMs = 5000
const killMs = 10000
/** The kill-group file a kill-group hold names, and the group id it holds. */
const groupFile = `${records}/run.log.pgid`
const group = '4242'
const changed = buildChangedCheckout()
const verifyFile = JSON.stringify({ always: [['check']] })

/**
 * Watches a promise without awaiting it, so a test reads its settled state after moving the clock.
 * @param promise - The call.
 * @returns Its state, updated as it settles.
 */
function watch<T>(promise: Promise<T>): Watched<T> {
  const watched: Watched<T> = { isSettled: false }
  promise.then(value => { Object.assign(watched, { isSettled: true, value }) }, (error: unknown) => { Object.assign(watched, { isSettled: true, error }) })
  return watched
}

/**
 * Names the class a watched call rejected with.
 * @param watched - The watched call.
 * @returns The class name, or none.
 */
const errorName = (watched: Watched<unknown>): string => watched.error instanceof Error ? watched.error.constructor.name : 'none'

/**
 * Reads the message a watched call rejected with.
 * @param watched - The watched call.
 * @returns The message, or an empty string.
 */
const errorText = (watched: Watched<unknown>): string => watched.error instanceof Error ? watched.error.message : ''

/**
 * Lists the request files the world holds.
 * @param world - The world.
 * @returns Their paths.
 */
const requests = (world: World): string[] => [...world.files.keys()].filter(path => /\.q\/\d+\.(?:mv|ln)$/.test(path))

/**
 * Tells whether a kill of a signal to a pid was run.
 * @param world - The world.
 * @param signal - The signal.
 * @param pid - The pid.
 * @returns Whether it was.
 */
const killed = (world: World, signal: 'TERM' | 'KILL', pid: number): boolean => world.runs.includes(`kill -${signal} ${pid}`)

/**
 * Tells whether any kill was run.
 * @param world - The world.
 * @returns Whether one was.
 */
const anyKill = (world: World): boolean => world.runs.some(run => run.startsWith('kill '))

/**
 * Creates a world with the source file, ready.
 * @param on - The test's hook registration.
 * @param options - Further world options.
 * @returns The world.
 */
async function arrange(on: On, options: Options = {}): Promise<World> {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, ...options })
  await world.ready
  world.files.set(source, 'a')
  return world
}

/**
 * Starts a hold whose work hands the held lock back and waits for its release, then lets it run until its holder holds the lock.
 * @param world - The world.
 * @param controls - The holder's controls.
 * @param options - The hold's options; renames by default.
 * @param port - The engine calls.
 * @returns The hold.
 */
async function hold<T = void>(world: World, controls: Partial<HolderControls> = {}, options: HostLockOptions = { renames: true }, port: EnginePort = createTestPort(world)): Promise<Hold<T>> {
  const gate: { held?: HeldLock; release?: (value: T) => void } = {}
  const released = new Promise<T>(resolve => { gate.release = resolve })
  world.hostLocks.next = controls
  const outcome = watch(withHostLock(port, lock, 'sid', async held => { gate.held = held; return released }, options))
  await world.clock.settle()
  const holder = world.hostLocks.holders.at(-1)
  if (!gate.held || !holder || !gate.release) throw new Error('the hold never held the lock')
  return { outcome, held: gate.held, holder, release: gate.release }
}

/**
 * Moves the clock a second at a time until a tool call settles, so a teardown that starts once the call's work ends meets its deadlines.
 * @param world - The world.
 * @param call - The tool call.
 * @returns The call's result text.
 */
async function stepUntil(world: World, call: Promise<{ result?: unknown }>): Promise<string> {
  const watched = watch(call)
  const step = async (left: number): Promise<void> => {
    if (watched.isSettled || !left) return
    await world.clock.advance(1000)
    await step(left - 1)
  }
  await step(60)
  return watched.isSettled ? String(watched.value?.result ?? watched.error) : 'not settled'
}

/**
 * Delivers a coordinator's cancel to unit 1's mailbox.
 * @param world - The world.
 */
function deliverCancel(world: World): void {
  world.files.set(`${mailBox(1)}/new/cancel-1.1.json`, JSON.stringify({ v: 2, id: 'cancel-1', kind: 'cancel', from: 'coordinator-coord', to: unitAt(1), issue: 1,
    in_reply_to: '', seq: 1, created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: 'Stop.', refs: [], author: 'agent', options: [] }))
}

/**
 * Builds a port whose fenced file calls and clock reads a test can hang or fail.
 * @param world - The world.
 * @param fault - Which call to hang or fail, read at each call, so a test can turn a fault on mid-hold.
 * @returns The port.
 */
function faultyPort(world: World, fault: Fault): EnginePort {
  const base = createTestPort(world)
  const isRequest = (path: string): boolean => /\.q\/\d+\.(?:mv|ln)$/.test(path)
  return { ...base,
    now: async () => fault.now === undefined ? base.now() : fault.now === 'hang' ? new Promise<never>(() => {}) : Promise.reject(new Error('the clock broke')),
    files: { ...base.files,
    write: async (path, text) => fault.write === 'hang' && isRequest(path) ? new Promise<never>(() => {}) : base.files.write(path, text),
    exists: async path => !isRequest(path) || fault.exists === undefined ? base.files.exists(path)
      : fault.exists === 'hang' ? new Promise<never>(() => {}) : Promise.reject(new Error('EIO: i/o error')) } }
}

// group: Answer bound
// contract: a fenced rename asked of a holder that never takes it is left pending until its answer deadline, then settles by its request deadline as never acted on, the holder SIGKILLed and its exit confirmed, the request removed
test('a stalled holder\'s rename settles by its deadline as never acted on', async (_$, on) => {
  const world = await arrange(on)
  const { outcome, held, holder, release } = await hold(world, { isTaking: false })
  const renamed = watch(held.rename(source, target))
  await world.clock.advance(answerMs - 1)
  expect(renamed.isSettled).toBe(false)
  expect(requests(world)).toHaveLength(1)
  expect(killed(world, 'KILL', holder.pid)).toBe(false)
  await world.clock.advance(requestMs - answerMs + 1)
  expect(renamed.isSettled).toBe(true)
  expect(errorName(renamed)).toBe('LostLockError')
  expect(killed(world, 'KILL', holder.pid)).toBe(true)
  expect(requests(world)).toEqual([])
  expect(world.files.get(source)).toBe('a')
  expect(world.files.has(target)).toBe(false)
  release()
  await world.clock.settle()
  expect(outcome.isSettled).toBe(true)
})

for (const kind of ['rename', 'link'] as const) {
  // contract: a holder that performed a rename or link and withholds its answer leaves it unknown by the request deadline, worded as not answered within 10 s, never as ended
  test(`a performed ${kind} whose answer is withheld is unknown by its deadline`, async (_$, on) => {
    const world = await arrange(on)
    const { held, release } = await hold(world, { answerAt: null })
    const asked = watch<unknown>(kind === 'rename' ? held.rename(source, target) : held.link(source, target))
    await world.clock.advance(requestMs)
    expect(asked.isSettled).toBe(true)
    expect(errorName(asked)).toBe(kind === 'rename' ? 'UnansweredRenameError' : 'UnansweredLinkError')
    expect(errorText(asked)).toMatch(new RegExp(`did not answer the ${kind === 'rename' ? 'rename' : 'creation'} of .* within 10 s, so whether it was written is unknown`))
    expect(errorText(asked)).not.toContain('ended before')
    expect(world.files.has(target)).toBe(true)
    release()
  })
}

for (const kind of ['rename', 'link'] as const) {
  // contract: an answer wait that fails before its 10 s deadline, after the holder performed the rename or link and withheld its answer, leaves it unknown at once, worded as the failed wait, never as 10 s passed
  test(`a failed answer wait on a performed ${kind} is worded as failed, not as elapsed`, async (_$, on) => {
    const world = await arrange(on)
    const base = createTestPort(world)
    const port: EnginePort = { ...base, clock: { ...base.clock, sleep: async (delayMs, signal) => delayMs !== answerMs ? base.clock.sleep(delayMs, signal)
      : base.clock.sleep(1000, signal).then(() => { throw new Error('the timer broke') }) } }
    const { held, release } = await hold(world, { answerAt: null }, { renames: true }, port)
    const asked = watch<unknown>(kind === 'rename' ? held.rename(source, target) : held.link(source, target))
    await world.clock.advance(1000)
    await world.clock.settle()
    expect(asked.isSettled).toBe(true)
    expect(errorName(asked)).toBe(kind === 'rename' ? 'UnansweredRenameError' : 'UnansweredLinkError')
    expect(errorText(asked)).toMatch(new RegExp(`^the wait for the lock holder's answer to the ${kind === 'rename' ? 'rename' : 'creation'} of .* failed before its 10 s deadline \\(the timer broke\\), so whether it was written is unknown$`))
    expect(errorText(asked)).not.toContain('within 10 s')
    expect(world.files.has(target)).toBe(true)
    release()
  })
}

// contract: an answer that comes after the answer deadline settles nothing: the request is judged by what was observed and never reads as renamed
test('an answer after the answer deadline settles nothing', async (_$, on) => {
  const world = await arrange(on)
  const { held, release } = await hold(world, { answerAt: answerMs + 1000, isKillIgnored: true })
  const renamed = watch(held.rename(source, target))
  await world.clock.advance(requestMs)
  expect(renamed.isSettled).toBe(true)
  expect(errorName(renamed)).toBe('UnansweredRenameError')
  release()
})

// contract: once a request timed out, a later request of the same hold is refused as never asked and writes no request file
test('a request after a timed-out one is lost and writes nothing', async (_$, on) => {
  const world = await arrange(on)
  const written: string[] = []
  const base = createTestPort(world)
  const port: EnginePort = { ...base, files: { ...base.files, write: async (path, text) => { written.push(path); await base.files.write(path, text) } } }
  const { held, release } = await hold(world, { isTaking: false, isKillIgnored: true }, { renames: true }, port)
  const first = watch(held.rename(source, target))
  await world.clock.advance(requestMs)
  expect(errorName(first)).toBe('UnansweredRenameError')
  const before = written.filter(path => /\.q\/\d+\.mv$/.test(path)).length
  const second = watch(held.rename(source, `${records}/a3`))
  await world.clock.settle()
  expect(errorName(second)).toBe('LostLockError')
  expect(written.filter(path => /\.q\/\d+\.mv$/.test(path))).toHaveLength(before)
  release()
})

// contract: a ping on a holder that never answers it resolves false by its request deadline
test('a ping on a stalled holder is false by its deadline', async (_$, on) => {
  const world = await arrange(on)
  const { held, release } = await hold(world, { isTaking: false })
  const pinged = watch(held.ping())
  await world.clock.advance(requestMs)
  expect(pinged).toEqual({ isSettled: true, value: false })
  release()
})

// contract: a request whose write never settles is unknown by its request deadline
test('a request whose write never settles is unknown by its deadline', async (_$, on) => {
  const world = await arrange(on)
  const { held, release } = await hold(world, {}, { renames: true }, faultyPort(world, { write: 'hang' }))
  const renamed = watch(held.rename(source, target))
  await world.clock.advance(requestMs)
  expect(renamed.isSettled).toBe(true)
  expect(errorName(renamed)).toBe('UnansweredRenameError')
  release()
})

// contract: an answer observed before the answer deadline settles the request as answered, with no kill run
test('an answer before the deadline renames with no kill', async (_$, on) => {
  const world = await arrange(on)
  const { held, release } = await hold(world, { answerAt: answerMs - 1 })
  const renamed = watch(held.rename(source, target))
  await world.clock.advance(answerMs - 1)
  expect(renamed).toEqual({ isSettled: true, value: undefined })
  expect(world.files.get(target)).toBe('a')
  expect(anyKill(world)).toBe(false)
  release()
})

// group: Confirmed exit and uncertain ends
// contract: a holder whose exit is confirmed while its kill runs, with the request present, never acted on it, whatever the kill answered
test('an exit confirmed while the kill runs is never acted on, whatever the kill answers', async (_$, on) => {
  const box: { holder?: FakeHolder } = {}
  const world = await arrange(on, { failRun: argv => {
    if (argv[0] !== 'kill') return undefined
    box.holder?.exit({ code: null, signal: 'SIGKILL' })
    return { exitCode: 1, stderr: 'kill: no such process' }
  } })
  const { held, holder, release } = await hold(world, { isTaking: false })
  box.holder = holder
  const renamed = watch(held.rename(source, target))
  await world.clock.advance(requestMs)
  expect(errorName(renamed)).toBe('LostLockError')
  release()
})

// contract: a stream pull that rejects before the answer deadline leaves the request unknown at once, worded as unreadable output, with no SIGKILL from the request
test('a stream failure before the deadline is unknown at once, never lost', async (_$, on) => {
  const world = await arrange(on)
  const { held, holder, release } = await hold(world, { isTaking: false })
  const renamed = watch(held.rename(source, target))
  await world.clock.settle()
  holder.failStream(new Error('pipe broke'))
  await world.clock.settle()
  expect(renamed.isSettled).toBe(true)
  expect(errorName(renamed)).toBe('UnansweredRenameError')
  expect(errorText(renamed)).toMatch(/output could not be read before it answered the rename of .* \(pipe broke\), so whether it was written is unknown/)
  expect(errorText(renamed)).not.toMatch(/ended|within/)
  expect(requests(world)).toHaveLength(1)
  expect(killed(world, 'KILL', holder.pid)).toBe(false)
  release()
})

for (const [name, fault] of [['non-zero', { exitCode: 1, stderr: 'denied' }], ['signalled', { signal: 'SIGSEGV' }], ['hung', { isHung: true }],
  ['unstartable', { isUnstartable: true }]] as const) {
  // contract: a SIGKILL run that fails, however, with no confirmed exit by the request deadline leaves the request unknown, even with it present
  test(`a ${name} kill with no confirmed exit leaves the request unknown`, async (_$, on) => {
    const world = await arrange(on, { failRun: argv => argv[0] === 'kill' ? fault : undefined })
    const { held, release } = await hold(world, { isTaking: false })
    const renamed = watch(held.rename(source, target))
    await world.clock.advance(requestMs)
    expect(renamed.isSettled).toBe(true)
    expect(errorName(renamed)).toBe('UnansweredRenameError')
    expect(requests(world)).toHaveLength(1)
    release()
  })
}

// contract: a holder SIGKILL does not end leaves its request unknown by the request deadline, and its hold settles then, the teardown sending no further signal
test('a holder that ignores SIGKILL is unknown by the deadline and its hold settles then', async (_$, on) => {
  const world = await arrange(on)
  world.hostLocks.next = { isTaking: false, isKillIgnored: true }
  const box: { error?: unknown } = {}
  const outcome = watch(withHostLock(createTestPort(world), lock, 'sid', held => held.rename(source, target).catch((error: unknown) => { box.error = error }), { renames: true }))
  await world.clock.settle()
  const holder = world.hostLocks.holders.at(-1)
  await world.clock.advance(requestMs)
  expect(outcome.isSettled).toBe(true)
  expect(box.error instanceof Error ? box.error.constructor.name : 'none').toBe('UnansweredRenameError')
  expect(killed(world, 'TERM', holder?.pid ?? 0)).toBe(false)
})

// contract: a holder whose exit is confirmed before the answer deadline with its request present settles as never acted on at once, never waiting on the request's removal
test('a confirmed exit settles as lost at once, not waiting on a hung removal', async (_$, on) => {
  const world = await arrange(on, { failRun: argv => argv[0] === 'rm' ? { isHung: true } : undefined })
  const { held, holder, release } = await hold(world, { isTaking: false })
  const renamed = watch(held.rename(source, target))
  await world.clock.advance(3000)
  holder.exit({ code: 1, signal: null })
  await world.clock.settle()
  expect(renamed.isSettled).toBe(true)
  expect(errorName(renamed)).toBe('LostLockError')
  release()
})

// contract: a presence read that never settles leaves the request unknown by the request deadline
test('a presence read that never settles is unknown by the deadline', async (_$, on) => {
  const world = await arrange(on)
  const { held, release } = await hold(world, { isTaking: false }, { renames: true }, faultyPort(world, { exists: 'hang' }))
  const renamed = watch(held.rename(source, target))
  await world.clock.advance(requestMs)
  expect(renamed.isSettled).toBe(true)
  expect(errorName(renamed)).toBe('UnansweredRenameError')
  release()
})

// contract: a holder whose exit is confirmed before the answer deadline, its request present, never acted on it, and no kill is run
test('an exit confirmed before the deadline is lost with no kill', async (_$, on) => {
  const world = await arrange(on)
  const { held, holder, release } = await hold(world, { isTaking: false })
  const renamed = watch(held.rename(source, target))
  await world.clock.settle()
  holder.exit({ code: 1, signal: null })
  await world.clock.settle()
  expect(errorName(renamed)).toBe('LostLockError')
  expect(anyKill(world)).toBe(false)
  release()
})

// contract: a confirmed exit whose presence read rejects leaves the request unknown, worded as the holder ended before it answered
test('a confirmed exit with an unreadable request is unknown, worded as ended', async (_$, on) => {
  const world = await arrange(on)
  const { held, holder, release } = await hold(world, { isTaking: false }, { renames: true }, faultyPort(world, { exists: 'fail' }))
  const renamed = watch(held.rename(source, target))
  await world.clock.settle()
  holder.exit({ code: 1, signal: null })
  await world.clock.settle()
  expect(errorName(renamed)).toBe('UnansweredRenameError')
  expect(errorText(renamed)).toContain('ended before it answered the rename of')
  release()
})

// group: Teardown
// contract: a hold that ends before its holder announced a pid settles by the term deadline with no kill run, closing a holder that ignores the close unawaited
test('a hold that ends before any pid settles by the term deadline with no kill', async (_$, on) => {
  const world = await arrange(on)
  world.hostLocks.next = { pidAt: null, isCloseIgnored: true }
  const control = new AbortController()
  const outcome = watch(withHostLock(createTestPort(world), lock, 'sid', async () => 'never', { signal: control.signal }))
  await world.clock.settle()
  control.abort()
  await world.clock.advance(termMs)
  expect(outcome).toEqual({ isSettled: true, value: { kind: 'cancelled' } })
  expect(anyKill(world)).toBe(false)
})

for (const isKillIgnored of [false, true]) {
  // contract: a holder with no kill group that ignores SIGTERM and the close is SIGKILLed after the term deadline, and the hold returns its work's value by the kill deadline; one that ignores SIGKILL too still settles then, its stream closed unawaited
  test(`a holder that ignores SIGTERM and the close${isKillIgnored ? ' and SIGKILL' : ''} settles by the kill deadline`, async (_$, on) => {
    const world = await arrange(on)
    const { outcome, holder, release } = await hold<string>(world, { isTermIgnored: true, isCloseIgnored: true, isKillIgnored }, {})
    release('value')
    await world.clock.advance(termMs - 1)
    expect(killed(world, 'KILL', holder.pid)).toBe(false)
    await world.clock.advance(killMs - termMs + 1)
    expect(killed(world, 'KILL', holder.pid)).toBe(true)
    expect(outcome).toEqual({ isSettled: true, value: { kind: 'done', value: 'value' } })
    expect(holder.wasClosed()).toBe(true)
    expect(holder.isEnded()).toBe(!isKillIgnored)
  })
}

// contract: a pid announced just before the term deadline, with SIGTERM and the close ignored, is sent SIGTERM and SIGKILL and settles by the kill deadline
test('a pid announced just before the term deadline is still killed by the kill deadline', async (_$, on) => {
  const world = await arrange(on)
  world.hostLocks.next = { pidAt: termMs - 1, isTermIgnored: true, isCloseIgnored: true }
  const control = new AbortController()
  const outcome = watch(withHostLock(createTestPort(world), lock, 'sid', async () => 'never', { signal: control.signal }))
  await world.clock.settle()
  control.abort()
  await world.clock.advance(killMs)
  const holder = world.hostLocks.holders.at(-1)
  expect(outcome).toEqual({ isSettled: true, value: { kind: 'cancelled' } })
  expect(killed(world, 'TERM', holder?.pid ?? 0)).toBe(true)
  expect(killed(world, 'KILL', holder?.pid ?? 0)).toBe(true)
})

// contract: a kill-group holder whose cleanup has not finished is retained by the term deadline, never SIGKILLed or closed, and keeps the lock, so a second hold meets its own deadline
test('a kill-group holder whose cleanup has not finished is retained, keeping the lock', async (_$, on) => {
  const world = await arrange(on)
  world.files.set(groupFile, `${group}\n`)
  const { outcome, holder, release } = await hold<string>(world, { isGroupPending: true }, { killGroup: groupFile })
  release('value')
  await world.clock.advance(termMs)
  expect(outcome).toEqual({ isSettled: true, value: { kind: 'done', value: 'value', retained: { lock, pid: holder.pid, group } } })
  expect(killed(world, 'KILL', holder.pid)).toBe(false)
  expect(holder.wasClosed()).toBe(false)
  expect(world.hostLocks.queues.get(lock)?.[0]?.isLocked).toBe(true)
  world.hostLocks.next = {}
  const second = watch(withHostLock(createTestPort(world), lock, 'other', async () => 'held', { deadline: world.clock.now() + 2000 }))
  await world.clock.advance(3000)
  expect(second.value?.kind).toBe('timeout')
})

// contract: a kill-group holder whose pull rejected is retained by the term deadline, never SIGKILLed or closed
test('a kill-group holder whose stream failed is retained', async (_$, on) => {
  const world = await arrange(on)
  world.files.set(groupFile, group)
  const { outcome, holder, release } = await hold<string>(world, { isGroupPending: true }, { killGroup: groupFile })
  holder.failStream(new Error('pipe broke'))
  await world.clock.settle()
  release('value')
  await world.clock.advance(termMs)
  expect(outcome.value?.retained).toEqual({ lock, pid: holder.pid, group })
  expect(killed(world, 'KILL', holder.pid)).toBe(false)
  expect(holder.wasClosed()).toBe(false)
})

// contract: a retained hold whose kill-group file cannot be read by the term deadline names its group unreadable, and still settles by then
test('a retained hold whose group file read hangs names the group unreadable by the term deadline', async (_$, on) => {
  const world = await arrange(on)
  const base = createTestPort(world)
  const port: EnginePort = { ...base, files: { ...base.files, read: async path => path === groupFile ? new Promise<never>(() => {}) : base.files.read(path) } }
  const { outcome, holder, release } = await hold<string>(world, { isGroupPending: true }, { killGroup: groupFile }, port)
  release('value')
  await world.clock.advance(termMs)
  expect(outcome.value?.retained).toEqual({ lock, pid: holder.pid, group: 'unreadable' })
})

for (const invalid of ['0', '1']) {
  // contract: a retained hold whose kill-group file names a group id the holder's cleanup would refuse names its group unreadable, never a group a recovery could signal
  test(`a retained hold whose kill-group file names group ${invalid} names it unreadable`, async (_$, on) => {
    const world = await arrange(on)
    world.files.set(groupFile, `${invalid}\n`)
    world.hostLocks.next = { isGroupPending: true }
    const thrown = watch(withHostLock(createTestPort(world), lock, 'sid', async () => { throw new Error('the work broke') }, { killGroup: groupFile }))
    await world.clock.advance(termMs)
    expect(thrown.error instanceof RetainedHoldError ? thrown.error.retained.group : 'none').toBe('unreadable')
    expect(errorText(thrown)).toMatch(/may still be held; group unreadable\. /)
  })
}

// contract: a retained hold is carried on every outcome kind, the work's rejection rethrown with the retained hold and its original cause
test('a retained hold is carried on every outcome and on a thrown work', async (_$, on) => {
  const world = await arrange(on)
  world.files.set(groupFile, group)
  const pending: Partial<HolderControls> = { isGroupPending: true }
  const outcomes: Watched<HostLockOutcome<string>>[] = []
  world.hostLocks.seed(lock, 'other/0')
  world.hostLocks.next = pending
  const control = new AbortController()
  outcomes.push(watch(withHostLock(createTestPort(world), lock, 'sid', async () => 'x', { killGroup: groupFile, signal: control.signal })))
  await world.clock.settle()
  control.abort()
  outcomes.push(watch(withHostLock(createTestPort(world), lock, 'sid', async () => 'x', { killGroup: groupFile, deadline: world.clock.now() + 1000 })))
  await world.clock.advance(2000)
  outcomes.push(watch(withHostLock(createTestPort(world), lock, 'sid', async () => 'x', { killGroup: groupFile })))
  await world.clock.settle()
  world.hostLocks.holders.at(-1)?.failStream(new Error('pipe broke'))
  await world.clock.advance(termMs)
  expect(outcomes.map(each => [each.value?.kind, each.value?.retained?.group])).toEqual([['cancelled', group], ['timeout', group], ['failed', group]])
  world.hostLocks.queues.set(lock, [])
  const thrown = watch(withHostLock(createTestPort(world), lock, 'sid', async () => { throw new Error('the work broke') }, { killGroup: groupFile }))
  await world.clock.advance(termMs)
  expect(thrown.error instanceof RetainedHoldError).toBe(true)
  expect(thrown.error instanceof RetainedHoldError ? [(thrown.error.cause as Error).message, thrown.error.retained.group] : []).toEqual(['the work broke', group])
  expect(errorText(thrown)).toMatch(/^the work broke\nholder \d+ was not confirmed ended; .* may still be held; group 4242\. .*known-limits\.md/)
})

// contract: a stalled holder that renames and runs a kill group leaves the request unknown by its deadline with no SIGKILL, and its teardown retains it by the term deadline from its start
test('a stalled kill-group holder\'s request is unknown with no SIGKILL, then retained', async (_$, on) => {
  const world = await arrange(on)
  world.files.set(groupFile, group)
  world.hostLocks.next = { isTaking: false, isGroupPending: true }
  const box: { error?: unknown } = {}
  const outcome = watch(withHostLock(createTestPort(world), lock, 'sid', held => held.rename(source, target).catch((error: unknown) => { box.error = error }),
    { renames: true, killGroup: groupFile }))
  await world.clock.settle()
  const holder = world.hostLocks.holders.at(-1)
  await world.clock.advance(requestMs)
  expect(box.error instanceof Error ? box.error.constructor.name : 'none').toBe('UnansweredRenameError')
  expect(outcome.isSettled).toBe(false)
  await world.clock.advance(termMs)
  expect(outcome.value?.retained?.pid).toBe(holder?.pid)
  expect(killed(world, 'KILL', holder?.pid ?? 0)).toBe(false)
})

// contract: a request queued behind a slow but healthy one is still pending, unkilled, past the deadlines it would have had from its enqueueing, and is answered in its own window from its turn
test('a request queued behind a slow one keeps its window from its own turn', async (_$, on) => {
  const world = await arrange(on)
  world.files.set(`${records}/b`, 'b')
  const turnStart = answerMs - 2000
  const base = createTestPort(world)
  // why: the second request's answer is set late in its own window as its request is written, so the first's already-due answer time never answers it.
  const port: EnginePort = { ...base, files: { ...base.files, write: async (path, text) => {
    const holder = world.hostLocks.holders.at(-1)
    if (holder && path.endsWith('.mv') && text.startsWith(`${records}/b\n`)) holder.controls.answerAt = turnStart + answerMs - 1
    await base.files.write(path, text)
  } } }
  const { held, release } = await hold(world, { answerAt: turnStart }, { renames: true }, port)
  const first = watch(held.rename(source, target))
  const second = watch(held.rename(`${records}/b`, `${records}/b2`))
  await world.clock.advance(turnStart)
  expect(first).toEqual({ isSettled: true, value: undefined })
  await world.clock.advance(requestMs - turnStart)
  expect(second.isSettled).toBe(false)
  expect(anyKill(world)).toBe(false)
  await world.clock.advance(turnStart + answerMs - 1 - requestMs)
  expect(second).toEqual({ isSettled: true, value: undefined })
  expect(world.files.get(`${records}/b2`)).toBe('b')
  expect(anyKill(world)).toBe(false)
  release()
})

// contract: a holder whose exit is confirmed after SIGTERM is never sent SIGKILL
test('a holder that ends on SIGTERM gets no SIGKILL', async (_$, on) => {
  const world = await arrange(on)
  const { outcome, holder, release } = await hold(world, { isCloseIgnored: true }, {})
  release()
  await world.clock.advance(killMs)
  expect(outcome.value?.kind).toBe('done')
  expect(killed(world, 'TERM', holder.pid)).toBe(true)
  expect(killed(world, 'KILL', holder.pid)).toBe(false)
})

// contract: a holder whose exit is confirmed before the teardown starts is sent no signal at all
test('a holder already ended gets no signal', async (_$, on) => {
  const world = await arrange(on)
  const { outcome, holder, release } = await hold(world, {}, {})
  holder.exit({ code: 1, signal: null })
  await world.clock.settle()
  release()
  await world.clock.settle()
  expect(outcome.value?.kind).toBe('done')
  expect(anyKill(world)).toBe(false)
})

// contract: a holder that ignores its close keeps the lock until a signal it heeds or its exit ends it
test('an ignored close keeps the lock until the holder ends', async (_$, on) => {
  const world = await arrange(on)
  const { outcome, holder, release } = await hold(world, { isCloseIgnored: true, isTermIgnored: true, isKillIgnored: true }, {})
  release()
  await world.clock.advance(killMs)
  expect(outcome.value?.kind).toBe('done')
  expect(holder.wasClosed()).toBe(true)
  expect(world.hostLocks.queues.get(lock)?.map(ticket => ticket.isLocked)).toEqual([true])
  holder.exit({ code: null, signal: 'SIGKILL' })
  await world.clock.settle()
  expect(world.hostLocks.queues.get(lock)).toEqual([])
})

for (const mode of ['hang', 'fail'] as const) {
  const fault = mode === 'hang' ? 'never settles' : 'rejects'
  // contract: a stalled holder's request whose clock read never settles or rejects once its turn began still settles by its request deadline as never acted on, the holder SIGKILLed, and its hold settles
  test(`a request expiry whose clock read ${fault} still settles by its deadline`, async (_$, on) => {
    const world = await arrange(on)
    const faults: Fault = {}
    const { outcome, held, holder, release } = await hold(world, { isTaking: false }, { renames: true }, faultyPort(world, faults))
    const renamed = watch(held.rename(source, target))
    await world.clock.settle()
    faults.now = mode
    await world.clock.advance(requestMs)
    expect(renamed.isSettled).toBe(true)
    expect(errorName(renamed)).toBe('LostLockError')
    expect(killed(world, 'KILL', holder.pid)).toBe(true)
    expect(world.files.get(source)).toBe('a')
    release()
    await world.clock.advance(killMs)
    expect(outcome.isSettled).toBe(true)
  })

  // contract: a holder whose exit is confirmed with its request present, while the clock read never settles or rejects, settles as never acted on at once
  test(`a presence cleanup whose clock read ${fault} settles as lost at once`, async (_$, on) => {
    const world = await arrange(on)
    const faults: Fault = {}
    const { held, holder, release } = await hold(world, { isTaking: false }, { renames: true }, faultyPort(world, faults))
    const renamed = watch(held.rename(source, target))
    await world.clock.settle()
    faults.now = mode
    holder.exit({ code: 1, signal: null })
    await world.clock.settle()
    expect(renamed.isSettled).toBe(true)
    expect(errorName(renamed)).toBe('LostLockError')
    release()
  })

  for (const phase of ['term', 'kill'] as const) {
    // contract: a teardown whose clock read never settles or rejects from its term or its kill phase on still SIGKILLs a holder that ignores SIGTERM and the close, and returns the work's value by the kill deadline
    test(`a teardown whose clock read ${fault} in its ${phase} phase still settles by the kill deadline`, async (_$, on) => {
      const world = await arrange(on)
      const faults: Fault = {}
      const { outcome, holder, release } = await hold<string>(world, { isTermIgnored: true, isCloseIgnored: true }, {}, faultyPort(world, faults))
      if (phase === 'term') faults.now = mode
      release('value')
      await world.clock.settle()
      faults.now = mode
      await world.clock.advance(killMs)
      expect(killed(world, 'KILL', holder.pid)).toBe(true)
      expect(outcome).toEqual({ isSettled: true, value: { kind: 'done', value: 'value' } })
    })
  }
}

// group: Healthy paths
// contract: two requests on a healthy holder, the second asked once the clock passed the first's former deadline, are both answered with no kill run
test('two requests on a healthy holder are both answered, with no kill', async (_$, on) => {
  const world = await arrange(on)
  world.files.set(`${records}/b`, 'b')
  const { held, release } = await hold(world)
  await held.rename(source, target)
  await world.clock.advance(requestMs + 1000)
  await held.rename(`${records}/b`, `${records}/b2`)
  expect([world.files.get(target), world.files.get(`${records}/b2`)]).toEqual(['a', 'b'])
  expect(anyKill(world)).toBe(false)
  release()
})

// group: Retained hold through the tools
// contract: a Verify whose kill-group holder is retained says so on its result, with the group its kill-group file named and the recovery's pointer
test('a Verify with a retained holder names it on its result', async ($, on) => {
  const world = createWorld(on, { ...changed }, { verifyFile, approvedConfig: verifyFile, afterSpawn: () => {
    const holder = world.hostLocks.holders.find(each => each.lock === verifyLock)
    const file = holder?.argv[holder.argv.indexOf('--kill-group') + 1]
    if (file) world.files.set(file, `${group}\n`)
  } })
  world.hostLocks.next = { isGroupPending: true }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__verify' }))
  const holder = world.hostLocks.holders.find(each => each.lock === verifyLock)
  expect(result).toContain('Verify passed')
  expect(result).toContain(`holder ${holder?.pid ?? 0} was not confirmed ended; ${verifyLock} may still be held; group ${group}`)
  expect(result).toContain('known-limits.md')
})

// contract: a Verify stopped by a cancel during its CI wait, its holder retained, says both
test('a Verify cancelled during its work with a retained holder says both', async ($, on) => {
  const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
  const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }], herdrEnv: inside })
  seedDelegation(world, 'coord', [1])
  world.hostLocks.next = { isGroupPending: true }
  const run = $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await world.clock.settle()
  deliverCancel(world)
  await world.clock.advance(1000)
  await world.clock.advance(termMs)
  const result = (await run).result ?? ''
  expect(result).toContain('Stopped waiting for CI: cancel cancel-1')
  expect(result).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group unreadable/)
})

// contract: a Verify whose held work throws, its holder retained, carries the work's error and the retained hold
test('a Verify whose work throws with a retained holder carries both', async ($, on) => {
  const config = JSON.stringify({ always: [['check']], waitForCiLabels: ['home'] })
  const world = createWorld(on, { ...changed }, { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }],
    failRun: argv => argv[0] === 'mv' && argv.at(-1)?.endsWith('/locks/verify.ci') ? { exitCode: 1, stderr: 'mv: the marker broke' } : undefined })
  world.hostLocks.next = { isGroupPending: true }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__verify' }))
  expect(result).toContain('the marker broke')
  expect(result).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group unreadable/)
})

// contract: a Verify stopped by a cancel in the queue, before its holder held the lock, with that holder retained, says both
test('a Verify stopped in the queue with a retained holder says both', async ($, on) => {
  const world = createWorld(on, { ...changed }, { verifyFile, approvedConfig: verifyFile, herdrEnv: inside })
  seedDelegation(world, 'coord', [1])
  seedVerifyHolder(world)
  world.hostLocks.next = { isGroupPending: true }
  const run = $.tool.call({ tool: 'mcp__working-agreement__verify' })
  await world.clock.settle()
  deliverCancel(world)
  await world.clock.advance(1000)
  await world.clock.advance(termMs)
  const result = (await run).result ?? ''
  expect(result).toContain('Stopped waiting for the Verify queue: cancel cancel-1')
  expect(result).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group unreadable/)
})

// contract: a Run whose kill-group holder is retained says so on its result
test('a Run with a retained holder names it on its result', async ($, on) => {
  const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7 })
  world.hostLocks.next = { isGroupPending: true }
  expect(await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] }))).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group /)
})

// contract: a merge gate whose kill-group holder is retained says so in its outcome
test('a merge gate with a retained holder names it in its outcome', async ($, on) => {
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, herdrEnv: inside })
  await seedDelegatedChild(world)
  world.hostLocks.next = { isGroupPending: true }
  await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  const settled = await driveKitGate($, world)
  expect(settled?.outcome?.text).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group /)
})

// contract: a Run whose dispatch throws under the lock with its holder retained carries the dispatch's failure and the retained hold
test('a Run whose dispatch throws with a retained holder carries both', async ($, on) => {
  const checkout = { branch: 'fix', isDirty: true, tree: 'red' }
  const world = createWorld(on, checkout, { session: { flow: 'fix' }, spawnCode: 7, afterSpawn: () => { checkout.tree = 'after' },
    failRun: argv => argv.includes('--name-only') ? { exitCode: 128, stderr: 'bad object' } : undefined })
  world.hostLocks.next = { isGroupPending: true }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] }))
  expect(result).toContain('Run stopped: its dispatch failed, after the command started')
  expect(result).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group /)
})

// contract: a Run whose queue wait failed before its holder held the lock, with that holder retained, says both
test('a Run whose queue wait failed with a retained holder says both', async ($, on) => {
  const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7 })
  seedVerifyHolder(world)
  world.hostLocks.next = { isGroupPending: true }
  const run = watch($.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] }))
  await world.clock.settle()
  world.hostLocks.holders.find(each => each.lock === verifyLock)?.failStream(new Error('pipe broke'))
  await world.clock.advance(termMs)
  const result = String(run.value?.result ?? run.error)
  expect(result).toContain('Run could not queue: ')
  expect(result).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group /)
})

// contract: a Run that timed out in the queue, its holder retained, says both
test('a Run that timed out in the queue with a retained holder says both', async ($, on) => {
  const config = JSON.stringify({ always: [['./check']], timeoutMinutes: 0.01 })
  const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: { flow: 'fix' }, spawnCode: 7, verifyFile: config, approvedConfig: config })
  seedVerifyHolder(world)
  world.hostLocks.next = { isGroupPending: true }
  const result = await stepUntil(world, $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] }))
  expect(result).toContain('Run queued, timed out after 0.01 min')
  expect(result).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group /)
})

for (const [name, isQueued, options, act, expected] of [
  ['could not queue', true, {}, (world: World) => { world.hostLocks.holders.find(each => each.lock === verifyLock)?.failStream(new Error('pipe broke')) }, 'Verify of the merged tree could not queue: '],
  ['was cancelled in the queue', true, {}, (_world: World, control: AbortController) => { control.abort() }, 'Verify of the merged tree cancelled in the queue'],
  ['timed out in the queue', true, {}, () => {}, 'Verify of the merged tree timed out after 30 min in the queue'],
  ['threw under the lock', false, { spawnStart: 'fork-fails' }, () => {}, 'the gate did not finish (fork failed: resource temporarily unavailable)'],
] as const) {
  // contract: a merge gate whose queue wait failed, was cancelled or timed out, or whose held work threw, with its holder retained, says both in its outcome
  test(`a merge gate that ${name} with a retained holder says both`, async (_$, on) => {
    const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, herdrEnv: inside, ...options })
    await seedDelegatedChild(world)
    if (isQueued) seedVerifyHolder(world)
    world.hostLocks.next = { isGroupPending: true }
    const port = createTestPort(world)
    await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
    // why: a gate's run watches the load's control from its start, so a control of the test's own stands in for it, and the load's is put back at once.
    const control = new AbortController()
    const kept = gateLoad.control
    gateLoad.control = control
    try { await tickMergeGates(port) } finally { gateLoad.control = kept }
    await world.clock.settle()
    act(world, control)
    const text = (await driveDirectGate(world, port))?.outcome?.text ?? 'not settled'
    expect(text).toContain(expected)
    expect(text).toMatch(/holder \d+ was not confirmed ended; .*locks\/verify may still be held; group /)
  })
}
