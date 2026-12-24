import { expect } from 'claude-code/testing'

import { test } from '../../support/kit'
import { buildParentGraph, buildParentPullRequest } from '../../support/builders'
import { readPromptContext } from '../../support/helpers'
import { parChild, seedUnit } from '../../support/parallel-worktrees'
import { createTestPort, createWorld, markSpawned, seedDelegation } from '../../support/world'
import type { Checkout } from '../../support/world'

/** The parent's PR 9 into the default branch, merged at `pp`, without child `a`'s commits. */
const strandingPullRequest = buildParentPullRequest({ number: 9, headRefOid: 'pp' })

/**
 * Checks out child `a` in the session's worktree, with `par` held by `/par` unless the parent is checked out nowhere.
 * @param refs - Refs that replace the graph's defaults.
 * @param isParentHeld - Whether a worktree holds `par`.
 * @returns The checkout.
 */
const childCheckout = (refs: Record<string, string> = {}, isParentHeld = true): Checkout => {
  const graph = buildParentGraph()
  return { branch: 'a', graph: { ...graph, refs: { ...graph.refs, ...refs } },
    worktrees: { '/repo': { branch: 'a' }, ...(isParentHeld ? { '/par': { branch: 'par' } } : {}) } }
}

// contract: a delegated child's prompt at Integrate names, instead of the flow line's merge command, the coordinator's step: its done, then the coordinator's merge_child into its parent
test('a delegated child at Integrate is told, instead of the merge command, that the coordinator integrates it with merge_child', async ($, on) => {
  const world = createWorld(on, childCheckout(), { ...parChild(), parents: { 1: 2 } })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  // why: a spawned child's merge target is judged against the hierarchy, so par is the unit branch of issue 1's parent.
  await seedUnit(world, 'parent', { branch: 'par', issues: [2] })
  markSpawned(world, [2], 'parent')
  expect(await readPromptContext($))
    .toContain('so at Integrate the next action is instead: the coordinator\'s step: reply done to its assignment; the coordinator integrates this unit into par with merge_child')
})

/**
 * Checks out child `a` after `par` advanced to `pp` without it, then merged it with `--no-ff` (`mpp`): a parent PR whose
 * head is `pp` was cut after the child and lacks its slice end.
 * @param refs - Refs that replace the defaults, which put `par` at `mpp`.
 * @returns The checkout.
 */
const strandedCheckout = (refs: Record<string, string> = {}): Checkout => {
  const checkout = childCheckout({ par: 'mpp', ...refs })
  const commits = { ...checkout.graph!.commits, pp: { parents: ['p1'], files: { 'src/par.ts': 'pp' } },
    mpp: { parents: ['pp', 'a2'], files: { 'src/par.ts': 'pp', 'src/a.ts': 'a2' } } }
  return { ...checkout, graph: { ...checkout.graph!, commits } }
}

// contract: a delegated child stranded at Integrate gets the standing line of a delegated unit and no merge_child line, as op 1's route names no integrate branch for a stranded child
test('a delegated child stranded at Integrate gets its standing line and no merge_child line', async ($, on) => {
  const world = createWorld(on, strandedCheckout(), { ...parChild(), parents: { 1: 2 }, prs: [strandingPullRequest] })
  seedDelegation(world, 'coord', [1], { spawned: [1] })
  // why: a spawned child's merge target is judged against the hierarchy, so par is the unit branch of issue 1's parent.
  await seedUnit(world, 'parent', { branch: 'par', issues: [2] })
  markSpawned(world, [2], 'parent')
  expect(await createTestPort(world).readFlow({ form: 'session', fields: ['route', 'unit.position'] }))
    .toMatchObject({ route: { kind: 'found', value: { kind: 'none' } }, 'unit.position': { kind: 'found', value: { current: { step: { id: 'integrate' } } } } })
  const context = await readPromptContext($)
  expect(context).toContain('This unit is delegated: the user\'s steps')
  expect(context).not.toContain('merge_child')
})
