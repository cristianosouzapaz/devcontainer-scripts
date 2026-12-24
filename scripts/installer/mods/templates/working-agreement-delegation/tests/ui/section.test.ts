import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'

import { coordinator, smallFeatureOn1 } from '../support/builders'
import { installCorePane, listWords, readKeyedLines, readSection } from '../support/display'
import type { CorePane } from '../support/display'
import { advanceTicks, enterOwnPrompt, failRootRead, inside, mountPane, readFlowStatus, readStatusRow, runFlowCommand, startSession, textOf } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { HerdrAgent, HerdrHost } from '../support/herdr'
import { arrangeIdle, seedMail, unitSessionOf } from '../support/idle'
import type { IdleWorld } from '../support/idle'
import { test } from '../support/kit'
import { unitAt } from '../support/mail'
import { buildScope, coordinatorHost, createWorld, markSpawned, scopeFile, seedDelegation, seedHostRecord } from '../support/world'
import type { Options, World } from '../support/world'

/** A coordinator's world, the unit host that holds its units, and what the core's pane was asked to draw. */
interface UnitsWorld { world: World; herdr: HerdrHost; core: CorePane }

/** A read a test makes fail while the world runs. */
interface Fault { isOn: boolean }

/** A unit in trouble: what the last sweep makes of it, its line, how many ticks that takes and how it comes about. */
type Trouble = [name: string, line: string, ticks: number, seed: (arranged: IdleWorld, fault: Fault) => void]

const minuteMs = 60000
/** The transcript of the unit an idle world seeds, which shows whether its turn moves. */
const transcript = `/claude/projects/-par/${unitSessionOf(1)}.jsonl`

/** The step each unit's session shows, on its sidebar row as its mod reported it, and the line the coordinator's pane draws for it, none for a finished one. */
const steps: [step: string | undefined, status: HerdrAgent['status'], line: string | null][] = [
  ['▸ Code', 'working', '▸ Code'],
  ['● Diagnose', 'idle', '● Diagnose'],
  ['● Verify', 'done', '● Verify'],
  ['▸ Verify · Verify waiting for CI', 'working', '▸ Verify'],
  ['✗ Verify', 'idle', '✗ Verify'],
  ['? Code', 'idle', '? Code'],
  [undefined, 'working', '▸ working'],
  [undefined, 'idle', '? unknown'],
  [undefined, 'unknown', '? unknown'],
  ['▸ Integrate', 'working', '▸ Integrate'],
  ['▸ Integrate', 'idle', '● Integrate'],
  ['✓ Integrate', 'idle', null],
]

const troubles: Trouble[] = [
  ['whose process ended', '✗ dead', 1, ({ world }) => { world.files.delete('/proc/301/stat') }],
  ['that is idle with mail unread for six minutes', '▸ Code · held', 1, ({ world }) => {
    const file = seedMail(world, 1, 'new', { id: 'm9', kind: 'inform', from: 'coordinator-sid', to: unitAt(1) })
    world.modified.set(file, world.clock.now() - 6 * minuteMs)
  }],
  ['that is idle past its bound with nothing to wait for', '▸ Code · held', 3, () => {}],
  ['that is idle past its bound and shows no step', '? unknown · held', 3, ({ agents }) => { delete agents.get(1)!.tokens }],
  ['whose turn left its transcript unchanged for over an hour', '▸ Code · no progress', 1, ({ world, agents }) => {
    agents.get(1)!.status = 'working'
    world.modified.set(transcript, world.clock.now() - 66 * minuteMs)
  }],
  ['whose host record cannot be read', '? unknown', 1, ({ world }) => { seedHostRecord(world, unitSessionOf(1), '{') }],
  ['while the sweep is paused, the repository root unread', '? unknown', 1, (_arranged, fault) => { fault.isOn = true }],
]

/**
 * Builds a coordinator whose scope delegates each given unit, spawned in a workspace of its own, over the core's own pane.
 * @param on - The test's hook registration.
 * @param agents - Each unit's agent by issue, none for a workspace that shows no session.
 * @param options - World options laid over the coordinator's.
 * @returns The world, its unit host and the core's pane.
 */
function arrange(on: On, agents: Readonly<Record<number, HerdrAgent | undefined>>, options: Options = {}): UnitsWorld {
  const issues = Object.keys(agents).map(Number)
  const herdr: HerdrHost = { workspaces: issues.map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: agents[issue] })) }
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: createHerdr(herdr), ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', issues))
  for (const issue of issues) markSpawned(world, [issue], unitSessionOf(issue), () => `/wt/${issue}`)
  return { world, herdr, core: installCorePane(on, world) }
}

/**
 * Builds an agent at work whose session shows a step.
 * @param step - The step as its sidebar row shows it.
 * @returns The agent.
 */
const at = (step: string): HerdrAgent => ({ status: 'working', tokens: { flow_step: step } })

/**
 * Words a line of the section as the pane draws it.
 * @param key - The line's key.
 * @param state - Its state.
 * @returns The line.
 */
const line = (key: string, state: string): string => `${key.padEnd(12)}${state}`

// group: A coordinator's units
// contract: at a start or a resume, before any tick, the section is what the coordinator delegates and one line per active unit, in two columns: its number, then the mark and label its session shows, a note after the step left out, `▸ working` for one at work before its first step, `? unknown` for one that shows no step and is not at work, `● Integrate` once a finished unit waits idle for its merge, and no line for an integrated one
test('a start shows each active unit\'s step with its mark, in two columns', async ($, on) => {
  const units = steps.map(([step, status, drawn], index) => ({ issue: 11 + index, drawn, agent: { status, ...step === undefined ? {} : { tokens: { flow_step: step } } } }))
  arrange(on, Object.fromEntries(units.map(({ issue, agent }) => [issue, agent])))
  await startSession($)
  const pane = await mountPane($, { columns: 63 })
  expect(await readKeyedLines(pane)).toEqual([line('Delegating', '#11–#22'), ...units.flatMap(({ issue, drawn }) => drawn === null ? [] : [line(`#${issue}`, drawn)])])
  await pane.unmount()
})

for (const [name, drawn, ticks, seed] of troubles) {
  // group: A unit in trouble
  // contract: the section adds the last stall sweep's verdict to a unit's line: `✗ dead`, the step, or `? unknown` for a unit not at work that shows none, with `held` or `no progress`, or `? unknown` alone when the sweep could not judge it or is paused
  test(`a unit ${name} shows ${drawn}`, async ($, on) => {
    const fault: Fault = { isOn: false }
    const arranged = await arrangeIdle(on, undefined, { failRun: argv => fault.isOn ? failRootRead(argv) : undefined })
    const { world, agents } = arranged
    installCorePane(on, world)
    Object.assign(agents.get(1)!, { tokens: { flow_step: '▸ Code' } })
    await startSession($)
    expect(await readSection($)).toEqual([line('Delegating', '#1'), line('#1', '▸ Code')])
    seed(arranged, fault)
    await advanceTicks(world, ticks)
    expect((await readSection($)).slice(0, 2)).toEqual([line('Delegating', '#1'), line('#1', drawn)])
  })
}

// contract: a unit whose workspace shows no session is unknown until a sweep judged it, a unit spawned after that sweep shows its own step at once, and every unit is unknown again after a sweep that could not read the scope
test('a unit is unknown until judged and after a sweep that failed, and one spawned after a sweep shows its step', async ($, on) => {
  const { world, herdr } = arrange(on, { 11: undefined })
  seedHostRecord(world, unitSessionOf(11), JSON.stringify({ ...coordinatorHost, pid: 311, pidStart: '8011' }))
  world.files.set(scopeFile('sid'), buildScope('sid', [11, 12]))
  await startSession($)
  expect(await readSection($)).toEqual([line('Delegating', '#11 #12'), line('#11', '? unknown')])
  await advanceTicks(world, 1)
  herdr.workspaces.push({ id: 'w12', label: 'wa-spawn:12', path: '/wt/12', agent: at('▸ Triage') })
  markSpawned(world, [12], unitSessionOf(12), () => '/wt/12')
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  expect(await readSection($)).toEqual([line('Delegating', '#11 #12'), line('#11', '✗ dead'), line('#12', '▸ Triage')])
  const scope = world.files.get(scopeFile('sid')) ?? ''
  world.files.set(scopeFile('sid'), '{')
  await advanceTicks(world, 1)
  world.files.set(scopeFile('sid'), scope)
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  expect(await readSection($)).toEqual([line('Delegating', '#11 #12'), line('#11', '? unknown'), line('#12', '? unknown')])
})

for (const command of ['herdr workspace list', 'herdr agent list']) {
  // contract: units the host cannot list, or whose sessions it cannot show, are one `herdr  unreadable` line in their place, never an older line, and count as a fault
  test(`a failed ${command} shows herdr unreadable in place of the units, and none of their older lines`, async ($, on) => {
    const fault: Fault = { isOn: false }
    const { world } = arrange(on, { 11: at('▸ Code') }, { failRun: argv => fault.isOn && argv.join(' ') === command ? { exitCode: 1, stderr: 'no server' } : undefined })
    await startSession($)
    expect(await readSection($)).toEqual([line('Delegating', '#11'), line('#11', '▸ Code')])
    fault.isOn = true
    await advanceTicks(world, 1)
    expect(await readSection($)).toEqual([line('Delegating', '#11'), line('herdr', 'unreadable')])
    expect(listWords(world).at(-1)).toBe('Coordinator · fault')
  })
}

// contract: a coordinator with units that runs in no unit host shows that same line, and asks no host for anything
test('a coordinator outside every unit host shows herdr unreadable and makes no host call', async ($, on) => {
  const { world } = arrange(on, { 11: at('▸ Code') }, { herdrEnv: {} })
  await startSession($)
  expect(await readSection($)).toEqual([line('Delegating', '#11'), line('herdr', 'unreadable')])
  expect(world.herdrCalls).toEqual([])
})

// group: How a line fits
// contract: issue numbers that do not fit their line end in `+N`, how many more there are, with no number ever cut, and stay beside the state that follows them
test('issue numbers that do not fit their line end in how many more there are', async ($, on) => {
  const { world } = arrange(on, {})
  const issues = Array.from({ length: 12 }, (_, index) => 1001 + 2 * index)
  world.files.set(scopeFile('sid'), buildScope('sid', issues))
  await startSession($)
  expect(await readSection($, { columns: 44 })).toEqual([line('Delegating', '#1001 #1003 #1005 #1007 +8')])
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 1, sessionId: 'sid', issues, coversCreated: true, host: coordinatorHost }))
  await enterOwnPrompt($, 'go on')
  await world.clock.settle()
  expect(await readSection($, { columns: 44 })).toEqual([line('Delegating', '+12 · issues it creates')])
})

// contract: a state too long for a narrow pane wraps between words onto a line of its own under the state column, which the core's pane gives up a row for; it is never cut
test('a state too long for a narrow pane wraps between words, the core drawing one row less', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1(['ready-for-agent']), herdrEnv: inside })
  seedDelegation(world, 'coord', [1])
  world.files.delete(`/proc/${coordinatorHost.pid}/stat`)
  const core = installCorePane(on, world)
  await startSession($)
  expect(await readSection($)).toEqual([line('Delegation', 'coordinator session gone')])
  expect(core.windows.at(-1)).toEqual({ offset: 0, bodyRows: 48 })
  expect(await readSection($, { columns: 36 })).toEqual([line('Delegation', 'coordinator session'), line('', 'gone')])
  expect(core.windows.at(-1)).toEqual({ offset: 0, bodyRows: 47 })
})

// contract: a signed-commit ruleset that cannot be read stays out of the pane, whose line names the issues alone, while /flow status names the ruleset, its cause and its check with no doubled punctuation between them
test('an unread signed-commit ruleset leaves the pane and stays in /flow status', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: coordinator, herdrEnv: inside, rulesError: 403, rulesMessage: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' })
  installCorePane(on, world)
  await runFlowCommand($, 'delegate #3')
  await world.clock.settle()
  expect(await readSection($)).toEqual([line('Delegating', '#3')])
  const row = readStatusRow(await readFlowStatus($), 'Delegating')
  expect(row).toContain('#3 · signed-commit ruleset unknown: the rulesets of main are unreadable: ')
  expect(row).toEndWith('to enable this feature; check gh api repos/{owner}/{repo}/rules/branches/main')
})

// group: The core's pane under the section
// contract: the core draws under the section in the rows that remain, its window starting where the section ends, with its buttons and hotkeys, and the section stays on top of its Progress and Run log views too
test('the core\'s pane keeps its window, its hotkeys and its views under the section', async ($, on) => {
  const { world, core } = arrange(on, { 11: at('▸ Code') })
  const section = [line('Delegating', '#11'), line('#11', '▸ Code')]
  await startSession($)
  for (const [offset, given] of [[0, 0], [2, 0], [10, 7]] as const) {
    expect(await readSection($, { offset })).toEqual(section)
    expect(core.windows.at(-1), `offset ${offset}`).toEqual({ offset: given, bodyRows: 47 })
  }
  const pane = await mountPane($)
  expect((await pane.findAll({ type: 'Button' })).map(button => button.props['hotkey'])).toEqual(['p'])
  expect(textOf(await pane.drawn())).toContain('No flow declared.')
  for (const [view, text] of [['progress', 'first observation in progress'], ['run-log', 'No run yet.']] as const) {
    world.paneViews.push(view)
    await pane.redraw()
    expect((await readKeyedLines(pane)).slice(0, 2), view).toEqual(section)
    expect(textOf(await pane.drawn()), view).toContain(text)
  }
  await pane.unmount()
})

// contract: a section the layer cannot draw leaves the core's whole pane, given its whole window
test('a section that cannot be drawn leaves the core\'s whole pane', async ($, on) => {
  const { core } = arrange(on, { 11: at('▸ Code') })
  const fault: Fault = { isOn: false }
  on('state.get', { plugin: 'working-agreement-delegation', key: 'section' }, async (_$, e, next) => {
    const read = await next(e) as { value: { value?: unknown; version: number } }
    return (fault.isOn ? { ...read, value: { ...read.value, value: 'no rows' } } : read) as never
  })
  await startSession($)
  const pane = await mountPane($)
  expect(await readKeyedLines(pane)).toEqual([line('Delegating', '#11'), line('#11', '▸ Code')])
  fault.isOn = true
  await pane.redraw()
  expect(await readKeyedLines(pane)).toEqual([])
  expect(textOf(await pane.drawn())).toContain('No flow declared.')
  expect(core.windows.at(-1)).toEqual({ offset: 0, bodyRows: 50 })
  await pane.unmount()
})
