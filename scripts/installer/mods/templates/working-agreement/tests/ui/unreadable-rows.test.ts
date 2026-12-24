import { expect } from 'claude-code/testing'

import { buildChanged, noFlow, pushedCloseOut, verifyFile } from '../support/builders'
import { endTurn, inside, mountPane, readFlowStatus, readPromptContext, readStatusRow, startSession, textOf } from '../support/helpers'
import { nameAgent } from '../support/herdr'
import { test } from '../support/kit'
import { createGate, createTestPort, createWorld, records, root, seedDelegation } from '../support/world'
import type { Options, World } from '../support/world'
import { tickMs } from '../../hooks/core/timing'
import { renewModuleState } from '../../hooks/lib/module-state'
import { refreshView } from '../../hooks/core/pane-view'
import { declareFlow } from '../../hooks/core/declaration'
import type { FlowView } from '../../types'
import { locatePosition } from '../../hooks/core/position'
import { readSession } from '../../hooks/core/session-records'
import { describeRequirement } from '../../hooks/domain/requirements'
import { flowDefinitions } from '../../hooks/domain/flow-definitions'
import { createEmptySession, createEmptyUnit } from '../../hooks/domain/records'
import type { Session } from '../../hooks/domain/records'
import type { Position } from '../../hooks/domain/step-states'

const spawnRecord = `${records}/spawn/1.json`
const unreadableSpawn = { failRead: (path: string): boolean => path === spawnRecord }
const smallFeatureOn1: Options = { session: { flow: 'small-feature', issues: [1], info: { 1: { title: 'a', labels: [] } } } }
const dubious = { failRun: (argv: string[]) => argv.includes('--show-toplevel') ? { exitCode: 128, stderr: 'fatal: detected dubious ownership in repository at \'/repo\'' } : undefined }
/** git's own words when HEAD is corrupt, which it shares with a directory no repository owns. */
const notARepository = 'fatal: not a git repository (or any of the parent directories): .git'

/**
 * Lets one periodic refresh run and settle.
 * @param world - The test world.
 */
async function tick(world: Pick<World, 'clock'>): Promise<void> {
  await world.clock.advance(tickMs)
  await world.clock.settle()
}

/**
 * Finds a row of the last view written, among its meta rows and notes.
 * @param world - The test world.
 * @param key - The row's key.
 * @returns The row's value, if any.
 */
function readViewRow(world: Pick<World, 'views'>, key: string): string | undefined {
  const view: FlowView | null | undefined = world.views.at(-1)
  return [...view?.meta ?? [], ...view?.notes ?? []].find(row => row.key === key)?.value
}

// contract: a failed refresh keeps the last good pane content, marked stale with Flow · unreadable, and the next good refresh clears the mark
test('a good refresh, a failed one and a good one show the content, then the stale mark, then no mark', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1)
  await startSession($)
  const port = createTestPort(world)
  await refreshView(port)
  const good = world.views.at(-1)
  expect(readViewRow(world, 'Flow')).toBeUndefined()
  await refreshView({ ...port, readSessionState: async () => { throw new Error('session store unavailable') } })
  expect(world.views.at(-1)?.steps).toEqual(good?.steps)
  expect(readViewRow(world, 'Flow')).toMatch(/^unreadable · the pane state is unreadable: session store unavailable; check \/flow status; it shows the last good state and retries at the next refresh$/)
  await refreshView(port)
  expect(readViewRow(world, 'Flow')).toBeUndefined()
})

// contract: a failed refresh that started before a newer good one never marks the newer content stale
test('an older failed refresh never marks the content of a newer good refresh stale', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1)
  await startSession($)
  await tick(world)
  const port = createTestPort(world)
  const gate = createGate()
  const older = refreshView({ ...port, readSessionState: async () => { await gate.promise; throw new Error('session store unavailable') } })
  await refreshView(port)
  const newer = world.views.at(-1)
  gate.open()
  await older
  await world.clock.settle()
  expect(world.views.at(-1)).toEqual(newer)
  expect(readViewRow(world, 'Flow')).toBeUndefined()
})

// contract: a newer failed refresh that settles before an older good one paints keeps its stale mark through that paint
test('a newer failed refresh keeps its stale mark when an older good refresh paints after it', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1)
  await startSession($)
  const port = createTestPort(world)
  await refreshView(port)
  const gate = createGate()
  const older = refreshView({ ...port, readSessionState: async () => { await gate.promise; return port.readSessionState() } })
  await refreshView({ ...port, readSessionState: async () => { throw new Error('session store unavailable') } })
  gate.open()
  await older
  await world.clock.settle()
  expect(readViewRow(world, 'Flow')).toContain('the pane state is unreadable: session store unavailable')
})

// contract: with the unit's spawn record unreadable, its sidebar report names the issue alone and holds no word of a delegation
test('an unreadable spawn record leaves the sidebar naming the issue alone, with no delegation word', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, ...unreadableSpawn, herdrEnv: inside, herdrReply: nameAgent() })
  seedDelegation(world, 'coord', [1])
  await startSession($)
  await endTurn($)
  const report = world.herdrCalls.at(-1)?.argv
  expect(report).toContain('flow_unit=#1')
  expect(report?.join(' ')).not.toMatch(/delegat/i)
})

// contract: an unreadable delegation lookup wakes no unit after a terminal approval of its Verify config
test('an unreadable delegation lookup wakes no unit after the user approves its Verify config', async ($, on) => {
  const world = createWorld(on, buildChanged(), { verifyFile, ...unreadableSpawn })
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  seedDelegation(world, 'coord', [1])
  await endTurn($)
  world.approveConfig(verifyFile)
  await tick(world)
  expect(world.prompts.filter(prompt => prompt.includes('call the verify tool'))).toEqual([])
})

/**
 * Locates the unit as guidance and judgements see it and reads its PR step.
 * @param world - The test world.
 * @param session - The session to place, the stored one when omitted.
 * @returns The PR step's fact, detail and fact code.
 */
async function readPrState(world: World, session?: Session): Promise<{ fact?: string; detail?: string; factCode?: string }> {
  const port = createTestPort(world)
  const position = await locatePosition(port, session ?? await readSession(port), true)
  const entry = position?.states.find(state => state.step.id === 'pr')
  return { fact: entry?.fact, detail: entry?.detail, factCode: entry?.factCode }
}

for (const [name, fault, error] of [
  ['exits non-zero with dubious ownership', dubious, 'fatal: detected dubious ownership'],
  ['cannot start', { beforeRun: (argv: string[]) => { if (argv.includes('--show-toplevel')) throw new Error('git crashed') } }, 'git crashed'],
] as const) {
  // contract: a git read that fails gives the PR step the git-unreadable fact, naming the read that failed and its own check, never GitHub unreachable
  test(`a git state read that ${name} gives the PR step git state unreadable, never GitHub unreachable`, async (_$, on) => {
    const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, ...fault })
    const pr = await readPrState(world)
    expect(pr).toMatchObject({ fact: 'git state unreadable', factCode: 'git-unreadable' })
    expect(pr.detail).toMatch(new RegExp(`^the repository root is unreadable: .*${error}.*; check git rev-parse --show-toplevel$`))
  })
}

// contract: a current PR step with the git-unreadable fact and no failed read on record tells the agent to check git status, and to stop and tell the user if git keeps failing
test('a current PR step with the git-unreadable fact guides the agent to git status', () => {
  const flow = flowDefinitions.flows['close-out']!
  const pr = flow.steps.find(step => step.observe === 'pr.created')!
  const position: Position = { flow, unit: createEmptyUnit(), git: { kind: 'absent' }, slice: null, states: [], current: null,
    verify: { fact: '', isVerified: false, isReached: false }, checks: 'off', isConcluded: false }
  const instruction = describeRequirement({ step: pr, state: 'current', factCode: 'git-unreadable', isError: false, isWaitingApproval: false }, createEmptySession('sid'), position)
  expect(instruction).toContain('check `git status`; if git keeps failing, stop and tell the user')
})

// contract: a dubious-ownership git failure never shows GitHub unreachable on the pane or in /flow status
test('a dubious-ownership git failure never shows GitHub unreachable on the pane', async ($, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, ...dubious })
  await startSession($)
  await tick(world)
  expect(world.views.length).toBeGreaterThan(0)
  expect(JSON.stringify(world.views)).not.toContain('GitHub unreachable')
  expect(await readFlowStatus($)).not.toContain('GitHub unreachable')
})

// contract: outside a repository nothing is read from GitHub, so the PR step shows no GitHub fact and no git-unreadable fact
test('outside a repository the PR step shows no GitHub fact', async (_$, on) => {
  const world = createWorld(on, { branch: 'feat', ahead: 1 }, { ...pushedCloseOut, isOutsideRepo: true })
  expect(await readPrState(world, { ...createEmptySession('sid'), flow: 'close-out', issues: [1, 2] })).toEqual({ fact: undefined, detail: undefined, factCode: undefined })
})

// contract: a git state read that fails gives the current Code step git state unreadable with guidance naming the failed read's check, never a re-declare hint or GitHub unreachable
test('a dubious-ownership git failure shows git state unreadable and its guidance on the current Code step', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: { flow: 'trivial' }, ...dubious })
  await startSession($)
  await tick(world)
  expect(world.views.at(-1)?.steps.find(step => step.state === 'current')).toMatchObject({ label: 'Code', detail: 'git state unreadable' })
  expect(await readPromptContext($)).toContain('check `git rev-parse --show-toplevel`; if git keeps failing, stop and tell the user')
  const shown = JSON.stringify(world.views.at(-1))
  expect(shown).not.toContain('re-declare: slice unavailable')
  expect(shown).not.toContain('GitHub unreachable')
})

// contract: a pane write that throws after a tool did its work never changes the tool's outcome, and the debug log holds the failure
test('a pane write that throws leaves declare_flow reporting the declared flow and logs the failure', async ($, on) => {
  const world = createWorld(on, { branch: 'b' }, { session: noFlow })
  await startSession($)
  const fault = { throws: 0 }
  const port = { ...createTestPort(world), writeView: async () => { fault.throws += 1; throw new Error('pane store unavailable') } }
  const declared = await declareFlow(port, 'small-feature', [1], 'agent')
  expect(fault.throws).toBeGreaterThan(0)
  expect(declared.isOk && declared.value.reply).toContain('Flow declared: Small feature for #1')
  expect(world.logs.some(log => log.to === 'debug' && log.text.includes('pane store unavailable'))).toBe(true)
})

// contract: a first refresh that fails publishes a Flow · unreadable row naming the failure, never an empty pane
test('a first refresh that fails publishes a Flow unreadable row', async (_$, on) => {
  // why: the pane module's state lives for one load, so the refresh is made the load's first by starting that state over.
  renewModuleState()
  const world = createWorld(on, { branch: 'feat' }, smallFeatureOn1)
  const port = createTestPort(world)
  await refreshView({ ...port, readSessionState: async () => { throw new Error('session store unavailable') } })
  expect(readViewRow(world, 'Flow')).toMatch(/^unreadable · the pane state is unreadable: session store unavailable; /)
})

/**
 * Builds a git answer that fails the session's common-directory read while the fault is armed.
 * @param fault - Whether the read fails now.
 * @param fault.isArmed - True while git cannot name the common directory.
 * @returns The world's failRun.
 */
function failCommonDirWhile(fault: { isArmed: boolean }): NonNullable<Options['failRun']> {
  return argv => fault.isArmed && argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir'
    ? { exitCode: 128, stderr: notARepository } : undefined
}

// contract: preservation: a repository that appears between two ticks is found by the second tick, which writes the session mirror
test('a repository that appears between two ticks is found by the second, which writes the mirror', async ($, on) => {
  const fault = { isArmed: true }
  const options: Options = { failRun: failCommonDirWhile(fault), isOutsideRepo: true }
  const world = createWorld(on, { branch: 'feat' }, options)
  await startSession($)
  await tick(world)
  expect(world.files.has(`${records}/s/sid.json`)).toBe(false)
  fault.isArmed = false
  options.isOutsideRepo = false
  await tick(world)
  expect(world.files.has(`${records}/s/sid.json`)).toBe(true)
})

// contract: regression: a common directory found once was kept for the session.start port's whole life, so a later failure never showed
test('a common directory found, then unreadable, then found again is read again on each tick', async ($, on) => {
  const fault = { isArmed: false }
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, failRun: failCommonDirWhile(fault) })
  await startSession($)
  await tick(world)
  expect(readViewRow(world, 'Repository')).toBeUndefined()
  fault.isArmed = true
  await tick(world)
  expect(readViewRow(world, 'Repository')).toBe(`unreadable: ${notARepository}`)
  fault.isArmed = false
  await tick(world)
  expect(readViewRow(world, 'Repository')).toBeUndefined()
  expect(readStatusRow(await readFlowStatus($), 'Repository')).toBe('')
})

// contract: regression: an unseeded startup with an unreadable common directory left a stale pane and aborted /flow status
test('an unseeded startup with an unreadable common directory draws the Repository row on the pane and in /flow status', async ($, on) => {
  const fault = { isArmed: true }
  const world = createWorld(on, { branch: 'feat' }, { isStateAbsent: true, failRun: failCommonDirWhile(fault) })
  await startSession($)
  await tick(world)
  expect(readViewRow(world, 'Repository')).toBe(`unreadable: ${notARepository}`)
  const status = await readFlowStatus($)
  expect(readStatusRow(status, 'Repository')).toBe(`Repository  unreadable: ${notARepository}`)
  expect(status).toContain('check git rev-parse --git-common-dir')
})

// contract: regression: with the common directory unreadable, an existing flow's violations were lost and record-derived rows read as none
test('an existing flow with an unreadable common directory keeps its violation and draws no record-derived row as none', async ($, on) => {
  const fault = { isArmed: false }
  const violation = { sessionId: 'sid', toolUseIds: ['turn t1'], start: 1, end: 2, factId: 'v', kind: 'default-tree', fact: { root: '/repo', before: 't1', after: 't2' } }
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, session: { ...smallFeatureOn1.session, violations: [violation] }, failRun: failCommonDirWhile(fault) })
  await startSession($)
  await tick(world)
  fault.isArmed = true
  await tick(world)
  const view = world.views.at(-1)
  expect(readViewRow(world, 'Repository')).toBe(`unreadable: ${notARepository}`)
  expect(view?.violations?.map(row => row.factId)).toEqual(['v'])
  expect(view?.steps).toEqual([])
  const status = (await readFlowStatus($)) ?? ''
  expect(readStatusRow(status, 'Violation')).toContain(' · open')
  expect(status).not.toContain('No flow declared')
  expect(readStatusRow(status, 'Slice')).toBe('')
})

// contract: preservation: outside a repository neither the pane nor /flow status shows a Repository row
test('outside a repository neither the pane nor /flow status shows a Repository row', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, isOutsideRepo: true })
  await startSession($)
  await tick(world)
  expect(readViewRow(world, 'Repository')).toBeUndefined()
  expect(readStatusRow(await readFlowStatus($), 'Repository')).toBe('')
})

/**
 * Builds a process hook that rejects the session's common-directory read while the fault is armed, as a git that cannot be spawned does.
 * @param fault - Whether the read rejects now.
 * @param fault.isArmed - True while git cannot be run.
 * @returns The world's beforeRun.
 */
function rejectCommonDirWhile(fault: { isArmed: boolean }): NonNullable<Options['beforeRun']> {
  return argv => {
    if (fault.isArmed && argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir') throw new Error('spawn git EAGAIN')
  }
}

// contract: regression: a common-directory read whose git could not run threw before it was classified, so an unseeded startup left a stale pane and aborted /flow status
test('an unseeded startup whose common-directory read cannot run git draws the Repository row on the pane and in /flow status', async ($, on) => {
  const fault = { isArmed: true }
  const world = createWorld(on, { branch: 'feat' }, { isStateAbsent: true, beforeRun: rejectCommonDirWhile(fault) })
  await startSession($)
  await tick(world)
  expect(readViewRow(world, 'Repository')).toMatch(/^unreadable: git could not run: /)
  const status = await readFlowStatus($)
  expect(readStatusRow(status, 'Repository')).toMatch(/^Repository {2}unreadable: git could not run: /)
  expect(status).toContain('check git rev-parse --git-common-dir')
})

// contract: regression: a common-directory read whose git could not run threw before it was classified, so the pane never showed or cleared the Repository row
test('a common directory found, then unreadable as git cannot run, then found again is shown and cleared on each tick', async ($, on) => {
  const fault = { isArmed: false }
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, beforeRun: rejectCommonDirWhile(fault) })
  await startSession($)
  await tick(world)
  fault.isArmed = true
  await tick(world)
  expect(readViewRow(world, 'Repository')).toMatch(/^unreadable: git could not run: /)
  fault.isArmed = false
  await tick(world)
  expect(readViewRow(world, 'Repository')).toBeUndefined()
})

// contract: regression: with a command running, an unreadable common directory dropped the run from the pane, cleared its live display and threw in the Run log
test('a running command keeps its live display, its Run log and its status row while the common directory cannot be read', async ($, on) => {
  const gate = createGate()
  const fault = { isArmed: false }
  const check = JSON.stringify({ always: [['./check']] })
  const world = createWorld(on, { branch: 'feat', isDirty: true, tree: 'changed' }, { verifyFile: check, approvedConfig: check, session: { flow: 'fix' },
    spawnGate: gate.promise, spawnOutput: 'one\n', failRun: failCommonDirWhile(fault) })
  await startSession($)
  const pending = $.tool.call({ tool: 'mcp__working-agreement__run', argv: ['./reproduce'] })
  await world.clock.settle()
  expect(world.liveRuns.at(-1)?.status).toBe('running')
  fault.isArmed = true
  await tick(world)
  expect(readViewRow(world, 'Repository')).toBe(`unreadable: ${notARepository}`)
  // why: the run's own paint loop republishes its display each second, so a clear between two of its paints shows only as a null written.
  expect(world.liveRuns).not.toContain(null)
  expect(world.views.at(-1)?.hasRunLog).toBe(true)
  const pane = await mountPane($)
  await pane.press({ key: 'l' })
  const log = textOf(await pane.drawn())
  expect(log).toContain(`recorded runs unreadable: the git common directory is unreadable: ${notARepository}`)
  expect(log).toContain('./reproduce')
  await pane.unmount()
  const status = await readFlowStatus($)
  expect(readStatusRow(status, 'Run')).toContain('Run · running')
  expect(readStatusRow(status, 'Records')).toContain(`recorded runs and the unit log unreadable: the git common directory is unreadable: ${notARepository}`)
  fault.isArmed = false
  gate.open()
  await world.clock.settle()
  await pending
})
