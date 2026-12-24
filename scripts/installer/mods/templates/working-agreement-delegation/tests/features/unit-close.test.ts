import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { callModTool, holdSpawnLock, inside, readPromptContext, settleWhileClockRuns } from '../support/helpers'
import { driveKitGate, mergeThroughGate } from '../support/gates'
import { createHerdr } from '../support/herdr'
import type { HerdrHost, HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { coveredSkips, gatedCheckout, gateOptions, seedDelegatedChild, seedTwoChildren, seedUnit, tipA, tipB, twoChildren } from '../support/parallel-worktrees'
import { reportStalledUnits } from '../../hooks/core/liveness'
import { closeIdleUnits } from '../../hooks/core/unit-close'
import { exitWaitMs, tickMs } from '../../hooks/core/timing'
import { buildStat, coordinatorHost, createGate, createTestPort, createWorld, records, root, scopeFile, testEpoch, makeUnitBoxes, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'
import { mailBox, unitAt } from '../support/mail'
import { createModuleHarness, reloadModule } from '../support/reload'
import { reports } from '../support/liveness-lifecycle'

const childProcess = { pid: 300, pidStart: '8000' }

/**
 * Creates a coordinator inside herdr that delegates the finished child `a` (issue 2), whose session runs in workspace w2 on /a.
 * @param on - The test's hook registration.
 * @param unit - The child's workspace fields; a label other than the spawn label stands for a session spawn did not open.
 * @param isSpawned - Whether spawn recorded starting issue 2's session.
 * @param live - The checkout.
 * @param options - World options added to the defaults, such as a change while the gating Verify runs.
 * @returns The world and the workspaces.
 */
async function arrange(on: Parameters<typeof createWorld>[0], unit: Partial<HerdrWorkspace> = {}, isSpawned = true, live = gatedCheckout(), options: Options = {}): Promise<{ world: World; workspaces: HerdrWorkspace[] }> {
  const workspaces: HerdrWorkspace[] = [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' }, ...unit }]
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, herdrEnv: inside, herdrReply: createHerdr({ workspaces }), ...options })
  await seedDelegatedChild(world)
  if (isSpawned) {
    world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child', path: '/a' }))
    makeUnitBoxes(world, 2)
  }
  return { world, workspaces }
}

/**
 * Starts the child's session process, recorded as its mod records it, under the session id its spawn record names.
 * @param world - The world.
 */
function startChildProcess(world: World): void {
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child', path: '/a' }))
  makeUnitBoxes(world, 2)
  seedHostRecord(world, 'child', JSON.stringify({ ...coordinatorHost, ...childProcess }))
  world.files.set(`/proc/${childProcess.pid}/stat`, buildStat(childProcess.pid, childProcess.pidStart))
}

/**
 * Lists the workspace closes a world asked herdr for.
 * @param world - The world.
 * @returns The command lines.
 */
const closes = (world: World): string[] => world.herdrCalls.map(call => call.argv.join(' ')).filter(line => line.startsWith('herdr workspace close'))

test('merge_child closes the idle child\'s spawned workspace, keeping its worktree, branch and records, and says so', async ($, on) => {
  const { world, workspaces } = await arrange(on)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged).toEqual({ text: expect.stringContaining('#2\'s session is closed; its worktree, branch and records stay, and spawn 2 resumes it.'), isError: false })
  expect(closes(world)).toEqual(['herdr workspace close w2'])
  expect(workspaces).toEqual([])
  expect(world.herdrCalls.some(call => call.argv.includes('remove'))).toBe(false)
  expect(world.files.has(`${records}/spawn/2.json`)).toBe(true)
  expect(world.files.has(`${records}/s/child.json`)).toBe(true)
})

// contract: another unit's unreadable spawn record leaves this unit's close unaffected: only that other unit is unlisted
test('merge_child closes the idle child while another unit\'s spawn record is unreadable', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/spawn/9.json`, '{not json')
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged).toEqual({ text: expect.stringContaining('#2\'s session is closed'), isError: false })
  expect(closes(world)).toEqual(['herdr workspace close w2'])
})

// contract: merge_child never closes one of two units the host lists for the integrated child: both are named, no workspace close runs, and the start assignment it closed is still named; the answer gives closing the stray one as its one next step
test('merge_child closes no workspace of a child the host lists twice, naming both and one next step', async ($, on) => {
  const { world, workspaces } = await arrange(on)
  const [first] = workspaces
  if (!first) throw new Error('the child has no workspace')
  workspaces.push({ ...first, id: 'w3' })
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, assignId: 'a1', sessionId: 'child', path: '/a' }))
  makeUnitBoxes(world, 2)
  const assign = { v: 2, id: 'a1', kind: 'assign', from: 'coordinator-sid', to: unitAt(2), issue: 2, in_reply_to: '', seq: 1, created_at: '2026-01-01T00:00:00.000Z',
    expects: '', attempt: 1, body: 'Work on issue #2.', refs: [], author: 'agent', options: [] }
  world.files.set(`${mailBox(2)}/cur/a1.1.json`, JSON.stringify(assign))
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('two units of #2 are listed: `herdr workspace close w2`, `herdr workspace close w3`; close the stray one.')
  expect(merged.text).not.toContain('the unit host\'s list of units')
  expect(merged.text).toContain('#2\'s start assignment (message a1) is closed: integrated without a done.')
  expect(merged.text).not.toContain('retire')
  expect(world.runs.filter(run => run.startsWith('herdr workspace close'))).toEqual([])
})

// contract: merge_child answers that the integrated child's session is closed only once herdr no longer lists its workspace
test('merge_child answers closed only after herdr stops listing the closed workspace', async ($, on) => {
  const held: { world?: World } = {}
  const closing = createGate()
  const workspaces: HerdrWorkspace[] = [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }]
  // why: herdr answers the close at once and its agent goes with it, but its listing drops the workspace only two seconds later.
  const onClose = (): void => {
    delete workspaces[0]?.agent
    closing.open()
    void held.world?.clock.sleep(2000).then(() => { workspaces.splice(0) })
  }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr({ workspaces, isCloseIgnored: true, onClose }) })
  held.world = world
  const answer: { merged?: Awaited<ReturnType<typeof mergeThroughGate>>; isListed?: boolean } = {}
  const merging = mergeThroughGate($, world, { child: 'a', tip: tipA }).then(merged => { Object.assign(answer, { merged, isListed: workspaces.length > 0 }) })
  await closing.promise
  // why: settle, then step the clock, as the gate driver does, so the answer is observed between the close and the drop.
  const steps = async (left: number): Promise<void> => {
    if (!left) return
    await world.clock.settle()
    await world.clock.advance(250)
    await world.clock.settle()
    await steps(left - 1)
  }
  await steps(4)
  expect(answer.merged).toBeUndefined()
  expect(workspaces.map(each => each.id)).toEqual(['w2'])
  await steps(8)
  await merging
  expect(answer.merged?.text).toContain('#2\'s session is closed')
  expect(answer.isListed).toBe(false)
})

/**
 * Steps the world's clock, settling before and after each step, as the gate driver does.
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
 * Reads the dispatched close an issue's spawn record carries.
 * @param world - The world.
 * @param issue - The issue.
 * @returns The field as written, or undefined.
 */
const readDispatched = (world: World, issue = 2): unknown => (JSON.parse(world.files.get(`${records}/spawn/${issue}.json`) ?? '{}') as { closeDispatched?: unknown }).closeDispatched

// contract: a workspace still listed when the close's deadline passes leaves the close unconfirmed, stopped, with its dispatched close kept and merge_child named as its retry
test('merge_child answers a close still listed at its deadline as unconfirmed and keeps the dispatched close', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }]
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr({ workspaces, isCloseIgnored: true }) })
  const answer: { text?: string } = {}
  answer.text = (await mergeThroughGate($, world, { child: 'a', tip: tipA }, call => settleWhileClockRuns(world, call))).text
  expect(answer.text).toContain('#2\'s close is unconfirmed since')
  expect(answer.text).toContain('run merge_child for #2\'s branch again')
  expect(readDispatched(world)).toEqual({ since: expect.any(String), handle: 'workspace:w2', origin: 'merge' })
})

// contract: a close herdr answers 25 s after it is sent, whose workspace leaves the listing at 29.9 s, is confirmed by the listing read at its deadline, and no pause of its wait ends past that deadline
test('merge_child confirms a close whose workspace goes just before its deadline, each pause cut to the time left', async ($, on) => {
  const box: { world?: World } = {}
  const workspaces = listedChild()
  const seen: { sentAt?: number; sleeps: { at: number; ms: number }[]; reads: number[] } = { sleeps: [], reads: [] }
  const beforeRun: Options['beforeRun'] = argv => {
    const at = box.world?.clock.now() ?? 0
    const line = argv.join(' ')
    if (line.startsWith('herdr workspace close')) seen.sentAt = at
    if (seen.sentAt === undefined) return
    if (argv[0] === 'sleep') seen.sleeps.push({ at, ms: Number(argv[1]) * 1000 })
    if (line.startsWith('herdr workspace list')) seen.reads.push(at)
  }
  // why: herdr answers 25.2 s after the close is sent, off the wait's 0.5 s grid, so only a pause cut to the time left lands on the deadline; the listing drops the workspace at 29.9 s.
  const onClose = (): void => { void box.world?.clock.sleep(29_900 - 25_200).then(() => { workspaces.splice(0) }) }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr({ workspaces, isCloseIgnored: true, onClose }),
    herdrDelayMs: args => args[0] === 'workspace' && args[1] === 'close' ? 25_200 : 0, beforeRun })
  box.world = world
  const text = await mergeStepping($, world)
  expect(text).toContain('#2\'s session is closed')
  expect(readDispatched(world)).toBeUndefined()
  const deadline = (seen.sentAt ?? Number.NaN) + exitWaitMs
  expect(seen.sleeps.length).toBeGreaterThan(0)
  expect(seen.sleeps.filter(each => each.at + each.ms > deadline)).toEqual([])
  expect(seen.sleeps.at(-1)?.ms).toBeLessThan(500)
  expect(seen.reads.filter(at => at < deadline).length).toBeGreaterThan(0)
  expect(seen.reads.find(at => at >= (seen.sentAt ?? 0) + 29_900)).toBe(deadline)
})

// contract: a workspace close herdr answers with a failure is still a dispatch, confirmed once the listing drops the workspace
test('merge_child confirms a close herdr answered with a failure once the workspace is gone', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }]
  const herdr = createHerdr({ workspaces })
  const reply: Options['herdrReply'] = args => {
    const answered = herdr(args)
    return args[0] === 'workspace' && args[1] === 'close' ? { exitCode: 1, stderr: JSON.stringify({ error: { code: 'internal', message: 'socket closed' } }) } : answered
  }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: reply })
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('#2\'s session is closed')
  expect(readDispatched(world)).toBeUndefined()
})

// contract: a listing that becomes unreadable while the close waits leaves the close unknown, with its check, and keeps the dispatched close
test('merge_child answers a close whose listing becomes unreadable as unknown and keeps the dispatched close', async ($, on) => {
  const workspaces: HerdrWorkspace[] = [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }]
  const fault = { isArmed: false }
  const onClose = (): void => { fault.isArmed = true }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr({ workspaces, isCloseIgnored: true, onClose }),
    failRun: argv => fault.isArmed && argv.join(' ').startsWith('herdr workspace list') ? { exitCode: 1, stderr: 'herdr: socket closed' } : undefined })
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('Whether #2\'s session was closed is unknown')
  expect(merged.text).toContain('`herdr workspace list`')
  expect(readDispatched(world)).toEqual({ since: expect.any(String), handle: 'workspace:w2', origin: 'merge' })
})

// contract: the close sweep never closes a unit whose dispatched close stands while its workspace is listed, keeping both marks, and clears the dispatched close once the workspace is gone
test('the close sweep settles a standing dispatched close without closing again', async (_$, on) => {
  const { world, workspaces } = await arrange(on)
  const since = '2026-01-01T00:00:00.000Z'
  const record = JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, isClosing: true, sessionId: 'child', path: '/a', closeDispatched: { since, handle: 'workspace:w2', origin: 'merge' } })
  world.files.set(`${records}/spawn/2.json`, record)
  makeUnitBoxes(world, 2)
  expect((await closeIdleUnits(createTestPort(world))).notices).toEqual([expect.objectContaining({ issue: 2, kind: 'unconfirmed', text: expect.stringContaining(`#2's close is unconfirmed since ${since}`) })])
  await [1, 2, 3, 4].reduce<Promise<unknown>>(done => done.then(() => closeIdleUnits(createTestPort(world))), Promise.resolve())
  expect(closes(world)).toEqual([])
  expect(world.files.get(`${records}/spawn/2.json`)).toBe(record)
  workspaces.splice(0)
  await closeIdleUnits(createTestPort(world))
  expect(readDispatched(world)).toBeUndefined()
  expect(closes(world)).toEqual([])
})

/**
 * Builds the child's listed workspace w2 with an idle agent.
 * @returns The workspaces herdr lists.
 */
const listedChild = (): HerdrWorkspace[] => [{ id: 'w2', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } }]

/**
 * Runs merge_child through its gate while the clock steps past the close's deadline.
 * @param $ - The engine.
 * @param world - The world.
 * @param run - The call, merge_child through its gate unless given.
 * @returns The answer's text.
 */
async function mergeStepping($: Parameters<typeof mergeThroughGate>[0], world: World, run?: () => ReturnType<typeof mergeThroughGate>): Promise<string> {
  // why: a merge through the gate moves the clock only while its recall runs, as the gate's own ticks use it first.
  if (!run) return (await mergeThroughGate($, world, { child: 'a', tip: tipA }, call => settleWhileClockRuns(world, call))).text
  const answer: { text: string } = { text: '' }
  const merging = run().then(merged => { answer.text = merged.text })
  await stepClock(world, 40)
  await merging
  return answer.text
}

// contract: a spawn lock lost while the close waits for the listing leaves the close unknown, with its check, and keeps the dispatched close
test('merge_child answers a close whose lock is lost during the wait as unknown and keeps the dispatched close', async ($, on) => {
  const box: { world?: World } = {}
  const fault = { isClosed: false, isKilled: false }
  // why: the holder dies at the first listing read after the close, so the command itself was proven and only the wait is cut off.
  const failRun: Options['failRun'] = argv => {
    const line = argv.join(' ')
    if (line.startsWith('herdr workspace close')) fault.isClosed = true
    else if (fault.isClosed && !fault.isKilled && line.startsWith('herdr workspace list')) {
      fault.isKilled = true
      box.world?.hostLocks.kill(`${records}/locks/spawn`, 'sid')
    }
    return undefined
  }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr({ workspaces: listedChild(), isCloseIgnored: true }), failRun })
  box.world = world
  const text = await mergeStepping($, world)
  expect(text).toContain('Whether #2\'s session was closed is unknown')
  expect(text).toContain('lost the spawn lock while it waited for workspace:w2 to close')
  expect(text).toContain('`herdr workspace list`')
  expect(readDispatched(world)).toEqual({ since: expect.any(String), handle: 'workspace:w2', origin: 'merge' })
})

// contract: a close whose holder dies while herdr runs the command is unproven, answered unknown with its check, and keeps the dispatched close
test('merge_child answers an unproven workspace close as unknown and keeps the dispatched close', async ($, on) => {
  const box: { world?: World } = {}
  const onClose = (): void => { box.world?.hostLocks.kill(`${records}/locks/spawn`, 'sid') }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr({ workspaces: listedChild(), isCloseIgnored: true, onClose }) })
  box.world = world
  const text = await mergeStepping($, world)
  expect(text).toContain('Whether #2\'s session was closed is unknown')
  expect(text).toContain('`herdr workspace list`')
  expect(text).not.toContain('#2\'s session is closed')
  expect(readDispatched(world)).toEqual({ since: expect.any(String), handle: 'workspace:w2', origin: 'merge' })
})

// contract: a close whose dispatched-close record cannot be written asks herdr for no close and never answers the session closed
test('merge_child whose dispatched close cannot be recorded asks herdr for no close', async ($, on) => {
  const box: { world?: World } = {}
  const fault = { isArmed: true }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { afterWrite: path => {
    if (!fault.isArmed || !path.startsWith(`${records}/spawn/.tmp-`)) return
    fault.isArmed = false
    box.world?.hostLocks.kill(`${records}/locks/spawn`, 'sid')
  } })
  box.world = world
  const text = await mergeStepping($, world)
  expect(text).toMatch(/#2's session is not closed|Whether #2's session was closed is unknown/)
  expect(text).not.toContain('#2\'s session is closed')
  expect(closes(world)).toEqual([])
  expect(readDispatched(world)).toBeUndefined()
})

// contract: the close sweep words a marked unit's close that failed before any change as a failed close, naming the issue once, never as an unreadable read
test('the close sweep words a close whose dispatched close cannot be recorded as not closed, never unreadable', async (_$, on) => {
  const box: { world?: World } = {}
  const fault = { isArmed: false }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { afterWrite: path => {
    if (!fault.isArmed || !path.startsWith(`${records}/spawn/.tmp-`)) return
    fault.isArmed = false
    box.world?.hostLocks.kill(`${records}/locks/spawn`, 'sid')
  } })
  box.world = world
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, isClosing: true, sessionId: 'child', path: '/a' }))
  fault.isArmed = true
  const { notices } = await closeIdleUnits(createTestPort(world))
  expect(notices).toEqual([expect.objectContaining({ issue: 2, kind: 'failed', text: expect.stringContaining('not closed') })])
  expect(notices[0]?.text).not.toContain('unreadable')
  expect(notices[0]?.text).not.toContain('#2: #2\'s')
  expect(closes(world)).toEqual([])
})

// contract: the close sweep settles a dispatched close of a unit merge_child never marked with no notice, and tells a close only for a unit merge_child marked
test('the close sweep settles an unmarked dispatched close silently, and tells the close of a marked one', async (_$, on) => {
  const { world, workspaces } = await arrange(on)
  workspaces.splice(0)
  const base = { mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child' }
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ ...base, closeDispatched: { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w2', origin: 'retire' } }))
  makeUnitBoxes(world, 2)
  expect((await closeIdleUnits(createTestPort(world))).notices).toEqual([])
  expect(readDispatched(world)).toBeUndefined()
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ ...base, isClosing: true, closeDispatched: { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w2', origin: 'merge' } }))
  expect((await closeIdleUnits(createTestPort(world))).notices).toEqual([expect.objectContaining({ issue: 2, kind: 'closed' })])
  expect(world.files.get(`${records}/spawn/2.json`)).not.toContain('isClosing')
  expect(closes(world)).toEqual([])
})

for (const hasAgent of [true, false]) {
  // contract: a unit carrying both a deferred close and a dispatched close with its workspace listed is never closed again by ticks or prompts, both marks kept, and the tick after its workspace goes clears both
  test(`ticks and prompts never close again a standing dispatched close ${hasAgent ? 'with an idle agent' : 'with no agent'}, and the tick after it goes clears both marks`, async ($, on) => {
    const { world, workspaces } = await arrange(on)
    if (!hasAgent) delete workspaces[0]!.agent
    const record = JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, isClosing: true, sessionId: 'child', path: '/a',
      closeDispatched: { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w2', origin: 'merge' } })
    world.files.set(`${records}/spawn/2.json`, record)
    makeUnitBoxes(world, 2)
    await $.session.start({ cwd: root, surface: null, isInteractive: false })
    await stepClock(world, 5, tickMs)
    await [1, 2, 3].reduce<Promise<unknown>>(done => done.then(() => readPromptContext($)), Promise.resolve())
    expect(closes(world)).toEqual([])
    expect(world.files.get(`${records}/spawn/2.json`)).toBe(record)
    workspaces.splice(0)
    await stepClock(world, 1, tickMs)
    const after = JSON.parse(world.files.get(`${records}/spawn/2.json`) ?? '{}') as Record<string, unknown>
    expect(after).not.toHaveProperty('closeDispatched')
    expect(after).not.toHaveProperty('isClosing')
    expect(closes(world)).toEqual([])
  })
}

// contract: merge_child on an integrated child whose record carries merge's unconfirmed close retries that close, keeping its since until it is confirmed, and once no such record stands closes nothing
test('merge_child on an integrated child retries its own unconfirmed close, and with none closes nothing', async ($, on) => {
  const herdr: HerdrHost = { workspaces: listedChild(), isCloseIgnored: true }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr(herdr) })
  expect(await mergeStepping($, world)).toContain('#2\'s close is unconfirmed since')
  const first = readDispatched(world) as { since: string }
  const again = (): ReturnType<typeof mergeThroughGate> => callModTool($, 'merge_child', { child: 'a', tip: tipA })
  const retried = await mergeStepping($, world, again)
  expect(retried).toContain('a is already integrated into par.')
  expect(retried).toContain(`#2's close is unconfirmed since ${first.since}`)
  expect(readDispatched(world)).toEqual(first)
  expect(closes(world)).toHaveLength(2)
  herdr.isCloseIgnored = false
  expect(await mergeStepping($, world, again)).toContain('#2\'s session is closed')
  expect(readDispatched(world)).toBeUndefined()
  expect(closes(world)).toHaveLength(3)
  expect(await mergeStepping($, world, again)).not.toContain('session is')
  expect(closes(world)).toHaveLength(3)
})

// contract: merge_child's retry of its unconfirmed close matches the workspace by the id its record names, so another listed workspace of the same issue is never closed
test('merge_child\'s retry never closes another listed workspace of the same issue', async ($, on) => {
  const herdr: HerdrHost = { workspaces: listedChild(), isCloseIgnored: true }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrReply: createHerdr(herdr) })
  expect(await mergeStepping($, world)).toContain('#2\'s close is unconfirmed since')
  herdr.workspaces.splice(0, herdr.workspaces.length, { id: 'w9', label: 'wa-spawn:2', path: '/a', agent: { status: 'idle', name: 'issue-2' } })
  const retried = await mergeStepping($, world, () => callModTool($, 'merge_child', { child: 'a', tip: tipA }))
  expect(retried).toContain('#2\'s session is closed')
  expect(closes(world)).toEqual(['herdr workspace close w2'])
  expect(herdr.workspaces.map(each => each.id)).toEqual(['w9'])
  expect(readDispatched(world)).toBeUndefined()
})

// contract: merge_child with an integrated child beside a ready one retries the integrated child's unconfirmed close too
test('merge_child retries an integrated child\'s unconfirmed close when a ready child is merged beside it', async ($, on) => {
  const { live, options } = twoChildren()
  live.graph = { ...live.graph!, refs: { ...live.graph!.refs, par: tipA } }
  const world = createWorld(on, live, { ...options, herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }) })
  await seedTwoChildren(world)
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'child',
    closeDispatched: { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w2', origin: 'merge' } }))
  const merged = await callModTool($, 'merge_child', { children: [{ branch: 'a', tip: tipA }, { branch: 'b', tip: tipB }] })
  expect(merged.text).toContain('a is already integrated into par.')
  expect(merged.text).toContain(`gate queued for par: b@${tipB}`)
  expect(readDispatched(world)).toBeUndefined()
  expect(closes(world)).toEqual([])
})

// contract: a merge close whose holder died once its dispatched close was recorded keeps that record through a reload and the ticks after it, never closing again, until merge_child on the same child retries it and spawn then starts the unit
test('a close cut off by a crash survives a reload and ticks, then merge_child retries it and spawn starts the unit', async ($, on) => {
  // why: the unit's kept checkout is on its unit branch, as spawn cuts it, so the respawn resolves its branch from the recorded checkout.
  const herdr: HerdrHost = { workspaces: listedChild().map(workspace => ({ ...workspace, path: '/wt/2' })), isCloseIgnored: true }
  const live = gatedCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/2-child': git.refs.a! } }))
  live.worktrees = { ...live.worktrees, '/wt/2': { branch: 'feat/2-child' } }
  const box: { world?: World } = {}
  const fault = { isArmed: true }
  // why: the holder dies once the record is written and as the command starts, standing for a crash between the two.
  const beforeRun: Options['beforeRun'] = argv => {
    if (!fault.isArmed || !argv.join(' ').startsWith('herdr workspace close')) return
    fault.isArmed = false
    box.world?.hostLocks.kill(`${records}/locks/spawn`, 'sid')
  }
  const { world } = await arrange(on, {}, true, live, { herdrReply: createHerdr(herdr), beforeRun })
  const spawned = JSON.parse(world.files.get(`${records}/spawn/2.json`) ?? '{}') as Record<string, unknown>
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ ...spawned, path: '/wt/2' }))
  box.world = world
  expect(await mergeStepping($, world)).not.toContain('#2\'s session is closed')
  const dispatched = readDispatched(world)
  expect(dispatched).toEqual({ since: expect.any(String), handle: 'workspace:w2', origin: 'merge' })
  const harness = createModuleHarness(world)
  await reloadModule(harness)
  await [1, 2, 3, 4, 5, 6].reduce<Promise<unknown>>(done => done.then(() => harness.tick()), Promise.resolve())
  expect(closes(world)).toHaveLength(1)
  expect(readDispatched(world)).toEqual(dispatched)
  herdr.isCloseIgnored = false
  expect(await mergeStepping($, world, () => callModTool($, 'merge_child', { child: 'a', tip: tipA }))).toContain('#2\'s session is closed')
  expect(readDispatched(world)).toBeUndefined()
  // why: the child session declares the unit branch its kept checkout is on, as a spawned unit does, so session and checkout agree.
  await seedUnit(world, 'child', { branch: 'feat/2-child', issues: [2] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  const respawned = await callModTool($, 'spawn', { number: 2 })
  expect(respawned).toEqual({ text: expect.stringContaining('#2 resumed on feat/2-child'), isError: false })
  expect(respawned.text).not.toContain('check which one')
  expect(world.herdrCalls.some(call => call.argv.join(' ').startsWith('herdr agent start'))).toBe(true)
})

// contract: once its workspace closed, a unit whose recorded checkout is kept on a branch that is not one of its unit branches is refused by spawn, naming the checkout and the branch, and nothing starts
test('spawn refuses a closed unit whose kept checkout is on a foreign branch, naming the checkout and the branch', async ($, on) => {
  const { world } = await arrange(on)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain('#2\'s session is closed')
  const refused = await callModTool($, 'spawn', { number: 2 })
  expect(refused).toEqual({ text: expect.stringContaining('its workspace checkout /a is on a, which is not a unit branch of #2'), isError: true })
  expect(refused.text).toContain("may hold #2's uncommitted work; check it out on #2's unit branch or set it aside by hand; nothing started")
  expect(world.herdrCalls.some(call => call.argv.join(' ').startsWith('herdr agent start'))).toBe(false)
})

test('merge_child closes a start assignment the child never replied done to, and says so', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, assignId: 'a1', sessionId: 'child', path: '/a' }))
  makeUnitBoxes(world, 2)
  const assign = { v: 2, id: 'a1', kind: 'assign', from: 'coordinator-sid', to: unitAt(2), issue: 2, in_reply_to: '', seq: 1, created_at: '2026-01-01T00:00:00.000Z',
    expects: '', attempt: 1, body: 'Work on issue #2.', refs: [], author: 'agent', options: [] }
  world.files.set(`${mailBox(2)}/cur/a1.1.json`, JSON.stringify(assign))
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('#2\'s start assignment (message a1) is closed: integrated without a done.')
})

test('a child mid-turn is left running, and a coordinator prompt after its turn ends closes it', async ($, on) => {
  const { world, workspaces } = await arrange(on, { agent: { status: 'working', name: 'issue-2' } })
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('#2\'s session is mid-turn, so its workspace is closed when that turn ends.')
  expect(closes(world)).toEqual([])
  const waiting = readPromptContext($)
  await world.clock.advance(6000)
  expect(await waiting).not.toContain('session is closed')
  expect(closes(world)).toEqual([])
  workspaces[0]!.agent!.status = 'idle'
  expect(await readPromptContext($)).toContain('#2\'s turn ended, so its integrated unit\'s session is closed')
  expect(closes(world)).toEqual(['herdr workspace close w2'])
})

// contract: a deferred close whose spawn lock is lost between staging its write and the rename never renames over a competing writer's record
test('a deferred close that loses the spawn lock before its rename leaves a competing writer\'s record in place', async ($, on) => {
  const race = { isArmed: false, competitor: '' }
  const { world } = await arrange(on, { agent: { status: 'working', name: 'issue-2' } }, true, gatedCheckout(), { afterWrite: path => {
    if (!race.isArmed || !path.startsWith(`${records}/spawn/.tmp-`)) return
    race.isArmed = false
    world.hostLocks.kill(`${records}/locks/spawn`, 'sid')
    race.competitor = JSON.stringify({ isStarted: true, mode: 'default', model: 'default', isPrompted: true, sessionId: 'handed-off' })
    world.files.set(`${records}/spawn/2.json`, race.competitor)
  } })
  race.isArmed = true
  await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(world.files.get(`${records}/spawn/2.json`)).toBe(race.competitor)
})

// contract: a child mid-turn at its merge is closed by the coordinator's next tick once its turn ends, without waiting for a prompt
test('a child mid-turn at its merge is closed at the coordinator\'s tick after its turn ends, with no prompt', async ($, on) => {
  const { world, workspaces } = await arrange(on, { agent: { status: 'working', name: 'issue-2' } })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain('#2\'s session is mid-turn')
  workspaces[0]!.agent!.status = 'idle'
  await world.clock.advance(tickMs)
  await world.clock.settle()
  expect(closes(world)).toEqual(['herdr workspace close w2'])
})

test('merge_child closes the idle child\'s session when its merge stands but is not recorded as delegated', async ($, on) => {
  const live = gatedCheckout()
  const moveChild = () => { live.graph = { ...live.graph!, commits: { ...live.graph!.commits, a3: { parents: [tipA], files: live.graph!.commits[tipA]!.files } }, refs: { ...live.graph!.refs, a: 'a3' } } }
  // why: the child moves while the recall moves the parent, after its tip check, so the merge stands but is not the one recorded.
  const { world } = await arrange(on, {}, true, live, { beforeRun: argv => { if (argv.includes('update-ref')) moveChild() } })
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('not recorded as delegated')
  expect(merged.text).toContain('#2\'s session is closed')
  expect(closes(world)).toEqual(['herdr workspace close w2'])
})

test('a child session spawn did not open is never closed', async ($, on) => {
  const { world } = await arrange(on, { label: 'claude-1234abcd:a' }, false)
  const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(merged.text).toContain('Merged a into par')
  expect(merged.text).not.toContain('session is')
  expect(closes(world)).toEqual([])
})

test('without delegation merge_child closes nothing', async ($, on) => {
  const { world } = await arrange(on)
  world.files.delete(scopeFile('sid'))
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).isError).toBe(true)
  expect(closes(world)).toEqual([])
})

// contract: the parent's move takes the spawn lock, so while a spawn holds it nothing is merged and no session is closed
test('the close never runs while a spawn holds the lock', async ($, on) => {
  const { world } = await arrange(on)
  expect((await callModTool($, 'merge_child', { child: 'a', tip: tipA })).text).toContain('gate queued for par')
  await driveKitGate($, world)
  holdSpawnLock(world)
  const merging = callModTool($, 'merge_child', { child: 'a', tip: tipA })
  await world.clock.advance(31000)
  expect((await merging).text).toContain('another spawn holds the lock; retry once it ends, so nothing was merged and par stays at p1')
  expect(closes(world)).toEqual([])
})

// contract: merge_child removes the stall record of the unit it integrates, so a later resume's stall is reported
test('merge_child removes the integrated child\'s stall record', async ($, on) => {
  const { world } = await arrange(on)
  world.files.set(`${records}/stalls/2.json`, JSON.stringify({ v: 1, session: 'child', stall: 'mail', key: 'child:mail:m1' }))
  await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(world.files.has(`${records}/stalls/2.json`)).toBe(false)
})

// contract: a coordinator tick that runs while merge_child closes the integrated child's session, its process already ended and its workspace still listed, reports no death, and the next tick leaves no stall record
test('a tick during merge_child\'s close of the integrated child sends the coordinator no dead report', async ($, on) => {
  const held: { world?: World } = {}
  const reached = createGate()
  // why: herdr ends the agent first, and the workspace leaves its list only when the close returns.
  const herdrDelayMs = (args: string[]): number => {
    if (args[0] !== 'workspace' || args[1] !== 'close') return 0
    held.world?.files.delete(`/proc/${childProcess.pid}/stat`)
    reached.open()
    return 1000
  }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { herdrDelayMs })
  held.world = world
  startChildProcess(world)
  const merging = mergeThroughGate($, world, { child: 'a', tip: tipA })
  await reached.promise
  await reportStalledUnits(createTestPort(world))
  await world.clock.advance(1000)
  expect((await merging).text).toContain('#2\'s session is closed')
  expect(reports(world).filter(report => report.includes('is dead'))).toEqual([])
  await reportStalledUnits(createTestPort(world))
  expect(world.files.has(`${records}/stalls/2.json`)).toBe(false)
})

/**
 * Answers one herdr list as JSON without its list, as a malformed herdr answer.
 * @param list - The list answered malformed: `workspace list` or `pane list`.
 * @returns The world's run override.
 */
const malformedList = (list: string): Options['failRun'] => argv => argv.join(' ').startsWith(`herdr ${list}`) ? { exitCode: 0, stdout: '{"result":{}}' } : undefined

for (const [list, answer] of [['workspace list', 'without a workspace list'], ['pane list', 'without a pane list']] as const) {
  // contract: an integration close whose herdr answers its list malformed refuses naming herdr's answer, closes nothing, changes no spawn record and never says the session is closed or absent
  test(`merge_child on a malformed herdr ${list} names herdr's answer and closes nothing`, async ($, on) => {
    const { world } = await arrange(on, {}, true, gatedCheckout(), { failRun: malformedList(list) })
    const before = world.files.get(`${records}/spawn/2.json`)
    const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
    expect(merged.text).toContain('#2\'s session is not closed: ')
    expect(merged.text).toContain(answer)
    expect(merged.text).not.toContain('#2\'s session is closed')
    expect(closes(world)).toEqual([])
    expect(world.files.get(`${records}/spawn/2.json`)).toBe(before)
  })
}

for (const [list, answer] of [['workspace list', 'without a workspace list'], ['pane list', 'without a pane list']] as const) {
  // contract: an integration close of a unit with an open start assignment whose herdr list is malformed reads herdr before any write, so it changes no spawn record
  test(`merge_child on a malformed herdr ${list} leaves an open start assignment's spawn record unchanged`, async ($, on) => {
    const { world } = await arrange(on, {}, true, gatedCheckout(), { failRun: malformedList(list) })
    world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, assignId: 'a1', sessionId: 'child', path: '/a' }))
    makeUnitBoxes(world, 2)
    const assign = { v: 2, id: 'a1', kind: 'assign', from: 'coordinator-sid', to: unitAt(2), issue: 2, in_reply_to: '', seq: 1, created_at: '2026-01-01T00:00:00.000Z',
      expects: '', attempt: 1, body: 'Work on issue #2.', refs: [], author: 'agent', options: [] }
    world.files.set(`${mailBox(2)}/cur/a1.1.json`, JSON.stringify(assign))
    const before = world.files.get(`${records}/spawn/2.json`)
    const merged = await mergeThroughGate($, world, { child: 'a', tip: tipA })
    expect(merged.text).toContain('#2\'s session is not closed: ')
    expect(merged.text).toContain(answer)
    expect(world.files.get(`${records}/spawn/2.json`)).toBe(before)
  })
}

// contract: the close sweep that meets a herdr answer it cannot read names it as not closed and goes on, never rejecting the sweep
test('the close sweep names a malformed herdr pane list as not closed and does not reject', async (_$, on) => {
  const { world } = await arrange(on, {}, true, gatedCheckout(), { failRun: malformedList('pane list') })
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, isClosing: true, sessionId: 'child', path: '/a' }))
  makeUnitBoxes(world, 2)
  const before = world.files.get(`${records}/spawn/2.json`)
  expect((await closeIdleUnits(createTestPort(world))).notices.map(notice => notice.text)).toEqual([expect.stringMatching(/^#2's integrated unit's session is not closed: .*without a pane list.*; check unit_read 2 and the unit host's list of units$/)])
  expect(closes(world)).toEqual([])
  expect(world.files.get(`${records}/spawn/2.json`)).toBe(before)
})

// contract: a sweep whose close succeeds but whose clearing of the closing mark fails says the session closed and names the record to check, never that it was not closed
test('the close sweep whose closing mark cannot be cleared after the close says the session closed and names the record', async (_$, on) => {
  const closed = { isOn: false, renames: 0 }
  // why: after the close, the first rename of the record clears its dispatched close and the later ones, its retry included, its closing mark; only those fail.
  const { world } = await arrange(on, {}, true, gatedCheckout(), {
    failRun: argv => { if (argv.join(' ').startsWith('herdr workspace close')) closed.isOn = true; return undefined },
    renameFails: target => closed.isOn && target === `${records}/spawn/2.json` && ++closed.renames >= 2 })
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, isClosing: true, sessionId: 'child', path: '/a' }))
  makeUnitBoxes(world, 2)
  const notices = (await closeIdleUnits(createTestPort(world))).notices.map(notice => notice.text)
  expect(notices).toEqual([expect.stringMatching(new RegExp(`^#2's session closed, but its closing mark could not be cleared: .*; check ${records}/spawn/2\\.json$`))])
  expect(notices[0]).not.toContain('not closed')
  expect(closes(world)).toEqual(['herdr workspace close w2'])
})

// contract: an integration close that fails after it closed the start assignment names that assignment beside the failure and its check
test('a failed workspace close after integration still names the start assignment it closed', async ($, on) => {
  const { world } = await arrange(on, {}, true, gatedCheckout(), { failRun: argv => argv.join(' ').startsWith('herdr workspace close') ? { exitCode: 1, stderr: 'no server' } : undefined })
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, assignId: 'a1', sessionId: 'child', path: '/a' }))
  makeUnitBoxes(world, 2)
  const assign = { v: 2, id: 'a1', kind: 'assign', from: 'coordinator-sid', to: unitAt(2), issue: 2, in_reply_to: '', seq: 1, created_at: '2026-01-01T00:00:00.000Z',
    expects: '', attempt: 1, body: 'Work on issue #2.', refs: [], author: 'agent', options: [] }
  world.files.set(`${mailBox(2)}/cur/a1.1.json`, JSON.stringify(assign))
  // why: a failure herdr answers after the dispatched close is recorded is still a dispatch, so the close waits out its deadline on the listing.
  const answer: { text?: string } = {}
  answer.text = (await mergeThroughGate($, world, { child: 'a', tip: tipA }, call => settleWhileClockRuns(world, call))).text
  expect(answer.text).toContain('#2\'s start assignment (message a1) is closed: integrated without a done.')
  expect(answer.text).toContain('#2\'s close is unconfirmed since')
  expect(answer.text).toContain('exit 1: no server')
  expect(answer.text).toContain('run merge_child for #2\'s branch again')
})

/**
 * Seeds the child's open start assignment a1, which it never replied done to.
 * @param world - The world.
 */
function seedOpenAssign(world: World): void {
  world.files.set(`${records}/spawn/2.json`, JSON.stringify({ mailEpoch: testEpoch(2), isStarted: true, mode: 'default', model: 'default', isPrompted: true, assignId: 'a1', sessionId: 'child', path: '/a' }))
  makeUnitBoxes(world, 2)
  world.files.set(`${mailBox(2)}/cur/a1.1.json`, JSON.stringify({ v: 2, id: 'a1', kind: 'assign', from: 'coordinator-sid', to: unitAt(2), issue: 2, in_reply_to: '',
    seq: 1, created_at: '2026-01-01T00:00:00.000Z', expects: '', attempt: 1, body: 'Work on issue #2.', refs: [], author: 'agent', options: [] }))
}

// contract: an integration whose closing of the start assignment went unanswered says whether it was closed is unknown, never that it is not closed
test('an unanswered start assignment closing at integration is named unknown, never not closed', async ($, on) => {
  const fault = { isArmed: false }
  const box: { world?: World } = {}
  const { world } = await arrange(on, {}, true, gatedCheckout(), { renameFails: target => {
    if (!fault.isArmed || target !== `${records}/spawn/2.json`) return false
    fault.isArmed = false
    box.world?.hostLocks.kill(`${records}/locks/spawn`, 'sid')
    return false
  } })
  box.world = world
  seedOpenAssign(world)
  fault.isArmed = true
  const result = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(result.text).toContain('Whether #2\'s start assignment (message a1) was closed is unknown')
  expect(result.text).not.toContain('start assignment (message a1) is not closed')
})

// contract: an integration close whose herdr call threw once it was sent leaves the close unconfirmed with merge_child as its retry, never that it is not closed
test('a workspace close that threw once sent is named unconfirmed', async ($, on) => {
  const { world } = await arrange(on, {}, true, gatedCheckout(), { beforeRun: argv => { if (argv.join(' ').startsWith('herdr workspace close')) throw new Error('socket gone') } })
  const answer: { text?: string } = {}
  answer.text = (await mergeThroughGate($, world, { child: 'a', tip: tipA }, call => settleWhileClockRuns(world, call))).text
  expect(answer.text).toContain('#2\'s close is unconfirmed since')
  expect(answer.text).toContain('run merge_child for #2\'s branch again')
  expect(answer.text).not.toContain('#2\'s session is not closed')
  expect(readDispatched(world)).toEqual({ since: expect.any(String), handle: 'workspace:w2', origin: 'merge' })
})

// contract: merge_child whose session-id read fails after the merge's ref update still reports its integration, never losing it to the close
test('a session-id fault after the merge\'s ref update keeps merge_child\'s integration', async ($, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, {}, true, gatedCheckout(), {
    beforeRun: argv => { if (argv.includes('update-ref') && !argv.includes('-d')) fault.isArmed = true },
    beforeSessionId: () => { if (fault.isArmed) throw new Error('session id lost') } })
  const result = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  fault.isArmed = false
  // why: the fault also fails the merge's record write, so the answer is a stop, which still names the integration.
  expect(result.text).toContain('merge_child stopped: a was merged into par at ')
  expect(result.text).toContain('#2\'s session is not closed')
})

// contract: a close sweep whose scope read throws returns one sweep-level unreadable notice and never rejects
test('a close sweep whose scope read throws returns one unreadable notice', async (_$, on) => {
  const fault = { isArmed: false }
  const { world } = await arrange(on, {}, true, gatedCheckout(), { beforeSessionId: () => { if (fault.isArmed) throw new Error('session id lost') } })
  fault.isArmed = true
  const sweep = await closeIdleUnits(createTestPort(world))
  fault.isArmed = false
  expect(sweep.notices).toEqual([expect.objectContaining({ issue: null, kind: 'unreadable', text: expect.stringContaining('session id lost') })])
  expect(sweep.isComplete).toBe(false)
})
