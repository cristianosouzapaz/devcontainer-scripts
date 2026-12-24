import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { mergeA } from '../support/child-merge'
import { mergeThroughGate, readGateFile } from '../support/gates'
import { callModTool, inside } from '../support/helpers'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, seedDelegatedChild, seedUnit, tipA } from '../support/parallel-worktrees'
import { createSpawnWorld, repository } from '../support/spawn'
import { buildScope, createWorld, delegatedFile, markSpawned, scopeFile } from '../support/world'
import type { Checkout, Graph, World } from '../support/world'
/** The decision prose child `a` commits in place of its code. */
const prose = { 'GLOSSARY.md': 'terms', 'docs/adr/0001-x.md': 'decision' }

/** Plan's line for issue 12 once its decision branch landed in `main`: no unit, and spawn would start it from `main`. */
const startLine = '#12 feat(mod): spawn a unit · unit none · blocked by none · can start now from main (0/4 units running; spawn rechecks under its lock)'

/**
 * Rewrites child `a`'s two commits to hold the given files over its parent's.
 * @param files - The files `a1` and `a2` add.
 * @param change - A further history change.
 * @returns The history change.
 */
const childFiles = (files: Record<string, string>, change: (git: Graph) => Graph = git => git) => (git: Graph): Graph => {
  const par = git.commits.p1?.files ?? {}
  return change({ ...git, commits: { ...git.commits, a1: { parents: ['p1'], files: { ...par, ...files } }, a2: { parents: ['a1'], files: { ...par, ...files } } } })
}

/**
 * Seeds child `a` as a Fix of issue 2 declared by a session spawn never started, with Triage as given, under the spawned parent `par` of issue 1.
 * @param world - The world.
 * @param isTriaged - Whether Triage is done.
 * @returns Once seeded.
 */
async function seedDecisionChild(world: World, isTriaged = true): Promise<void> {
  await world.ready
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: isTriaged ? [{ step: 'triage', reason: 'covered' }] : [], base: 'p1', baseBranch: 'par' }, 'fix')
  await seedUnit(world, 'parent', { branch: 'par', issues: [1] }, { skips: ['grill', 'spec', 'code', 'verify'].map(step => ({ step, reason: 'covered' })) })
  markSpawned(world, [1], 'parent')
  world.nativeParents[2] = 1
  world.files.set(scopeFile('sid'), buildScope('sid', [1, 2]))
  for (const sha of ['a1', tipA]) world.files.set(delegatedFile(sha), JSON.stringify({ v: 1, key: sha, sha, branch: 'a' }))
}

/**
 * Builds the coordinator's world over a gated checkout whose child `a` holds the given change.
 * @param on - The test's hooks.
 * @param live - The checkout.
 * @returns The world.
 */
const createCoordinatorWorld = (on: Parameters<typeof createWorld>[0], live: Checkout): World => createWorld(on, live, { session: coordinator, ...gateOptions })

// group: Decision-prose children
// contract: a declared child whose change since its base is only decision prose, with its user steps done, is merged after its gate though it is at Diagnose
test('a decision-prose child is merged after its gate', async ($, on) => {
  const live = gatedCheckout(childFiles(prose))
  const world = createCoordinatorWorld(on, live)
  await seedDecisionChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(live.graph?.refs.par).toBe(mergeA)
})

for (const [name, change, isTriaged, words] of [
  ['with one code path', childFiles({ ...prose, 'src/a.ts': 'code' }), true, 'src/a.ts'],
  ['with Triage not done', childFiles(prose), false, 'Triage'],
  ['with a merge commit from its landing branch', childFiles(prose, git => ({ ...git, commits: { ...git.commits, a2: { ...git.commits.a2!, parents: ['a1', 'p1'] } } })), true,
    'cut a new branch from par'],
  ['with a symlink named GLOSSARY.md', childFiles({ ...prose, 'GLOSSARY.md': 'symlink:src/par.ts' }), true, 'GLOSSARY.md'],
] as const) {
  // contract: a declared child is no decision-prose child when a changed path is not decision prose, a user step is not done, a merge commit is in its range or an entry is not a regular file: it is refused naming the cause, before any gate
  test(`a declared child ${name} is refused, naming the cause`, async ($, on) => {
    const live = gatedCheckout(change)
    const world = createCoordinatorWorld(on, live)
    await seedDecisionChild(world, isTriaged)
    const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(words)
    expect(live.graph?.refs.par).toBe('p1')
    expect(readGateFile(world)).toBeUndefined()
  })
}

// contract: a spawned Small feature whose only change is an ADR, merged by merge_child, reads integrated in plan and spawn refuses it
test('a spawned Small feature changing only an ADR reads integrated once merge_child merged it, and spawn refuses it', async ($, on) => {
  const live = gatedCheckout(childFiles({ 'docs/adr/0003-x.md': 'decision' }))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, herdrEnv: inside })
  await seedDelegatedChild(world)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA})`)
  expect((await callModTool($, 'plan')).text).toMatch(/^#2 [^\n]*· unit integrated/m)
  expect((await callModTool($, 'spawn', { number: 2 })).isError).toBe(true)
})

/**
 * Builds the spawn repository where the given branch of issue 12, cut from `main` at `m0`, committed only `GLOSSARY.md`, and `main` stands at
 * the given commit: `m1` merged it, `m0` did not yet.
 * @param branch - The decision branch.
 * @param main - Where `main` stands.
 * @returns The checkout.
 */
function buildLandedSpawnCheckout(branch: string, main = 'm1'): Checkout {
  const checkout = repository()
  const graph = checkout.graph!
  checkout.graph = { ...graph, commits: { ...graph.commits, d1: { parents: ['m0'], files: { 'GLOSSARY.md': 'terms' } }, m1: { parents: ['m0', 'd1'], files: { 'GLOSSARY.md': 'terms' } } },
    refs: { ...graph.refs, main, 'origin/main': main, [branch]: 'd1' }, created: { ...graph.created, [branch]: 'main' } }
  return checkout
}

/**
 * Builds the coordinator's spawn world where the given branch of issue 12, cut from `main` at `m0`, committed only `GLOSSARY.md` and `main` merged it.
 * @param on - The test's hooks.
 * @param branch - The landed branch.
 * @param checkout - The repository, landed by default.
 * @returns The world.
 */
async function createLandedSpawnWorld(on: Parameters<typeof createWorld>[0], branch: string, checkout = buildLandedSpawnCheckout(branch)): Promise<World> {
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  await seedUnit(world, 'decider', { branch, issues: [12] }, { skips: [{ step: 'triage', reason: 'covered' }], base: 'm0', baseBranch: 'main' }, 'fix')
  return world
}

// contract: a landed decision branch leaves its issue with no unit: plan lists it as able to start and spawn starts it on a new branch
test('spawn starts #12 on a new branch once its decision prose landed', async ($, on) => {
  await createLandedSpawnWorld(on, 'decide-12')
  expect((await callModTool($, 'plan')).text).not.toContain('decide-12')
  expect((await callModTool($, 'plan')).text).toContain('#12 feat(mod): spawn a unit · unit none · blocked by none · can start now from main')
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
})

// contract: when the landed branch has spawn's exact name for the issue, spawn refuses, naming it and that deleting it lets spawn go on
test('spawn refuses when the landed branch has its exact name, naming it', async ($, on) => {
  await createLandedSpawnWorld(on, 'feat/12-spawn-a-unit')
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain('delete feat/12-spawn-a-unit, then spawn again')
})

/**
 * Reads plan's line for issue 12, once the clock moved past the GitHub cache.
 * @param $ - The test's engine.
 * @param world - The world.
 * @returns The line.
 */
async function readPlanLine($: Engine, world: World): Promise<string> {
  await world.clock.advance(61000)
  return (await callModTool($, 'plan')).text.split('\n').find(line => line.startsWith('#12 ')) ?? ''
}

// contract: once its decision branch landed, the mod writes no delivered label on its issue, and plan lists the issue as able to start from the landing branch
test('#12 gets no delivered label once its decision prose landed, and plan lists it as able to start from main', async ($, on) => {
  const world = await createLandedSpawnWorld(on, 'decide-12')
  expect(await readPlanLine($, world)).toBe(startLine)
  expect(world.runs.filter(run => run.startsWith('gh') && run.includes('delivered'))).toEqual([])
})

// contract: a decision branch merged into its landing branch by hand, with no merge_child, gives the same plan line as a landed one
test('a decision branch merged into main by hand gives #12 the same plan line', async ($, on) => {
  const checkout = buildLandedSpawnCheckout('decide-12', 'm0')
  const world = await createLandedSpawnWorld(on, 'decide-12', checkout)
  expect(await readPlanLine($, world)).toContain('declared on decide-12')
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, main: 'm1' } }
  expect(await readPlanLine($, world)).toBe(startLine)
})

// contract: a commit added by hand to a landed decision branch makes it hold its issue again, so with another branch declaring the issue plan reports it ambiguous between both
test('a commit added by hand to the landed branch while another branch holds #12 makes plan report #12 ambiguous', async ($, on) => {
  const checkout = buildLandedSpawnCheckout('decide-12')
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, 'fix/12-next': 'm1' }, created: { ...checkout.graph!.created, 'fix/12-next': 'main' } }
  const world = await createLandedSpawnWorld(on, 'decide-12', checkout)
  await seedUnit(world, 'other', { branch: 'fix/12-next', issues: [12] }, { skips: [{ step: 'triage', reason: 'covered' }], base: 'm1', baseBranch: 'main' }, 'fix')
  expect(await readPlanLine($, world)).toContain('declared on fix/12-next')
  const graph = checkout.graph
  checkout.graph = { ...graph, commits: { ...graph.commits, d2: { parents: ['d1'], files: { 'GLOSSARY.md': 'more terms' } } }, refs: { ...graph.refs, 'decide-12': 'd2' } }
  const line = await readPlanLine($, world)
  expect(line).toContain('#12\'s unit is ambiguous')
  expect(line).toContain('decide-12')
  expect(line).toContain('fix/12-next')
})

// contract: a failed git read while judging a unit with no recorded base branch leaves its issue held: plan names the read and spawn starts nothing
test('a failed read while judging a decision branch with no base branch leaves #12 held, plan naming the read', async ($, on) => {
  const failRun = (argv: string[]): { exitCode: number; stderr: string } | undefined =>
    argv.join(' ').includes('merge-base --is-ancestor m0 d1') ? { exitCode: 128, stderr: 'fatal: bad object m0' } : undefined
  const world = createSpawnWorld(on, [], { 12: {} }, { failRun }, buildLandedSpawnCheckout('decide-12'))
  await world.ready
  await seedUnit(world, 'decider', { branch: 'decide-12', issues: [12] }, { skips: [{ step: 'triage', reason: 'covered' }], base: 'm0' }, 'fix')
  const line = await readPlanLine($, world)
  expect(line).toContain('whether m0 is in d1\'s history is unreadable')
  expect(line).not.toContain('can start now')
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(true)
})
