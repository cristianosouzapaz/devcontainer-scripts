import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { callModTool, declareFlow, readFlowStatus, readPromptContext } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, childCheckout, coveredSkips, gatedCheckout, gateOptions, parChild, seedChildren, seedDelegatedChild, seedObservedEnd, seedUnit, tipA,
  withoutBranch } from '../support/parallel-worktrees'
import { createWorld, markSpawned, records, seedDelegation } from '../support/world'
import type { Graph, HeadMove, Options, World } from '../support/world'

/** What a merge_child call queues for a child that passed every check. */
const queued = 'gate queued for par'

/**
 * Arranges the spawned, finished child `a` (issue 2) of `par` (issue 1), both delegated to this coordinator; GitHub answers issue 2 as issue 1's
 * sub-issue unless the options' parents say otherwise.
 * @param on - The test's hook registration.
 * @param options - World options beside the coordinator's, such as the native parents GitHub answers.
 * @param change - Rewrites the history, as to add a grandchild's branch.
 * @returns The world.
 */
async function arrangeChild(on: On, options: Options = {}, change: (git: Graph) => Graph = git => git): Promise<World> {
  const world = createWorld(on, gatedCheckout(change), { session: coordinator, ...gateOptions, ...options, parents: { 2: 1, ...options.parents } })
  await seedDelegatedChild(world)
  return world
}

/**
 * Calls merge_child on child `a` at its tip.
 * @param $ - The test's engine.
 * @returns The outcome.
 */
const mergeA = ($: Engine): ReturnType<typeof callModTool> => callModTool($, 'merge_child', { child: 'a', tip: tipA })

/**
 * Builds the HEAD reflog a plain `git switch -c` writes in the second the branch's creation entry is dated, after a checkout a minute earlier.
 * @param from - The branch HEAD was on.
 * @param branch - The branch created, unmoved since at a2.
 * @returns The HEAD reflog, newest first.
 */
const switchedOnto = (from: string, branch: string): HeadMove[] => [{ at: 946684800, to: 'a2', subject: `checkout: moving from ${from} to ${branch}` },
  { at: 946684740, to: 'p1', subject: `checkout: moving from main to ${from}` }]

/** Adds grandchild branch `g` at a1, which child `a` holds. */
const withGrandchild = (git: Graph): Graph => ({ ...git, refs: { ...git.refs, g: 'a1' } })

/**
 * Seeds grandchild unit `g` of issue 25, cut from `a` at p1.
 * @param world - The world.
 * @returns The grandchild's unit entry.
 */
async function seedGrandchild(world: World): Promise<ReturnType<typeof buildChildEntry>> {
  const entry = buildChildEntry('g', 25, { base: 'p1', baseBranch: 'a' })
  await seedChildren(world, [entry])
  return entry
}

// group: Re-parent guard
// contract: a child whose issue the hierarchy now places under another holder is refused at merge_child, naming its origin and the holder
test('a re-parented child is refused at merge_child, naming both bases', async ($, on) => {
  await arrangeChild(on, { parents: { 2: 9 } }, git => ({ ...git, refs: { ...git.refs, 'feat/9-other': 'p1' } }))
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('#2\'s unit was cut from par, but the hierarchy now gives feat/9-other; bring the work onto feat/9-other; nothing was merged') })
})

// contract: a child whose reflog proves no origin is refused at merge_child, naming the reflog read
test('an unproven origin is refused at merge_child, naming the reflog', async ($, on) => {
  await arrangeChild(on, {}, git => ({ ...git, created: { ...git.created, a: 'HEAD' } }))
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('its origin is unproven, as the oldest entry of its reflog (`git reflog show a | tail -1`)') })
})

// contract: an unproven child the scope covers only as a descendant is told to recreate its branch from its holder's branch, never from the default branch
test('an unproven descendant child is told to recreate its branch from its holder\'s branch', async ($, on) => {
  const world = createWorld(on, gatedCheckout(git => ({ ...git, created: { ...git.created, a: 'HEAD' } })), { session: coordinator, ...gateOptions, parents: { 2: 1 } })
  await seedDelegatedChild(world, [1])
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('recreate the branch from par with an explicit start point') })
})

// contract: a spawn record whose base the hierarchy no longer allows, beside an allowed origin, names a remedy that ends the refusal rather than the recorded base
test('a stale spawn record beside an allowed origin is told to retire and spawn again, never to move onto the stale base', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-stale': 'p1' } })), parChild())
  await world.ready
  markSpawned(world, [1], 'sid')
  world.files.set(`${records}/spawn/1.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/spawn/1.json`) ?? '{}') as object, base: 'feat/9-stale' }))
  const status = await readFlowStatus($)
  expect(status).toContain('#1\'s spawn record says its unit was cut from feat/9-stale')
  expect(status).not.toContain('bring the work onto feat/9-stale')
  expect(status).toContain('retire #1\'s unit and spawn it again, so its record names par')
})

// contract: a spawned child whose reflog proves no origin is held at its Integrate step, naming the reflog read
test('an unproven origin holds a spawned child\'s Integrate step, naming the reflog', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, created: { ...git.created, a: 'HEAD' } })), { ...parChild(), parents: { 1: 2 } })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  await seedUnit(world, 'parent', { branch: 'par', issues: [2] })
  markSpawned(world, [2], 'parent')
  expect(await readFlowStatus($)).toContain('▸ Integrate · #1\'s unit has an unproven origin: the oldest entry of a\'s reflog')
})

// contract: a spawned child whose issue the hierarchy now places under another holder is held at its Integrate step, naming both bases
test('a re-parented child is held at its Integrate step, naming both bases', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-other': 'p1' } })), { ...parChild(), parents: { 1: 9 } })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  expect(await readFlowStatus($)).toContain('▸ Integrate · #1\'s unit was cut from par, but the hierarchy now gives feat/9-other')
})

// contract: a held child's step names the hold as its action, never the merge into its old parent the hold refuses, nor that merge's command
test('a held child is never told to merge into its old parent', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-other': 'p1' } })), { ...parChild(), parents: { 1: 9 } })
  await world.ready
  markSpawned(world, [1], 'sid')
  const context = await readPromptContext($)
  expect(context).toContain('Next action: stop and tell the user the issue hierarchy holds this unit: #1\'s unit was cut from par')
  expect(context).not.toContain('merge this unit into par')
  expect(await readFlowStatus($)).not.toContain('merge --no-ff a')
})

// contract: a spawned unit cut from the default branch that the hierarchy now places under a holder is held at its PR step
test('a spawned standalone unit re-parented under a holder is held at its PR step', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'chore/5-integrate': 'p1' }, created: { ...git.created, a: 'main' } })),
    { unit: { base: 'c0', baseBranch: 'main', skips: [{ step: 'code', reason: 'covered' }, { step: 'verify', reason: 'covered' }] }, parents: { 1: 5 } })
  await world.ready
  markSpawned(world, [1], 'sid')
  expect(await readFlowStatus($)).toContain('#1\'s unit was cut from main, but the hierarchy now gives chore/5-integrate')
})

// contract: a child with no holder whose origin is one of its blockers' unit branches is accepted
test('a blocker-based child with no holder is accepted', async ($, on) => {
  await arrangeChild(on, { parents: { 2: 0 }, blockers: { 2: [1] } })
  expect((await mergeA($)).text).toContain(queued)
})

// contract: a group unit, declaring its parent issue and that issue's sub-issue, is judged past its own branch and accepted
test('a group unit is accepted', async ($, on) => {
  const world = await arrangeChild(on, { parents: { 21: 2 } })
  await seedUnit(world, 'child', { branch: 'a', issues: [2, 21] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  markSpawned(world, [2, 21], 'child')
  expect((await mergeA($)).text).toContain(queued)
})

// contract: a spawned child whose spawn record holds no base is judged on its origin alone, and accepted under its holder
test('a child whose spawn record holds no base is accepted on its origin', async ($, on) => {
  await arrangeChild(on)
  expect((await mergeA($)).text).toContain(queued)
})

// group: Parent completion
// contract: a holder's upward merge refuses while a descendant that lands in it is not settled, naming it and its state
test('a holder with an unfinished descendant is refused at merge_child, naming it', async ($, on) => {
  await arrangeChild(on, { parents: { 25: 2 } })
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('a holds descendants not settled in it: #25 (no unit)') })
})

// contract: a holder whose own unit is not finished is refused, whatever its descendants
test('a holder whose own unit is working is refused at merge_child', async ($, on) => {
  const world = await arrangeChild(on, { parents: { 25: 2 }, issues: { 25: 'CLOSED' } })
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { base: 'p1', baseBranch: 'par' })
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('a is not finished') })
})

for (const [name, options, settle] of [
  ['an integrated child that stays open', { parents: { 25: 2 } }, async () => {}],
  ['an integrated child whose branch was deleted', { parents: { 25: 2 } }, async (world: World, entry: ReturnType<typeof buildChildEntry>) => {
    await seedObservedEnd(world, entry.identity, 'dead', 'a1', entry.generation!)
  }],
  ['a child closed as completed', { parents: { 25: 2 }, issues: { 25: 'CLOSED' } }, async () => {}],
] as const) {
  // contract: a holder is accepted with integrated but open descendants, a deleted integrated one included, and with descendants closed as completed
  test(`a holder with ${name} is accepted at merge_child`, async ($, on) => {
    const isDeleted = name.includes('deleted')
    const world = await arrangeChild(on, { ...options }, git => isDeleted ? withoutBranch(withGrandchild(git), 'g') : withGrandchild(git))
    const entry = await seedGrandchild(world)
    await settle(world, entry)
    expect((await mergeA($)).text).toContain(queued)
  })
}

// contract: a descendant closed as completed settles only itself, so an open sub-issue under it still refuses the holder's merge_child
test('an open ticket under a closed spec refuses the holder\'s merge_child', async ($, on) => {
  await arrangeChild(on, { parents: { 25: 2, 27: 25 }, issues: { 25: 'CLOSED' } })
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('a holds descendants not settled in it: #27 (no unit)') })
})

// contract: an open decision ticket refuses the holder's merge_child even when it has sub-issues, none of which makes it a container
test('an open decision ticket with a completed child refuses the holder\'s merge_child', async ($, on) => {
  await arrangeChild(on, { parents: { 25: 2, 27: 25 }, issues: { 27: 'CLOSED' }, issueLabels: { 25: ['wayfinder:research'] } })
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('a holds descendants not settled in it: #25 (open decision ticket)') })
})

// contract: an intermediate holder is judged on its full list of child units, so one unsettled child after an integrated one refuses it
test('an intermediate holder is judged on its full child list', async ($, on) => {
  const world = await arrangeChild(on, { parents: { 25: 2, 26: 2 } }, git => ({ ...withGrandchild(git), commits: { ...git.commits, h1: { parents: ['p1'], files: { h: '1' } } }, refs: { ...withGrandchild(git).refs, h: 'h1' } }))
  await seedChildren(world, [buildChildEntry('g', 25, { base: 'p1', baseBranch: 'a' }), buildChildEntry('h', 26, { base: 'p1', baseBranch: 'a' })])
  const refused = await mergeA($)
  expect(refused).toEqual({ isError: true, text: expect.stringContaining('#26 (working)') })
  expect(refused.text).not.toContain('#25')
})

// contract: a sub-issue added under a nearer holder after that holder integrated keeps the outer holder refused until it is settled there
test('a sub-issue added under a nearer integrated holder keeps the outer holder refused', async ($, on) => {
  const world = await arrangeChild(on, { parents: { 25: 2, 27: 25 } }, withGrandchild)
  await seedGrandchild(world)
  expect(await mergeA($)).toEqual({ isError: true, text: expect.stringContaining('#27 (no unit)') })
})

for (const [state, isClosed] of [['deleted-unmerged', false], ['deleted-unmerged', true]] as const) {
  // contract: a deleted-unmerged descendant refuses the holder's merge_child until the user settles it, as by closing its issue
  test(`a ${state} descendant ${isClosed ? 'closed by the user is settled' : 'refuses the holder\'s merge_child'}`, async ($, on) => {
    const world = await arrangeChild(on, { parents: { 25: 2 }, ...isClosed ? { issues: { 25: 'CLOSED' } } : {} }, git => withoutBranch({ ...git, commits: { ...git.commits, g1: { parents: ['p1'], files: { g: '1' } } } }, 'g'))
    const entry = await seedGrandchild(world)
    await seedObservedEnd(world, entry.identity, 'dead', 'g1', entry.generation!)
    const outcome = await mergeA($)
    expect(outcome.text).toContain(isClosed ? queued : '#25 (deleted-unmerged)')
  })
}

// contract: a deleted-unmerged grandchild under a nested holder is settled once its branch is restored and merged into that holder
test('a deleted-unmerged grandchild restored and merged is settled', async ($, on) => {
  const world = await arrangeChild(on, { parents: { 25: 2 } }, git => ({ ...git, refs: { ...git.refs, g: 'g1' },
    commits: { ...git.commits, g1: { parents: ['p1'], files: { g: '1' } }, a1: { ...git.commits['a1']!, parents: [...git.commits['a1']!.parents, 'g1'] } } }))
  const entry = await seedGrandchild(world)
  await seedObservedEnd(world, entry.identity, 'dead', 'g1', entry.generation!)
  expect((await mergeA($)).text).toContain(queued)
})

// contract: an unknown-end grandchild under a nested holder refuses the outer holder's merge_child until the user settles it
test('an unknown-end grandchild refuses the holder\'s merge_child', async ($, on) => {
  const world = await arrangeChild(on, { parents: { 25: 2 } }, git => withoutBranch(git, 'g'))
  await seedGrandchild(world)
  expect((await mergeA($)).text).toContain('#25 (unknown-end)')
})

// group: Hand-cut units
// contract: a child cut by hand, with no spawn record, whose issue the hierarchy now places under another holder is refused at its Integrate step, naming both branches and a remedy
test('a hand-cut child re-parented to another holder is held at its Integrate step, naming both bases', async ($, on) => {
  createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-other': 'p1' } })), { ...parChild(), parents: { 1: 9 } })
  expect(await readFlowStatus($)).toContain('▸ Integrate · #1\'s unit was cut from par, but the hierarchy now gives feat/9-other; bring the work onto feat/9-other')
})

// contract: a child cut by hand with a plain `git switch -c` while on its holder's branch is proven cut from that branch by HEAD's reflog, and passes its Integrate guard
test('a hand-cut child made with git switch -c on its holder\'s branch passes its Integrate guard', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/2-holder': git.refs['par'] ?? '' }, created: { ...git.created, a: 'HEAD' },
    headMoves: { '/repo': switchedOnto('feat/2-holder', 'a') } })), { ...parChild(), unit: { ...parChild().unit, baseBranch: 'feat/2-holder' }, parents: { 1: 2 } })
  await world.ready
  const status = await readFlowStatus($)
  expect(status).toContain('Integrate')
  expect(status).not.toContain('unproven origin')
  expect(status).not.toContain('the hierarchy now gives')
})

// contract: declaring a child made with a plain `git switch -c` on its holder's branch takes that branch as the unit's base, so it reaches Integrate unrefused
test('declaring a child made with git switch -c on its holder\'s branch takes that branch as its base', async ($, on) => {
  const { sessions } = createWorld(on, childCheckout(git => ({ ...git, created: { ...git.created, a: 'HEAD' }, headMoves: { '/repo': switchedOnto('par', 'a') } })),
    { session: noFlow, parents: parChild().parents, holders: parChild().holders })
  expect((await declareFlow($, 'small-feature', [1])).deny).toBeUndefined()
  expect(sessions.get('sid')?.units[0]).toMatchObject({ base: 'p1', baseBranch: 'par' })
  const status = await readFlowStatus($)
  expect(status).not.toContain('the hierarchy now gives')
  expect(status).not.toContain('unproven')
})

// contract: a branch made from HEAD whose surviving checkout onto it came later than its creation is unproven, never the branch that checkout left
test('a branch made from HEAD whose first surviving checkout came after its creation is unproven', async ($, on) => {
  const later = [{ at: 946685100, to: 'a2', subject: 'checkout: moving from feat/9-other to a' }, { at: 946685040, to: 'p1', subject: 'checkout: moving from par to feat/9-other' }]
  createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-other': 'p1' }, created: { ...git.created, a: 'HEAD' }, headMoves: { '/repo': later } })),
    { ...parChild(), parents: { 1: 9 }, holders: { 9: 'feat/9-other' } })
  expect(await readFlowStatus($)).toContain('recreate the branch from feat/9-other with an explicit start point')
})

// contract: a hand-cut child whose HEAD reflog cannot tell where it was cut is held at its Integrate step, naming the remedy with an explicit start point
test('a hand-cut child whose start no HEAD reflog proves is held, naming the explicit start point', async ($, on) => {
  createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/2-holder': git.refs['par'] ?? '' }, created: { ...git.created, a: 'HEAD' } })),
    { ...parChild(), unit: { ...parChild().unit, baseBranch: 'feat/2-holder' }, parents: { 1: 2 } })
  expect(await readFlowStatus($)).toContain('recreate the branch from feat/2-holder with an explicit start point (`git switch -c <new branch> feat/2-holder`)')
})
