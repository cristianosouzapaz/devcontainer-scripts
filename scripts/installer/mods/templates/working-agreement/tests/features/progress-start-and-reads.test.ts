import { expect } from 'claude-code/testing'

import type { On } from 'claude-code'
import { test } from '../support/kit'
import { answerHierarchy } from '../support/hierarchy'
import type { TreeOptions } from '../support/hierarchy'
import type { ProgressCase } from '../support/progress-fixtures'
import { buildGithub, createProgressWorld, observeIn, projectModel } from '../support/progress-world'
import { createTestPort } from '../support/world'

/** The trunk every case lands in. */
const trunk = 'chore/1-integrate'

/** The roadmap issue. */
const roadmap = { labels: ['roadmap'], milestone: '4.4.3' }

/** A trunk with no work: every case's repository unless it adds branches. */
const bareTrunk: ProgressCase['graph'] = {
  commits: { m0: { parents: [], subject: 'root' }, T0: { parents: ['m0'], subject: 'trunk start' } },
  refs: { main: 'm0', [trunk]: 'T0' }, created: { [trunk]: 'main' }, moved: [trunk], cuts: { [trunk]: 'm0' },
}

/** A case's expected model is not used: each test asserts its own rows. */
const noExpectation: ProgressCase['expected'] = { roadmap: { kind: 'none' }, milestone: null, trunk: null, done: 0, total: 0, decisionsOpen: false, rows: [] }

/** A hundred and twenty closed blockers outside the milestone, then one open one, so the open one sits on the second page. */
const manyBlockers = [...Array.from({ length: 120 }, (_, index) => 1001 + index), 300]

/**
 * Observes a case in a coordinator's world inside herdr with no unit open, and words each row as `#n state`.
 * @param on - The test's hook registration.
 * @param issues - The case's issues.
 * @param graph - The case's repository.
 * @param options - How the fake hierarchy pages and breaks its answers.
 * @returns The rows, or the snapshot's read error when nothing was published.
 */
async function observe(on: On, issues: ProgressCase['issues'], graph: ProgressCase['graph'] = bareTrunk, options: TreeOptions = {}): Promise<string[] | string> {
  const progressCase: ProgressCase = { name: 'case', issues, graph, expected: noExpectation, isInsideHerdr: true }
  const world = await createProgressWorld(on, progressCase, { gh: buildGithub(progressCase, options) })
  const model = await observeIn(world)
  if (!model) return (await createTestPort(world).readProgress())?.readError?.reason ?? 'no snapshot'
  return projectModel(model).rows.map(row => `#${row.number} ${row.text}`)
}

// group: Blockers
// contract: more than a hundred blockers are paged to completeness, so an open blocker on the second page still blocks, annotated outside the milestone
test('blockers past a hundred are paged to completeness', async (_$, on) => {
  const blockers = Object.fromEntries(manyBlockers.map(number => [number, number === 300 ? {} : { state: 'CLOSED' as const }]))
  expect(await observe(on, { 1: roadmap, 2: { parent: 1, blockedBy: manyBlockers }, ...blockers })).toEqual(['#2 blocked by #300 (outside milestone)'])
})

// contract: a blocker page whose count disagrees with its nodes fails the whole observation closed, naming the read
test('an incomplete blocker page fails the observation closed', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (kind, answer) => kind !== 'blockers' ? answer
    : Object.fromEntries(Object.entries(answer).map(([key, value]) => [key, key === 'nameWithOwner' ? value
      : { blockedBy: { ...(value as { blockedBy: { totalCount: number } }).blockedBy, totalCount: (value as { blockedBy: { totalCount: number } }).blockedBy.totalCount + 1 } }]))
  const read = await observe(on, { 1: roadmap, 2: { parent: 1, blockedBy: [3] }, 3: { parent: 1 } }, bareTrunk, { corrupt })
  expect(typeof read).toBe('string')
  expect(read).toContain('block')
})

// contract: a delivered blocker with no work of its own is dropped by spawn's start judgement, so its dependent is not blocked by it
test('a delivered blocker with no work of its own is dropped', async (_$, on) => {
  expect(await observe(on, { 1: roadmap, 2: { parent: 1, blockedBy: [3] }, 3: { parent: 1, labels: ['delivered'] } })).toEqual(['#3 delivered', '#2 todo'])
})

// contract: a delivered blocker with an open PR named for it keeps its dependent blocked, the blocker named with its conflict
test('a conflicting delivered blocker is named with its conflict', async (_$, on) => {
  const rows = await observe(on, { 1: roadmap, 2: { parent: 1, blockedBy: [3] }, 3: { parent: 1, labels: ['delivered'] } }, bareTrunk,
    { openPulls: [{ number: 41, head: 'fix/3-elsewhere' }] })
  expect(rows).toContain('#2 blocked by #3 (conflict: label delivered, but open PR #41)')
  expect(rows).toContain('#3 ? conflict: label delivered, but open PR #41')
})

// group: Start judgement
// contract: an ancestor that is also a blocker never blocks its descendant
test('an ancestor blocker never blocks', async (_$, on) => {
  expect(await observe(on, { 1: roadmap, 2: { parent: 1 }, 3: { parent: 2, blockedBy: [2] } })).toEqual(['#2 0 of 1 done', '#3 todo'])
})

// contract: two open blockers outside the holder's branch wait, since neither is integrated where the node lands
test('two open blockers outside the holder\'s branch block', async (_$, on) => {
  expect(await observe(on, { 1: roadmap, 2: { parent: 1, blockedBy: [3, 4] }, 3: { parent: 1 }, 4: { parent: 1 } }))
    .toEqual(['#3 todo', '#2 blocked by #3, #4', '#4 todo'])
})

// contract: a blocker already in the holder's branch never blocks a sibling that lands there
test('a blocker contained in the holder branch never blocks', async (_$, on) => {
  const graph: ProgressCase['graph'] = {
    commits: { ...bareTrunk.commits, h1: { parents: ['T0'], subject: 'holder work' }, c1: { parents: ['h1'], subject: 'child work' },
      M7: { parents: ['h1', 'c1'], subject: "Merge branch 'feat/7-first' into feat/5-holder" } },
    refs: { ...bareTrunk.refs, 'feat/5-holder': 'M7', 'feat/7-first': 'c1' }, created: { ...bareTrunk.created, 'feat/5-holder': trunk, 'feat/7-first': 'feat/5-holder' },
    moved: [trunk, 'feat/5-holder', 'feat/7-first'], cuts: { ...bareTrunk.cuts, 'feat/5-holder': 'T0', 'feat/7-first': 'h1' },
  }
  expect(await observe(on, { 1: roadmap, 5: { parent: 1 }, 6: { parent: 5, blockedBy: [7] }, 7: { parent: 5 } }, graph))
    .toEqual(['#5 working · 0 of 2 done', '#7 in #5', '#6 todo'])
})

// contract: a branchless container blocker blocks while a descendant of it is unsettled, naming it, and frees its dependent once none is
test('a branchless container blocker names its unsettled descendants, then frees', async (_$, on) => {
  const issues: ProgressCase['issues'] = { 1: roadmap, 2: { parent: 1, blockedBy: [3] }, 3: { parent: 1 }, 4: { parent: 3 } }
  expect(await observe(on, issues)).toEqual(['#3 0 of 1 done', '#4 todo', '#2 blocked by #3: #4'])
  expect(await observe(on, { ...issues, 4: { parent: 3, state: 'CLOSED' } })).toEqual(['#4 closed', '#3 1 of 1 done', '#2 todo'])
})

// group: Inferred units
// contract: a branch with no commit since its cut has no work of its own, so its node reads as having no unit
test('a branch with no commit since its cut gives no unit', async (_$, on) => {
  const graph: ProgressCase['graph'] = { ...bareTrunk, refs: { ...bareTrunk.refs, 'feat/2-fresh': 'T0' }, created: { ...bareTrunk.created, 'feat/2-fresh': trunk },
    cuts: { ...bareTrunk.cuts, 'feat/2-fresh': 'T0' } }
  expect(await observe(on, { 1: roadmap, 2: { parent: 1 } }, graph)).toEqual(['#2 todo'])
})

// group: Tree reads
// contract: a child page whose count disagrees with its nodes fails the observation closed, naming the read
test('an incomplete tree read fails the observation closed', async (_$, on) => {
  const corrupt: TreeOptions['corrupt'] = (kind, answer) => kind !== 'children' ? answer
    : Object.fromEntries(Object.entries(answer).map(([key, value]) => [key, key === 'nameWithOwner' ? value
      : { subIssues: { ...(value as { subIssues: { totalCount: number } }).subIssues, totalCount: (value as { subIssues: { totalCount: number } }).subIssues.totalCount + 1 } }]))
  const read = await observe(on, { 1: roadmap, 2: { parent: 1 } }, bareTrunk, { corrupt })
  expect(typeof read).toBe('string')
  expect(read).toContain('sub-issue')
})

// contract: a sub-issue in another repository fails the observation closed, naming the read and labelled as GitHub's
test('a foreign sub-issue fails the observation closed', async (_$, on) => {
  const progressCase: ProgressCase = { name: 'foreign', issues: { 1: roadmap, 2: { parent: 1 } }, graph: bareTrunk, expected: noExpectation }
  const world = await createProgressWorld(on, progressCase, { gh: answerHierarchy({ 1: roadmap, 2: { parent: 1, repository: 'other/repo' } }) })
  expect(await observeIn(world)).toBeUndefined()
  expect((await createTestPort(world).readProgress())?.readError).toEqual({ source: 'gh', reason: expect.stringContaining('other/repo') as unknown })
})
