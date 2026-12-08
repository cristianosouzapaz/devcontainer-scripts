import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { callModTool, readRevision } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, seedChildren, seedObservedEnd } from '../support/parallel-worktrees'
import { createSpawnWorld, repository, seedFinishedUnit } from '../support/spawn'
import { buildScope, scopeFile } from '../support/world'
import type { Checkout, World } from '../support/world'

/** An issue as the spawn's GitHub read returns it. */
type Issues = Parameters<typeof createSpawnWorld>[2]

/** The branch spawn cuts for issue 12. */
const unitBranch = 'feat/12-spawn-a-unit'
/** A container that is no ready-for-agent issue of its own. */
const branchless = { labels: [] as string[] }
/** Issue 7's finished unit on p1, cut from and merged into the holder's branch, which holds its work. */
const integratedSeven = { created: { 'feat/7-parent-work': 'chore/5-integrate' }, moved: ['feat/7-parent-work'] }

/**
 * Builds the spawn repository with holder branches: `chore/5-integrate` at c2, which holds p1 (issue 7's work), and the given refs.
 * @param refs - Refs beside the defaults, such as another holder's branch.
 * @param changes - Graph fields laid over the defaults.
 * @returns The checkout.
 */
function holders(refs: Record<string, string> = {}, changes: Partial<NonNullable<Checkout['graph']>> = {}): Checkout {
  const checkout = repository()
  const graph = checkout.graph!
  const { commits = {}, ...rest } = changes
  checkout.graph = { ...graph, ...rest, commits: { ...graph.commits, c2: { parents: ['p1'], files: { a: '1', c: '1' } }, ...commits },
    refs: { ...graph.refs, 'chore/5-integrate': 'c2', ...refs } }
  return checkout
}

/**
 * Creates the coordinator's world for these issues, every one of them in its scope.
 * @param on - The test's hook registration.
 * @param issues - The issues GitHub knows.
 * @param checkout - The repository.
 * @returns The world, ready.
 */
async function arrange(on: On, issues: Issues, checkout = holders()): Promise<World> {
  const world = createSpawnWorld(on, [], issues, {}, checkout)
  await world.ready
  return world
}

/**
 * Spawns issue 12 and reads where its branch starts.
 * @param $ - The test's engine.
 * @param world - The world.
 * @returns The spawn's outcome and the commit its branch was cut at, undefined when none was cut.
 */
async function spawnTwelve($: Engine, world: World): Promise<{ text: string; isError: boolean; base: string | undefined }> {
  const outcome = await callModTool($, 'spawn', { number: 12 })
  const base = outcome.isError ? undefined : await readRevision(world, unitBranch)
  return { ...outcome, base }
}

for (const [name, issues] of [
  ['depth 2', { 5: branchless, 30: { parent: 5, labels: [] }, 12: { parent: 30 } }],
  ['depth 3', { 5: branchless, 30: { parent: 5, labels: [] }, 31: { parent: 30, labels: [] }, 12: { parent: 31 } }],
] satisfies [string, Issues][]) {
  // contract: a ticket under branchless containers is cut from its holder, the nearest ancestor with a unit branch, and plan names that base
  test(`a ticket at ${name} under branchless containers starts from its holder's branch`, async ($, on) => {
    const world = await arrange(on, issues)
    expect((await callModTool($, 'plan')).text).toContain('can start now from chore/5-integrate')
    expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'c2' })
  })
}

// contract: the nearest ancestor with a unit branch is the holder, before a farther one
test('the nearest holder wins over a farther one', async ($, on) => {
  const world = await arrange(on, { 5: branchless, 30: { parent: 5, labels: [] }, 12: { parent: 30 } }, holders({ 'feat/30-spec': 'p1' }))
  expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'p1' })
})

// contract: a walk that reaches the integration issue while it has no unit branch holds the issue in plan and spawn, naming the cause
test('a ticket under a branchless integration issue is held, naming it, in plan and spawn', async ($, on) => {
  const world = await arrange(on, { 799: { labels: ['roadmap'] }, 30: { parent: 799, labels: [] }, 12: { parent: 30 } })
  expect((await callModTool($, 'plan')).text).toContain('#12 waits, held: integration issue #799 has no unit branch')
  expect(await spawnTwelve($, world)).toMatchObject({ isError: true, text: expect.stringContaining('held: integration issue #799 has no unit branch') })
  expect(await readRevision(world, unitBranch)).toBe('')
})

// group: Containers
// contract: a container with no unit is refused by spawn and plan, in scope or not, naming its open live children
test('a branchless container is refused, in scope or only under it, naming its live children', async ($, on) => {
  const world = await arrange(on, { 5: branchless, 30: { parent: 5 }, 12: { parent: 30 }, 13: { parent: 30 }, 14: { parent: 30, state: 'CLOSED', stateReason: 'NOT_PLANNED' } })
  const refusal = '#30 is a container: spawn its children: #12, #13'
  expect((await callModTool($, 'plan')).text).toContain(refusal)
  expect(await callModTool($, 'spawn', { number: 30 })).toEqual({ text: expect.stringContaining(refusal), isError: true })
  world.files.set(scopeFile('sid'), buildScope('sid', [5]))
  expect(await callModTool($, 'spawn', { number: 30 })).toEqual({ text: expect.stringContaining(refusal), isError: true })
})

for (const [name, reason, isContainer] of [
  ['an issue whose children are all closed as not planned or duplicate is a leaf again', 'NOT_PLANNED', false],
  ['an issue with a reopened child is a container again', 'REOPENED', true],
] as const) {
  // contract: container status is judged fresh from the children's state reasons: a dropped split leaves a leaf, a reopened child makes a container
  test(name, async ($, on) => {
    const children: Issues = reason === 'REOPENED' ? { 13: { parent: 30, stateReason: 'REOPENED' } }
      : { 13: { parent: 30, state: 'CLOSED', stateReason: 'NOT_PLANNED' }, 14: { parent: 30, state: 'CLOSED', stateReason: 'DUPLICATE' } }
    await arrange(on, { 30: {}, ...children })
    const outcome = await callModTool($, 'spawn', { number: 30 })
    expect(outcome.text.includes('is a container')).toBe(isContainer)
    expect(outcome.isError).toBe(isContainer)
  })
}

// contract: an issue that has a unit when it gains children keeps it: it is never refused as a container, and it is its children's base
test('an existing unit that gained children is kept and is its children\'s base', async ($, on) => {
  const world = await arrange(on, { 30: {}, 12: { parent: 30 } }, holders({ 'feat/30-spec': 'p1' }))
  const plan = (await callModTool($, 'plan')).text
  expect(plan).not.toContain('#30 is a container')
  expect(plan).toMatch(/#30 [^\n]* · unit working/)
  expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'p1' })
})

// contract: a wayfinder decision ticket never gets a unit
test('a decision ticket is never spawned', async ($, on) => {
  await arrange(on, { 12: { labels: ['ready-for-agent', 'wayfinder:research'] } })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('#12 is a decision ticket (wayfinder:research)'), isError: true })
})

// group: Blockers under a holder
// contract: under a holder, every open blocker that is not an ancestor must be integrated into the holder's branch, each named while it is not
test('several blockers under a holder: the issue waits naming each one not integrated into the holder', async ($, on) => {
  const checkout = holders({}, integratedSeven)
  const world = await arrange(on, { 5: branchless, 30: { parent: 5, labels: [] }, 12: { parent: 30, blockedBy: [{ number: 7, state: 'OPEN' }, { number: 8, state: 'OPEN' }] } }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  const outcome = await spawnTwelve($, world)
  expect(outcome).toMatchObject({ isError: true, text: expect.stringContaining('its dependency #8\'s unit is working') })
  expect(outcome.text).not.toContain('#7')
})

// contract: a blocker already integrated into the holder's branch lets the issue start from that branch
test('a blocker already integrated into the holder lets the issue start from the holder', async ($, on) => {
  const checkout = holders({}, integratedSeven)
  const world = await arrange(on, { 5: branchless, 30: { parent: 5, labels: [] }, 12: { parent: 30, blockedBy: [{ number: 7, state: 'OPEN' }] } }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'c2' })
})

// contract: a blocker that is one of the issue's ancestors is where it lands, so it is never waited on
test('a blocker that is an ancestor is ignored', async ($, on) => {
  const world = await arrange(on, { 5: branchless, 30: { parent: 5, labels: [] }, 12: { parent: 30, blockedBy: [{ number: 30, state: 'OPEN' }, { number: 5, state: 'OPEN' }] } })
  expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'c2' })
})

// group: Container blockers
// contract: a branchless container blocker waits while a live descendant is not settled in the holder's branch, naming it
test('a branchless container blocker waits while a descendant is unsettled where the issue lands', async ($, on) => {
  const world = await arrange(on, { 5: branchless, 12: { parent: 5, blockedBy: [{ number: 40, state: 'OPEN' }] }, 40: { labels: [] }, 41: { parent: 40, labels: [] },
    42: { parent: 40, state: 'CLOSED' } })
  expect(await spawnTwelve($, world)).toMatchObject({ isError: true,
    text: expect.stringContaining('its dependency #40 is a container whose descendants are not integrated into chore/5-integrate: #41 (no unit)') })
})

// contract: a branchless container blocker is satisfied once each live descendant is integrated into the holder, one whose branch was deleted after its merge included
test('a branchless container blocker is satisfied once every descendant is integrated, a deleted branch included', async ($, on) => {
  const checkout = holders({ 'chore/5-integrate': 'i3' }, { ...integratedSeven, commits: { d1: { parents: ['m0'], files: { d: '1' } }, i3: { parents: ['c2', 'd1'], files: { a: '1', c: '1', d: '1' } } } })
  const world = await arrange(on, { 5: branchless, 12: { parent: 5, blockedBy: [{ number: 40, state: 'OPEN' }] }, 40: { labels: [] }, 7: { parent: 40 }, 43: { parent: 40 } }, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  const gone = buildChildEntry('gone', 43, { base: 'm0', baseBranch: 'chore/5-integrate' })
  await seedChildren(world, [gone])
  await seedObservedEnd(world, gone.identity, 'dead', 'd1', gone.generation!)
  expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'i3' })
})

// contract: with no holder, a branchless container blocker that has a holder gives that holder's branch as the base, even with every descendant closed
test('with no holder, the container blocker\'s holder is the base, even with every descendant closed', async ($, on) => {
  const world = await arrange(on, { 5: branchless, 12: { blockedBy: [{ number: 40, state: 'OPEN' }] }, 40: { parent: 5, labels: [] }, 41: { parent: 40, state: 'CLOSED' } })
  expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'c2' })
})

// contract: with no holder on either side, a container blocker holds the issue while it has an open descendant
test('with no holder on either side, the issue waits for the container\'s open descendants', async ($, on) => {
  await arrange(on, { 12: { blockedBy: [{ number: 40, state: 'OPEN' }] }, 40: { labels: [] }, 41: { parent: 40, labels: [] } })
  expect(await callModTool($, 'spawn', { number: 12 })).toEqual({ text: expect.stringContaining('its dependency #40 is a container with no unit branch and open descendants: #41'), isError: true })
})

// contract: with no holder on either side, a container blocker whose descendants are all closed as completed gives the default branch
test('with no holder on either side, a container blocker with every descendant closed gives the default branch', async ($, on) => {
  const world = await arrange(on, { 12: { blockedBy: [{ number: 40, state: 'OPEN' }] }, 40: { labels: [] }, 41: { parent: 40, state: 'CLOSED' }, 42: { parent: 40, state: 'CLOSED', stateReason: 'NOT_PLANNED' } })
  expect(await spawnTwelve($, world)).toMatchObject({ isError: false, base: 'm0' })
})

// contract: a branchless sub-container of a container blocker is judged through its own descendants
test('a branchless sub-container of a container blocker is judged through its descendants', async ($, on) => {
  const world = await arrange(on, { 5: branchless, 12: { parent: 5, blockedBy: [{ number: 40, state: 'OPEN' }] }, 40: { labels: [] }, 44: { parent: 40, labels: [] }, 45: { parent: 44, labels: [] } })
  const outcome = await spawnTwelve($, world)
  expect(outcome).toMatchObject({ isError: true, text: expect.stringContaining('#45 (no unit)') })
  expect(outcome.text).not.toContain('#44 (')
})
