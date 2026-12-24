import { expect } from 'claude-code/testing'

import { buildWriteCall, noFlow } from '../support/builders'
import { handOffChat, callModel, callModTool, readPromptContext, runFlowCommand, startPonytail } from '../support/helpers'
import { test } from '../support/kit'
import { seedUnit } from '../support/parallel-worktrees'
import { github } from '../support/hierarchy'
import { createModuleHarness, newProcess } from '../support/reload'
import { buildScope, coordinatorHost, createTestPort, createWorld, declarationFile, markSpawned, scopeFile, seedHostRecord } from '../support/world'
import { declareFlow } from '../../hooks/core/declaration'
import { readDeclarationFiles } from '../../hooks/core/record-declarations'
import type { Checkout, World } from '../support/world'

const held = 'fix/12-held-by-a-declaration'
/**
 * Builds a checkout on `feat` whose graph also holds the given branches, each at the base commit.
 * @param branches - The other local branches.
 * @param current - The branch checked out.
 * @returns The checkout.
 */
const checkoutWith = (branches: string[], current = 'feat'): Checkout => ({
  branch: current,
  graph: { commits: { m0: { parents: [], files: {} } }, refs: { main: 'm0', 'origin/main': 'm0', feat: 'm0', [current]: 'm0', ...Object.fromEntries(branches.map(branch => [branch, 'm0'])) } },
})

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
 * Creates a world with no flow declared, outside herdr, whose GitHub knows open issue 12.
 * @param on - The test's hooks.
 * @param checkout - The repository.
 * @returns The world.
 */
const createWorld12 = (on: Parameters<typeof createWorld>[0], checkout: Checkout): World =>
  createWorld(on, checkout, { session: noFlow, gh: github({ 12: {} }) })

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
 * Writes a declaration file that cannot be parsed, its JSON still naming the branch it was written for.
 * @param world - The world.
 * @param branch - The branch its JSON names.
 * @returns Once the file is written.
 */
async function seedDamaged(world: World, branch: string): Promise<void> {
  const identity = { branch, issues: [99] }
  world.files.set(await declarationFile(identity), JSON.stringify({ identity }))
}

// group: One unit per issue
// contract: a declaration of an issue another branch's declared unit holds is refused, naming that branch, though no spawn record or live session names it
test('a declaration of #12 is refused while a declared branch holds it, naming the branch', async ($, on) => {
  const world = createWorld12(on, checkoutWith([held]))
  await seedDeclared(world, held, [12])
  const deny = (await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny ?? ''
  expect(deny).toContain(held)
  expect(deny).toContain('continue it in its worktree, or integrate it')
})

// contract: a declaration of the same issues on the same branch joins the unit and is never refused
test('a declaration of #12 on the holding branch joins the unit', async ($, on) => {
  const world = createWorld12(on, checkoutWith([], held))
  await seedDeclared(world, held, [12])
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
})

// contract: a session that declared an issue and is resumed in a new process declares it again on the same branch and joins its own unit: never refused, and no second unit
test('a declaration of #12 by a resume of the session that declared it joins its unit', async (_$, on) => {
  const world = createWorld12(on, checkoutWith([], held))
  const harness = createModuleHarness(world)
  await newProcess(harness)
  expect(await declareFlow(harness.port, 'fix', [12], 'agent')).toMatchObject({ isOk: true })
  const generation = world.sessions.get('sid')?.units[0]?.generation
  await newProcess(harness)
  expect(await declareFlow(harness.port, 'fix', [12], 'agent')).toMatchObject({ isOk: true })
  expect(world.sessions.get('sid')?.units).toEqual([expect.objectContaining({ identity: { branch: held, issues: [12] }, generation })])
})

// contract: a declaration on the default branch holds nothing: another branch declares the same issue
test('a declaration on main holds nothing', async ($, on) => {
  const world = createWorld12(on, checkoutWith(['main']))
  await seedDeclared(world, 'main', [12])
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
})

// contract: a session that declared an issue on the default branch is told, at its next prompt, which branch now holds the issue
test('the next prompt of a session declaring #12 on main names the branch that holds #12', async ($, on) => {
  const world = createWorld(on, checkoutWith([held], 'main'), { session: { flow: 'fix', issues: [12] }, gh: github({ 12: {} }) })
  await seedDeclared(world, held, [12])
  expect(await readPromptContext($)).toContain(`#12's unit branch is now ${held}`)
})

// contract: a branch named for an issue holds it though no declaration names it, as a unit whose session ended before it declared leaves it: a declaration of the issue on another branch is refused, naming that branch
test('a branch named for #12 that no declaration names still holds #12', async ($, on) => {
  createWorld12(on, checkoutWith(['feat/12-spawned']))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toContain('#12 is held by its unit on feat/12-spawned')
})

// contract: with the core alone a spawn record holds nothing: an issue whose running unit is named by its spawn record and by a live coordinator's scope, on a branch not named for it, is declared on another branch that carries no issue number
test('a declaration of #12 is accepted on feat while a running unit\'s spawn record holds #12 on a branch not named for it', async ($, on) => {
  const world = createWorld12(on, checkoutWith(['delegated-work']))
  // why: these are the records on which the delegation layer refuses the same declaration.
  world.files.set(scopeFile('coord'), buildScope('coord', [12]))
  markSpawned(world, [12], 'unit', () => '/wt/delegated-work')
  seedHostRecord(world, 'unit', JSON.stringify(coordinatorHost))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
  expect(world.sessions.get('sid')?.unit).toEqual({ branch: 'feat', issues: [12] })
})

// contract: the branch named for an issue takes that issue's declaration whatever follows the number in its name, and is never refused
test('#12 is declared on the branch named for it, though not for its title', async ($, on) => {
  createWorld12(on, checkoutWith([], 'fix/12-renamed'))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
})

// contract: a declaration whose issue two local branches are named for is refused, naming both branches and the rename remedy
test('two branches named for #12 refuse its declaration, naming both and the remedy', async ($, on) => {
  createWorld12(on, checkoutWith(['12-a'], 'fix/12-b'))
  const { deny } = await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })
  expect(deny).toEqual(expect.stringContaining("#12's unit branch is ambiguous: no declaration names it, and 12-a, fix/12-b all match */12-*; rename or delete all but one"))
})

// contract: a Close out on an integration branch holds the descendant it declares: a Follow-up child of it is never refused by that hold, any other flow on another branch is, naming the integration branch
test('a Close out declaring #12 on its integration branch refuses a fix of #12 elsewhere, but not a Follow-up child', async ($, on) => {
  const checkout = checkoutWith(['int'], 'fix/12-child')
  checkout.graph!.created = { 'fix/12-child': 'int' }
  const closing = { number: 9, state: 'OPEN', headRefName: 'int', isCrossRepository: false, baseRepository: { nameWithOwner: 'owner/repo' } }
  const world = createWorld(on, checkout, { session: noFlow, gh: github({ 12: {} }), closingPrs: { 12: [closing] } })
  await seedDeclared(world, 'int', [12], 'close-out')
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toContain('int')
  // why: only the user declares a Follow-up; an agent's is refused before the hold is judged.
  expect((await runFlowCommand($, 'follow-up #12')).text).toContain('Flow declared: Follow-up for #12, base from int (branch reflog).')
})

// contract: a declaration whose branch was deleted holds nothing: a declaration of its issue on a new branch is accepted
test('a declaration of #12 on a new branch is accepted once the declared branch is deleted', async ($, on) => {
  const world = createWorld12(on, checkoutWith([]))
  await seedDeclared(world, held, [12])
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
})

// contract: a frozen unit, whose branch a later unit took over, holds its issue no more: a declaration of it on a new branch is accepted, and declaring it there again finds no ambiguity
test('a declaration of #5 on a new branch is accepted once its unit on feat is frozen, and again without ambiguity', async ($, on) => {
  const world = createWorld(on, sharedCheckout('Y'), { session: noFlow, gh: github({ 5: {}, 6: {} }) })
  await seedFrozen(world)
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [5] })).deny).toBeUndefined()
  const again = (await callModTool($, 'declare_flow', { flow: 'fix', issues: [5] })).deny
  expect(again ?? '').not.toContain('ambiguous')
  expect(again).toBeUndefined()
})

// contract: an integrated unit holds its issue no more: a second unit of it on a new branch is accepted, and declaring it there again finds no ambiguity
test('a second unit of #5 after its integration is accepted, and again without ambiguity', async ($, on) => {
  const checkout: Checkout = { branch: 'Y', graph: { commits: { m0: { parents: [], files: {} }, f1: { parents: ['m0'], files: { 'src/a.ts': 'a' } } },
    refs: { main: 'f1', 'origin/main': 'f1', feat: 'f1', Y: 'f1' } } }
  const world = createWorld(on, checkout, { session: noFlow, gh: github({ 5: {} }) })
  await seedUnit(world, 'a', { branch: 'feat', issues: [5] }, { base: 'm0', baseBranch: 'main' }, 'fix')
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [5] })).deny).toBeUndefined()
  const again = (await callModTool($, 'declare_flow', { flow: 'fix', issues: [5] })).deny
  expect(again ?? '').not.toContain('ambiguous')
  expect(again).toBeUndefined()
})

// contract: a branch keeps an issue while any declaration on it naming the issue still holds: a frozen unit of the issue frees nothing while a later unit there declares it too
test('a declaration of #5 on Y is refused while a live unit on feat declares #5 beside its frozen one, naming feat', async ($, on) => {
  const world = createWorld(on, sharedCheckout('Y'), { session: noFlow, gh: github({ 5: {}, 6: {} }) })
  await seedUnit(world, 'a', { branch: 'feat', issues: [5] }, { base: 'm0' }, 'fix')
  await seedUnit(world, 'b', { branch: 'feat', issues: [5, 6] }, { base: 'f1' }, 'fix')
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [5] })).deny ?? '').toContain('#5 is held by its unit on feat')
})

// contract: a code unit whose base branch no longer exists is still its issue's unit, never refused as unjudgeable: its session declares it again on its own branch
test('a code unit on feat whose base branch is gone declares #12 again on feat', async ($, on) => {
  const checkout: Checkout = { branch: 'feat', graph: { commits: { m0: { parents: [], files: {} }, f1: { parents: ['m0'], files: { 'src/a.ts': 'a' } } },
    refs: { main: 'm0', 'origin/main': 'm0', feat: 'f1' } } }
  const world = createWorld12(on, checkout)
  await seedUnit(world, 'a', { branch: 'feat', issues: [12] }, { base: 'm0', baseBranch: 'gone' }, 'fix')
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
})

// contract: a declaration file that cannot be parsed but whose JSON names another branch refuses neither a write nor a declaration on this branch
test('an unreadable declaration of another branch refuses neither a write nor a declaration on feat', async ($, on) => {
  const world = createWorld12(on, { branch: 'feat' })
  await seedDamaged(world, 'other')
  await startPonytail($, world)
  expect((await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny).toBeUndefined()
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
})

// contract: a declaration file that cannot be parsed and names the branch being judged still refuses a write there, never judged on a guess
test('an unreadable declaration of feat itself refuses a write on feat', async ($, on) => {
  const world = createWorld12(on, { branch: 'feat' })
  await seedDamaged(world, 'feat')
  await startPonytail($, world)
  expect((await callModel($, world, [buildWriteCall('src/a.ts')]))[0]?.deny ?? '').toContain('is unreadable')
})

// contract: a declaration file whose read fails is named unreadable by that failure, with its check, never as holding no valid declaration
test('a declaration whose read fails is named by its read failure, never as holding no valid declaration', async (_$, on) => {
  const failing = { path: '' }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github({ 12: {} }), failRead: path => path === failing.path })
  await seedDeclared(world, 'feat', [12])
  failing.path = await declarationFile({ branch: 'feat', issues: [12] })
  const error = await readDeclarationFiles(createTestPort(world)).then(() => '', (thrown: unknown) => thrown instanceof Error ? thrown.message : String(thrown))
  expect(error).toBe(`the declaration ${failing.path} is unreadable: the read failed (EIO: i/o error, read '${failing.path}'); check ${failing.path}`)
})

// contract: a declaration listed and then gone at its read is no declaration, never one holding no valid declaration
test('a declaration removed between its listing and its read is no declaration', async (_$, on) => {
  const gone = { path: '' }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, gh: github({ 12: {} }), beforeRead: path => { if (path === gone.path) world.files.delete(path) } })
  await seedDeclared(world, 'feat', [12])
  gone.path = await declarationFile({ branch: 'feat', issues: [12] })
  expect(await readDeclarationFiles(createTestPort(world))).toEqual([])
})

// group: Successors
// contract: a typed /flow handoff carries the session's unit to its successor and leaves no failed handoff there
test('a typed handoff carries the unit to the next session with no failure', async ($, on) => {
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = 'next'; return next(event) })
  const world = createWorld(on, { branch: 'feature' }, { session: { flow: 'fix' }, issueLabels: { 1: ['ready-for-agent'] } })
  await world.ready
  await handOffChat($, world)
  expect(world.sessions.get('next')?.unit).toEqual({ branch: 'feature', issues: [1] })
  expect(world.sessions.get('next')?.handoff?.state).not.toBe('failed')
})

// contract: after a handoff carries a unit to its successor, its branch still holds its issue: a declaration of it on another branch is refused, naming that branch
test('after a handoff, a declaration of #1 on another branch is refused, naming the holding branch', async ($, on) => {
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = 'next'; return next(event) })
  const git: Checkout = { branch: 'feature', ahead: 1 }
  const world = createWorld(on, git, { session: { flow: 'fix' }, issueLabels: { 1: ['ready-for-agent'] } })
  await world.ready
  await handOffChat($, world)
  expect(world.sessions.get('next')?.unit).toEqual({ branch: 'feature', issues: [1] })
  git.branch = 'other'
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [1] })).deny ?? '').toContain('#1 is held by its unit on feature')
})
