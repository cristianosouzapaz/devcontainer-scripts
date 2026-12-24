import { expect } from 'claude-code/testing'

import { coordinator } from '../support/builders'
import { answerHierarchy } from '../support/hierarchy'
import { test } from '../support/kit'
import { buildChildEntry, gatedCheckout, gateOptions, seedChildren, seedDelegatedChild, seedUnit, tipA, withCommit, withoutBranch } from '../support/parallel-worktrees'
import { progressCases } from '../support/progress-fixtures'
import type { ProgressCase } from '../support/progress-fixtures'
import { createProgressWorld, observeIn, projectModel } from '../support/progress-world'
import { createWorld, markSpawned } from '../support/world'
import type { Graph } from '../support/world'

/** The trunk of the recorded-tie case. */
const trunk = 'chore/1-integrate'

/**
 * Recorded ties, on closed issues so that only merge evidence decides: a group unit's branch recorded for issues 2 and 3 and merged once, and
 * issue 4's recorded branch merged before another branch carrying its number is merged too.
 */
const recordedTies: ProgressCase = {
  name: 'recorded ties',
  issues: { 1: { labels: ['roadmap'], milestone: '4.4.3' }, 2: { parent: 1, state: 'CLOSED' }, 3: { parent: 1, state: 'CLOSED' }, 4: { parent: 1, state: 'CLOSED' } },
  graph: {
    commits: {
      m0: { parents: [], subject: 'root' },
      g1: { parents: ['m0'], subject: 'group work' }, MG: { parents: ['m0', 'g1'], subject: `Merge branch 'feat/2-group' into ${trunk}` },
      f4: { parents: ['MG'], subject: 'work 4' }, M4: { parents: ['MG', 'f4'], subject: `Merge branch 'feat/4-own' into ${trunk}` },
      s4: { parents: ['M4'], subject: 'stale work 4' }, MS: { parents: ['M4', 's4'], subject: `Merge branch 'feat/4-stale' into ${trunk}` },
    },
    refs: { main: 'm0', [trunk]: 'MS', 'feat/2-group': 'g1', 'feat/4-own': 'f4' },
    created: { [trunk]: 'main', 'feat/2-group': trunk, 'feat/4-own': trunk },
    moved: [trunk, 'feat/2-group', 'feat/4-own'],
    cuts: { [trunk]: 'm0', 'feat/2-group': 'm0', 'feat/4-own': 'MG' },
  },
  expected: {
    roadmap: { kind: 'one', number: 1 }, milestone: '4.4.3', trunk, done: 3, total: 3, decisionsOpen: false,
    rows: [
      { number: 2, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 3, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
      { number: 4, section: 'trunk', depth: 0, state: 'merged', text: 'merged' },
    ],
  },
}

/**
 * Moves `par` onto `ma`, the merge of child `a` into it, under the given subject.
 * @param subject - The merge commit's subject, which names the child's branch only when git wrote it.
 * @returns The history change.
 */
const landChild = (subject: string) => (git: Graph): Graph =>
  ({ ...git, commits: { ...git.commits, ma: { ...git.commits.ma!, subject } }, refs: { ...git.refs, par: 'ma' } })

for (const progressCase of progressCases) {
  // contract: the observed model of each shared case equals its hand-written expected model: its roadmap, trunk, counts, and every row's place and state
  test(`the observed model of ${progressCase.name} is the expected one`, async (_$, on) => {
    const world = await createProgressWorld(on, progressCase)
    const model = await observeIn(world)
    expect(model).toMatchObject({ root: progressCase.expected.roadmap.kind === 'one' ? progressCase.expected.roadmap.number : null })
    expect(model && projectModel(model)).toEqual(progressCase.expected)
  })
}

// contract: a group unit's recorded branch merged once covers each of its issues, and a recorded tie outranks a later merge tied only by name
test('a group unit merge covers each issue and a recorded tie outranks a name-only one', async (_$, on) => {
  const world = await createProgressWorld(on, recordedTies)
  await seedUnit(world, 'group', { branch: 'feat/2-group', issues: [2, 3] })
  await seedUnit(world, 'own', { branch: 'feat/4-own', issues: [4] })
  markSpawned(world, [2, 3], 'group')
  markSpawned(world, [4], 'own')
  const model = await observeIn(world)
  expect(model && projectModel(model)).toEqual(recordedTies.expected)
})

// contract: the mod's child-unit record decides trunk integration before E1: a record S4 judges integrated reads merged with no E1, and a record S4 judges not integrated never reads merged, the node taking its unit's row
test('a child-unit record decides integration before E1', async (_$, on) => {
  const live = gatedCheckout(landChild('squash-like custom subject'))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, gh: answerHierarchy({ 1: { labels: ['roadmap'], milestone: '4.4.3' }, 2: { parent: 1 } }) })
  await seedDelegatedChild(world)
  expect(projectModel((await observeIn(world))!).rows.find(row => row.number === 2)).toMatchObject({ section: 'trunk', state: 'merged' })
  live.graph = withCommit(landChild("Merge branch 'a' into par")(live.graph!), 'a3', [tipA], 'a')
  // why: a model published at the same instant as the last one is a tie, which keeps the last one's file.
  await world.clock.advance(1000)
  expect(projectModel((await observeIn(world))!).rows.find(row => row.number === 2)).toMatchObject({ section: 'branch', state: 'working' })
})

// contract: a child-unit record whose slice end is unknown stops the walk: the node reads ? naming it, never todo or merged
test('a child-unit record with an unknown slice end reads ?', async (_$, on) => {
  const live = gatedCheckout(git => withoutBranch(git, 'g'))
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, parents: { 2: 1, 25: 2 },
    gh: answerHierarchy({ 1: { labels: ['roadmap'], milestone: '4.4.3' }, 2: { parent: 1 }, 25: { parent: 2 } }) })
  await seedDelegatedChild(world)
  await seedChildren(world, [buildChildEntry('g', 25, { base: 'p1', baseBranch: 'a' })])
  expect(projectModel((await observeIn(world))!).rows.find(row => row.number === 25)?.text).toContain('unknown slice end')
})
