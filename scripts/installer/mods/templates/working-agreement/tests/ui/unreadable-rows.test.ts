import { expect } from 'claude-code/testing'

import { buildChanged, coordinator, diagnoseRuns, diagnosisComment, noFlow, pushedCloseOut, verifyFile } from '../support/builders'
import { endTurn, inside, mountPane, readFlowStatus, readPromptContext, readStatusRow, runFlowCommand, startSession, textOf } from '../support/helpers'
import { test } from '../support/kit'
import { buildScope, coordinatorHost, createGate, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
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
const awaitingApproval: Options = { herdrEnv: inside, session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
  unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] } }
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

// contract: an unreadable delegation lookup shows Delegation · unreadable with the failed read and its check, even when the unit took no delegated step
test('an unreadable delegation lookup with no delegated step shows Delegation · unreadable', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { ...smallFeatureOn1, ...unreadableSpawn })
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  markSpawned(world, [1])
  expect(readStatusRow(await readFlowStatus($), 'Delegation')).toMatch(/^Delegation {2}unreadable · .+ is unreadable: .+; check \S/)
})

// contract: an own scope that is no valid scope shows Delegating · unreadable on the pane and in /flow status, which still prints the rest of the status
test('an invalid own scope shows Delegating · unreadable on the pane and in /flow status, which still prints the rest', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 2 }))
  await startSession($)
  await tick(world)
  expect(world.views.at(-1)?.meta.filter(row => row.key === 'Delegating').map(row => row.value)).toEqual([
    expect.stringMatching(new RegExp(`^unreadable · the delegation scope ${scopeFile('sid')} is unreadable: .+; check `)),
  ])
  const status = (await runFlowCommand($, 'status')).text ?? ''
  expect(status).toMatch(new RegExp(`Delegating {2}unreadable · the delegation scope ${scopeFile('sid')} is unreadable: `))
  expect(status).toContain('Coordinator')
  expect(status.split('\n').length).toBeGreaterThan(3)
})

// contract: an unreadable delegation lookup is never taken for not delegated: the sidebar says delegation unreadable and no prompt suggestion is made
test('an unreadable delegation lookup labels the sidebar delegation unreadable and suggests no command', async ($, on) => {
  const world = createWorld(on, { branch: 'fix' }, { ...awaitingApproval, ...unreadableSpawn })
  seedDelegation(world, 'coord', [1])
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await endTurn($)
  expect(world.runs.filter(run => run.includes('flow_unit=')).at(-1)).toContain(' · delegation unreadable --token')
  expect(world.suggestions).toEqual([])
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

// contract: a coordinator whose liveness cannot be read after the lookup found its scope leaves the delegation unreadable, never not delegated
test('a coordinator liveness unread after the lookup labels the sidebar delegation unreadable and suggests no command', async ($, on) => {
  const stat = `/proc/${coordinatorHost.pid}/stat`
  const probe = { armed: false, reads: 0 }
  const world = createWorld(on, { branch: 'fix' }, { ...awaitingApproval, failRead: path => path === stat && probe.armed && ++probe.reads > 1 })
  seedDelegation(world, 'coord', [1])
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  await endTurn($)
  probe.armed = true
  await refreshView(createTestPort(world))
  expect(probe.reads).toBeGreaterThan(1)
  expect(world.runs.filter(run => run.includes('flow_unit=')).at(-1)).toContain(' · delegation unreadable --token')
  expect(world.suggestions).toEqual([])
})

// contract: an unreadable own scope notifies the coordinator once per distinct failure, never once per tick, while its Delegating row shows it
test('an unreadable own scope notifies once per distinct failure, never once per tick', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  world.files.set(scopeFile('sid'), '{')
  await startSession($)
  const told = (): string[] => world.notifications.filter(text => text.startsWith('this coordinator cannot read its scope'))
  await tick(world)
  await tick(world)
  expect(told()).toHaveLength(1)
  world.files.set(scopeFile('sid'), JSON.stringify({ v: 2 }))
  await tick(world)
  await tick(world)
  expect(told()).toHaveLength(2)
  expect(world.views.at(-1)?.meta.filter(row => row.key === 'Delegating')).toHaveLength(1)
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

// contract: an own scope that reads again lets the same failure notify once more when it returns
test('an own scope unreadable, readable, then unreadable with the same failure notifies twice', async ($, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  world.files.set(scopeFile('sid'), '{')
  await startSession($)
  const told = (): string[] => world.notifications.filter(text => text.startsWith('this coordinator cannot read its scope'))
  await tick(world)
  expect(told()).toHaveLength(1)
  world.files.set(scopeFile('sid'), buildScope('sid', [1]))
  await tick(world)
  world.files.set(scopeFile('sid'), '{')
  await tick(world)
  expect(told()).toHaveLength(2)
  expect(new Set(told()).size).toBe(1)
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
  expect(readViewRow(world, 'Inbox')).toBeUndefined()
  const status = (await readFlowStatus($)) ?? ''
  expect(readStatusRow(status, 'Violation')).toContain(' · open')
  expect(status).not.toContain('No flow declared')
  expect(readStatusRow(status, 'Inbox')).toBe('')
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
