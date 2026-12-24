import { expect } from 'claude-code/testing'

import { buildChangedCheckout, coordinator, noFlow, verifyFile } from '../support/builders'
import { callModTool, declareFlow, failRootRead, readFoundGit, runFlowCommand, rootUnreadable } from '../support/helpers'
import { driveGateRun } from '../support/gate-runs'
import { createIssueGithub, ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { configBlob, createTestPort, createWorld, records, root } from '../support/world'
import type { Options, World } from '../support/world'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { GateRunEnqueue } from '../../types'
import { readGateTree } from '../../hooks/core/merge-gate'
import { readSession } from '../../hooks/core/session-records'
import { withStoppableDispatch } from '../../hooks/core/tool-run'
import { readUnitSlice } from '../../hooks/core/unit-slice'
import { readVerifyState, writeVerifyEvidence } from '../../hooks/core/verify'
import { isVerifyApproved } from '../../hooks/core/verify-config'
import { handleVerify } from '../../hooks/handlers/verify'

/** A common-directory fault the test turns on once its world is set up, and a trigger arms. */
interface CommonFault { isOn: boolean; isArmed: boolean }

/** The check every refusal of a failed root read names. */
const rootCheck = 'git rev-parse --show-toplevel'

/** git's answer to the common-directory read in a repository whose metadata is broken; the discovery walk then answers unreadable. */
const commonDirError = { exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' }

/** What every answer naming the failed common-directory read says. */
const commonDirUnreadable = 'the git common directory is unreadable: fatal: not a git repository'

/** The gate of child `a`'s tip over `par`'s, as op 3 takes it. */
const gate: GateRunEnqueue = { key: 'g1:0', target: tipA, base: 'p1', root: '/par', origin: { branch: 'a', issues: [2] }, isFailSlow: true }

// contract: regression: declare_flow read a failed root as "check out a branch with a commit first"
test('declare_flow refuses naming the root read with retry, and declares nothing, when the repository root is unreadable', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, failRun: failRootRead })
  const reply = await declareFlow($, 'fix', [1])
  expect(reply.deny).toContain(`Cannot read the repository root: `)
  expect(reply.deny).toContain(`check ${rootCheck} — retry.`)
  expect((await readSession(createTestPort(world))).flow ?? null).toBeNull()
})

// contract: regression: the default-branch write guard refused with "cannot read the default branch", naming neither the read nor its check
test('a Write on the default branch is refused naming the root read and its check when the repository root is unreadable', async ($, on) => {
  createWorld(on, { branch: 'main' }, { failRun: failRootRead })
  const result = await $.tool.call({ tool: 'Write', file_path: `${root}/src/a.ts`, content: '' } as never)
  expect(result.deny).toContain(rootUnreadable)
  expect(result.deny).toContain(rootCheck)
})

// contract: regression: verify answered "Code is not done (empty change set or unavailable slice)."
test('verify refuses naming the root read and writes no record when the repository root is unreadable', async ($, on) => {
  createWorld(on, { branch: 'feat', ahead: 1 }, { failRun: failRootRead })
  const outcome = await callModTool($, 'verify', {})
  expect(outcome.text).toContain(`Verify refused: ${rootUnreadable}`)
  expect(outcome.text).toContain(`check ${rootCheck}; no record written.`)
})

for (const [name, checkout, options] of [['in a flowless session', { branch: 'main' }, { session: noFlow }], ['with a unit', { branch: 'feat', ahead: 1 }, {}]] as const) {
  // contract: regression: the preview read a failed root as "Verify config missing"
  test(`/flow approve verify ${name} refuses naming the root read when the repository root is unreadable`, async ($, on) => {
    createWorld(on, checkout, { ...options, failRun: failRootRead })
    const text = (await runFlowCommand($, 'approve verify')).text ?? ''
    expect(text).toContain(rootUnreadable)
    expect(text).toContain(rootCheck)
    expect(text).not.toContain('Verify config missing')
  })
}

// contract: in a flowless session outside a repository, which is inert, /flow approve verify answers inactive and approves nothing
test('/flow approve verify in a flowless session outside a repository answers inactive', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: noFlow, isOutsideRepo: true })
  const text = (await runFlowCommand($, 'approve verify')).text ?? ''
  expect(text).toContain('inactive: not in a git repository')
  expect(text).not.toContain('unreadable')
})

// contract: regression: issue writes fell back to the built-in defaults, skipping the approved config's rules
test('issue_create refuses naming the root read and writes nothing when the repository root is unreadable', async ($, on) => {
  const github = createIssueGithub()
  createWorld(on, { branch: 'feat' }, { gh: github.gh, failRun: failRootRead })
  const outcome = await callModTool($, 'issue_create', ticket)
  expect(outcome.isError || outcome.deny !== undefined).toBe(true)
  expect(outcome.deny ?? outcome.text).toContain(rootUnreadable)
  expect(github.calls.filter(args => args[0] === 'issue' && args[1] === 'create')).toEqual([])
})


/**
 * Tells the common-directory read from every other process run.
 * @param argv - The run's argv.
 * @returns Whether it is `git rev-parse --path-format=absolute --git-common-dir`.
 */
const isCommonDirRead = (argv: string[]): boolean => argv.filter(arg => arg !== '--no-optional-locks').join(' ') === 'git rev-parse --path-format=absolute --git-common-dir'

/**
 * Fails every common-directory read once a git run the trigger names has run after the fault was turned on.
 * @param fault - Whether the fault is on, and whether its trigger ran.
 * @param isTrigger - The run that arms it.
 * @returns The world's failRun.
 */
const failCommonDirAfter = (fault: CommonFault, isTrigger: (argv: string[]) => boolean): NonNullable<Options['failRun']> => argv => {
  if (fault.isOn && isTrigger(argv)) fault.isArmed = true
  return fault.isArmed && isCommonDirRead(argv) ? commonDirError : undefined
}

/**
 * Gives a direct port a fresh observation at every common-directory read.
 * @param port - The direct port.
 * @returns The port, whose every read asks git again.
 */
function observeEachRead(port: EnginePort): EnginePort {
  // why: a port keeps a found common directory for its whole observation, so a fault armed mid-call would never reach the reader under test; a fresh readCwd at each access makes every read an observation of its own.
  return { ...port, get readCwd() { return () => port.readCwd() } }
}

/**
 * Waits for a direct dispatch, moving the world's clock as the engine would, since a direct port's waits end only when the clock moves.
 * @param world - The world.
 * @param call - The dispatch.
 * @param left - The clock steps left.
 * @returns Its answer.
 */
async function settleOn<T>(world: World, call: Promise<T>, left = 600): Promise<T> {
  const state = { isSettled: false }
  void call.then(() => { state.isSettled = true }, () => { state.isSettled = true })
  const advance = async (steps: number): Promise<void> => {
    if (state.isSettled || steps <= 0) return
    await world.clock.advance(100)
    await advance(steps - 1)
  }
  await advance(left)
  return call
}

/**
 * Runs a Verify dispatch through a direct port, as the verify hook does.
 * @param world - The world.
 * @param port - The dispatch's port.
 * @returns Its answer.
 */
async function dispatchVerify(world: World, port: EnginePort): Promise<string> {
  const call = { key: 'verify-call', isOwnerKnown: true }
  return (await settleOn(world, withStoppableDispatch(call.key, new AbortController().signal, signal => handleVerify(port, signal, call)))).result
}

// contract: regression: Verify read the approval under a null common directory, found none and asked the user to approve an approved config
test('Verify refuses naming the common-directory read when whether its config is approved cannot be read', async (_$, on) => {
  const fault: CommonFault = { isOn: false, isArmed: false }
  // why: the config's blob-id read is the last git run before the approval read, so only the approval's common-directory read fails.
  const isBlobRead = (argv: string[]): boolean => argv.includes('rev-parse') && argv.some(arg => arg.endsWith(':.claude/working-agreement.json'))
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile, failRun: failCommonDirAfter(fault, isBlobRead) })
  fault.isOn = true
  const answer = await dispatchVerify(world, observeEachRead(createTestPort(world)))
  expect(answer).toContain(`Verify refused: whether its config is approved is unknown, as ${commonDirUnreadable}`)
  expect(answer).not.toContain('Config not approved')
})

// contract: regression: an unreadable common directory read the approval at null/working-agreement/ok/<blob>.json, where a stray file approved the config
test('whether a config is approved rejects naming the common-directory read, and never reads a null path, when that read fails', async (_$, on) => {
  const reads: string[] = []
  const world = createWorld(on, { branch: 'feat' }, { failRun: argv => isCommonDirRead(argv) ? commonDirError : undefined, failRead: path => { reads.push(path); return false } })
  world.files.set(`null/working-agreement/ok/${configBlob(verifyFile)}.json`, '{"v":1}')
  await expect(isVerifyApproved(createTestPort(world), configBlob(verifyFile))).rejects.toThrow(commonDirUnreadable)
  expect(reads.filter(path => path.startsWith('null/'))).toEqual([])
})

// contract: regression: the Verify state read shared evidence under a null common directory as none, naming no read
test('the Verify state credits no pass and names the common-directory read when the shared evidence cannot be read', async (_$, on) => {
  const fault: CommonFault = { isOn: false, isArmed: false }
  const approval = `${records}/ok/${configBlob(verifyFile)}.json`
  // why: the approval read is the last common-directory reader before the shared evidence's, so arming there fails only the evidence read.
  const world = createWorld(on, buildChangedCheckout(), { approvedConfig: verifyFile, verifyFile, failRun: failCommonDirAfter(fault, () => false),
    failRead: path => { fault.isArmed ||= fault.isOn && path === approval; return false } })
  const port = observeEachRead(createTestPort(world))
  const pass = { tree: 'one', base: 'c9', configBlob: configBlob(verifyFile), commands: [['./scripts/check.sh']], outcome: { kind: 'pass' as const }, runId: 'r460', at: 1, stage: 'unit' as const }
  await writeVerifyEvidence(port, pass, { branch: 'other', issues: [460] })
  const unit = world.sessions.get('sid')!.units[0]!
  const slice = await readUnitSlice(port, unit.identity, unit, await readFoundGit(port))
  fault.isOn = true
  const state = await readVerifyState(port, slice.isOk ? slice.value : null, unit)
  expect(state.isVerified).toBe(false)
  expect(state.fact).toContain(commonDirUnreadable)
})

// contract: regression: the merge gate read its recorded evidence under a null common directory as none, naming no read
test('the merge gate credits no recorded pass and names the common-directory read when its evidence cannot be read', async (_$, on) => {
  const fault: CommonFault = { isOn: false, isArmed: false }
  const approval = `${records}/ok/${configBlob(gateOptions.approvedConfig ?? '')}.json`
  // why: the approval read is the last common-directory reader before the gate's evidence read, so arming there fails only the evidence read.
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, failRun: failCommonDirAfter(fault, () => false),
    failRead: path => { fault.isArmed ||= fault.isOn && path === approval; return false } })
  await seedDelegatedChild(world)
  fault.isOn = true
  const read = await readGateTree(observeEachRead(createTestPort(world)), { target: tipA, base: 'p1' })
  expect(read.kind === 'answered' ? read.outcome : null).toMatchObject({ kind: 'not verified', text: expect.stringContaining('the Verify evidence of tree') })
  expect(read.kind === 'answered' ? read.outcome.text : '').toContain(commonDirUnreadable)
})

// contract: regression: Verify's shared evidence write skipped a null common directory silently, so its answer never said the evidence was not written
test('Verify\'s answer says the shared evidence was not written when the common directory cannot be read once the run is recorded', async (_$, on) => {
  const holder: { world?: World } = {}
  const isRecorded = (): boolean => Boolean(holder.world?.sessions.get('sid')?.units[0]?.verifyRuns.length)
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile, failRun: argv => isRecorded() && isCommonDirRead(argv) ? commonDirError : undefined })
  holder.world = world
  const answer = await dispatchVerify(world, observeEachRead(createTestPort(world)))
  expect(answer).toContain('Verify passed')
  expect(answer).toContain(`the shared evidence other sessions on this tree reuse was not written (${commonDirUnreadable}`)
})

// contract: a gate whose common directory goes unreadable once its check ran is not verified and names that read, never credited from records read under a null path, and records no evidence
test('a gate whose common directory becomes unreadable after its check ran counts nothing and names that read', async (_$, on) => {
  const holder: { world?: World } = {}
  const fault = { isSpent: false }
  // why: failing only the first common-directory read after the gate's check ran leaves the run's own record readable for its outcome.
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, failRun: argv => {
    if (fault.isSpent || !isCommonDirRead(argv) || !holder.world?.runs.some(run => run.startsWith('["./check"'))) return undefined
    fault.isSpent = true
    return commonDirError
  } })
  holder.world = world
  expect(await driveGateRun(world, observeEachRead(createTestPort(world)), gate)).toMatchObject({ kind: 'settled',
    run: { end: { kind: 'not-verified', cause: 'other' }, text: expect.stringContaining(`could not be read (${commonDirUnreadable}`) } })
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/v/`))).toEqual([])
})

// contract: a passing gate whose evidence write cannot read the common directory stays a pass and names that read as the reason its evidence was not written, never skipping the write in silence
test('a gate whose evidence cannot be written for an unreadable common directory passes, naming that read', async (_$, on) => {
  const holder: { world?: World } = {}
  const fault = { reads: 0 }
  // why: after the gate's check ran, its first common-directory read is the tree check and its second the evidence write, so only the write fails.
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, failRun: argv => {
    if (!isCommonDirRead(argv) || !holder.world?.runs.some(run => run.startsWith('["./check"'))) return undefined
    fault.reads += 1
    return fault.reads === 2 ? commonDirError : undefined
  } })
  holder.world = world
  expect(await driveGateRun(world, observeEachRead(createTestPort(world)), gate)).toMatchObject({ kind: 'settled',
    run: { end: { kind: 'pass' }, evidenceUnwritten: [{ tree: expect.any(String), error: expect.stringContaining(commonDirUnreadable) }] } })
})
