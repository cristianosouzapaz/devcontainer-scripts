import { expect } from 'claude-code/testing'

import { buildChangedCheckout, coordinator, noFlow, verifyFile } from '../support/builders'
import { callModTool, declareFlow, failRootRead, inside, readFoundGit, runFlowCommand, rootUnreadable } from '../support/helpers'
import { driveDirectGate, driveKitGate, mergeThroughGate, readRecall } from '../support/gates'
import { createIssueGithub, ticket } from '../support/issue-github'
import { test } from '../support/kit'
import { childCheckout, gatedCheckout, gateOptions, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { buildScope, configBlob, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
import type { EnginePort } from '../../hooks/core/engine-port'
import { mergeChildren } from '../../hooks/core/child-merge'
import { commitDelegated, denyDelegatedCommand, judgeDelegatedUnit } from '../../hooks/core/delegated-commits'
import { recordedParents } from '../../hooks/core/delegation-coverage'
import { readGateTree } from '../../hooks/core/merge-gate'
import { isStopped } from '../../hooks/domain/outcome'
import { readSession } from '../../hooks/core/session-records'
import { withStoppableDispatch } from '../../hooks/core/tool-run'
import { readUnitSlice } from '../../hooks/core/unit-slice'
import { readVerifyState, writeVerifyEvidence } from '../../hooks/core/verify'
import { readApprovedCommands } from '../../hooks/core/verify-config'
import { isVerifyApproved } from '../../hooks/core/verify-config'
import { handleVerify } from '../../hooks/handlers/verify'

/** A failure a test arms once its world is set up, so no setup step reads the failed root. */
interface Fault { isArmed: boolean }

/** A common-directory fault the test turns on once its world is set up, and a trigger arms. */
interface CommonFault { isOn: boolean; isArmed: boolean }

/** The check every refusal of a failed root read names. */
const rootCheck = 'git rev-parse --show-toplevel'

/** An approved Verify config whose runner is a project script, so a delegated unit's run of it is a heavy test run. */
const runnerConfig = '{"always":[["scripts/check.sh"]]}'

/** git's answer to the common-directory read in a repository whose metadata is broken; the discovery walk then answers unreadable. */
const commonDirError = { exitCode: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' }

/** What every answer naming the failed common-directory read says. */
const commonDirUnreadable = 'the git common directory is unreadable: fatal: not a git repository'

/** An approved Verify config whose only check is `npm test`, which the working tree's config does not name, so only the approvals do. */
const approvedOnly = '{"always":[["npm","test"]]}'

/**
 * Fails the repository-root read once armed, and passes every argv to the test's own failure first.
 * @param fault - Whether the root read fails yet.
 * @param other - The test's own failure, if any.
 * @returns The world's failRun.
 */
const failRootOnce = (fault: Fault, other?: Options['failRun']): NonNullable<Options['failRun']> => argv => other?.(argv) ?? (fault.isArmed ? failRootRead(argv) : undefined)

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

// contract: regression: merge_child answered "the repository is unreadable." with no cause and no check
test('merge_child names the root read and that nothing was merged when the repository root is unreadable', async ($, on) => {
  const live = gatedCheckout()
  const fault: Fault = { isArmed: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: failRootOnce(fault) })
  await seedDelegatedChild(world)
  fault.isArmed = true
  const refused = await mergeThroughGate($, world, { child: 'a', tip: tipA })
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(rootUnreadable)
  expect(refused.text).toContain(rootCheck)
  expect(refused.text).toMatch(/nothing was merged/i)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: regression: merge_parent answered "the repository is unreadable." with no cause and no check
test('merge_parent names the root read when the repository root is unreadable', async ($, on) => {
  const live = childCheckout()
  const fault: Fault = { isArmed: false }
  const world = createWorld(on, live, { session: noFlow, failRun: failRootOnce(fault) })
  seedDelegation(world, 'coord', [2])
  await declareFlow($, 'fix', [2])
  fault.isArmed = true
  const refused = await callModTool($, 'merge_parent', {})
  expect(refused.isError).toBe(true)
  expect(refused.text).toContain(rootUnreadable)
  expect(refused.text).toContain(rootCheck)
  expect(live.graph?.refs.a).toBe('a2')
})

for (const tool of ['plan', 'spawn']) {
  // contract: regression for plan, which answered "the repository state is unreadable"; preservation for spawn, whose lock already names the failed root read
  test(`${tool} names the root read when the repository root is unreadable`, async ($, on) => {
    const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, herdrReply: () => JSON.stringify({ result: { workspaces: [] } }), failRun: failRootRead })
    world.files.set(scopeFile('sid'), buildScope('sid', [12]))
    const outcome = await callModTool($, tool, tool === 'spawn' ? { number: 12 } : {})
    expect(outcome.isError).toBe(true)
    // why: spawn refuses at its lock, which names the failed root read in its own words before the default branch is read.
    expect(outcome.text).toContain(tool === 'spawn' ? 'the repository root could not be read: fatal: unable to read HEAD' : rootUnreadable)
    if (tool === 'plan') expect(outcome.text).toContain(rootCheck)
  })
}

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

// contract: preservation: outside a repository a flowless /flow approve verify still says no Verify command is configured
test('/flow approve verify in a flowless session outside a repository says the config is missing, as before', async ($, on) => {
  createWorld(on, { branch: 'main' }, { session: noFlow, isOutsideRepo: true })
  const text = (await runFlowCommand($, 'approve verify')).text ?? ''
  expect(text).toContain('no verify command configured')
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

// contract: regression: with the approved config unreadable the guard took the working tree's config as missing and let the run through
test('a delegated unit\'s run of a heavy command is denied naming the root read when the repository root is unreadable', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, verifyFile: runnerConfig, failRun: failRootOnce(fault) })
  world.files.set(`${root}/.claude/working-agreement.json`, runnerConfig)
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'small-feature', [3])
  fault.isArmed = true
  const deny = (await $.tool.call({ tool: 'Bash', command: 'scripts/check.sh' })).deny
  expect(deny).toContain(rootUnreadable)
})


// contract: regression: the delegated-Bash guard reads the repository root once, so a fault on a second read never drops the working tree's commands
test('the approved command list reads the root once and keeps the working tree\'s runner when a second root read would fail', async (_$, on) => {
  const fault = { isOn: false, reads: 0 }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, failRun: argv => {
    if (fault.isOn && argv.join(' ') === 'git --no-optional-locks rev-parse --show-toplevel') fault.reads += 1
    return fault.reads > 1 ? failRootRead(argv) : undefined
  } })
  world.files.set(`${root}/.claude/working-agreement.json`, runnerConfig)
  fault.isOn = true
  expect(await readApprovedCommands(createTestPort(world))).toEqual({ commands: [['scripts/check.sh']], unknown: null })
})

// contract: regression: a delegated unit's command is denied while the working tree's Verify config is unreadable, as while its root is
test('a delegated unit\'s run of a command is denied naming the config read when the working tree\'s config is unreadable', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const config = `${root}/.claude/working-agreement.json`
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, verifyFile: runnerConfig, failRead: path => fault.isArmed && path === config })
  world.files.set(config, runnerConfig)
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'small-feature', [3])
  fault.isArmed = true
  const deny = (await $.tool.call({ tool: 'Bash', command: 'scripts/check.sh' })).deny
  expect(deny).toContain('Verify config unreadable')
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

// contract: regression: with the common directory holding the approvals unreadable, approved-command discovery found no command and a delegated unit's run of an approved check went through
test('a delegated unit\'s run of an approved check is denied naming the common-directory read when only that read fails', async ($, on) => {
  const fault = { isOn: false, reads: 0, found: Number.POSITIVE_INFINITY }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, approvedConfig: approvedOnly, failRun: argv => {
    if (!fault.isOn || !isCommonDirRead(argv)) return undefined
    fault.reads += 1
    return fault.reads > fault.found ? commonDirError : undefined
  } })
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'small-feature', [3])
  const port = observeEachRead(createTestPort(world))
  fault.isOn = true
  // why: the guard's delegation judgement reads the common directory first; counting its reads lets only the approved-command discovery's read fail.
  expect((await judgeDelegatedUnit(port, recordedParents('unreadable'), false)).kind).toBe('yes')
  Object.assign(fault, { found: fault.reads, reads: 0 })
  const deny = await denyDelegatedCommand(port, 'npm test')
  expect(deny).toContain('Under delegation')
  expect(deny).toContain(commonDirUnreadable)
})

// contract: preservation: outside a repository a delegated unit's Bash git commit is still refused
test('outside a repository a delegated unit\'s Bash git commit is still refused', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { isOutsideRepo: true })
  markSpawned(world, [1])
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toContain('a Bash git commit is refused before it runs')
})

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

// contract: regression: merge_child removed a finished gate, then threw on a failed approval read, so the gate's outcome was neither answered nor kept
test('merge_child answers a finished gate\'s outcome, merges nothing and names the read when the approval read fails after the gate is removed', async ($, on) => {
  const fault = { isOn: false, isArmed: false }
  const approval = `${records}/ok/${configBlob(gateOptions.approvedConfig ?? '')}.json`
  // why: arming at the removal of the finished gate's record fails only the reads admission makes after it consumed the outcome.
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions,
    failRun: argv => { fault.isArmed ||= fault.isOn && argv[0] === 'rm' && argv.some(arg => arg.includes('/merge-gates/')); return undefined },
    failRead: path => fault.isArmed && path === approval })
  await seedDelegatedChild(world)
  const first = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(first.text).toContain('gate queued for par')
  const settled = await driveKitGate($, world)
  const ended = settled?.outcome?.text ?? ''
  expect(ended).not.toBe('')
  fault.isOn = true
  const recalled = await callModTool($, 'merge_child', { child: 'a', tip: tipA })
  expect(fault.isArmed).toBe(true)
  expect(recalled.isError).toBe(true)
  expect(recalled.text).toContain('the Verify approval of tree')
  expect(recalled.text).toContain('Nothing was merged: this call did not move par')
  expect(recalled.text).toContain(`The last gate for par ended: ${ended}`)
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

// contract: regression: a gate whose common directory went unreadable after its check ran read its records under a null path and could credit the run
test('a gate whose common directory becomes unreadable after its check ran counts nothing, merges nothing and names that read', async (_$, on) => {
  const holder: { world?: World } = {}
  const fault = { isSpent: false }
  // why: failing only the first common-directory read after the gate's check ran leaves the gate's own record readable for its outcome.
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, failRun: argv => {
    if (fault.isSpent || !isCommonDirRead(argv) || !holder.world?.runs.some(run => run.startsWith('["./check"'))) return undefined
    fault.isSpent = true
    return commonDirError
  } })
  holder.world = world
  await seedDelegatedChild(world)
  const port = observeEachRead(createTestPort(world))
  const queued = await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  expect(queued.isOk ? queued.value : queued.error).toContain('gate queued for par')
  const text = (await driveDirectGate(world, port))?.outcome?.text ?? ''
  expect(text).toContain(`could not be read (${commonDirUnreadable}`)
  expect(text).toContain('Nothing was merged: this gate did not move par')
})

// contract: regression: a gate's evidence write skipped a null common directory silently, so the gate never said its evidence was not written
test('a gate whose evidence cannot be written for an unreadable common directory names that read once it merges', async (_$, on) => {
  const holder: { world?: World } = {}
  const fault = { reads: 0 }
  // why: after the gate's check ran, its first common-directory read is the tree check and its second the evidence write, so only the write fails.
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, failRun: argv => {
    if (!isCommonDirRead(argv) || !holder.world?.runs.some(run => run.startsWith('["./check"'))) return undefined
    fault.reads += 1
    return fault.reads === 2 ? commonDirError : undefined
  } })
  holder.world = world
  await seedDelegatedChild(world)
  const port = observeEachRead(createTestPort(world))
  const queued = await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  expect(queued.isOk ? queued.value : queued.error).toContain('gate queued for par')
  const outcome = (await driveDirectGate(world, port))?.outcome
  const recalled = await mergeChildren(port, readRecall(outcome?.text ?? ''), new AbortController().signal)
  expect(recalled.isOk ? recalled.value : recalled.error).toContain(`was not written (${commonDirUnreadable}`)
})

// contract: regression: the commit tool's record under a null common directory stopped without naming the read
test('the commit tool stops naming the common-directory read when the commit it made cannot be recorded', async ($, on) => {
  const fault: CommonFault = { isOn: false, isArmed: false }
  const checkout: Checkout = { branch: 'feat', graph: { commits: { a: { parents: [], files: { f: 'a' } } }, refs: { main: 'a', 'origin/main': 'a', feat: 'a' } } }
  // why: arming at the commit itself leaves every read before it found, so only the record of the commit already made fails.
  const world = createWorld(on, checkout, { session: noFlow, failRun: failCommonDirAfter(fault, argv => argv.includes('commit') && argv.includes('--no-gpg-sign')) })
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'small-feature', [3])
  checkout.staged = { f: 'b' }
  fault.isOn = true
  const result = await commitDelegated(observeEachRead(createTestPort(world)), 'fix: change')
  expect(isStopped(result)).toBe(true)
  expect(result.isOk ? '' : result.error).toContain(`a commit was made on feat; it is not recorded as delegated (${commonDirUnreadable}`)
  expect(checkout.graph?.refs.feat).toBe('commit-a')
})
