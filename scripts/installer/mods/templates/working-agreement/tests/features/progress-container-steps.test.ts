import { expect } from 'claude-code/testing'

import { listUnsettledUnder, readSettleContext } from '../../hooks/core/hierarchy'
import { resolveUnitBranch } from '../../hooks/core/unit-state'
import { layoutProgress } from '../../hooks/ui/progress-layout'
import { coordinator } from '../support/builders'
import { inside } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import { test } from '../support/kit'
import type { ProgressCase } from '../support/progress-fixtures'
import { buildCheckout, buildGithub, observeIn, projectModel } from '../support/progress-world'
import { createTestPort, createWorld } from '../support/world'
import type { Checkout, World } from '../support/world'

/** The trunk every step lands in. */
const trunk = 'chore/1-integrate'

/** A container's steps share no expected model: each step asserts its own rows. */
const noExpectation: ProgressCase['expected'] = { roadmap: { kind: 'none' }, milestone: null, trunk: null, done: 0, total: 0, decisionsOpen: false, rows: [] }

/**
 * Step 1: pure container 10 with an open delivered child 11 and an open decision ticket 12, and pure container 20 whose only child is closed
 * with no merge.
 */
const open: ProgressCase = {
  name: 'container steps: open',
  issues: { 1: { labels: ['roadmap'], milestone: '4.4.3' }, 10: { parent: 1 }, 11: { parent: 10, labels: ['delivered'] }, 12: { parent: 10, labels: ['wayfinder:research'] },
    20: { parent: 1 }, 21: { parent: 20, state: 'CLOSED' } },
  graph: {
    commits: { m0: { parents: [], subject: 'root' }, T0: { parents: ['m0'], subject: 'trunk start' } },
    refs: { main: 'm0', [trunk]: 'T0' }, created: { [trunk]: 'main' }, moved: [trunk], cuts: { [trunk]: 'm0' },
  },
  expected: noExpectation,
}

/** Step 2: the children are closed, and container 10 gains a unit branch of its own that works off the trunk. */
const working: ProgressCase = {
  ...open, name: 'container steps: working',
  issues: { ...open.issues, 11: { parent: 10, labels: ['delivered'], state: 'CLOSED' }, 12: { parent: 10, labels: ['wayfinder:research'], state: 'CLOSED' } },
  graph: {
    commits: { ...open.graph.commits, b1: { parents: ['T0'], subject: 'box work' } },
    refs: { ...open.graph.refs, 'feat/10-box': 'b1' }, created: { ...open.graph.created, 'feat/10-box': trunk }, moved: [trunk, 'feat/10-box'],
    cuts: { ...open.graph.cuts, 'feat/10-box': 'T0' },
  },
}

/** Step 3: container 10's unit branch is merged into the trunk. */
const merged: ProgressCase = {
  ...working, name: 'container steps: merged',
  graph: {
    ...working.graph,
    commits: { ...working.graph.commits, M10: { parents: ['T0', 'b1'], subject: `Merge branch 'feat/10-box' into ${trunk}` } },
    refs: { ...working.graph.refs, [trunk]: 'M10' },
  },
}

/**
 * Moves a world to a step: its GitHub answers and its repository.
 * @param world - The world.
 * @param live - The world's switchable GitHub and its checkout.
 * @param live.github - The world's switchable GitHub.
 * @param live.checkout - The world's checkout.
 * @param step - The step.
 */
async function moveTo(world: World, live: { github: { answer: ReturnType<typeof buildGithub> }; checkout: Checkout }, step: ProgressCase): Promise<void> {
  live.github.answer = buildGithub(step)
  live.checkout.graph = buildCheckout(step).graph
  await world.clock.advance(1000)
}

/**
 * Lists what merge_child's settlement judgement finds unsettled in the trunk under some issues.
 * @param world - The world.
 * @param issues - The issues judged.
 * @returns The unsettled issue numbers.
 */
async function unsettledIn(world: World, issues: number[]): Promise<number[]> {
  const port = createTestPort(world)
  const context = await readSettleContext(port, issue => resolveUnitBranch(port, issue))
  if (!context.isOk) throw new Error(context.error)
  const unsettled = await listUnsettledUnder(port, issues, trunk, context.value)
  if (!unsettled.isOk) throw new Error(unsettled.error)
  return unsettled.value.map(each => each.issue).sort((left, right) => left - right)
}

/**
 * Draws one row of the Progress view as `<mark> <number> <state>`.
 * @param world - The world.
 * @param number - The row's issue.
 * @returns The drawn row, or undefined when the view draws none.
 */
async function drawn(world: World, number: number): Promise<string | undefined> {
  const row = layoutProgress(await createTestPort(world).readProgress(), 120).rows.find(each => each.number.trim() === `#${number}`)
  return row && `${row.mark} ${row.number.trim()} ${row.state}`
}

// contract: a container's mark and trunk place follow the settlement judgement of merge_child across its life: open while a decision or a delivered child is unsettled, working off the trunk while its own unit is not integrated, merged on the trunk once it is, and a complete pure container with no positioned descendant at the top of the trunk
test('a container follows the settlement judgement across its four steps', async (_$, on) => {
  const github = { answer: buildGithub(open) }
  const checkout = buildCheckout(open)
  const live = { github, checkout }
  const world = createWorld(on, checkout, { session: coordinator, gh: args => github.answer(args), herdrEnv: inside, herdrReply: createHerdr({ workspaces: [] }) })
  await world.ready
  const rowOf = async (number: number): Promise<unknown> => projectModel((await observeIn(world))!).rows.find(row => row.number === number)

  expect(await rowOf(10)).toEqual({ number: 10, section: 'branch', depth: 1, state: 'container-open', text: '1 of 1 done · delivered #11 not integrated, decision #12 open' })
  expect(await drawn(world, 10)).toMatch(/^○ #10 /)
  expect(await unsettledIn(world, [10])).toEqual([11, 12])

  await moveTo(world, live, working)
  expect(await rowOf(10)).toEqual({ number: 10, section: 'branch', depth: 1, state: 'working', text: 'working · 1 of 1 done' })
  expect(await drawn(world, 10)).toMatch(/^▸ #10 /)
  expect(await unsettledIn(world, [1])).toContain(10)

  await moveTo(world, live, merged)
  expect(await rowOf(10)).toMatchObject({ number: 10, section: 'trunk', depth: 0, state: 'merged' })
  expect(await drawn(world, 10)).toMatch(/^✓ #10 /)
  expect(await unsettledIn(world, [1])).not.toContain(10)

  const model = projectModel((await observeIn(world))!)
  const trunkRows = model.rows.filter(row => row.section === 'trunk').map(row => [row.number, row.state])
  expect(trunkRows.indexOf(trunkRows.find(([number]) => number === 20)!)).toBeLessThan(trunkRows.indexOf(trunkRows.find(([number]) => number === 10)!))
  expect(model.rows.find(row => row.number === 20)).toMatchObject({ section: 'trunk', state: 'container-done' })
  expect(await unsettledIn(world, [20])).toEqual([])
})
