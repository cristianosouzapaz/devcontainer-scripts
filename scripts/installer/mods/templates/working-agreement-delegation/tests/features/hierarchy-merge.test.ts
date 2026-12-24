import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { callModTool, readPromptContext } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, childCheckout, coveredSkips, gatedCheckout, gateOptions, parChild, seedChildren, seedDelegatedChild, seedObservedEnd, seedUnit, tipA,
  withoutBranch } from '../support/parallel-worktrees'
import { createWorld, markSpawned, records, seedDelegation } from '../support/world'
import type { Graph, Options, World } from '../support/world'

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

// contract: a delegated held child is told, through op 1's route, to send the coordinator a question naming the hold
test('a delegated held child is told to send the coordinator the hold', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-other': 'p1' } })), { ...parChild(), parents: { 1: 9 } })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  expect(await readPromptContext($)).toContain('send a question to the coordinator naming the hold (#1\'s unit was cut from par')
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

// contract: a descendant that no declaration names but whose spawn record resolves its unit branch to the holder's own is settled there, so the holder is accepted
test('a spawned descendant resolved to the holder\'s own branch by its spawn record is settled at merge_child', async ($, on) => {
  const world = await arrangeChild(on, { parents: { 25: 2 } })
  // why: the session the descendant's spawn record names declares it on a, and no declaration names it, so only the spawn record resolves it there.
  world.files.set(`${records}/s/grand.json`, JSON.stringify({ ...JSON.parse(world.files.get(`${records}/s/child.json`)!) as object,
    sessionId: 'grand', unit: { branch: 'a', issues: [25] }, units: [] }))
  markSpawned(world, [25], 'grand')
  expect((await mergeA($)).text).toContain(queued)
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
  const h = buildChildEntry('h', 26, { base: 'p1', baseBranch: 'a' })
  await seedChildren(world, [buildChildEntry('g', 25, { base: 'p1', baseBranch: 'a' }), h])
  // why: the seeded mirror's current unit is g, so h's succession needs its own head carried from it, as a handoff writes.
  world.files.set(`${records}/s/heir.json`, JSON.stringify({ ...world.sessions.get('sid')!, sessionId: 'heir', unit: h.identity, units: [{ ...h, carriedFrom: 'dead' }] }))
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
