import { expect } from 'claude-code/testing'

import { buildParentGraph, noFlow } from '../support/builders'
import { declareFlow, readCurrentStep, readFlowStatus, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, buildRoundPullRequest, parentCheckout, roundCloseOut, seedChildren, seedObservedEnd, withoutBranch } from '../support/parallel-worktrees'
import { createWorld } from '../support/world'
import type { Options } from '../support/world'

/** The Close out of `par` as a branch the user cut by hand from HEAD, with no spawn record. */
const handCut = { ...parentCheckout({ par: 'mpar', b: 'b2' }), graph: { ...parentCheckout({ par: 'mpar', b: 'b2' }).graph!, created: { par: 'HEAD' } } }

// group: Standalone
// contract: a hand-cut standalone branch, with no spawn record and no holder, passes its PR step
test('a hand-cut standalone branch with no spawn record and no holder passes its PR step', async ($, on) => {
  const world = createWorld(on, handCut, { ...roundCloseOut, prs: [buildRoundPullRequest('mpar', [1, 2, 3])] })
  await world.ready
  await seedChildren(world, [buildChildEntry('a', 2), buildChildEntry('b', 3)])
  expect(await readFlowStatus($)).toContain('✓ PR #10')
})

// group: Closes obligations
// contract: a Close out still requires each integrated child's issue, and a child deleted unmerged keeps its settlement fact until its issue is closed
test('a Close out keeps today\'s Closes obligations and settlement facts', async ($, on) => {
  const integrated: Options = { ...roundCloseOut, prs: [buildRoundPullRequest('mpar', [1, 2])] }
  const world = createWorld(on, parentCheckout({ par: 'mpar', b: 'b2' }), integrated)
  await world.ready
  await seedChildren(world, [buildChildEntry('a', 2), buildChildEntry('b', 3)])
  expect(await readFlowStatus($)).toContain('▸ PR #10 · missing Closes #3')
})

// contract: a child deleted at an observed end its parent does not reach keeps its settlement fact until its issue is closed
test('a deleted-unmerged child keeps its settlement fact', async ($, on) => {
  const options: Options = { ...roundCloseOut, prs: [buildRoundPullRequest('p1', [1])] }
  const world = createWorld(on, { ...parentCheckout(), graph: withoutBranch(buildParentGraph(), 'b') }, options)
  await world.ready
  const child = buildChildEntry('b', 3)
  await seedChildren(world, [child])
  await seedObservedEnd(world, child.identity, 'dead', 'b1', child.generation!)
  expect(await readFlowStatus($)).toContain('▸ PR #10 · child #3: branch b deleted unmerged — restore it with git branch b b1')
  options.issues = { 3: 'CLOSED' }
  await world.clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ PR #10')
})

// group: Tickets and Map
// contract: Tickets completes from the declared issue's own ready-for-agent sub-issue, as today
test('Tickets completes from a ready-for-agent sub-issue of the declared issue', async ($, on) => {
  const options: Options = { session: { info: { 1: { title: 'feat', labels: ['ready-for-agent'] } } }, unit: { skills: ['grilling', 'to-spec'] }, issueLabels: { 1: ['ready-for-agent'] } }
  const { clock } = createWorld(on, { branch: 'feat' }, options)
  await startSkill($, 'to-tickets')
  options.subIssues = { 1: [{ state: 'open', labels: ['ready-for-agent'] }] }
  await clock.advance(61000)
  expect(await readFlowStatus($)).toContain('✓ Tickets')
  expect(await readCurrentStep($)).toBe('Code')
})

// contract: Map completes once the declared map's wayfinder sub-issues are closed, as today
test('Map completes once its wayfinder sub-issues are closed', async ($, on) => {
  createWorld(on, { branch: 'feat' }, { session: noFlow, issueLabels: { 1: ['wayfinder:map'] }, subIssues: { 1: [{ state: 'closed', labels: ['wayfinder:map'] }] } })
  await declareFlow($, 'large-feature', [1])
  expect(await readFlowStatus($)).toContain('✓ Map')
})
