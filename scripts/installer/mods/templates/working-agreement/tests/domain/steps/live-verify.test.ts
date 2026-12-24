import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { test } from '../../support/kit'
import { buildChanged, buildChangedCheckout, buildVerifyRun, buildWriteCall, diagnosisComment, fixed, verifyFile } from '../../support/builders'
import { callModel, endTurn, inside, readFlowStatus, readPaneCurrentStep, readPromptContext, readSurfaces, releaseVerifyHolder, seedVerifyHolder } from '../../support/helpers'
import type { Surfaces } from '../../support/helpers'
import { common, createGate, createTestPort, createWorld, records, root } from '../../support/world'
import { locatePosition } from '../../../hooks/core/position'
import { readSession } from '../../../hooks/core/session-records'
import type { Checkout, Gate, Options, World } from '../../support/world'
import type { VerifyRecord } from '../../../types'
import { sessionMemory } from '../../../hooks/core/session-memory'

const verify = { tool: 'mcp__working-agreement__verify' } as const
const lock = `${records}/locks/verify`
const failed: VerifyRecord['outcome'] = { kind: 'fail', code: 1, signal: null }
/** A passing record on an older tree, which a later edit went back from. */
const passedBefore = buildVerifyRun({ tree: 'zero' })

/**
 * Builds a diagnosed and fixed Fix unit whose commands wait on a gate, shown in herdr.
 * @param unit - Fields that extend the unit record.
 * @param gate - Opens the held commands.
 * @param extra - Options that replace the defaults.
 * @returns The options.
 */
const fixOptions = (unit: Options['unit'], gate: Gate, extra: Options = {}): Options => ({
  session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'], comments: [diagnosisComment] } } },
  unit: { ...fixed, ...unit }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
  verifyFile, approvedConfig: verifyFile, herdrEnv: inside, spawnGate: gate.promise, ...extra,
})

/**
 * Reads the latest herdr sidebar step token.
 * @param world - The test world.
 * @returns The `flow_step` value, or undefined before any report.
 */
const readSidebarStep = (world: World): string | undefined =>
  world.runs.findLast(command => command.startsWith('herdr '))?.match(/--token flow_step=(.*?) --token/)?.[1]

/**
 * Reads the detail the latest pane view shows on a step.
 * @param world - The test world.
 * @param label - The step's label.
 * @returns The step's detail, if any.
 */
const readPaneDetail = (world: World, label: string): string | undefined => world.views.at(-1)?.steps.find(step => step.label === label)?.detail

/**
 * Expects every surface to show Verify current with no fact while the call holds or waits for its turn on the tree.
 * @param $ - The test's engine.
 * @param world - The test world.
 * @param queue - The sidebar's queue suffix, empty while the call holds its turn and runs.
 */
async function expectVerifyRunning($: Engine, world: World, queue = ''): Promise<void> {
  const status = await readFlowStatus($)
  expect(status).toContain('✓ Code\n')
  expect(status).toContain('▸ Verify\n')
  const context = await readPromptContext($)
  expect(context).toContain('current step: Verify')
  expect(context).toContain("Next action: wait for this session's Verify call to end.")
  expect(readPaneCurrentStep(world.views)).toBe('Verify')
  expect(world.views.at(-1)?.progress).toBe('3/6')
  expect(readPaneDetail(world, 'Verify')).toBeUndefined()
  expect(readSidebarStep(world)).toBe(`▸ Verify${queue}`)
}

/**
 * Counts the Verify lock list reads the world's process log holds.
 * @param world - The test world.
 * @returns The count.
 */
const countListReads = (world: World): number => world.runs.filter(command => command.includes('/host-lock.pl list ')).length

/**
 * Makes every `host-lock.pl list` call throw while the switch is on, as a host whose lock list fails does.
 * @param state - The switch, read at each call.
 * @returns The beforeRun hook.
 */
const failLockList = (state: { isFailing: boolean }): Options['beforeRun'] => argv => {
  if (state.isFailing && argv[0] === 'perl' && argv[1]?.endsWith('/host-lock.pl') && argv[2] === 'list') throw new Error('EIO: list failed')
}

/**
 * Expects every surface to show Code current with a fact, as before the run.
 * @param $ - The test's engine.
 * @param world - The test world.
 * @param fact - The went-back fact on Code.
 * @param queue - The sidebar's queue suffix, empty when this session has no ticket in the queue.
 */
async function expectCodeCurrent($: Engine, world: World, fact: string, queue = ''): Promise<void> {
  expect(await readFlowStatus($)).toContain(`▸ Code · ${fact}\n`)
  expect(await readPromptContext($)).toContain('current step: Code')
  await endTurn($)
  expect(readPaneCurrentStep(world.views)).toBe('Code')
  expect(readPaneDetail(world, 'Code')).toBe(fact)
  expect(readSidebarStep(world)).toBe(`▸ Code${queue}`)
}

for (const [row, name, unit, checkout] of [
  [1, 'the first Verify', {}, buildChanged()],
  [2, 'a Verify after an edit', { verifyRuns: [passedBefore] }, buildChanged()],
  [3, 'a Verify after a red and a fix', { verifyRuns: [buildVerifyRun({ tree: 'zero', outcome: failed })] }, buildChanged()],
  [4, 'a Verify after the base moved on an unchanged tree', { verifyRuns: [buildVerifyRun({ commands: [['partial']] })], base: 'c1' }, buildChangedCheckout()],
  [5, 'a Verify rerun on the same tree after a red', { verifyRuns: [buildVerifyRun({ outcome: failed })] }, buildChanged()],
] as [number, string, Options['unit'], Checkout][]) {
  // contract: this session's running Verify on the slice's tree and base makes Verify current with no fact and the wait guidance on every surface
  test(`row ${row}: ${name} makes Verify current with no fact on every surface while it runs`, async ($, on) => {
    const gate = createGate()
    const world = createWorld(on, checkout, fixOptions(unit, gate))
    const run = $.tool.call(verify)
    await world.clock.settle()
    await expectVerifyRunning($, world)
    gate.open()
    expect((await run).result).toContain('Verify passed')
  })
}

test('row 6: an edit during the run makes Code current with its went-back fact, then code changed during Verify once the run ends', async ($, on) => {
  const gate = createGate()
  const checkout: Checkout = buildChanged()
  const world = createWorld(on, checkout, fixOptions({ verifyRuns: [passedBefore] }, gate))
  const run = $.tool.call(verify)
  await world.clock.settle()
  checkout.tree = 'two'
  await expectCodeCurrent($, world, 'changed after Verify')
  gate.open()
  expect((await run).result).toContain('The commands change the tree')
  await endTurn($)
  expect(readPaneCurrentStep(world.views)).toBe('Code')
  expect(readPaneDetail(world, 'Code')).toBe('code changed during Verify')
  expect(readSidebarStep(world)).toBe('▸ Code')
})

test('row 7: a run whose queue lock is no longer live leaves every surface as before the run', async ($, on) => {
  const gate = createGate()
  const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate))
  const run = $.tool.call(verify)
  await world.clock.settle()
  world.hostLocks.kill(lock, 'sid/')
  await expectCodeCurrent($, world, 'changed after Verify')
  gate.open()
  await run
})

// contract: a Verify call of the unit's own waiting in the queue on its current tree makes Verify current with no fact on every surface, with the wait guidance, and the wait shows only as the info Queue row
test('row 8: a Verify queued behind another session makes Verify current with no fact, its wait shown by the Queue row', async ($, on) => {
  const gate = createGate()
  const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate))
  seedVerifyHolder(world)
  gate.open()
  const run = $.tool.call(verify)
  await world.clock.settle()
  await expectVerifyRunning($, world, ' · Verify waiting (1 ahead, holder: unknown)')
  expect(world.views.at(-1)?.notes).toContainEqual({ kind: 'queue', key: 'Queue', value: 'Verify waiting: 1 ahead (holder: unknown)', severity: 'info' })
  releaseVerifyHolder(world)
  await world.clock.advance(1000)
  expect((await run).result).toContain('Verify passed')
})

// contract: a Verify call that holds its turn while it waits for CI makes Verify current with no fact on every surface
test('row 8b: a Verify holding its turn while it waits for CI makes Verify current with no fact on every surface', async ($, on) => {
  const gate = createGate()
  const config = JSON.stringify({ always: [['./scripts/check.sh']], waitForCiLabels: ['home'] })
  const options = fixOptions({ verifyRuns: [passedBefore] }, gate, { verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }] })
  const world = createWorld(on, buildChanged(), options)
  gate.open()
  const run = $.tool.call(verify)
  await world.clock.settle()
  await expectVerifyRunning($, world, ' · Verify waiting for CI')
  options.actionsJobs = [{ status: 'completed', labels: ['home'] }]
  await world.clock.advance(30000)
  expect((await run).result).toContain('Verify passed')
})

for (const [name, id, queue] of [
  ['another ticket id of this session', 'sid/0-other-1 verify', ' · Verify waiting (1 ahead, holder: unknown)'],
  ['no ticket of this session', 'other/0-other-1 verify', ''],
] as [string, string, string][]) {
  // contract: a call whose exact ticket id the readable kernel list does not show claims nothing, even with another ticket of its session listed: the records decide
  test(`a waiting call whose exact id the list does not show, with ${name} listed, claims nothing, and Code stays current with its fact`, async ($, on) => {
    const gate = createGate()
    const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate))
    seedVerifyHolder(world)
    gate.open()
    const run = $.tool.call(verify)
    await world.clock.settle()
    const own = world.hostLocks.queues.get(lock)?.find(ticket => ticket.id.startsWith('sid/'))
    if (!own) throw new Error('the call has no ticket')
    own.id = id
    await expectCodeCurrent($, world, 'changed after Verify', queue)
    releaseVerifyHolder(world)
    await world.clock.advance(1000)
    expect((await run).result).toContain('Verify passed')
  })
}

// contract: a waiting call whose recorded tree is no longer the slice's claims nothing: Code is current with its went-back fact
test('a waiting call on a tree the slice moved off claims nothing, and Code is current with its went-back fact', async ($, on) => {
  const gate = createGate()
  const checkout = buildChanged()
  const world = createWorld(on, checkout, fixOptions({ verifyRuns: [passedBefore] }, gate))
  seedVerifyHolder(world)
  gate.open()
  const run = $.tool.call(verify)
  await world.clock.settle()
  checkout.tree = 'two'
  await expectCodeCurrent($, world, 'changed after Verify', ' · Verify waiting (1 ahead, holder: unknown)')
  releaseVerifyHolder(world)
  await world.clock.advance(1000)
  expect((await run).result).toContain('The commands change the tree')
})

// contract: a ticket of this session the list shows with no call record of its exact id, as before a call's join or across a reload, claims nothing
test('a listed ticket of this session with no record of its exact id claims nothing, and Code stays current with its fact', async ($, on) => {
  const gate = createGate()
  const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate))
  seedVerifyHolder(world)
  world.hostLocks.seed(lock, 'sid/1-other-1 verify', false)
  await expectCodeCurrent($, world, 'changed after Verify', ' · Verify waiting (1 ahead, holder: unknown)')
  gate.open()
})

// contract: a lock list that fails while the call waits keeps Verify current with the failed read as its fact, and nothing counts as verified
test('an unreadable lock list while the call waits keeps Verify current with the failed read', async ($, on) => {
  const gate = createGate()
  const state = { isFailing: false }
  const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate, { beforeRun: failLockList(state) }))
  seedVerifyHolder(world)
  gate.open()
  const run = $.tool.call(verify)
  await world.clock.settle()
  state.isFailing = true
  const status = await readFlowStatus($) ?? ''
  const fact = `the Verify queue turn is unreadable: the lock ${lock} could not be read: .+; check perl \\S+/scripts/host-lock\\.pl list ${lock}`
  expect(status).toMatch(new RegExp(`\\n▸ Verify · ${fact}\\n`))
  expect(status).not.toContain('✓ Verify')
  await endTurn($)
  expect(readPaneCurrentStep(world.views)).toBe('Verify')
  expect(readPaneDetail(world, 'Verify')).toMatch(new RegExp(`^${fact}$`))
  state.isFailing = false
  releaseVerifyHolder(world)
  await world.clock.advance(1000)
  expect((await run).result).toContain('Verify passed')
})

// contract: one position reads the Verify lock list once, and the step and the Queue row both come from that read
test('one position reads the Verify lock list once for the step and the Queue row', async ($, on) => {
  const gate = createGate()
  const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate))
  seedVerifyHolder(world)
  gate.open()
  const run = $.tool.call(verify)
  await world.clock.settle()
  // why: the engine's module memory is out of the test's reach, so this module instance claims the call the engine's holds, by its listed id.
  const port = createTestPort(world)
  const session = await readSession(port)
  const located = await locatePosition(port, session, true)
  const id = world.hostLocks.queues.get(lock)?.find(ticket => ticket.id.startsWith('sid/'))?.id
  if (!session.unit || !located?.slice?.tree || !id) throw new Error('the call has no position or ticket')
  sessionMemory.verifyCalls.set('sid', { id, identity: session.unit, generation: located.unit.generation, tree: located.slice.tree, base: located.slice.base })
  const before = countListReads(world)
  const position = await locatePosition(port, session, true)
  expect(countListReads(world) - before).toBe(1)
  expect(position?.verify).toMatchObject({ isReached: true, isRunning: true, queued: { kind: 'waiting', pane: 'Verify waiting: 1 ahead (holder: unknown)' } })
  sessionMemory.verifyCalls.delete('sid')
  releaseVerifyHolder(world)
  await world.clock.advance(1000)
  expect((await run).result).toContain('Verify passed')
})

for (const [outcome, extra, current, sidebar, status] of [
  ['passes', {}, 'Commit', '▸ Commit', '✓ Verify\n'],
  ['fails', { spawnCode: 1 }, 'Verify', '✗ Verify', '✗ Verify · failed, exit 1\n'],
] as [string, Options, string, string, string][]) {
  test(`row 9: a run that ${outcome} shows its record once it ends`, async ($, on) => {
    const gate = createGate()
    const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate, extra))
    gate.open()
    await $.tool.call(verify)
    expect(await readFlowStatus($)).toContain(status)
    expect(readPaneCurrentStep(world.views)).toBe(current)
    expect(readSidebarStep(world)).toBe(sidebar)
  })
}

test('row 10: a Diagnose run is no Verify and leaves Code current with its went-back fact', async ($, on) => {
  const gate = createGate()
  const world = createWorld(on, buildChanged(), fixOptions({ verifyRuns: [passedBefore] }, gate))
  const run = $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./check'] })
  await world.clock.settle()
  expect(await readFlowStatus($)).toContain('▸ Code · changed after Verify\n')
  expect(readPaneCurrentStep(world.views)).toBe('Code')
  expect(readSidebarStep(world)).toBe('▸ Code')
  gate.open()
  await run
})

for (const [outcome, written, after] of [
  ['an edit that lands', 'two', { pane: '▸ Code', sidebar: '▸ Code' }],
  ['a no-op write', 'one', { pane: '▸ Commit', sidebar: '▸ Commit' }],
] as [string, string, Surfaces][]) {
  test(`row 11: a turn that goes on past a passing Verify reopens Code at the start of its write, and ${outcome} decides after it`, async ($, on) => {
    const gate = createGate()
    const checkout = buildChanged()
    const during: Surfaces[] = []
    const world: World = createWorld(on, checkout, fixOptions({ verifyRuns: [buildVerifyRun()] }, gate, { afterTool: () => {
      during.push(readSurfaces(world))
      checkout.tree = written
    } }))
    gate.open()
    // why: a typed /ponytail starts the skill without a tool call, so afterTool sees only the write.
    await $.command.run({ command: 'ponytail', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
    await $.turn.start({ text: 'go', turnId: 't' })
    expect(readSurfaces(world)).toEqual({ pane: '▸ Commit', sidebar: '▸ Commit' })
    await callModel($, world, [buildWriteCall('src/a.ts')])
    expect(during).toEqual([{ pane: '▸ Code', sidebar: '▸ Code' }])
    expect(readPaneDetail(world, 'Code')).toBe('changed after Verify')
    await world.clock.settle()
    expect(readSurfaces(world)).toEqual(after)
    await endTurn($)
    expect(readSurfaces(world)).toEqual(after)
  })
}

for (const [tool, input] of [['Write', buildWriteCall('src/a.ts')], ['Bash', { tool: 'Bash', command: 'true' }]] as const) {
  test(`a ${tool} call starting while the minute's full read waits on GitHub runs at once, and a write reopens Code at its start`, async ($, on) => {
    const gate = createGate()
    const github = createGate()
    const checkout = buildChanged()
    const during: Surfaces[] = []
    const reads = { issues: 0 }
    const options = fixOptions({ verifyRuns: [buildVerifyRun()] }, gate, { afterTool: () => { during.push(readSurfaces(world)) },
      gh: args => { if (args.some(arg => arg.includes('issue(number:'))) reads.issues += 1; return undefined } })
    const world: World = createWorld(on, checkout, options)
    gate.open()
    await $.session.start({ cwd: root, surface: null, isInteractive: false })
    await $.command.run({ command: 'ponytail', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
    await $.turn.start({ text: 'go', turnId: 't' })
    expect(readSurfaces(world)).toEqual({ pane: '▸ Commit', sidebar: '▸ Commit' })
    // why: the tick's full read waits on its GitHub issue read until the test opens it, as on a slow link.
    options.issueGate = github.promise
    const before = reads.issues
    await world.clock.advance(60000)
    await world.clock.settle()
    expect(reads.issues > before).toBe(true)
    const call = callModel($, world, [input as never])
    await world.clock.settle()
    expect(during).toHaveLength(1)
    if (tool === 'Write') expect(during[0]).toEqual({ pane: '▸ Code', sidebar: '▸ Code' })
    github.open()
    await call
    await world.clock.settle()
  })
}

test('a Write starting while a full read is queued behind a running one waits on neither, and reopens Code at its start', async ($, on) => {
  const gate = createGate()
  const github = createGate()
  const checkout = buildChanged()
  const during: Surfaces[] = []
  const options = fixOptions({ verifyRuns: [buildVerifyRun()] }, gate, { afterTool: () => { during.push(readSurfaces(world)) } })
  const world: World = createWorld(on, checkout, options)
  gate.open()
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await $.command.run({ command: 'ponytail', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  await $.turn.start({ text: 'go', turnId: 't' })
  options.issueGate = github.promise
  await world.clock.advance(60000)
  // why: a watched ref changes while the tick's read waits on GitHub: its forced full read queues behind it.
  await $.classic.FileChanged({ file_path: `${common}/HEAD`, event: 'change' })
  const call = callModel($, world, [buildWriteCall('src/a.ts')])
  await world.clock.settle()
  expect(during).toEqual([{ pane: '▸ Code', sidebar: '▸ Code' }])
  github.open()
  await call
  await world.clock.settle()
})
