import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { buildParentGraph, buildPullRequest } from '../support/builders'
import { readFlowStatus, readPromptContext } from '../support/helpers'
import { test } from '../support/kit'
import { buildChildEntry, buildRoundPullRequest, parentCheckout, roundCloseOut, seedChildren, seedObservedEnd, withoutBranch } from '../support/parallel-worktrees'
import { createWorld } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** The number of the round's PR, from `par` into the default branch. */
const round = 10

/**
 * Builds the Close out of `par` (issue 1), its children `a` (issue 2) and `b` (issue 3) both integrated, with the given hierarchy.
 * @param on - The test's hook registration.
 * @param options - World options beside the round's: its parents, labels, issue states and PRs.
 * @param checkout - The repository.
 * @returns The world and its options, which a test changes to change what GitHub answers.
 */
async function arrangeRound(on: On, options: Options, checkout: Checkout = parentCheckout({ par: 'mpar', b: 'b2' })): Promise<{ world: World; options: Options }> {
  const all: Options = { ...roundCloseOut, ...options }
  const world = createWorld(on, checkout, all)
  await world.ready
  await seedChildren(world, [buildChildEntry('a', 2), buildChildEntry('b', 3)])
  return { world, options: all }
}

/**
 * Reads the round's PR step line from the status.
 * @param $ - The test's engine.
 * @param world - The world, whose clock moves past the GitHub cache first.
 * @returns The line.
 */
async function readPrLine($: Engine, world: World): Promise<string> {
  await world.clock.advance(61000)
  return (await readFlowStatus($) ?? '').split('\n').find(line => line.includes(' PR')) ?? ''
}

/**
 * Builds another unit's open PR into the default branch.
 * @param number - The PR's number.
 * @param branch - Its head branch.
 * @param issue - The issue it closes.
 * @param state - Its state.
 * @returns The candidate.
 */
const otherPullRequest = (number: number, branch: string, issue: number, state = 'OPEN'): Record<string, unknown> =>
  buildPullRequest({ number, state, headRefName: branch, baseRefName: 'main', url: `https://github.test/pull/${number}`, closingIssuesReferences: [{ number: issue }] })

// group: Milestone
// contract: a milestone Close out requires every open live descendant, a branchless spec included, and is accepted over integrated tickets
test('a milestone Close out over a branchless spec requires Closes for the spec and its tickets', async ($, on) => {
  const { world, options } = await arrangeRound(on, { issueLabels: { 1: ['roadmap'] }, parents: { 40: 1, 2: 40, 3: 40 }, prs: [buildRoundPullRequest('mpar', [1, 2, 3])] })
  expect(await readPrLine($, world)).toContain(`PR #${round} · missing Closes #40`)
  options.prs = [buildRoundPullRequest('mpar', [1, 2, 3, 40])]
  expect(await readPrLine($, world)).toContain(`✓ PR #${round}`)
})

// contract: a descendant closed before the read leaves the required set
test('a descendant closed before the read is not required', async ($, on) => {
  const { world } = await arrangeRound(on, { issueLabels: { 1: ['roadmap'] }, parents: { 40: 1, 2: 40, 3: 40, 4: 40 }, issues: { 4: 'CLOSED' }, prs: [buildRoundPullRequest('mpar', [1, 2, 3, 40])] })
  expect(await readPrLine($, world)).toContain(`✓ PR #${round}`)
})

// contract: an open decision ticket under the integration issue refuses the milestone Close out, naming it
test('an open decision ticket refuses the milestone Close out', async ($, on) => {
  const { world } = await arrangeRound(on, { issueLabels: { 1: ['roadmap'], 9: ['wayfinder:research'] }, parents: { 9: 1 }, prs: [buildRoundPullRequest('mpar', [1, 9])] })
  expect(await readPrLine($, world)).toContain('par holds descendants not settled in it: #9 (open decision ticket)')
})

// contract: a milestone Close out whose PR must close more than a hundred issues completes through paged closing references
test('more than a hundred required references complete through paging', async ($, on) => {
  // why: GitHub caps a parent at a hundred sub-issues, so the hundred and more references spread over a legal tree of two levels.
  const middles = [400, 401, 402, 403, 404]
  const containers = Array.from({ length: 105 }, (_, index) => 200 + index)
  const parents: Record<number, number> = Object.fromEntries([...middles.map((middle): [number, number] => [middle, 1]),
    ...containers.flatMap((container, index): [number, number][] => [[container, middles[index % middles.length]!], [container + 1000, container]])])
  const closed = Object.fromEntries(containers.map(container => [container + 1000, 'CLOSED']))
  const all = [1, ...middles, ...containers].sort((a, b) => a - b)
  const page = (from: number) => all.slice(from, from + 100).map(number => ({ number }))
  const first = { ...buildRoundPullRequest('p1', []), closingIssuesReferences: { nodes: page(0), pageInfo: { hasNextPage: true, endCursor: 'c100' } } }
  const { world } = await arrangeRound(on, { issueLabels: { 1: ['roadmap'] }, parents, issues: closed, prs: [first],
    gh: args => args.some(arg => arg.includes('closingIssuesReferences(first:100,after:$cursor)'))
      ? { stdout: JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: page(100), pageInfo: { hasNextPage: false, endCursor: 'c111' } } } } } }) } : undefined },
  { branch: 'par', graph: buildParentGraph(), worktrees: { '/repo': { branch: 'par' } } })
  expect(await readPrLine($, world)).toContain(`✓ PR #${round}`)
})

// contract: at the PR step, a deleted-unmerged descendant keeps today's settlement fact, and closing its issue settles it
test('a deleted-unmerged descendant keeps its settlement fact at the PR step', async ($, on) => {
  const checkout = { ...parentCheckout(), graph: withoutBranch(buildParentGraph(), 'b') }
  const { world, options } = await arrangeRound(on, { parents: { 3: 1 }, prs: [buildRoundPullRequest('p1', [1])] }, checkout)
  const child = buildChildEntry('b', 3)
  await seedObservedEnd(world, child.identity, 'dead', 'b1', child.generation!)
  expect(await readPrLine($, world)).toContain(`PR #${round} · child #3: branch b deleted unmerged — restore it with git branch b b1`)
  options.issues = { 3: 'CLOSED' }
  expect(await readPrLine($, world)).toContain(`✓ PR #${round}`)
})

// group: Last PR
// contract: a group whose issues sit under different branchless containers requires Closes for every container its PR completes, one chain each
test('a group under two branchless containers requires Closes for both', async ($, on) => {
  const session = { ...roundCloseOut.session, issues: [1, 4], info: { 1: { title: 'round', labels: [] }, 4: { title: 'other', labels: [] } } }
  const { world, options } = await arrangeRound(on, { session, parents: { 1: 40, 4: 50 }, prs: [buildRoundPullRequest('mpar', [1, 2, 3, 4])] })
  expect(await readPrLine($, world)).toContain(`PR #${round} · missing Closes #40`)
  options.prs = [buildRoundPullRequest('mpar', [1, 2, 3, 4, 40])]
  expect(await readPrLine($, world)).toContain(`PR #${round} · missing Closes #50`)
  options.prs = [buildRoundPullRequest('mpar', [1, 2, 3, 4, 40, 50])]
  expect(await readPrLine($, world)).toContain(`✓ PR #${round}`)
})

// contract: outside a milestone, the last ticket's PR requires Closes for the branchless container it completes, and for each nested one
test('the last ticket\'s PR requires Closes for every branchless container it completes', async ($, on) => {
  const { world, options } = await arrangeRound(on, { parents: { 1: 41, 41: 40 }, prs: [buildRoundPullRequest('mpar', [1, 2, 3])] })
  expect(await readPrLine($, world)).toContain(`PR #${round} · missing Closes #40`)
  options.prs = [buildRoundPullRequest('mpar', [1, 2, 3, 40])]
  expect(await readPrLine($, world)).toContain(`PR #${round} · missing Closes #41`)
  options.prs = [buildRoundPullRequest('mpar', [1, 2, 3, 40, 41])]
  expect(await readPrLine($, world)).toContain(`✓ PR #${round}`)
})

/** The checkout with sibling ticket 5's unit branch beside the round's. */
const sibling = (git: Checkout['graph'] = buildParentGraph()): Checkout =>
  ({ branch: 'par', graph: { ...git!, refs: { ...git!.refs, par: 'mpar', b: 'b2', 'feat/5-sibling': 'p1' } }, worktrees: { '/repo': { branch: 'par' } } })

for (const [name, other, issues, line] of [
  ['the higher of two concurrent last PRs waits, naming the lower', 8, {}, `merge PR #8 (#5) first; this PR #${round} then closes #40`],
  ['the lower of two concurrent last PRs never waits and leaves the container to the higher', 12, {}, `✓ PR #${round}`],
  ['once the lower PR merged first, the higher requires Closes for the container', 8, { 5: 'CLOSED' }, `PR #${round} · missing Closes #40`],
  ['once the higher PR merged first, the lower requires Closes for the container', 12, { 5: 'CLOSED' }, `PR #${round} · missing Closes #40`],
] as const) {
  // contract: concurrent last PRs are ordered by PR number: the higher waits naming the lower, and whichever remains after the other merged closes the container
  test(name, async ($, on) => {
    const isMerged = Object.keys(issues).length > 0
    const { world } = await arrangeRound(on, { parents: { 1: 40, 5: 40 }, issues: { ...issues },
      prs: [buildRoundPullRequest('mpar', [1, 2, 3]), otherPullRequest(other, 'feat/5-sibling', 5, isMerged ? 'MERGED' : 'OPEN')] }, sibling())
    expect(await readPrLine($, world)).toContain(line)
  })
}

// contract: with nested branchless containers S → C1 → this unit and S → C2 → another, the higher PR waits on the lower
test('across nested branchless containers, the higher PR waits on the lower', async ($, on) => {
  const { world } = await arrangeRound(on, { parents: { 1: 41, 41: 40, 42: 40, 5: 42 }, prs: [buildRoundPullRequest('mpar', [1, 2, 3, 41]), otherPullRequest(8, 'feat/5-sibling', 5)] }, sibling())
  expect(await readPrLine($, world)).toContain(`merge PR #8 (#5) first; this PR #${round} then closes #40`)
})

// contract: the PR step's wait is the same fact its instruction carries
test('the last-PR wait reads the same in the PR step and its instruction', async ($, on) => {
  const { world } = await arrangeRound(on, { parents: { 1: 40, 5: 40 }, prs: [buildRoundPullRequest('mpar', [1, 2, 3]), otherPullRequest(8, 'feat/5-sibling', 5)] }, sibling())
  const fact = 'merge PR #8 (#5) first; this PR #10 then closes #40'
  expect(await readPrLine($, world)).toContain(fact)
  expect(await readPromptContext($)).toContain(fact)
})
