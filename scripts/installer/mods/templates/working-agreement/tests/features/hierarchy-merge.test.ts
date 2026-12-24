import { expect } from 'claude-code/testing'
import { noFlow } from '../support/builders'
import { declareFlow, readFlowStatus, readPromptContext } from '../support/helpers'
import { test } from '../support/kit'
import { childCheckout, parChild, seedUnit } from '../support/parallel-worktrees'
import { createWorld } from '../support/world'
import type { HeadMove } from '../support/world'

/**
 * Builds the HEAD reflog a plain `git switch -c` writes in the second the branch's creation entry is dated, after a checkout a minute earlier.
 * @param from - The branch HEAD was on.
 * @param branch - The branch created, unmoved since at a2.
 * @returns The HEAD reflog, newest first.
 */
const switchedOnto = (from: string, branch: string): HeadMove[] => [{ at: 946684800, to: 'a2', subject: `checkout: moving from ${from} to ${branch}` },
  { at: 946684740, to: 'p1', subject: `checkout: moving from main to ${from}` }]

// contract: a declaration whose base branch its reflog contradicts, beside an allowed origin, names the recreate remedy
test('a declaration naming a base its reflog contradicts is told to recreate the branch from the allowed base', async ($, on) => {
  const options = parChild()
  const world = createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-stale': 'p1' } })), { ...options, unit: { ...options.unit, baseBranch: 'feat/9-stale' } })
  await world.ready
  const status = await readFlowStatus($)
  expect(status).toContain('#1\'s declaration says its unit was cut from feat/9-stale, but its reflog (`git reflog show a | tail -1`) says par')
  expect(status).toContain('recreate the branch from par with an explicit start point')
})

// contract: a child whose reflog proves no origin is held at its Integrate step, naming the reflog read
test('an unproven origin holds a child\'s Integrate step, naming the reflog', async ($, on) => {
  const world = createWorld(on, childCheckout(git => ({ ...git, created: { ...git.created, a: 'HEAD' } })), { ...parChild(), parents: { 1: 2 } })
  await seedUnit(world, 'parent', { branch: 'par', issues: [2] })
  expect(await readFlowStatus($)).toContain('▸ Integrate · #1\'s unit has an unproven origin: the oldest entry of a\'s reflog')
})

// contract: a held child's step names the hold as its action, never the merge into its old parent the hold refuses, nor that merge's command
test('a held child is never told to merge into its old parent', async ($, on) => {
  createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'feat/9-other': 'p1' } })), { ...parChild(), parents: { 1: 9 } })
  const context = await readPromptContext($)
  expect(context).toContain('Next action: stop and tell the user the issue hierarchy holds this unit: #1\'s unit was cut from par')
  expect(context).not.toContain('merge this unit into par')
  expect(await readFlowStatus($)).not.toContain('merge --no-ff a')
})

// contract: a unit cut from the default branch that the hierarchy now places under a holder is held at its PR step
test('a standalone unit re-parented under a holder is held at its PR step', async ($, on) => {
  createWorld(on, childCheckout(git => ({ ...git, refs: { ...git.refs, 'chore/5-integrate': 'p1' }, created: { ...git.created, a: 'main' } })),
    { unit: { base: 'c0', baseBranch: 'main', skips: [{ step: 'code', reason: 'covered' }, { step: 'verify', reason: 'covered' }] }, parents: { 1: 5 } })
  expect(await readFlowStatus($)).toContain('#1\'s unit was cut from main, but the hierarchy now gives chore/5-integrate')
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
    { session: noFlow, parents: parChild().parents, declaredHolders: parChild().declaredHolders })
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
