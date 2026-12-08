import { expect } from 'claude-code/testing'

import { pruneRecords } from '../../hooks/core/pruning'
import { tickMs } from '../../hooks/core/timing'
import { handleTurnStart } from '../../hooks/handlers/turn'
import { handleStop } from '../../hooks/handlers/worktree'
import { createEmptySession } from '../../hooks/domain/records'
import { buildPullRequest, verifyFile } from '../support/builders'
import { arrangeIdle, codeUnit, idleFile, idleReportsOf, longBoundMs, seedMail, shortBoundMs, stopFile, tickAfter, unitSessionOf } from '../support/idle'
import type { IdleUnit } from '../support/idle'
import { test } from '../support/kit'
import { unitAt } from '../support/mail'
import { coveredSkips, delegationCheckout } from '../support/parallel-worktrees'
import { approveVerify } from '../support/helpers'
import { changed } from '../support/verify-step'
import { buildScope, coordinatorHost, createTestPort, createWorld, declarationFile, markSpawned, records, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** The coordinator's address. */
const coordinatorAddress = 'coordinator-sid'
/** The top-level unit of issue 1 on `par`, past Code and Verify, at its PR step. */
const prUnit: IdleUnit = { issue: 1, branch: 'par', path: '/par', entry: { skips: coveredSkips() } }
/** The child unit of issue 2 on `a`, cut from `par`, past Code and Verify, at Integrate. */
const childUnit: IdleUnit = { issue: 2, branch: 'a', path: '/a', entry: { skips: coveredSkips(), base: 'p1', baseBranch: 'par' } }

/**
 * Runs the coordinator's stall check once per tick until the clock has moved by the given time.
 * @param world - The world.
 * @param ms - How far the clock moves, in whole ticks.
 * @returns Once every check ran.
 */
async function tickFor(world: World, ms: number): Promise<void> {
  if (ms <= 0) return
  await tickAfter(world, tickMs)
  await tickFor(world, ms - tickMs)
}

/**
 * Arranges units that otherwise meet every idle condition, with no Verify config, and checks none of them is reported idle past the long bound.
 * @param on - The test's hook registration.
 * @param units - The units.
 * @param options - World options.
 * @param checkout - The checkout.
 * @returns The world.
 */
async function expectExempt(on: Parameters<typeof arrangeIdle>[0], units: IdleUnit[], options: Options = {}, checkout = delegationCheckout()): Promise<World> {
  // why: a Verify config in the working tree reads as an uncommitted change, which would hold a unit past Verify at Commit.
  const { world } = await arrangeIdle(on, units, { verifyFile: undefined, approvedConfig: undefined, ...options }, checkout)
  await tickFor(world, longBoundMs + tickMs)
  expect(idleReportsOf(world)).toEqual([])
  return world
}

/**
 * Stops unit 1 by its coordinator: a cancel after its start assignment, which the unit replied done to.
 * @param world - The world.
 */
function stopByCoordinator(world: World): void {
  seedMail(world, 1, 'cur', { id: 'c2', kind: 'cancel', from: coordinatorAddress, to: unitAt(1) })
  seedMail(world, 1, 'cur', { id: 'd1', kind: 'done', from: unitAt(1), to: coordinatorAddress, in_reply_to: 'c2' })
}

// group: Exempt units
// contract: a top-level unit at its PR step with no PR yet gets no idle report
test('a top-level unit at its PR step with no PR yet gets no idle report', async (_$, on) => {
  await expectExempt(on, [prUnit])
})

// contract: a top-level unit at its PR step with an open PR whose CI is pending gets no idle report
test('a top-level unit at its PR step with an open PR whose CI is pending gets no idle report', async (_$, on) => {
  await expectExempt(on, [prUnit], { prs: [buildPullRequest({ number: 9, state: 'OPEN', headRefName: 'par', baseRefName: 'main', headRefOid: 'p1', closingIssuesReferences: [{ number: 1 }] })],
    statuses: { p1: [{ context: 'mods', state: 'pending' }] } })
})

// contract: a ready child, its Integrate step current and its slice not rewritten, gets no idle report before its merge
test('a ready child awaiting its merge gets no idle report', async (_$, on) => {
  await expectExempt(on, [childUnit])
})

// contract: a unit at a human-owned step gets no idle report: a Fix at Triage and a Small feature at Spec
test('units at Triage and at Spec get no idle report', async (_$, on) => {
  await expectExempt(on, [{ issue: 1, branch: 'par', path: '/par', flow: 'fix' }, { ...childUnit, entry: { base: 'p1', baseBranch: 'par', skips: [{ step: 'grill', reason: 'covered' }] } }])
})

// contract: a finished unit gets no idle report: one with an open PR whose CI passed, and an integrated child
test('a finished unit with an open PR, and an integrated child, get no idle report', async (_$, on) => {
  await expectExempt(on, [prUnit], { prs: [buildPullRequest({ number: 9, state: 'OPEN', headRefName: 'par', baseRefName: 'main', headRefOid: 'p1', closingIssuesReferences: [{ number: 1 }] })],
    statuses: { p1: [{ context: 'mods', state: 'success' }] } })
  await expectExempt(on, [childUnit], {}, delegationCheckout(git => ({ ...git, refs: { ...git.refs, par: 'ma' }, moved: ['a'] })))
})

// contract: a unit its coordinator stopped, cancelled with the cancel replied done and resumed with no prompt, gets no idle report past the short bound
test('a unit its coordinator stopped gets no idle report', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  stopByCoordinator(world)
  await tickFor(world, longBoundMs + tickMs)
  expect(idleReportsOf(world)).toEqual([])
})

for (const [name, seed] of [
  ['an assign it took after the stop', (world: World) => { seedMail(world, 1, 'cur', { id: 'a3', kind: 'assign', from: coordinatorAddress, to: unitAt(1) }) }],
  ['a relayed step after the stop', (world: World) => { seedMail(world, 1, 'cur', { id: 'st3', kind: 'step', from: coordinatorAddress, to: unitAt(1), expects: 'step:code' }) }],
  ['a question received after the stop and left unanswered', (world: World) => { seedMail(world, 1, 'cur', { id: 'q3', kind: 'question', from: coordinatorAddress, to: unitAt(1) }) }],
] as const) {
  // contract: after its coordinator stopped it, a unit given new work, a relayed step or a question it leaves unanswered is judged idle under its bound again
  test(`a stopped unit given ${name} is reported idle under its bound`, async (_$, on) => {
    const { world } = await arrangeIdle(on)
    stopByCoordinator(world)
    seed(world)
    await tickFor(world, shortBoundMs)
    expect(idleReportsOf(world)).toEqual([expect.stringContaining('#1 has been idle for 2 min at Code')])
  })
}

for (const [name, directory] of [['the unit\'s', `${records}/mail/${unitAt(1)}/cur`], ['the coordinator\'s', `${records}/mail/coordinator-sid/cur`]] as const) {
  // contract: a stopped unit whose owed read fails in either mailbox is never exempt: it takes the long bound and the unknown wording
  test(`a stopped unit whose ${name} mailbox cannot be read takes the long bound, never the exemption`, async (_$, on) => {
    const fault = { isOn: false }
    const { world } = await arrangeIdle(on, [codeUnit], { listFails: path => fault.isOn && path === directory })
    stopByCoordinator(world)
    fault.isOn = true
    await tickFor(world, longBoundMs)
    expect(idleReportsOf(world)).toEqual([])
    await tickFor(world, tickMs)
    expect(idleReportsOf(world)).toEqual([expect.stringContaining('pending work unknown (')])
  })
}

// contract: a stopped unit whose only assign since the stop was quarantined to bad/ is never exempt: each tick reads its owed work as unknown, naming the quarantined file, and the unit gets one report past the long bound
test('a stopped unit whose new assign was quarantined takes the long bound at every tick, never the exemption', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  stopByCoordinator(world)
  seedMail(world, 1, 'bad', { id: 'a3', kind: 'assign', from: coordinatorAddress, to: unitAt(1) })
  await tickFor(world, longBoundMs)
  expect(idleReportsOf(world)).toEqual([])
  await tickFor(world, 3 * tickMs)
  expect(idleReportsOf(world)).toEqual([expect.stringContaining(`the mod found a3.1.json quarantined in ${records}/mail/${unitAt(1)}/bad`)])
})

// group: Not idle
// contract: a working unit and a blocked unit get no idle report
test('a working unit and a blocked unit get no idle report', async (_$, on) => {
  const { world, agents } = await arrangeIdle(on, [codeUnit, childUnit])
  agents.get(1)!.status = 'working'
  agents.get(2)!.status = 'blocked'
  await tickFor(world, 4 * tickMs)
  expect(idleReportsOf(world)).toEqual([])
})

// group: Step unknown
// contract: a unit whose declaration is absent has its step unknown, which owing nothing never exempts: no report at two ticks, one past the long bound saying so
test('a unit whose declaration is absent and which owes nothing is reported past the long bound with its step unknown', async (_$, on) => {
  const declaration = await declarationFile({ branch: 'par', issues: [1] })
  const { world } = await arrangeIdle(on)
  world.files.delete(declaration)
  stopByCoordinator(world)
  await tickFor(world, longBoundMs)
  expect(idleReportsOf(world)).toEqual([])
  await tickFor(world, tickMs)
  expect(idleReportsOf(world)).toEqual([expect.stringContaining('at step unknown (#1\'s unit par has no declaration)')])
})

// contract: a unit whose step cannot be read gets no report at two ticks and one past the long bound, saying its step is unknown with the cause
test('a unit whose step cannot be read is reported past the long bound with its step unknown', async (_$, on) => {
  const declaration = await declarationFile({ branch: 'par', issues: [1] })
  const { world } = await arrangeIdle(on, [codeUnit], { failRead: path => path === declaration })
  await tickFor(world, longBoundMs)
  expect(idleReportsOf(world)).toEqual([])
  await tickFor(world, tickMs)
  expect(idleReportsOf(world)).toEqual([expect.stringContaining('at step unknown (')])
})

// group: The Stop record
// contract: a main-loop turn start records the session running, and a main-loop Stop records it stopped at the Stop's time with each of the event's lists copied whole, a list the event omitted recorded as unknown
test('a turn start records the session running, and its Stop records it stopped with the lists it listed', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  const port = createTestPort(world)
  const file = `${records}/turn-end/sid.json`
  await handleTurnStart(port, { text: 'work', turnId: 't1' } as never, (async () => ({})) as never)
  expect(JSON.parse(world.files.get(file) ?? '{}')).toEqual({ v: 1, state: 'running', at: world.clock.now(), tasks: null, crons: null })
  await world.clock.advance(tickMs)
  const tasks = [{ id: 't1', type: 'shell', status: 'running', description: 'watch CI', command: 'gh run watch 1' }]
  await handleStop(port, { stop_hook_active: false, background_tasks: tasks } as never, (async () => ({})) as never)
  expect(JSON.parse(world.files.get(file) ?? '{}')).toEqual({ v: 1, state: 'stopped', at: world.clock.now(), tasks, crons: null })
  const crons = [{ id: 'c1', schedule: '0 9 * * *', recurring: true, prompt: 'check' }]
  await handleStop(port, { stop_hook_active: false, background_tasks: [], session_crons: crons } as never, (async () => ({})) as never)
  expect(JSON.parse(world.files.get(file) ?? '{}')).toMatchObject({ state: 'stopped', tasks: [], crons })
})

// contract: a Stop the hook blocks is recorded too, as every main-loop Stop is
test('a blocked Stop records the session stopped', async ($, on) => {
  const checkout = { ...changed }
  const world = createWorld(on, checkout, { verifyFile })
  approveVerify(world)
  await $.tool.call({ tool: 'mcp__working-agreement__verify' })
  checkout.tree = 'two'
  await world.clock.advance(tickMs)
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toContain('Verify is stale')
  expect(JSON.parse(world.files.get(`${records}/turn-end/sid.json`) ?? '{}')).toEqual({ v: 1, state: 'stopped', at: world.clock.now(), tasks: [], crons: null })
})

// contract: a Stop record is pruned once its session is gone and no spawn record names it, and kept while a spawn record names its session or its session still runs
test('a Stop record is pruned once its session is gone and unspawned, and kept while spawned or live', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  world.chat.id = 'other'
  world.seedChat('other', createEmptySession('other'))
  for (const session of ['gone', 'spawned', 'live']) {
    world.files.set(`${records}/turn-end/${session}.json`, JSON.stringify({ v: 1, state: 'stopped', at: 1, tasks: [], crons: [] }))
    world.files.set(`${records}/host/${session}.json`, JSON.stringify(session === 'live' ? coordinatorHost : { ...coordinatorHost, pid: 999, pidStart: '1' }))
  }
  markSpawned(world, [5], 'spawned')
  await pruneRecords(createTestPort(world))
  expect(['gone', 'spawned', 'live'].map(session => world.files.has(`${records}/turn-end/${session}.json`))).toEqual([false, true, true])
})

for (const [name, seed, isKept] of [
  ['absent', (world: World) => { world.files.delete(scopeFile('sid')) }, false],
  ['present', () => undefined, true],
  ['unreadable', () => undefined, true],
] as const) {
  // contract: an idle episode record is pruned once its coordinator's scope record is absent, and kept while it is present or its read fails
  test(`an idle record whose coordinator's scope record is ${name} is ${isKept ? 'kept' : 'pruned'}`, async (_$, on) => {
    const scope = scopeFile('sid')
    const world = createWorld(on, { branch: 'main' }, name === 'unreadable' ? { listFails: path => path === `${records}/delegation`, statFails: path => path === scope } : {})
    await world.ready
    world.files.set(scope, buildScope('sid', [1]))
    world.files.set(idleFile(1), JSON.stringify({ v: 1, coordinator: 'sid', key: `${unitSessionOf(1)}:idle:1` }))
    seed(world)
    await pruneRecords(createTestPort(world))
    expect(world.files.has(idleFile(1))).toBe(isKept)
  })
}

// contract: an idle unit reported once has its idle record written with its coordinator and key, and the record is removed once the unit is exempt
test('an idle report writes its idle record, which goes once the unit is exempt', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  await tickFor(world, shortBoundMs)
  expect(JSON.parse(world.files.get(idleFile(1)) ?? '{}')).toMatchObject({ v: 1, coordinator: 'sid', session: unitSessionOf(1), isReported: true })
  stopByCoordinator(world)
  await tickAfter(world, tickMs)
  expect(world.files.has(idleFile(1))).toBe(false)
})

// contract: an idle record stays while its unit works, and goes once a new Stop starts the next period or the unit's session is gone
test('an idle record stays while the unit works, and a new Stop or the unit\'s death replaces or removes it', async (_$, on) => {
  const { world, agents } = await arrangeIdle(on)
  await tickFor(world, shortBoundMs)
  agents.get(1)!.status = 'working'
  await tickAfter(world, tickMs)
  expect(JSON.parse(world.files.get(idleFile(1)) ?? '{}')).toMatchObject({ isReported: true })
  agents.get(1)!.status = 'idle'
  world.files.set(stopFile(1), JSON.stringify({ v: 1, state: 'stopped', at: world.clock.now(), tasks: [], crons: [] }))
  await tickAfter(world, tickMs)
  expect(JSON.parse(world.files.get(idleFile(1)) ?? '{}')).toMatchObject({ at: world.clock.now() - tickMs, isReported: false })
  world.files.delete('/proc/301/stat')
  await tickAfter(world, tickMs)
  expect(world.files.has(idleFile(1))).toBe(false)
})
