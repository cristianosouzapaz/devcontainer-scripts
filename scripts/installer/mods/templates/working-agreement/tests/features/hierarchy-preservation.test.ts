import { expect } from 'claude-code/testing'

import { coversUnit, freshParents, lookUpParents } from '../../hooks/core/delegation-coverage'
import { parseScope } from '../../hooks/domain/delegation'
import { buildParentGraph, noFlow } from '../support/builders'
import { callModTool, declareFlow, readCurrentStep, readFlowStatus, readRevision, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, buildRoundPullRequest, parentCheckout, roundCloseOut, seedChildren, seedObservedEnd, withoutBranch } from '../support/parallel-worktrees'
import { createSpawnWorld, repository, seedFinishedUnit } from '../support/spawn'
import { buildScope, createTestPort, createWorld } from '../support/world'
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

// group: Depth 1
// contract: an issue direct under the integration issue starts from its unit branch, as today
test('an issue direct under the integration issue starts from its unit branch', async ($, on) => {
  const checkout = repository()
  checkout.graph = { ...checkout.graph!, refs: { ...checkout.graph!.refs, 'chore/799-integrate': 'p1' } }
  const world = createSpawnWorld(on, [], { 799: { labels: ['roadmap'] }, 12: { parent: 799 } }, {}, checkout)
  await world.ready
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
})

// contract: an issue direct under an integration issue with no unit branch is held, as today
test('an issue direct under a branchless integration issue is held', async ($, on) => {
  const world = createSpawnWorld(on, [], { 799: { labels: ['roadmap'] }, 12: { parent: 799 } })
  await world.ready
  const held = await callModTool($, 'spawn', { number: 12 })
  expect(held).toEqual({ text: expect.stringContaining('#799'), isError: true })
  expect(held.text).toContain('has no unit branch')
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('')
})

// contract: a unit of an issue direct under a delegated integration issue is delegated through its native parent, as today
test('an issue direct under a delegated integration issue is covered', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: noFlow, parents: { 12: 799 } })
  await world.ready
  const scope = parseScope(JSON.parse(buildScope('sid', [799])))
  expect(scope && await coversUnit(scope, [12], lookUpParents(createTestPort(world), freshParents(true)))).toEqual({ kind: 'yes' })
})

// group: Blockers without a holder
// contract: with no holder, one finished blocker gives its branch as the base, and several are refused, as today
test('with no holder, one finished blocker is the base and two are refused', async ($, on) => {
  const checkout = repository()
  const world = createSpawnWorld(on, [], { 12: { blockedBy: [{ number: 7, state: 'OPEN' }] }, 13: { blockedBy: [{ number: 7, state: 'OPEN' }, { number: 8, state: 'OPEN' }] } }, {}, checkout)
  await seedFinishedUnit(world, checkout, 'feat/7-parent-work', 7)
  expect((await callModTool($, 'spawn', { number: 12 })).isError).toBe(false)
  expect(await readRevision(world, 'feat/12-spawn-a-unit')).toBe('p1')
  expect(await callModTool($, 'spawn', { number: 13 })).toEqual({ text: expect.stringContaining('it is blocked by #7, #8, and a child unit has one parent'), isError: true })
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
