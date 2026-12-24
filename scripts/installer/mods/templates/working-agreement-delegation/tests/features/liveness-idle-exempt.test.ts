import { expect } from 'claude-code/testing'

import { pruneLayerRecords } from '../../hooks/core/delegation-pruning'
import { tickMs } from '../../hooks/core/timing'
import { createEmptySession } from '../../hooks/domain/records'
import { buildPullRequest } from '../support/builders'
import { arrangeIdle, codeUnit, idleFile, idleReportsOf, longBoundMs, reportsOf, seedMail, shortBoundMs, stopFile, tickAfter, unitSessionOf } from '../support/idle'
import type { IdleUnit } from '../support/idle'
import { test } from '../support/kit'
import { unitAt } from '../support/mail'
import { coveredSkips, delegationCheckout } from '../support/parallel-worktrees'
import { buildScope, coordinatorHost, createTestPort, createWorld, declarationFile, markSpawned, records, scopeFile, seedHostRecord } from '../support/world'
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

for (const [name, seed] of [
  ['an assign it took', (world: World) => { seedMail(world, 1, 'cur', { id: 'a3', kind: 'assign', from: coordinatorAddress, to: unitAt(1) }) }],
  ['a relayed step', (world: World) => { seedMail(world, 1, 'cur', { id: 'st3', kind: 'step', from: coordinatorAddress, to: unitAt(1), expects: 'step:code' }) }],
  ['a question it received and left unanswered', (world: World) => { seedMail(world, 1, 'cur', { id: 'q3', kind: 'question', from: coordinatorAddress, to: unitAt(1) }) }],
] as const) {
  // contract: a unit given new work, a relayed step or a question it leaves unanswered is judged idle under its bound
  test(`a unit given ${name} is reported idle under its bound`, async (_$, on) => {
    const { world } = await arrangeIdle(on)
    seed(world)
    await tickFor(world, shortBoundMs)
    expect(idleReportsOf(world)).toEqual([expect.stringContaining('#1 is held: it is idle for 2 min at Code')])
  })
}

// contract: a unit whose new assign was quarantined to bad/ has its owed work unknown at each tick, naming the quarantined file, and gets one report past the long bound
test('a unit whose new assign was quarantined takes the long bound at every tick', async (_$, on) => {
  const { world } = await arrangeIdle(on)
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
  seedMail(world, 1, 'cur', { id: 'd1', kind: 'done', from: unitAt(1), to: coordinatorAddress, in_reply_to: 's1' })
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
// contract: the layer's main-loop turn start records the session running in the layer's Stop record, and its main-loop Stop records it stopped at the Stop's time with each of the event's lists copied whole, a list the event omitted recorded as unknown, each record naming the turn it belongs to
test('a turn start records the session running, and its Stop records it stopped with the lists it listed', async ($, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  const file = `${records}/dstop/sid.json`
  await $.turn.start({ text: 'work', turnId: 't1' })
  expect(JSON.parse(world.files.get(file) ?? '{}')).toEqual({ v: 1, state: 'running', at: world.clock.now(), tasks: null, crons: null, turn: 't1' })
  await world.clock.advance(tickMs)
  const tasks = [{ id: 't1', type: 'shell', status: 'running', description: 'watch CI', command: 'gh run watch 1' }]
  await $.classic.Stop({ stop_hook_active: false, background_tasks: tasks } as never)
  expect(JSON.parse(world.files.get(file) ?? '{}')).toEqual({ v: 1, state: 'stopped', at: world.clock.now(), tasks, crons: null, turn: 't1' })
  const crons = [{ id: 'c1', schedule: '0 9 * * *', recurring: true, prompt: 'check' }]
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: crons } as never)
  expect(JSON.parse(world.files.get(file) ?? '{}')).toMatchObject({ state: 'stopped', tasks: [], crons })
})

// contract: a Stop the chain beneath the layer blocks is recorded stopped with its turn too, as every main-loop Stop is, and the block stands
test('a Stop the chain beneath blocks records the session stopped', async ($, on) => {
  // why: registered before the world, whose own Stop hook ends the chain.
  on('classic.Stop', { stop_hook_active: false }, () => ({ block: 'not yet' }))
  const world = createWorld(on, { branch: 'main' })
  await $.turn.start({ text: 'edit', turnId: 't' })
  expect((await $.classic.Stop({ stop_hook_active: false, background_tasks: [] } as never)).block).toBe('not yet')
  expect(JSON.parse(world.files.get(`${records}/dstop/sid.json`) ?? '{}')).toEqual({ v: 1, state: 'stopped', at: world.clock.now(), tasks: [], crons: null, turn: 't' })
})

// contract: the layer's prune removes a Stop record and a host record once its session is gone and no spawn record names it, and keeps them while a spawn record names its session or its session still runs
test('a Stop record and a host record are pruned once their session is gone and unspawned, and kept while spawned or live', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  await world.ready
  world.chat.id = 'other'
  world.seedChat('other', createEmptySession('other'))
  for (const session of ['gone', 'spawned', 'live']) {
    world.files.set(`${records}/dstop/${session}.json`, JSON.stringify({ v: 1, state: 'stopped', at: 1, tasks: [], crons: [] }))
    seedHostRecord(world, session, JSON.stringify(session === 'live' ? coordinatorHost : { ...coordinatorHost, pid: 999, pidStart: '1' }))
  }
  markSpawned(world, [5], 'spawned')
  await pruneLayerRecords(createTestPort(world))
  expect(['gone', 'spawned', 'live'].flatMap(session => ['dstop', 'dhost'].map(bucket => world.files.has(`${records}/${bucket}/${session}.json`))))
    .toEqual([false, false, true, true, true, true])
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
    await pruneLayerRecords(createTestPort(world))
    expect(world.files.has(idleFile(1))).toBe(isKept)
  })
}

// contract: an idle unit reported once has its idle record written with its coordinator and key
test('an idle report writes its idle record with its coordinator and key', async (_$, on) => {
  const { world } = await arrangeIdle(on)
  await tickFor(world, shortBoundMs)
  expect(JSON.parse(world.files.get(idleFile(1)) ?? '{}')).toMatchObject({ v: 1, coordinator: 'sid', session: unitSessionOf(1), isReported: true })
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

// contract: an exempt unit with mail unread past the bound is still reported "held": unread mail is never exempt
test('an exempt unit with mail unread past the bound is reported held', async (_$, on) => {
  const { world } = await arrangeIdle(on, [prUnit], { verifyFile: undefined, approvedConfig: undefined })
  const file = seedMail(world, 1, 'new', { id: 'm2', kind: 'inform', from: coordinatorAddress, to: unitAt(1) })
  world.modified.set(file, world.clock.now() - 6 * 60000)
  await tickFor(world, 2 * tickMs)
  expect(reportsOf(world)).toEqual([expect.stringMatching(/^#1 is held\b/)])
})
