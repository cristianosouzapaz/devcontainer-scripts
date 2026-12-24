import { expect } from 'claude-code/testing'

import { coordinator, noFlow } from '../support/builders'
import { buildCorePort } from '../support/core-noun'
import { callModTool, declareFlow, failRootRead, inside, rootUnreadable } from '../support/helpers'
import { driveDirectGate, driveKitGate, mergeThroughGate, readRecall } from '../support/gates'
import { test } from '../support/kit'
import { childCheckout, gatedCheckout, gateOptions, seedDelegatedChild, tipA } from '../support/parallel-worktrees'
import { buildScope, configBlob, createTestPort, createWorld, markSpawned, records, root, scopeFile, seedDelegation } from '../support/world'
import type { Checkout, Options, World } from '../support/world'
import type { EnginePort } from '../../hooks/core/engine-port'
import type { WorkingAgreementFlowArgs } from '../../types'
import { mergeChildren } from '../../hooks/core/child-merge'
import { commitDelegated, denyDelegatedCommand, judgeDelegatedUnit } from '../../hooks/core/delegated-commits'
import { recordedParents } from '../../hooks/core/delegation-coverage'
import { tickMergeGates } from '../../hooks/core/gate-runner'
import { tickGateRuns } from '../../.claude-plugin/types/working-agreement/hooks/core/gate-runs'
import { readFlow } from '../../.claude-plugin/types/working-agreement/hooks/core/noun-flow'
import { isStopped } from '../../hooks/domain/outcome'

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
test('the delegated-Bash guard reads the root once and keeps the working tree\'s runner when a second root read would fail', async ($, on) => {
  const fault = { isOn: false, reads: 0 }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, failRun: argv => {
    if (fault.isOn && argv.join(' ') === 'git --no-optional-locks rev-parse --show-toplevel') fault.reads += 1
    return fault.reads > 1 ? failRootRead(argv) : undefined
  } })
  world.files.set(`${root}/.claude/working-agreement.json`, runnerConfig)
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'small-feature', [3])
  fault.isOn = true
  expect(await denyDelegatedCommand(createTestPort(world), 'scripts/check.sh')).toContain('the run tool')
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
 * Queues child `a`'s gate and runs it on a core port whose every common-directory read asks git again, so a fault armed once its check ran
 * reaches the gate.
 * @param world - The world.
 * @param port - The coordinator's direct port.
 * @returns The gate's outcome.
 */
async function gateObserved(world: World, port: EnginePort): Promise<string> {
  const queued = await mergeChildren(port, [{ branch: 'a', tip: tipA }], new AbortController().signal)
  expect(queued.isOk ? queued.value : queued.error).toContain('gate queued for par')
  await tickMergeGates(port)
  await tickGateRuns(observeEachRead(buildCorePort(world)))
  await world.clock.settle()
  return (await driveDirectGate(world, port))?.outcome?.text ?? ''
}

// contract: with the common directory unreadable after the delegation judgement, the read of the unit's declared base fails, so a delegated unit's command is denied, naming that read and that run and verify stay open
test('a delegated unit\'s command is denied naming its declared base when only the common-directory read after the delegation judgement fails', async ($, on) => {
  const fault: Fault = { isArmed: false }
  const world = createWorld(on, { branch: 'feat' }, { session: noFlow, approvedConfig: approvedOnly, failRun: argv => fault.isArmed && isCommonDirRead(argv) ? commonDirError : undefined })
  markSpawned(world, [3])
  world.files.set(scopeFile('coord'), buildScope('coord', [3]))
  await declareFlow($, 'small-feature', [3])
  // why: the guard asks op 1 for the declared base only after its delegation judgement, so arming there fails that read alone; the answer asks git again, since every port of a world shares one memo of the common directory.
  const port = { ...createTestPort(world), readFlow: (args: WorkingAgreementFlowArgs) => {
    fault.isArmed ||= args.form === 'session' && !!args.fields?.includes('unit.declaredBase')
    return readFlow(observeEachRead(createTestPort(world)), args)
  } }
  expect((await judgeDelegatedUnit(port, recordedParents('unreadable'), false)).kind).toBe('yes')
  const deny = await denyDelegatedCommand(port, 'npm test')
  expect(deny).toContain('Under delegation')
  expect(deny).toContain('unit.declaredBase')
  expect(deny).toContain('The run and verify tools stay open')
})

// contract: preservation: outside a repository a delegated unit's Bash git commit is still refused, by the records gate, since the unit's records are then unreadable
test('outside a repository a delegated unit\'s Bash git commit is still refused', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' }, { isOutsideRepo: true })
  markSpawned(world, [1])
  world.files.set(scopeFile('coord'), buildScope('coord', [1]))
  const deny = (await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny ?? ''
  expect(deny).toContain("this unit's records cannot be read: the git common directory is unreadable: the session's directory ")
  expect(deny).toContain('is in no repository')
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

// contract: a gate whose run the core did not verify, its common directory unreadable once its check ran, merges nothing: the outcome carries that read and says this gate did not move the parent
test('a gate whose run met an unreadable common directory merges nothing and carries that read', async (_$, on) => {
  const holder: { world?: World } = {}
  const fault = { isSpent: false }
  // why: failing only the first common-directory read after the gate's check ran leaves the run's own record readable for its outcome.
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, failRun: argv => {
    if (fault.isSpent || !isCommonDirRead(argv) || !holder.world?.runs.some(run => run.startsWith('["./check"'))) return undefined
    fault.isSpent = true
    return commonDirError
  } })
  holder.world = world
  await seedDelegatedChild(world)
  const text = await gateObserved(world, createTestPort(world))
  expect(text).toContain(`could not be read (${commonDirUnreadable}`)
  expect(text).toContain('Nothing was merged: this gate did not move par')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a pass whose evidence the core could not write is still merged by the recall when its tree has a recorded pass, and the recall's answer says which evidence was not written and why
test('a merge whose gate could not write its evidence for an unreadable common directory names that read', async (_$, on) => {
  const holder: { world?: World } = {}
  const fault = { reads: 0 }
  // why: after the gate's check ran, its first common-directory read is the tree check, its second the evidence of the whole gate and its third that of its one command, which answers the recall.
  const world = createWorld(on, gatedCheckout(), { session: coordinator, ...gateOptions, failRun: argv => {
    if (!isCommonDirRead(argv) || !holder.world?.runs.some(run => run.startsWith('["./check"'))) return undefined
    fault.reads += 1
    return fault.reads === 2 ? commonDirError : undefined
  } })
  holder.world = world
  await seedDelegatedChild(world)
  const port = createTestPort(world)
  const recalled = await mergeChildren(port, readRecall(await gateObserved(world, port)), new AbortController().signal)
  const text = recalled.isOk ? recalled.value : recalled.error
  expect(text).toContain('Merged a into par')
  expect(text).toContain(`was not written (${commonDirUnreadable}`)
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
