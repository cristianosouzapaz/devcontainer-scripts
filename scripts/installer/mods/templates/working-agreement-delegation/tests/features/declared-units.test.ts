import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { mergeA } from '../support/child-merge'
import { mergeThroughGate, readGateFile } from '../support/gates'
import { callModTool, enterOwnPrompt, inside, readRevision } from '../support/helpers'
import { test } from '../support/kit'
import { coveredSkips, gatedCheckout, gateOptions, seedSpawnedChild, seedUnit, tipA } from '../support/parallel-worktrees'
import { createSpawnWorld, repository } from '../support/spawn'
import { branch as retireBranch, createScene, delegate, repository as retireRepository, stamp, transcripts } from '../support/retire'
import { buildScope, coordinatorHost, createTestPort, createWorld, declarationFile, records, scopeFile, seedHostRecord } from '../support/world'
import { pruneLayerRecords } from '../../hooks/core/delegation-pruning'
import type { Checkout, World } from '../support/world'

const odd = 'decisions-on-twelve'

/**
 * Writes the declaration record of a unit on a branch, as declare_flow writes it for a session no spawn record names.
 * @param world - The world.
 * @param branch - The unit's branch.
 * @param issues - Its issues.
 * @param flow - The flow it declares.
 * @returns Once the record is written.
 */
async function seedDeclared(world: World, branch: string, issues: number[], flow = 'fix'): Promise<void> {
  const identity = { branch, issues }
  world.files.set(await declarationFile(identity), JSON.stringify({ v: 1, identity, flow }))
}

/**
 * Builds a checkout on the given branch where `feat` is two commits past `main` and `Y` is level with `main`.
 * @param current - The branch checked out.
 * @param extra - Checkout fields replacing the defaults.
 * @returns The checkout.
 */
const sharedCheckout = (current: string, extra: Partial<Checkout> = {}): Checkout => ({
  branch: current,
  graph: { commits: { m0: { parents: [], files: {} }, f1: { parents: ['m0'], files: { 'src/a.ts': 'a' } }, f2: { parents: ['f1'], files: { 'src/a.ts': 'a', 'src/b.ts': 'b' } } },
    refs: { main: 'm0', 'origin/main': 'm0', feat: 'f2', Y: 'm0' } },
  ...extra,
})

/**
 * Seeds two units on `feat`: issue 5's cut from `m0`, then issue 6's cut from `f1`, which closes issue 5's slice and so freezes it.
 * @param world - The world.
 * @returns Once both are seeded.
 */
async function seedFrozen(world: World): Promise<void> {
  await seedUnit(world, 'a', { branch: 'feat', issues: [5] }, { base: 'm0' }, 'fix')
  await seedUnit(world, 'b', { branch: 'feat', issues: [6] }, { base: 'f1' }, 'fix')
}

/**
 * Reads the plan line of an issue.
 * @param $ - The engine.
 * @param issue - The issue.
 * @returns The line, empty when plan lists none.
 */
async function readPlanLine($: Parameters<typeof callModTool>[0], issue: number): Promise<string> {
  return (await callModTool($, 'plan')).text.split('\n').find(line => line.startsWith(`#${issue} `)) ?? ''
}

// contract: once every declared unit of an issue is integrated, plan reads the issue integrated and spawn starts no second unit of it, however many branches delivered it
test('#5 integrated on feat, then declared again on Y and integrated there, reads integrated in plan, and spawn refuses it', async ($, on) => {
  const checkout: Checkout = { branch: 'main', graph: { commits: { m0: { parents: [], files: {} }, f1: { parents: ['m0'], files: { 'src/a.ts': 'a' } } },
    refs: { main: 'f1', 'origin/main': 'f1', feat: 'f1', Y: 'f1' } }, worktrees: { '/repo': { branch: 'main' } } }
  const world = createSpawnWorld(on, [], { 5: {} }, {}, checkout)
  await seedUnit(world, 'x', { branch: 'feat', issues: [5] }, { base: 'm0', baseBranch: 'main' }, 'fix')
  await seedUnit(world, 'y', { branch: 'Y', issues: [5] }, { base: 'm0', baseBranch: 'main' }, 'fix')
  expect(await readPlanLine($, 5)).toContain('unit integrated')
  const spawned = await callModTool($, 'spawn', { number: 5 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain('is integrated, so spawn starts no second unit')
})

// contract: plan judges each declaration on a branch on its own: a frozen unit of an issue never releases a later unit on the same branch that declares it too, whichever it judges first
test('plan reads #5 declared on feat while a later unit there declares it beside its frozen one', async ($, on) => {
  const world = createSpawnWorld(on, [], { 5: {}, 6: {} }, {}, sharedCheckout('main', { worktrees: { '/repo': { branch: 'main' } } }))
  // why: the world lists records in the order they were written, so the frozen one is judged first, the order a judgement shared by branch alone got wrong.
  await seedUnit(world, 'a', { branch: 'feat', issues: [5] }, { base: 'm0' }, 'fix')
  await seedUnit(world, 'b', { branch: 'feat', issues: [5, 6] }, { base: 'f1' }, 'fix')
  const line = await readPlanLine($, 5)
  expect(line).toContain('declared on feat')
  expect(line).not.toContain('unit none')
  expect(line).not.toContain('can start now')
})

// group: spawn and plan
// contract: spawn never adopts a declared branch: it refuses, naming the branch and the ways forward, while the branch exists and holds the issue
test('spawn for #12 is refused while a declared branch of any name holds it', async ($, on) => {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, [odd]: 'm0' } }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  await seedDeclared(world, odd, [12])
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain(odd)
  expect(spawned.text).toMatch(/continue .*worktree/)
  expect(spawned.text).toContain('retire')
  expect((await callModTool($, 'plan')).text).toContain(odd)
})

// contract: spawn refusing a declared branch with no commit ahead of its base also names deleting it, which loses nothing
test('spawn for #12 refused by a declared branch with no commit ahead of its base names git branch -D', async ($, on) => {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, [odd]: 'm0' } }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  await seedUnit(world, 'd', { branch: odd, issues: [12] }, { base: 'm0' }, 'fix')
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain(`holds no commit ahead of its base, so you may instead delete ${odd}`)
  expect(spawned.text).toContain(`git branch -D ${odd}`)
})

// contract: spawn for a ready issue declared only on the default branch starts it, and while that session runs, spawn's reply and plan name it as holding nothing
test('spawn for #12 declared only on main starts it on a new branch', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {} })
  await world.ready
  await seedUnit(world, 'tri', { branch: 'main', issues: [12] }, {}, 'fix')
  seedHostRecord(world, 'tri', JSON.stringify(coordinatorHost))
  expect((await callModTool($, 'plan')).text).toContain('session tri on main also declares #12; it holds nothing')
  const spawned = await callModTool($, 'spawn', { number: 12 })
  expect(spawned.isError).toBe(false)
  expect(spawned.text).toContain('session tri on main also declares #12; it holds nothing')
  expect((await callModTool($, 'plan')).text).not.toMatch(/#12[^\n]*unit branch main\b/)
})

// contract: a declaration of an issue on the default branch gives no child of that issue a holder: plan names the parent as having no unit branch, never the default branch
test('a child of #12 declared only on main takes no holder from main', async ($, on) => {
  const world = createSpawnWorld(on, [], { 12: {}, 13: { parent: 12 } })
  await seedUnit(world, 'tri', { branch: 'main', issues: [12] }, {}, 'fix')
  seedHostRecord(world, 'tri', JSON.stringify(coordinatorHost))
  const line = await readPlanLine($, 13)
  expect(line).toContain('parent #12 (no unit branch)')
  expect(line).not.toContain('unit branch main')
})

// contract: plan names the one branch still holding an issue whose earlier unit is frozen, never reporting it ambiguous
test('plan names Y as the unit branch of #5 once its unit on feat is frozen', async ($, on) => {
  const world = createSpawnWorld(on, [], { 5: {}, 6: {} }, {}, sharedCheckout('main', { worktrees: { '/repo': { branch: 'main' } } }))
  await seedFrozen(world)
  await seedUnit(world, 'y', { branch: 'Y', issues: [5] }, { base: 'm0' }, 'fix')
  const line = await readPlanLine($, 5)
  expect(line).toContain('declared on Y')
  expect(line).not.toContain('ambiguous')
})

// contract: once a Follow-up child declares a descendant on its own branch, plan still names the Close out's integration branch as that descendant's unit branch, never ambiguous
test("plan names the integration branch as #12's unit branch after a Follow-up child declares it", async ($, on) => {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, int: 'm0', 'fix/12-child': 'm0' } }
  const world = createSpawnWorld(on, [], { 12: {} }, {}, checkout)
  await world.ready
  await seedDeclared(world, 'int', [12], 'close-out')
  await seedDeclared(world, 'fix/12-child', [12], 'follow-up')
  const line = await readPlanLine($, 12)
  expect(line).toContain('declared on int')
  expect(line).not.toContain('ambiguous')
})

// group: merge_child of an unspawned child
// contract: a finished child no spawn record names, whose issue the scope covers, is merged after its gate, its parent moved by compare-and-set; the head of its declaration's succession speaks for it
test('a finished declared child with no spawn record is merged into its parent', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedSpawnedChild(world)
  world.files.delete(`${records}/spawn/2.json`)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain(`Merged a into par (merge ${mergeA}), recorded as delegated`)
  expect(live.graph?.refs.par).toBe(mergeA)
})

// contract: once merge_child integrates a declared child no spawn record names, its issue reads integrated: plan shows its unit integrated, and spawn starts no second unit of it
test('a declared child merged with no spawn record reads integrated in plan, and spawn refuses #2', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, herdrEnv: inside })
  await seedSpawnedChild(world)
  world.files.delete(`${records}/spawn/2.json`)
  expect((await mergeThroughGate($, world, { child: 'a', tip: tipA })).text).toContain('Merged a into par')
  expect(await readPlanLine($, 2)).toContain('unit integrated')
  const spawned = await callModTool($, 'spawn', { number: 2 })
  expect(spawned.isError).toBe(true)
  expect(spawned.text).toContain('is integrated, so spawn starts no second unit')
})

// contract: an unspawned child whose declaration succession is invalid is refused before any gate, naming it
test('a declared child with no spawn record and an invalid succession is refused, naming it', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedSpawnedChild(world)
  world.files.delete(`${records}/spawn/2.json`)
  await seedUnit(world, 'twin', { branch: 'a', issues: [2, 3] }, { skips: coveredSkips(), base: 'p1', baseBranch: 'par' })
  const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('a holds 2 declarations of #2')
  expect(live.graph?.refs.par).toBe('p1')
  expect(readGateFile(world)).toBeUndefined()
})

// contract: a declared child whose recorded base is not an ancestor of its landing branch's tip is refused, naming both
test('a declared child whose base is not in its landing branch is refused, naming both', async ($, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedSpawnedChild(world)
  world.files.delete(`${records}/spawn/2.json`)
  await seedUnit(world, 'child', { branch: 'a', issues: [2] }, { skips: coveredSkips(), base: 'a1', baseBranch: 'par' })
  const outcome = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain('a1')
  expect(outcome.text).toContain('is not an ancestor of par')
  expect(live.graph?.refs.par).toBe('p1')
})

// group: Successors
// contract: a session that carries a unit of a live scope no spawn record names has nothing to rebind: its next prompt says nothing of a rebind, a guarded call goes on, and no spawn record is written
test('a session carrying an unspawned unit of a live scope is told of no rebind, denied nothing, and leaves no spawn record', async ($, on) => {
  const world = createWorld(on, { branch: 'feature' }, { session: { flow: 'fix' }, unit: { carriedFrom: 'old' } })
  await world.ready
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  expect((await createTestPort(world).readFlow({ form: 'session', fields: ['carriedFrom'] })).carriedFrom).toEqual({ kind: 'found', value: 'old' })
  expect(await enterOwnPrompt($, 'go on')).not.toContain('carried unit')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/spawn/`))).toEqual([])
})

/**
 * Arranges issue 12's unit on the retire scene's branch as one spawn never started: no spawn record and no workspace, declared by session
 * `decider`, whose host record is as given.
 * @param on - The test's hooks.
 * @param host - The decider's host record, none when undefined.
 * @param checkout - The repository.
 * @returns The world.
 */
async function arrangeUnspawned(on: Parameters<typeof createWorld>[0], host: object | undefined, checkout = retireRepository()): Promise<World> {
  const { world, session } = await createScene(on, {}, checkout, { isAbsent: true })
  delegate(world, [12])
  const mirror = JSON.parse(world.files.get(`${records}/s/${session}.json`) ?? '{}') as Record<string, unknown>
  for (const path of [`${records}/spawn/12.json`, `${records}/s/${session}.json`, `${transcripts}/${session}.jsonl`]) world.files.delete(path)
  world.files.set(`${records}/s/decider.json`, JSON.stringify({ ...mirror, sessionId: 'decider' }))
  world.files.set(`${transcripts}/decider.jsonl`, '{}\n')
  if (host) seedHostRecord(world, 'decider', JSON.stringify(host))
  return world
}

for (const [name, host, words] of [
  ['while its declaring session runs', coordinatorHost, 'end that session first'],
  ['when its declaring session has no host record', undefined, 'decider'],
] as const) {
  // group: Retiring an unspawned unit
  // contract: retire_unit finds an unspawned unit through its declaration and refuses it, changing nothing, unless every session of its succession is proven gone
  test(`retire_unit refuses an unspawned unit ${name}`, async ($, on) => {
    const world = await arrangeUnspawned(on, host)
    const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toContain(words)
    expect(world.files.has(await declarationFile({ branch: retireBranch, issues: [12] }))).toBe(true)
  })
}

// contract: retire_unit judges a declaring session by the layer's host record alone: a session that ended before the upgrade has only the core's record, so whether it ended is unknown, and the retirement is refused naming the layer's record and the remedy
test('retire_unit refuses an unspawned unit whose declaring session left only the core\'s host record, naming the layer\'s record and the remedy', async ($, on) => {
  const world = await arrangeUnspawned(on, undefined)
  world.files.set(`${records}/host/decider.json`, JSON.stringify({ ...coordinatorHost, pid: 999, pidStart: '1' }))
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain(`whether #12's declaring session decider ended is unknown, as its host record ${records}/dhost/decider.json records no ended process; `
    + 'continue it in its worktree, or integrate it')
  expect(world.files.has(await declarationFile({ branch: retireBranch, issues: [12] }))).toBe(true)
})

// contract: once its declaring session has ended, retire_unit retires an unspawned unit: its tip kept under refs/retired/, its declaration removed, the declaring session's transcript kept, and another branch may then declare the issue
test('retire_unit retires an unspawned unit once its declaring session has ended', async ($, on) => {
  const world = await arrangeUnspawned(on, { ...coordinatorHost, pid: 999, pidStart: '1' })
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  expect(await readRevision(world, `refs/retired/12/${stamp}`)).toBe('u1')
  expect(world.files.has(await declarationFile({ branch: retireBranch, issues: [12] }))).toBe(false)
  expect(world.files.has(`${transcripts}/decider.jsonl`)).toBe(true)
})

// contract: a declaring session's layer host record outlives its process while its mirror declares the unit, so a tick's pruning never leaves retire_unit unable to tell that session ended
test('retire_unit retires an unspawned unit whose declaring session ended before a tick pruned the layer records', async ($, on) => {
  const world = await arrangeUnspawned(on, { ...coordinatorHost, pid: 999, pidStart: '1' })
  await pruneLayerRecords(createTestPort(world))
  expect(world.files.has(`${records}/dhost/decider.json`)).toBe(true)
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
})

// contract: retire_unit leaves neither the declaration nor the branch of an unspawned unit, so a user session's declaration of its issue on another branch passes the layer's guard to the core, which records it
test('after retire_unit releases an unspawned unit, its declaration and branch are gone and a declaration of #12 on another branch reaches the core', async ($, on) => {
  const checkout = retireRepository()
  checkout.graph!.refs.Y = 'm0'
  const world = await arrangeUnspawned(on, { ...coordinatorHost, pid: 999, pidStart: '1' }, checkout)
  expect((await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })).isError).toBe(false)
  expect(world.files.has(await declarationFile({ branch: retireBranch, issues: [12] }))).toBe(false)
  expect(await readRevision(world, retireBranch)).toBe('')
  checkout.branch = 'Y'
  checkout.worktrees = { ...checkout.worktrees, '/repo': { branch: 'Y' } }
  // why: the coordinator never declares, so the new declaration comes from a user's session on Y.
  world.chat.id = 'user'
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
  expect(world.files.has(await declarationFile({ branch: 'Y', issues: [12] }))).toBe(true)
})

// contract: retire_unit refuses an unspawned unit whose branch also holds another issue's declaration, naming that issue, and that declaration stays
test('retire_unit refuses an unspawned unit while its branch holds the declaration of #6, naming #6', async ($, on) => {
  const world = await arrangeUnspawned(on, { ...coordinatorHost, pid: 999, pidStart: '1' })
  await seedDeclared(world, retireBranch, [6])
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain(`${retireBranch} also holds the declared unit of #6`)
  expect(world.files.has(await declarationFile({ branch: retireBranch, issues: [6] }))).toBe(true)
})

// contract: retire_unit refuses an unspawned unit whose branch holds another issue's frozen declaration, naming integrating or deleting the branch, as that unit has no work left to continue
test('retire_unit refuses while its branch holds a frozen declaration of #6, naming integrating or deleting the branch', async ($, on) => {
  const world = await arrangeUnspawned(on, { ...coordinatorHost, pid: 999, pidStart: '1' })
  const mirror = JSON.parse(world.files.get(`${records}/s/decider.json`) ?? '{}') as { units: object[] }
  world.files.set(`${records}/s/decider.json`, JSON.stringify({ ...mirror, units: mirror.units.map(unit => ({ ...unit, base: 'u1' })) }))
  await seedUnit(world, 'six', { branch: retireBranch, issues: [6] }, { base: 'm0' }, 'fix')
  const outcome = await callModTool($, 'retire_unit', { number: 12, reason: 'redo', cost: 'low' })
  expect(outcome.isError).toBe(true)
  expect(outcome.text).toContain(`integrate ${retireBranch}`)
  expect(outcome.text).toContain(`git branch -D ${retireBranch}`)
})
