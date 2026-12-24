import type { Next } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { createFeaturePort } from '../../hooks/core/feature-port'
import { startHandoff } from '../../hooks/features/handoff'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'

import { writeHandoffDocument } from '../support/auto-handoff-run'
import { buildWriteCall, noFlow } from '../support/builders'
import { handOffChat, callModel, callModTool, readFlowStatus, readPromptContext, become } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, buildRoundPullRequest, roundCloseOut, seedChildren, seedObservedEnd, seedUnit } from '../support/parallel-worktrees'
import { createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { github } from '../support/hierarchy'
import { createWorld, handoffTurnText } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
/** The landed decision branch of issue 12, whose prose `main` merged. */
const landed = 'fix/12-decision'

/**
 * Checks out a branch of a repository where `fix/12-decision`, cut from `main` at `m0`, committed only `GLOSSARY.md` and `main` merged it.
 * @param branch - The branch checked out.
 * @param extra - Further local branches, each at `m1`.
 * @returns The checkout.
 */
const landedCheckout = (branch: string, extra: string[] = []): Checkout => ({
  branch,
  graph: {
    commits: { m0: { parents: [], files: {} }, d1: { parents: ['m0'], files: { 'GLOSSARY.md': 'terms' } }, m1: { parents: ['m0', 'd1'], files: { 'GLOSSARY.md': 'terms' } } },
    refs: { main: 'm1', 'origin/main': 'm1', [landed]: 'd1', ...Object.fromEntries(extra.map(name => [name, 'm1'])) },
    created: { [landed]: 'main', ...Object.fromEntries(extra.map(name => [name, 'main'])) },
  },
})

/**
 * Creates a world with no flow declared, outside herdr, whose GitHub knows open issue 12 and whose landed branch's unit is seeded.
 * @param on - The test's hooks.
 * @param checkout - The repository.
 * @param session - The chat's own session, none declared unless given.
 * @returns The world.
 */
async function createLandedWorld(on: Parameters<typeof createWorld>[0], checkout: Checkout, session: Options['session'] = noFlow): Promise<World> {
  const world = createWorld(on, checkout, { session, gh: github({ 12: {} }) })
  await world.ready
  await seedUnit(world, 'decider', { branch: landed, issues: [12] }, { skips: [{ step: 'triage', reason: 'covered' }], base: 'm0', baseBranch: 'main' }, 'fix')
  return world
}

// group: Landed decision branches
// contract: a decision branch whose base branch no longer exists can never be judged landed, so a declaration on it is refused naming the branch delete, never a retry
test('a declaration on a decision branch whose base branch is gone is refused, naming git branch -D and no retry', async ($, on) => {
  const world = createWorld(on, landedCheckout(landed), { session: noFlow, gh: github({ 12: {} }) })
  await world.ready
  await seedUnit(world, 'decider', { branch: landed, issues: [12] }, { skips: [{ step: 'triage', reason: 'covered' }], base: 'm0', baseBranch: 'gone' }, 'fix')
  const deny = (await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny ?? ''
  expect(deny).toContain(`git branch -D ${landed}`)
  expect(deny).not.toContain('Retry')
})

// contract: a landed decision branch holds its issue for nothing: a declaration on another branch is accepted
test('a declaration of #12 on a new branch is accepted once its decision prose landed', async ($, on) => {
  await createLandedWorld(on, landedCheckout('fix/12-next', ['fix/12-next']))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toBeUndefined()
})

// contract: a declaration on a landed decision branch is refused, naming the landing branch and a new branch from it
test('a declaration on the landed branch is refused, sending #12 to a new branch from main', async ($, on) => {
  await createLandedWorld(on, landedCheckout(landed))
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toContain('continue #12 on a new branch from main')
})

// contract: a repository write on a landed decision branch is refused with the same wording, so a successor that never declares is stopped too
test('a write on the landed branch is refused, sending #12 to a new branch from main', async ($, on) => {
  const world = await createLandedWorld(on, landedCheckout(landed), { flow: 'fix', issues: [12] })
  expect((await callModel($, world, [buildWriteCall('GLOSSARY.md')]))[0]?.deny ?? '').toContain('continue #12 on a new branch from main')
})

// contract: a handoff successor carried onto a landed decision branch never declares, so its step line sends its issue to a new branch and its write is refused with it
test('a handoff successor on the landed branch is sent to a new branch from main', async ($, on) => {
  const queue = ['next']
  // why: this probe precedes the world, whose command handler ends the chain.
  on('command.run', { command: 'clear' }, (_$, event, next) => { world.chat.id = queue.shift() ?? world.chat.id; return next(event) })
  const world = await createLandedWorld(on, landedCheckout(landed), { flow: 'fix', issues: [12] })
  await handOffChat($, world)
  expect(world.chat.id).toBe('next')
  expect(await readPromptContext($)).toContain('continue #12 on a new branch from main')
  expect((await callModel($, world, [buildWriteCall('GLOSSARY.md')]))[0]?.deny ?? '').toContain('continue #12 on a new branch from main')
})

/**
 * Never returns, as the replaced load's /clear after a worker respawn.
 * @returns Never.
 */
const hang = (): Promise<void> => new Promise<never>(() => undefined)

// contract: a lost-handoff takeover onto a landed decision branch never declares, so its step line sends its issue to a new branch and its write is refused with it
test('a lost handoff taken over on the landed branch is sent to a new branch from main', async ($, on) => {
  const world = await createLandedWorld(on, landedCheckout(landed), { flow: 'fix', issues: [12] })
  const harness: ModuleHarness = createModuleHarness(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command !== 'clear') return
      become(world, 'next')
      await reloadModule(harness)
      await hang()
    },
  })
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port), false)
  await world.clock.settle()
  const turnId = nextTurnId(harness)
  await handleTurnStart(harness.port, { text: handoffTurnText(world), turnId } as never, (async () => ({ turnId })) as unknown as Next<'turn.start'>)
  await writeHandoffDocument(harness)
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId } as never, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await world.clock.settle()
  await harness.tick()
  expect(world.sessions.get('next')?.unit?.issues).toEqual([12])
  expect(await readPromptContext($)).toContain('continue #12 on a new branch from main')
  expect((await callModel($, world, [buildWriteCall('GLOSSARY.md')]))[0]?.deny ?? '').toContain('continue #12 on a new branch from main')
})

/**
 * Checks out `fix/12-next` in a repository where `fix/12-decision`, cut from `main` at `m0`, is not merged into `main`.
 * @param files - The files its one commit `d1` holds, or null for a branch with no commit, still at `m0`.
 * @returns The checkout.
 */
const unlandedCheckout = (files: Record<string, string> | null): Checkout => ({
  branch: 'fix/12-next',
  graph: {
    commits: { m0: { parents: [], files: {} }, ...files ? { d1: { parents: ['m0'], files } } : {} },
    refs: { main: 'm0', 'origin/main': 'm0', [landed]: files ? 'd1' : 'm0', 'fix/12-next': 'm0' },
    created: { [landed]: 'main', 'fix/12-next': 'main' },
  },
})

for (const [name, files] of [
  ['with one code path', { 'GLOSSARY.md': 'terms', 'src/a.ts': 'code' }],
  ['just declared, with no commit', null],
] as const) {
  // contract: a decision branch that is not landed still holds its issue: a declaration on another branch is refused, naming it
  test(`a decision branch ${name} still holds #12`, async ($, on) => {
    await createLandedWorld(on, unlandedCheckout(files))
    expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toContain(`held by its unit on ${landed}`)
  })
}

// contract: a unit with no recorded base branch is never landed, so it still holds its issue
test('a decision branch whose unit records no base branch still holds #12', async ($, on) => {
  const world = createWorld(on, landedCheckout('fix/12-next', ['fix/12-next']), { session: noFlow, gh: github({ 12: {} }) })
  await world.ready
  await seedUnit(world, 'decider', { branch: landed, issues: [12] }, { skips: [{ step: 'triage', reason: 'covered' }], base: 'm0' }, 'fix')
  expect((await callModTool($, 'declare_flow', { flow: 'fix', issues: [12] })).deny).toContain(landed)
})

/**
 * Checks out `par`, issue 1's integration branch, after it merged child `d`, issue 3's decision branch, which committed only `GLOSSARY.md`.
 * @returns The checkout.
 */
const closeOutCheckout = (): Checkout => {
  const par = { 'src/par.ts': 'p1' }
  const merged = { ...par, 'GLOSSARY.md': 'terms' }
  return {
    branch: 'par',
    worktrees: { '/repo': { branch: 'par' } },
    graph: {
      commits: { c0: { parents: [], files: {} }, p1: { parents: ['c0'], files: par }, d1: { parents: ['p1'], files: merged }, mp: { parents: ['p1', 'd1'], files: merged },
        e1: { parents: ['mp'], files: { ...merged, 'src/e.ts': 'e1' } }, me: { parents: ['mp', 'e1'], files: { ...merged, 'src/e.ts': 'e1' } } },
      refs: { main: 'c0', 'origin/main': 'c0', par: 'mp', d: 'd1' },
      created: { d: 'par', e: 'par' },
    },
  }
}

/**
 * Reads the Close out's PR step line from the status, once the clock moved past the GitHub cache.
 * @param $ - The test's engine.
 * @param world - The world.
 * @returns The line.
 */
async function readPrLine($: Engine, world: World): Promise<string> {
  await world.clock.advance(61000)
  return (await readFlowStatus($) ?? '').split('\n').find(line => line.includes(' PR')) ?? ''
}

// contract: a landed decision branch is no child of its integration branch, so the Close out's PR step holds its issue as having no unit, also once the branch is deleted, until a new unit of the issue is integrated
test('the Close out holds #3 as no unit after its decision prose landed, until a new unit of #3 is integrated', async ($, on) => {
  const checkout = closeOutCheckout()
  const options: Options = { ...roundCloseOut, issueLabels: { 1: ['roadmap'] }, parents: { 3: 1 }, prs: [buildRoundPullRequest('mp', [1])] }
  const world = createWorld(on, checkout, options)
  await world.ready
  const decision = buildChildEntry('d', 3)
  await seedChildren(world, [decision])
  expect(await readPrLine($, world)).toContain('#3 (no unit)')
  await seedObservedEnd(world, decision.identity, 'dead', 'd1', decision.generation!)
  checkout.graph = { ...checkout.graph!, refs: { main: 'c0', 'origin/main': 'c0', par: 'mp' } }
  expect(await readPrLine($, world)).toContain('#3 (no unit)')
  checkout.graph = { ...checkout.graph, refs: { ...checkout.graph.refs, par: 'me', e: 'e1' } }
  await seedChildren(world, [decision, buildChildEntry('e', 3, { base: 'mp' })])
  options.prs = [buildRoundPullRequest('me', [1])]
  const line = await readPrLine($, world)
  expect(line).not.toContain('no unit')
  expect(line).toContain('Closes #3')
})
