import { expect } from 'claude-code/testing'
import type { Mounted } from 'claude-code/testing'
import type { Next, PaneCloseInput } from 'claude-code'

import { handlePaneClose } from '../../hooks/handlers/pane-render'
import { renewModuleState } from '../../hooks/lib/module-state'
import { coordinator, noFlow } from '../support/builders'
import { test } from '../support/kit'
import { checkTheme, mountPane, readFlowStatus, readKeyLabels, runFlowCommand, textOf } from '../support/helpers'
import type { DrawnNode } from '../support/helpers'
import { progressCases } from '../support/progress-fixtures'
import type { ProgressCase } from '../support/progress-fixtures'
import { buildCheckout, buildGithub, createProgressWorld } from '../support/progress-world'
import { createTestPort, createWorld } from '../support/world'
import type { World } from '../support/world'

/**
 * Finds a shared case by its name.
 * @param name - The case's name.
 * @returns The case.
 */
const caseNamed = (name: string): ProgressCase => progressCases.find(each => each.name === name) as ProgressCase

/**
 * Lists the text of each graph row a pane draws: every row box that holds an issue number.
 * @param node - The drawn tree.
 * @returns Each row's text, in order.
 */
function readGraphRows(node: unknown): string[] {
  if (typeof node !== 'object' || node === null) return []
  const tree = node as DrawnNode
  const children = tree.children ?? []
  const first = children[0] as DrawnNode | undefined
  const isRow = tree.type === 'Box' && children.length === 2 && first?.type === 'Box' && first.props?.['flexShrink'] === 0 && first.props?.['width'] === undefined
  return isRow ? [textOf(tree)] : children.flatMap(readGraphRows)
}

/**
 * Opens the Progress view with `p` from the coordinator's Flow view, and lets the observation the open starts run.
 * @param $ - The test engine.
 * @param world - The world.
 * @param columns - The body's width.
 * @returns The mounted pane on the Progress view.
 */
async function openProgress($: Parameters<typeof readFlowStatus>[0], world: World, columns = 80): Promise<Mounted<'terminal', 'Pane'>> {
  await readFlowStatus($)
  const pane = await mountPane($, { columns })
  await pane.press({ key: 'p' })
  await world.clock.settle()
  return pane
}

// group: Opening and closing
// contract: the coordinator's Flow view has a Progress button on `p`, which opens the Progress view with Escape asking a person close
test('p opens the Progress view from the coordinator\'s Flow view', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('the example graph'))
  const pane = await openProgress($, world)
  expect(world.opened.at(-1)).toEqual({ id: 'working-agreement', title: 'Flow', closeOnEscape: true })
  expect(await readKeyLabels(pane)).toEqual(['Milestone', 'Branch', 'Progress'])
  await pane.unmount()
})

// contract: a bare /flow in a session with no flow opens the pane on "No flow declared." with the Progress button alone, which opens the Progress view, and a later bare /flow returns the pane to that view
test('a bare /flow with no flow opens the pane with the Progress button, and returns to it from Progress', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('the example graph'), { session: noFlow })
  await runFlowCommand($, '')
  expect(world.opened).toEqual([{ id: 'working-agreement', title: 'Flow' }])
  const pane = await mountPane($)
  const hotkeys = async (): Promise<unknown[]> => (await pane.findAll({ type: 'Button' })).map(button => button.props['hotkey'])
  expect(textOf(await pane.drawn())).toContain('No flow declared.')
  expect(await hotkeys()).toEqual(['p'])
  await pane.press({ key: 'p' })
  await world.clock.settle()
  expect(await readKeyLabels(pane)).toEqual(['Milestone', 'Branch', 'Progress'])
  await runFlowCommand($, '')
  expect(textOf(await pane.drawn())).toContain('No flow declared.')
  expect(await hotkeys()).toEqual(['p'])
  await pane.unmount()
})

// contract: /flow progress opens the Progress view in a coordinator session
test('/flow progress opens the Progress view', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('the example graph'))
  const pane = await mountPane($)
  expect((await runFlowCommand($, 'progress')).text).toBe('Progress view opened.')
  await world.clock.settle()
  expect(world.opened.at(-1)).toEqual({ id: 'working-agreement', title: 'Flow', closeOnEscape: true })
  expect(await readKeyLabels(pane)).toEqual(['Milestone', 'Branch', 'Progress'])
  await pane.unmount()
})

// contract: a person's Escape on the Progress view returns to the Flow view; on the Flow view it passes through
test('Escape returns the Progress view to Flow', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' })
  const port = createTestPort(world)
  const passed: PaneCloseInput[] = []
  const next = (async (event: PaneCloseInput) => { passed.push(event); return { value: undefined } }) as unknown as Next<'ui.close'>
  world.paneViews.push('progress')
  await handlePaneClose(port, { id: 'working-agreement', origin: { kind: 'person' } }, next)
  expect(world.paneViews.at(-1)).toBe('flow')
  expect(passed).toEqual([])
  await handlePaneClose(port, { id: 'working-agreement', origin: { kind: 'person' } }, next)
  expect(passed).toHaveLength(1)
})

// contract: a unit session's Flow view has a Progress button on `p`, as every session's has
test('a unit session\'s Flow view offers the Progress button', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'fix', issues: [1] } })
  await world.ready
  await readFlowStatus($)
  const pane = await mountPane($)
  expect((await pane.findAll({ type: 'Button' })).map(button => button.props['hotkey'])).toContain('p')
  await pane.unmount()
})

// contract: /flow progress opens the Progress view in a session that is not a coordinator, while an integration issue is open
test('/flow progress opens the Progress view in a unit session', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('the example graph'), { session: { flow: 'fix', issues: [1] } })
  const pane = await mountPane($)
  await world.clock.settle()
  const before = world.opened.length
  expect((await runFlowCommand($, 'progress')).text).toBe('Progress view opened.')
  await world.clock.settle()
  expect(world.opened.slice(before)).toEqual([{ id: 'working-agreement', title: 'Flow', closeOnEscape: true }])
  expect(await readKeyLabels(pane)).toEqual(['Milestone', 'Branch', 'Progress'])
  await pane.unmount()
})

// group: Drawing
// contract: each row draws its graph, symbol, number and state in fixed columns set by the deepest row, merged work on the trunk in merge order
test('the example graph is drawn in aligned columns', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('the example graph'))
  const pane = await openProgress($, world)
  expect(readGraphRows(await pane.drawn())).toEqual([
    '✓        #801  merged',
    '✓        #803  merged',
    '✓        #802  merged',
    '├─▸      #807  working',
    '│ └─○    #809  blocked by #807, #808',
    '│   └─○  #812  blocked by #809',
    '├─▸      #808  working',
    '├─○      #810  todo',
    '└─○      #811  todo',
  ])
  expect(textOf(await pane.drawn())).toMatch(/Progress\s*3 of 9 done · \d\d:\d\d/)
  expect(textOf(await pane.drawn())).toContain('Branchchore/1-integrate')
  checkTheme(await pane.drawn(), ['text', 'inactive', 'suggestion', 'warning', 'merged', 'subtle'])
  expect((await pane.findAll({ type: 'Text', text: '✓' })).every(node => node.props['color'] === 'merged')).toBe(true)
  expect((await pane.findAll({ type: 'Text', text: '▸' })).every(node => node.props['color'] === 'suggestion')).toBe(true)
  expect((await pane.findAll({ type: 'Text', text: '○' })).every(node => node.props['color'] === 'inactive')).toBe(true)
  await pane.unmount()
})

// contract: a narrow pane drops the state's suffix first, then shortens its blocker list to the first and +N, then cuts its end
test('a narrow pane shortens each state in order', async ($, on) => {
  const holders = await createProgressWorld(on, caseNamed('holders and blockers'))
  const narrow = await openProgress($, holders, 24)
  const rows = readGraphRows(await narrow.drawn())
  expect(rows).toContain('├─▸    #20  working')
  expect(rows).toContain('├─○    #31  blocked…')
  await narrow.unmount()
})

// contract: the blocker list shortens to its first blocker and +N before the state is cut
test('a blocker list shortens to +N before the state is cut', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('the example graph'))
  const pane = await openProgress($, world, 37)
  expect(readGraphRows(await pane.drawn())).toContain('│ └─○    #809  blocked by #807 +1')
  await pane.unmount()
})

// contract: one column narrower than the graph needs keeps the header rows and shows the Width row; at the width needed the graph shows
test('the width boundary: needed − 1 shows the Width row, needed shows the graph', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('the example graph'))
  const tight = await openProgress($, world, 16)
  expect(await readKeyLabels(tight)).toEqual(['Milestone', 'Branch', 'Progress', 'Width'])
  expect(textOf(await tight.drawn())).toContain('needs 17 columns')
  expect(readGraphRows(await tight.drawn())).toEqual([])
  await tight.unmount()
  const fit = await mountPane($, { columns: 17 })
  expect(await readKeyLabels(fit)).toEqual(['Milestone', 'Branch', 'Progress'])
  expect(readGraphRows(await fit.drawn())).toHaveLength(9)
  await fit.unmount()
})

// group: Edge states
// contract: with no open integration issue the view reads `none open` with a hint, never an empty graph
test('no open integration issue reads none open', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('no open roadmap'))
  const pane = await openProgress($, world)
  expect(textOf(await pane.drawn())).toContain('Milestonenone open')
  expect(await readKeyLabels(pane)).toContain('Hint')
  await pane.unmount()
})

// contract: several open integration issues are listed with `at most one is allowed`
test('several open integration issues are listed', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('several roadmaps'))
  const pane = await openProgress($, world)
  expect(textOf(await pane.drawn())).toContain('#1, #7 open; at most one is allowed')
  await pane.unmount()
})

// contract: a roadmap with no unit branch reads `Branch none`, holding only the nodes it holds
test('a roadmap with no unit branch reads Branch none', async ($, on) => {
  const world = await createProgressWorld(on, caseNamed('a roadmap without a unit branch'))
  const pane = await openProgress($, world)
  expect(textOf(await pane.drawn())).toContain('Branchnone')
  expect(readGraphRows(await pane.drawn())).toContain('└─○    #2  held · integration issue #1 has no unit branch')
  await pane.unmount()
})

// contract: with no observation ever complete and none persisted the view reads `first observation in progress` with the GitHub failure, naming the read that failed, in warning, and shows no guess
test('never read reads first observation in progress with GitHub unreadable', async ($, on) => {
  const progressCase = caseNamed('the example graph')
  renewModuleState()
  const world = createWorld(on, buildCheckout(progressCase), { gh: () => ({ exitCode: 1, stderr: 'HTTP 401: Bad credentials' }), session: coordinator })
  await world.ready
  const pane = await openProgress($, world)
  expect(textOf(await pane.drawn())).toMatch(/Progressfirst observation in progress · GitHub unreadable: .*\(gh api graphql\): HTTP 401/)
  expect((await pane.findAll({ type: 'Text', text: 'Progress' }))[0]?.props['color']).toBe('warning')
  expect(readGraphRows(await pane.drawn())).toEqual([])
  await pane.unmount()
})

// contract: a failed read after a success keeps the last snapshot with `GitHub unreadable` in warning
test('a failed read keeps the last snapshot with GitHub unreadable', async ($, on) => {
  const progressCase = caseNamed('the example graph')
  const answers = { isDown: false }
  const github = buildGithub(progressCase)
  renewModuleState()
  const world = createWorld(on, buildCheckout(progressCase), { session: coordinator,
    gh: args => answers.isDown ? { exitCode: 1, stderr: 'HTTP 401: Bad credentials' } : github(args) })
  await world.ready
  const first = await openProgress($, world)
  expect(readGraphRows(await first.drawn())).toHaveLength(9)
  await first.unmount()
  answers.isDown = true
  await world.clock.advance(60000)
  const pane = await mountPane($)
  await world.clock.settle()
  await runFlowCommand($, 'progress')
  await world.clock.settle()
  expect(textOf(await pane.drawn())).toMatch(/3 of 9 done · \d\d:\d\d · GitHub unreadable/)
  expect(readGraphRows(await pane.drawn())).toHaveLength(9)
  await pane.unmount()
})
