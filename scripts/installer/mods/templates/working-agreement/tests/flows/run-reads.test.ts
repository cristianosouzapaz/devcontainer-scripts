import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { handleRun } from '../../hooks/handlers/run'
import { test } from '../support/kit'
import { diagnosisComment, noFlow, verifyFile, verifyId } from '../support/builders'
import { declareFlow, readPaneCurrentStep, releaseVerifyHolder, runFlowCommand, seedVerifyHolder } from '../support/helpers'
import { refreshView } from '../../hooks/core/pane-view'
import { createModuleHarness } from '../support/reload'
import { createGate, createTestPort, createWorld } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
import type { FlowView } from '../../types'

/** What one run call read from git, counted from the world's process log. */
interface ReadCounts { treeCaptures: number; observations: number; readsOfOneRefInOneObservation: number; configReads: Record<string, number> }

/** A unit at Code after an approved red, for a test to run more commands on. */
interface ApprovedUnit { checkout: Checkout; options: Options; world: World }

const red = ['./check']
const otherConfig = '{"always":[["./other"]]}'
// why: the first read of every pane refresh, shared within it by the refresh's read memo, so each one marks where an observation starts.
const observationMark = 'git rev-parse --show-toplevel'

/**
 * Counts one call's tree captures, its pane observations, the most reads of one ref within one observation, and the config blob reads of each tree.
 * @param runs - The process runs of the call, as the world logs them.
 * @returns The counts.
 */
function countReads(runs: string[]): ReadCounts {
  const most = (lines: string[]): number => Math.max(0, ...lines.map(line => lines.filter(other => other === line).length))
  const observations = runs.reduce<string[][]>((split, run) => run === observationMark ? [...split, [run]] : split.length ? [...split.slice(0, -1), [...split.at(-1) ?? [], run]] : split, [])
  const configReads = runs.flatMap(run => /^git cat-file blob (\S+):\.claude\/working-agreement\.json$/.exec(run)?.[1] ?? [])
  return {
    treeCaptures: runs.filter(run => run.endsWith(' write-tree')).length,
    observations: observations.length,
    readsOfOneRefInOneObservation: Math.max(0, ...observations.map(observation => most(observation.filter(run => run.startsWith('git for-each-ref ') || run.startsWith('git symbolic-ref '))))),
    configReads: Object.fromEntries([...new Set(configReads)].map(tree => [tree, configReads.filter(other => other === tree).length])),
  }
}

/**
 * Records a red of the red argv on a dirty fix unit, then approves its diagnosis, leaving the unit at Code.
 * @param $ - The engine under test.
 * @param on - The kit's world hooks.
 * @param extra - Further world options.
 * @returns The checkout, options and world.
 */
async function approveRed($: Engine, on: On, extra: Options = {}): Promise<ApprovedUnit> {
  const checkout: Checkout = { branch: 'fix', isDirty: true, tree: 'red' }
  const options: Options = { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, spawnCode: 1, ...extra }
  const world = createWorld(on, checkout, options)
  await declareFlow($, 'fix', [1])
  await world.clock.advance(10)
  expect((await callRun($)).result).toContain('red recorded')
  await world.clock.advance(1)
  options.comments = { 1: [{ ...diagnosisComment, createdAt: new Date(world.clock.now() + 1).toISOString() }] }
  await world.clock.advance(10)
  expect((await runFlowCommand($, `approve ${diagnosisComment.url}`)).text).toContain('Diagnosis approved')
  expect(readPaneCurrentStep(world.views)).toBe('Code')
  await world.clock.advance(1)
  return { checkout, options, world }
}

/**
 * Calls the run tool with the red argv.
 * @param $ - The engine under test.
 * @returns The tool's answer.
 */
const callRun = ($: Engine): ReturnType<Engine['tool']['call']> => $.tool.call({ tool: 'mcp__working-agreement__run', argv: red })

/**
 * Takes a step as the last pane view draws it.
 * @param world - The world.
 * @param id - The step's id.
 * @returns The step, if drawn.
 */
const readStep = (world: World, id: string): FlowView['steps'][number] | undefined => world.views.at(-1)?.steps.find(step => step.id === id)

/**
 * Takes the approval command the last pane view asks for, which names the config blob of the tree the view was drawn from.
 * @param world - The world.
 * @returns The command, absent when the view asks for none.
 */
const readApproval = (world: World): string | undefined => world.views.at(-1)?.notes.find(note => note.kind === 'approve-waiting')?.value

// contract: one run call captures the tree twice, before and after its command, reads the config once per tree, and reads each ref at most once in each of its three pane observations
test('one run call captures the tree twice and reads its config and refs without repeats', async ($, on) => {
  const world = createWorld(on, { branch: 'fix', isDirty: true, tree: 'red' }, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, spawnCode: 1 })
  await declareFlow($, 'fix', [1])
  await world.clock.advance(10)
  const start = world.runs.length
  expect((await callRun($)).result).toContain('red recorded')
  expect(countReads(world.runs.slice(start))).toEqual({ treeCaptures: 2, observations: 3, readsOfOneRefInOneObservation: 1, configReads: { red: 1 } })
})

// contract: a command that changes the tree leaves two captures, and the config of each tree is read once: the refreshes after the command take the capture after it
test('a run whose command changes the tree reads the config once on the tree before it and once on the tree after it', async ($, on) => {
  const checkout: Checkout = { branch: 'fix', isDirty: true, tree: 'red' }
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, spawnCode: 1, afterSpawn: () => { checkout.tree = 'changed' } })
  await declareFlow($, 'fix', [1])
  await world.clock.advance(10)
  const start = world.runs.length
  expect((await callRun($)).result).toContain('The command changes the tree; no record written.')
  expect(countReads(world.runs.slice(start))).toEqual({ treeCaptures: 2, observations: 3, readsOfOneRefInOneObservation: 1, configReads: { red: 1, changed: 1 } })
})

/**
 * Takes what a fresh observation draws against what the pane last showed: steps and notes, without volatile fields.
 * @param world - The world.
 * @returns The last view's steps and notes, then a fresh observation's.
 */
async function compareFresh(world: World): Promise<[unknown, unknown]> {
  const shown = (): unknown => ({ steps: world.views.at(-1)?.steps, notes: world.views.at(-1)?.notes })
  const painted = shown()
  await refreshView(createTestPort(world), { isQuiet: true, isSynced: true, isForced: true })
  return [painted, shown()]
}

// contract: at every point a run call is observed (queued, under the lock while its command runs, and after it) the pane shows what a fresh observation reads
test('a run call\'s views match a fresh observation at every observed point', async ($, on) => {
  const gate = createGate()
  const { options, world } = await approveRed($, on, { verifyFile, approvedConfig: verifyFile })
  options.spawnGate = gate.promise
  seedVerifyHolder(world)
  const pending = callRun($)
  await world.clock.settle()
  const [queued, freshQueued] = await compareFresh(world)
  expect(queued).toEqual(freshQueued)
  releaseVerifyHolder(world)
  await world.clock.advance(1000)
  const [locked, freshLocked] = await compareFresh(world)
  expect(locked).toEqual(freshLocked)
  gate.open()
  await pending
  await world.clock.settle()
  const [after, freshAfter] = await compareFresh(world)
  expect(after).toEqual(freshAfter)
})

// contract: a command that changes the tree records nothing
test('E1: a command that changes the tree records no run', async ($, on) => {
  const checkout: Checkout = { branch: 'fix', isDirty: true, tree: 'red' }
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, spawnCode: 1, afterSpawn: () => { checkout.tree = 'changed' } })
  await declareFlow($, 'fix', [1])
  await world.clock.advance(10)
  const answer = String((await callRun($)).result)
  expect(answer).toContain('no record written')
  expect(answer).not.toContain('red recorded')
})

// contract: a tree that changes while the run waits in the Verify queue records nothing
test('E2: a tree changed during the queue wait records no run', async ($, on) => {
  const checkout: Checkout = { branch: 'fix', isDirty: true, tree: 'red' }
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, spawnCode: 1 })
  await declareFlow($, 'fix', [1])
  await world.clock.advance(10)
  seedVerifyHolder(world)
  const pending = callRun($)
  await world.clock.settle()
  checkout.tree = 'changed'
  releaseVerifyHolder(world)
  await world.clock.advance(1000)
  const answer = String((await pending).result)
  expect(answer).toContain('no record written')
  expect(answer).not.toContain('red recorded')
})

// contract: a command that commits the unit's change, leaving its content unchanged, shows in the pane once the run ends: the refreshes after it read the moved ref afresh
test('E4: a command that moves the unit branch shows the new tip in the last view', async ($, on) => {
  const { checkout, options, world } = await approveRed($, on, { verifyFile, approvedConfig: verifyFile })
  checkout.tree = 'tree'
  options.spawnCode = 0
  expect((await callRun($)).result).toContain('green after red')
  await world.clock.advance(1)
  expect((await $.tool.call({ tool: 'mcp__working-agreement__verify' })).result).toContain('Verify passed')
  expect(readStep(world, 'commit')?.state).toBe('current')
  await world.clock.advance(1)
  options.afterSpawn = () => { Object.assign(checkout, { ahead: 1, isDirty: false }) }
  expect((await callRun($)).result).toContain('Run pass')
  expect(readStep(world, 'commit')?.state).toBe('done')
})

// contract: a config edited between two run calls is read afresh by the second: its views ask for the edited config's approval
test('E5: a config edit between two calls shows in the second call\'s last view', async ($, on) => {
  const { options, world } = await approveRed($, on, { verifyFile, approvedConfig: verifyFile })
  expect(readApproval(world)).toBeUndefined()
  options.verifyFile = otherConfig
  await callRun($)
  expect(readApproval(world)).toContain(verifyId(otherConfig))
})

// contract: a config approved while the run waits in the queue shows as approved in the view painted under the lock and in the last view
test('E6: a config approval during the queue wait shows in the view under the lock and in the last view', async ($, on) => {
  const { options, world } = await approveRed($, on, { verifyFile })
  const locked: (string | undefined)[] = []
  options.afterSpawn = () => { locked.push(readApproval(world)) }
  seedVerifyHolder(world)
  const pending = callRun($)
  await world.clock.settle()
  expect(readApproval(world)).toContain(verifyId(verifyFile))
  world.approveConfig(verifyFile)
  releaseVerifyHolder(world)
  await world.clock.advance(1000)
  await pending
  expect(locked).toEqual([undefined])
  expect(readApproval(world)).toBeUndefined()
})

// contract: a second run call after a file change captures its own tree, never the first call's
test('E7: a second call after a file change records its red on the new tree', async ($, on) => {
  const checkout: Checkout = { branch: 'fix', isDirty: true, tree: 'red' }
  const world = createWorld(on, checkout, { session: noFlow, issueLabels: { 1: ['ready-for-agent'] }, spawnCode: 1 })
  await declareFlow($, 'fix', [1])
  await world.clock.advance(10)
  const first = /red recorded on tree (\S+);/.exec(String((await callRun($)).result))?.[1]
  checkout.tree = 'second'
  await world.clock.advance(1)
  const second = /red recorded on tree (\S+);/.exec(String((await callRun($)).result))?.[1]
  expect(first).toBeDefined()
  expect(second).toBeDefined()
  expect(second).not.toBe(first)
})

// contract: a run cancelled after its command changed the tree captures nothing after it, so the last view is drawn from a fresh capture of the changed tree, never the one before the command
test('E8: a run cancelled after its command changed the tree shows the changed tree in the last view', async ($, on) => {
  const { checkout, options, world } = await approveRed($, on, { verifyFile, approvedConfig: verifyFile })
  const stop = new AbortController()
  options.afterSpawn = () => { options.verifyFile = otherConfig; checkout.tree = 'changed'; stop.abort() }
  const pending = handleRun(createModuleHarness(world).port, { argv: red }, stop.signal, { key: 'cancelled', isOwnerKnown: true })
  const state = { isSettled: false }
  void pending.then(() => { state.isSettled = true }, () => { state.isSettled = true })
  const ticks = { count: 0 }
  while (!state.isSettled && ticks.count < 600) { ticks.count += 1; await world.clock.advance(100) }
  expect((await pending).result).toBe('Run cancelled; no record written.')
  expect(readApproval(world)).toContain(verifyId(otherConfig))
})
