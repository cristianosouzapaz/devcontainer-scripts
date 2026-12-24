import { expect } from 'claude-code/testing'
import { test } from '../support/kit'
import { noFlow } from '../support/builders'
import { declareFlow } from '../support/helpers'
import { progressCases } from '../support/progress-fixtures'
import type { ProgressCase } from '../support/progress-fixtures'
import { createProgressWorld, observeIn, projectModel } from '../support/progress-world'
import { createWorld, markSpawned } from '../support/world'
import type { Checkout } from '../support/world'

/** Two working units on branches cut from the trunk, 807 and 808, neither declared. */
const example = progressCases.find(each => each.name === 'the example graph') as ProgressCase

/**
 * Checks out a branch of a repository whose main is m0, with the given extra branches all at m0.
 * @param branch - The checked-out branch.
 * @param branches - The other branches.
 * @returns The checkout.
 */
const checkoutOn = (branch: string, branches: string[]): Checkout => ({ branch, graph: {
  commits: { m0: { parents: [], files: { 'src/a.ts': 'a0' } } },
  refs: { main: 'm0', 'origin/main': 'm0', [branch]: 'm0', ...Object.fromEntries(branches.map(name => [name, 'm0'])) },
} })

// contract: the core resolves a spawned unit that has not declared exactly as a branch the user made by hand: by its name, with no session, so Progress draws it as that branch
test('with no declaration, a spawned unit on feat/<n>-slug shows in Progress exactly as the hand-made branch does', async (_$, on) => {
  const world = await createProgressWorld(on, example)
  markSpawned(world, [807], 'u807')
  const model = await observeIn(world)
  if (!model) throw new Error('the observation failed')
  expect(projectModel(model).rows.find(each => each.number === 807)).toEqual(example.expected.rows.find(each => each.number === 807))
})

// contract: a spawned session gets no exemption from the core's branch hold: its first declaration on another branch is refused, naming its spawn branch, and on its spawn branch it is accepted
test('a spawned session\'s first declaration on another branch is refused, naming its spawn branch, and on its spawn branch is accepted', async ($, on) => {
  const checkout = checkoutOn('other', ['feat/5-slug'])
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 5: ['ready-for-agent'] } })
  markSpawned(world, [5])
  expect((await declareFlow($, 'small-feature', [5])).deny).toContain('#5 is held by its unit on feat/5-slug')
  checkout.branch = 'feat/5-slug'
  expect((await declareFlow($, 'small-feature', [5])).deny).toBeUndefined()
})

// contract: a second local branch named for the issue beside a spawned unit's makes the core refuse its declaration as ambiguous, naming both branches and the fix
test('a spawned session\'s declaration beside a second */<n>-* branch is refused as ambiguous, naming both and the fix', async ($, on) => {
  const world = createWorld(on, checkoutOn('feat/5-slug', ['old/5-try']), { session: noFlow, issueLabels: { 5: ['ready-for-agent'] } })
  markSpawned(world, [5])
  const deny = (await declareFlow($, 'small-feature', [5])).deny ?? ''
  expect(deny).toContain('ambiguous')
  expect(deny).toContain('feat/5-slug')
  expect(deny).toContain('old/5-try')
  expect(deny).toContain('rename or delete all but one')
})
