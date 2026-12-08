import { expect } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { mergeChildren } from '../../hooks/core/child-merge'
import { hostLockPath } from '../../hooks/core/host-lock'
import { readVerifyConfig } from '../../hooks/core/verify-config'
import { isStopped, stop, unknown } from '../../hooks/domain/outcome'
import type { Result } from '../../hooks/lib/result'
import { buildChangedCheckout, coordinator } from '../support/builders'
import { seedVerifyHolder } from '../support/helpers'
import { driveDirectGate, readGateFile, readRecall } from '../support/gates'
import { test } from '../support/kit'
import { delegationCheckout, gatedCheckout, gateOptions, seedDelegatedChild, seedTwoChildren, tipA, tipB, twoChildren } from '../support/parallel-worktrees'
import { common, configBlob, createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'

/** A merge_child call made through a direct port, so the test holds its cancellation signal. */
interface Call { answer: Promise<Result<string>>; control: AbortController; text: () => Promise<string> }

/** The host's Verify lock, which a gate holds while its commands run. */
const lock = hostLockPath(common, 'verify')
/** The merge commit of child `b` onto `a`, which the modelled merge names after `b`'s tip. */
const mergeB = `merge-${tipB}`
/** The merge commit of child `a` onto the parent, which the modelled merge names after `a`'s tip. */
const mergeA = `merge-${tipA}`
/** What gh prints when the CI lookup hits GitHub's rate limit. */
const ciError = 'gh: API rate limit exceeded (HTTP 403)'
/** The CI lookup's error, which carries the rate-limit classification it makes before it gives up. */
const ciLookupError = `rate limited, retry later: ${ciError}`
/** What the Mods runner prints as its last lines when its only failures are timeouts. */
const timedOutTail = 'Timed out: tests/a.test.ts › a slow test\nMod tests failed only on timeouts, 1-minute load 6.43: exit 75, nothing about the code is judged'
/** A gate config of two commands, so the gate's loop runs past its first command. */
const twoCommands = JSON.stringify({ always: [['./lint'], ['./check']] })

/**
 * Builds a gate config that waits for CI on the home runner.
 * @param timeoutMinutes - The Verify timeout, which bounds the CI wait too.
 * @returns The config text.
 */
const ciConfig = (timeoutMinutes = 30): string => JSON.stringify({ always: [['./check']], timeoutMinutes, waitForCiLabels: ['home'] })

/**
 * Starts merge_child through a direct port of the world's coordinator session and, when it queues a gate, runs the gate through that
 * port's tick: a passing gate, or a red one with a green prefix, is answered by the recall with the children its outcome names; any
 * other outcome is answered as the outcome, a stop for a red or unverified gate and unknown for one that did not finish.
 * @param world - The world.
 * @param children - The children, stacked in order, each given at its tip.
 * @param port - Overrides on the port, such as the hook budget.
 * @returns The call, its signal's controller and its text once settled.
 */
function startMerge(world: World, children: ('a' | 'b')[], port: Partial<EnginePort> = {}): Call {
  const control = new AbortController()
  const direct = { ...createTestPort(world), ...port }
  const answer = (async (): Promise<Result<string>> => {
    const first = await mergeChildren(direct, children.map(branch => ({ branch, tip: branch === 'a' ? tipA : tipB })), control.signal)
    if (!first.isOk || !first.value.includes('gate queued for')) return first
    const outcome = (await driveDirectGate(world, direct))?.outcome
    if (!outcome) return unknown('the gate did not settle', 'plan')
    const recall = readRecall(outcome.text)
    if (recall.length && outcome.end !== 'unknown') return mergeChildren(direct, recall, control.signal)
    return outcome.end === 'unknown' ? unknown(outcome.text, 'plan') : stop(outcome.text)
  })()
  return { answer, control, text: async () => { const result = await answer; return result.isOk ? result.value : result.error } }
}

/**
 * Moves the world's clock a step at a time until the call settles, so a wait bounded by the clock ends.
 * @param world - The world.
 * @param call - The call.
 * @param stepMs - The clock step.
 * @returns The call's result.
 */
async function settleByClock(world: World, call: Call, stepMs = 60000): Promise<Result<string>> {
  const state = { isSettled: false }
  void call.answer.then(() => { state.isSettled = true }, () => { state.isSettled = true })
  const advance = async (left: number): Promise<void> => {
    if (state.isSettled || !left) return
    await world.clock.advance(stepMs)
    await advance(left - 1)
  }
  await advance(200)
  return call.answer
}

/**
 * Tells a plain refusal from a stop or an unfinished call.
 * @param result - The call's result.
 * @returns Whether it is a refusal.
 */
const isRefusal = (result: Result<string>): boolean => !result.isOk && !isStopped(result) && !('isUnknown' in result)

/**
 * Asserts a stack answer that names no child as broken and says this call did not move the parent.
 * @param text - The answer's text.
 */
function expectNoCulprit(text: string): void {
  expect(text).not.toContain('Bisected')
  expect(text).not.toContain('Send this to')
  expect(text).not.toContain('stays at')
  expect(text).toContain('this gate did not move par')
}

/**
 * Counts the gate commands the world spawned.
 * @param world - The world.
 * @returns How many ran.
 */
const countCommands = (world: World): number => world.runs.filter(run => run.startsWith('["./check"')).length

// contract: a queued gate has no cancel: aborting the call that queued it, as Esc does, leaves the gate to run and settle
test('a call aborted after it queued its gate leaves the gate to run and settle', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions })
  await seedDelegatedChild(world)
  const control = new AbortController()
  const port = createTestPort(world)
  const queued = await mergeChildren(port, [{ branch: 'a', tip: tipA }], control.signal)
  control.abort()
  expect(queued.isOk ? queued.value : queued.error).toContain('gate queued for par')
  expect((await driveDirectGate(world, port))?.outcome?.end).toBe('pass')
  expect(countCommands(world)).toBe(1)
  expect(live.graph?.refs.par).toBe('p1')
})

for (const [name, arrange, expected] of [
  ['a lock lost before any command', (world: World, options: Options) => {
    options.actionsJobs = [{ status: 'in_progress', labels: ['home'] }]
    return async () => { await world.clock.settle(); world.hostLocks.kill(lock, 'sid/') }
  }, 'Verify lock lost before any command ran'],
  ['a queue timeout', (world: World) => { seedVerifyHolder(world); return async () => {} }, 'timed out after 30 min in the queue'],
  ['a queue that could not be joined', (_world: World, options: Options) => {
    options.failRun = argv => argv[0] === 'mkdir' && argv.at(-1)?.endsWith('/working-agreement/locks') ? { exitCode: 1, stderr: 'mkdir: cannot create directory: Read-only file system' } : undefined
    return async () => {}
  }, 'could not queue: mkdir: cannot create directory: Read-only file system'],
] as const) {
  // contract: a top gate that ends without running its commands is not red: it names no child, runs no bisection and moves nothing
  test(`a stack whose top gate meets ${name} names no child and moves nothing`, async (_$, on) => {
    const { live, options } = twoChildren()
    const config = ciConfig()
    const gated = { ...options, verifyFile: config, approvedConfig: config }
    const checkout = gatedCheckout(git => git, config)
    live.graph = checkout.graph
    const world = createWorld(on, live, gated)
    await seedTwoChildren(world)
    const act = arrange(world, gated)
    const call = startMerge(world, ['a', 'b'])
    await act()
    await settleByClock(world, call)
    expect(readGateFile(world)?.outcome?.end).toBe('not verified')
    expect(await call.text()).toContain(expected)
    expectNoCulprit(await call.text())
    expect(await call.text()).not.toContain('again once')
    expect(countCommands(world)).toBe(0)
    expect(live.graph?.refs.par).toBe('p1')
  })
}

// contract: a gate whose lock is lost after its checkout and before its first spawn says no command ran and cites no log, never that its commands were stopped while they ran
test('a gate whose lock is lost before its first spawn says no command ran', async (_$, on) => {
  const { live, options } = twoChildren()
  const kill = { isFired: false }
  // why: the gate's checkout comes after the grant and before the spawn, so the holder dies in that window.
  const world: World = createWorld(on, live, { ...options, beforeRun: argv => {
    if (kill.isFired || !argv.includes('worktree') || !argv.includes('add')) return undefined
    kill.isFired = world.hostLocks.kill(lock, 'sid/')
    return world.clock.settle()
  } })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  await settleByClock(world, call)
  const text = await call.text()
  expect(isStopped(await call.answer)).toBe(true)
  expect(kill.isFired).toBe(true)
  expect(text).toContain('worktree left at')
  expect(text).toContain('Verify lock lost before any command ran: the host process holding it ended, so nothing ran')
  expect(text).not.toContain('while the commands ran')
  expect(text).not.toContain('/working-agreement/runs/')
  expectNoCulprit(text)
  expect(countCommands(world)).toBe(0)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate whose first command's spawn rejects its first pull is not verified with no command started: it cites no log, runs no group kill, and its CI line does not say ran anyway
test('a gate whose spawn cannot start says no command started, cites no log and runs no group kill', async (_$, on) => {
  const config = ciConfig()
  const live = gatedCheckout(git => git, config)
  const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config, actionsJobs: ciError, spawnStart: 'fork-fails' })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await call.answer
  const text = await call.text()
  expect(text.startsWith(`CI state unknown (${ciLookupError}).\n`)).toBe(true)
  expect(text).toContain('the gate did not finish (fork failed: resource temporarily unavailable); no command started')
  expect(text).not.toContain('ran anyway')
  expect(text).not.toContain('/working-agreement/runs/')
  expect(world.runs.some(run => run.includes('verify-kill'))).toBe(false)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate whose lock is lost between the spawn and the start token is not verified, never a refusal, with whether a command started unknown, its log if it exists, the worktree an earlier gate left, and a CI line that does not claim a run
test('a gate whose lock is lost before its start token is not verified with an unknown start', async (_$, on) => {
  const config = ciConfig()
  const live = gatedCheckout(git => git, config)
  live.worktrees = { ...live.worktrees, '/par.verify': { branch: 'HEAD', head: 'p1' } }
  const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config, actionsJobs: ciError, holdStart: new Promise(() => {}) })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await world.clock.settle()
  world.hostLocks.kill(lock, 'sid/')
  await world.clock.advance(1000)
  const result = await call.answer
  const text = await call.text()
  expect(isRefusal(result)).toBe(false)
  expect('isUnknown' in result).toBe(true)
  expect(text.startsWith(`CI state unknown (${ciLookupError}), whether a command then ran is unknown.\n`)).toBe(true)
  expect(text).toContain('whether a command started is unknown; log, if it exists: ')
  expect(text).toContain('this gate removed the worktree an earlier gate left at /par.verify')
  expect(text).not.toContain('ran anyway')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate that throws after its command's start token cites the log, and its CI line says it ran anyway
test('a gate that throws after its start token cites its log and says it ran anyway', async (_$, on) => {
  const config = ciConfig()
  const live = gatedCheckout(git => git, config)
  const phase = { isSpawned: false }
  const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config, actionsJobs: ciError, afterSpawn: () => { phase.isSpawned = true } })
  await seedDelegatedChild(world)
  const base = createTestPort(world)
  // why: the first clock read once the command spawned, which times its end, rejects, after the start token was seen.
  const call = startMerge(world, ['a'], { now: async () => {
    if (phase.isSpawned) throw new Error('clock unreadable')
    return base.now()
  } })
  await call.answer
  const text = await call.text()
  expect(text.startsWith(`CI state unknown (${ciLookupError}), ran anyway.\n`)).toBe(true)
  expect(text).toMatch(/the gate did not finish \(clock unreadable\); log: \S+\.log/)
})

// contract: a gate that throws after a deadline passed before its start token discloses that whether a command started is unknown, its log if it exists, and the worktree an earlier gate left that it removed
test('a gate that throws on a deadline before its start token discloses the unknown start and the removed worktree', async (_$, on) => {
  const config = JSON.stringify({ always: [['./check']], timeoutMinutes: 0.01 })
  const live = gatedCheckout(git => git, config)
  live.worktrees = { ...live.worktrees, '/par.verify': { branch: 'HEAD', head: 'p1' } }
  const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config, holdStart: new Promise(() => {}) })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  const result = await settleByClock(world, call, 1000)
  const text = await call.text()
  expect(isRefusal(result)).toBe(false)
  expect(text).toContain('the gate did not finish (')
  expect(text).toContain('; whether a command started is unknown; log, if it exists: ')
  expect(text).toContain('this gate removed the worktree an earlier gate left at /par.verify')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate whose group kill fails is unknown, naming the failed kill and what to check, never only that its commands were stopped
test('a gate whose group kill fails settles unknown naming the failed kill', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, spawnGate: new Promise<void>(() => {}),
    failRun: argv => argv[3] === 'verify-kill' ? { exitCode: 1, stderr: 'kill: operation not permitted' } : undefined })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await world.clock.settle()
  world.hostLocks.kill(lock, 'sid/')
  await world.clock.advance(1000)
  const result = await call.answer
  const text = await call.text()
  expect('isUnknown' in result).toBe(true)
  expect(text).toContain('the group kill failed (kill: operation not permitted), so whether its command still runs is unknown')
  expect(text).toMatch(/its process group and \S+\.log/)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a top gate stopped at the CI hook-budget floor names no child and moves nothing
test('a stack whose top gate stops at the CI budget floor names no child', async (_$, on) => {
  const config = ciConfig()
  const { live, options } = twoChildren()
  live.graph = gatedCheckout(git => git, config).graph
  const world = createWorld(on, live, { ...options, verifyFile: config, approvedConfig: config, actionsJobs: [{ status: 'in_progress', labels: ['home'] }] })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'], { budgetLeft: () => 2000 })
  await call.answer
  expect(readGateFile(world)?.outcome?.end).toBe('not verified')
  expect(await call.text()).toContain('CI still holds the runner')
  expectNoCulprit(await call.text())
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a top tree whose Verify config is not approved is refused naming no child, never bisected onto a child
test('a stack whose top tree\'s config is not approved names no child and moves nothing', async (_$, on) => {
  const { live, options } = twoChildren()
  // why: both units are finished only while the config is approved, so the approval is withdrawn once the gate reads the top's tree.
  const world: World = createWorld(on, live, { ...options, beforeRun: argv => {
    if (argv.includes(`${mergeB}^{tree}`)) world.files.delete(`${records}/ok/${configBlob(options.approvedConfig!)}.json`)
  } })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  const result = await call.answer
  expect(isRefusal(result)).toBe(true)
  expect(readGateFile(world)).toBeUndefined()
  expect(await call.text()).toContain('is not approved')
  expect(await call.text()).toContain('Nothing was merged: this call did not move par.')
  expect(await call.text()).not.toContain('Bisected')
  expect(countCommands(world)).toBe(0)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a red top whose bisection meets a prefix that is not verified names no culprit, keeps both answers and is a stop that moves nothing
test('a red top whose prefix gate loses its lock names no culprit and moves nothing', async (_$, on) => {
  const { live, options } = twoChildren([mergeB])
  const spawns = { count: 0 }
  const held: Options = { ...options }
  held.afterSpawn = () => {
    spawns.count += 1
    if (spawns.count === 1) held.spawnGate = new Promise<void>(() => {})
  }
  const world = createWorld(on, live, held)
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  await world.clock.settle()
  world.hostLocks.kill(lock, 'sid/')
  await world.clock.advance(1000)
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Verify failed on tree')
  expect(text).toContain('Verify lock lost')
  expect(text).toContain('no culprit could be named; this gate did not move par')
  expect(text).not.toContain('Send this to')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate command ended by a signal from outside is not red: it names no child, runs no bisection and moves nothing
test('a gate command ended by a signal names no child', async (_$, on) => {
  const { live, options } = twoChildren()
  const world = createWorld(on, live, { ...options, spawnCode: null, spawnSignal: 'SIGKILL' })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('SIGKILL')
  expect(text).toContain('nothing counts')
  expectNoCulprit(text)
  expect(countCommands(world)).toBe(1)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate that loses its lock mid-run leaves the worktree at its path to the next holder and says so
test('a gate that loses its lock mid-run does not remove the worktree a later holder uses', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, spawnGate: new Promise<void>(() => {}) })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await world.clock.settle()
  world.hostLocks.kill(lock, 'sid/')
  // why: the next holder removes the worktree it finds and checks out its own tree at the same path.
  live.worktrees = { ...live.worktrees, '/par.verify': { branch: 'HEAD', head: 'p1' } }
  await world.clock.advance(1000)
  const result = await call.answer
  expect(isStopped(result)).toBe(true)
  expect(await call.text()).toContain('worktree left at /par.verify')
  expect(live.worktrees?.['/par.verify']).toEqual({ branch: 'HEAD', head: 'p1' })
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a worktree an earlier gate left that cannot be removed stops the gate before any command runs, naming the worktree left and the error, never a refusal
test('a failed removal of a worktree an earlier gate left stops before any command runs, naming the worktree left', async (_$, on) => {
  const live = gatedCheckout()
  live.worktrees = { ...live.worktrees, '/par.verify': { branch: 'HEAD', head: 'p1' } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions,
    failRun: argv => argv.join(' ').includes('worktree remove --force /par.verify') ? { exitCode: 1, stderr: 'error: worktree is locked' } : undefined })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('could not be removed')
  expect(text).toContain('worktree left at /par.verify (error: worktree is locked)')
  expect(text).not.toContain('Send this to')
  expect(countCommands(world)).toBe(0)
  expect(live.worktrees?.['/par.verify']).toEqual({ branch: 'HEAD', head: 'p1' })
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate that removed a worktree an earlier gate left and then cannot check its tree out is a stop naming that removal, never a refusal
test('a removal of an earlier gate\'s worktree followed by a failed checkout is a stop naming the removal', async (_$, on) => {
  const live = gatedCheckout()
  live.worktrees = { ...live.worktrees, '/par.verify': { branch: 'HEAD', head: 'p1' } }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions,
    failRun: argv => argv.join(' ').includes('worktree add --detach /par.verify') ? { exitCode: 128, stderr: 'fatal: cannot add' } : undefined })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('cannot check tree')
  expect(text).toContain('this gate removed the worktree an earlier gate left at /par.verify')
  expect(countCommands(world)).toBe(0)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a true red ran its commands, so it is a stop naming its log and the culprit and saying this call did not move the parent, never a refusal
test('a red single child is a stop naming its log and the culprit', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, spawnCode: 1, spawnOutput: 'check: 1 failing' })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Verify failed on tree')
  expect(text).toMatch(/see \S+\.log/)
  expect(text).toContain('Nothing was merged: this gate did not move par.')
  expect(text).toContain('Send this to a\'s unit')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a CI state the wait could not establish survives a later failure the gate catches, so the answer still leads with it
test('a gate that throws after an unknown CI state still leads with the CI line', async (_$, on) => {
  const config = ciConfig()
  const live = gatedCheckout(git => git, config)
  const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config, actionsJobs: ciError,
    beforeRun: argv => { if (argv.includes('worktree') && argv.includes('add')) throw new Error('worktree add threw') } })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await call.answer
  const text = await call.text()
  expect(text.startsWith(`CI state unknown (${ciLookupError}).\n`)).toBe(true)
  expect(text).toContain('the gate did not finish')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate whose worktree removal fails names the worktree left and the error, as a stop or an unfinished call, never a refusal
test('a failed worktree removal is named with its error and is never a refusal', async (_$, on) => {
  const live = gatedCheckout()
  const phase = { spawned: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, spawnCode: 1, afterSpawn: () => { phase.spawned = true },
    failRun: argv => phase.spawned && argv.join(' ').includes('worktree remove --force /par.verify') ? { exitCode: 1, stderr: 'error: removal blocked' } : undefined })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  const result = await call.answer
  expect(isRefusal(result)).toBe(false)
  expect(await call.text()).toContain('worktree left at /par.verify')
  expect(await call.text()).toContain('error: removal blocked')
})

for (const [when, isAfter, wrong] of [['after', true, 'changed tree'], ['before', false, 'does not hold']] as const) {
  // contract: a tree that cannot be read around the gate's commands answers that it could not be read, never a change or a mismatch, and is never red
  test(`a tree read fault ${when} the commands answers could not be read`, async (_$, on) => {
    const live = gatedCheckout()
    const phase = { spawned: false }
    const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: () => { phase.spawned = true },
      failRun: argv => phase.spawned === isAfter && argv.includes('write-tree') && argv.includes('/par.verify') ? { exitCode: 128, stderr: 'fatal: index file corrupt' } : undefined })
    await seedDelegatedChild(world)
    const call = startMerge(world, ['a'])
    await call.answer
    const text = await call.text()
    expect(text).toContain('the tree at /par.verify could not be read (')
    expect(text).toContain('fatal: index file corrupt')
    expect(text).toContain('nothing counts')
    expect(text).not.toContain(wrong)
    expect(text).not.toContain('Send this to')
    expect(live.graph?.refs.par).toBe('p1')
  })
}

// contract: a config read that fails with the path present reads as unreadable with its error, never missing, in the gate
test('a failed config read in the gate answers unreadable, never missing', async (_$, on) => {
  const live = gatedCheckout()
  const phase = { isGate: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions,
    beforeRun: argv => { if (argv.includes(`${mergeA}^{tree}`)) phase.isGate = true },
    failRun: argv => phase.isGate && argv.includes('cat-file') && argv.at(-1)?.endsWith(':.claude/working-agreement.json') ? { exitCode: 128, stderr: 'fatal: unable to read 0123abcd' } : undefined })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await call.answer
  const text = await call.text()
  expect(text).toContain('Verify config unreadable — `fatal: unable to read 0123abcd`; check `git cat-file -p ')
  expect(text).not.toContain('no verify command configured')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a failed config read in a unit's own Verify reads as unreadable with its error, never missing
test('a failed config read in the unit\'s Verify answers unreadable, never missing', async ($, on) => {
  const file = JSON.stringify({ always: [['check']] })
  createWorld(on, { ...buildChangedCheckout() }, { verifyFile: file, approvedConfig: file,
    failRun: argv => argv.includes('cat-file') && argv.at(-1)?.endsWith(':.claude/working-agreement.json') ? { exitCode: 128, stderr: 'fatal: unable to read 0123abcd' } : undefined })
  const result = String((await $.tool.call({ tool: 'mcp__working-agreement__verify' } as never)).result ?? '')
  expect(result).toContain('Verify config unreadable — `fatal: unable to read 0123abcd`; check `git cat-file -p ')
  expect(result).not.toContain('no verify command configured')
})

for (const [name, jobs, timeoutMinutes, line] of [
  ['fails', ciError, 30, `CI state unknown (${ciLookupError}), ran anyway`],
  ['runs out its wait', [{ status: 'in_progress', labels: ['home'] }], 0.01, 'CI still running when the 0.01 min wait ran out, ran anyway'],
] as const) {
  // contract: a gate whose CI lookup fails or whose CI wait runs out leads its answer with that line, ran anyway once a command started
  test(`a gate whose CI lookup ${name} leads with the CI line`, async (_$, on) => {
    const config = ciConfig(timeoutMinutes)
    const live = gatedCheckout(git => git, config)
    const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config, actionsJobs: jobs as Options['actionsJobs'] })
    await seedDelegatedChild(world)
    const call = startMerge(world, ['a'])
    await settleByClock(world, call, 100)
    expect(await call.text()).toContain(`The last gate for par ended: ${line}`)
    expect(countCommands(world)).toBe(1)
  })
}

// contract: a CI line says ran anyway only when a command then started
test('a gate whose CI lookup fails and that runs no command leaves out ran anyway', async (_$, on) => {
  const config = ciConfig()
  const live = gatedCheckout(git => git, config)
  const world = createWorld(on, live, { session: coordinator, verifyFile: config, approvedConfig: config, actionsJobs: ciError,
    failRun: argv => argv.join(' ').includes('worktree add --detach /par.verify') ? { exitCode: 128, stderr: 'fatal: cannot add' } : undefined })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await call.answer
  const text = await call.text()
  expect(text).toContain(`CI state unknown (${ciLookupError})`)
  expect(text).not.toContain('ran anyway')
  expect(countCommands(world)).toBe(0)
})

// contract: a red top whose gate saw an unknown CI state keeps that line through its bisection
test('a red top keeps its CI line through the bisection', async (_$, on) => {
  const config = ciConfig()
  const { live, options } = twoChildren([mergeB])
  live.graph = gatedCheckout(git => git, config).graph
  // why: only the top gate sees the unknown CI state, so the line the answer keeps can only be the top's.
  const held: Options = { ...options, verifyFile: config, approvedConfig: config, actionsJobs: ciError }
  held.afterSpawn = () => { held.actionsJobs = [] }
  const world = createWorld(on, live, held)
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  await call.answer
  const text = await call.text()
  expect(text).toContain(`The last gate for par ended: CI state unknown (${ciLookupError}), ran anyway.\n`)
  expect(text.split('CI state unknown')).toHaveLength(2)
  expect(text).toContain('Bisected: Verify passed with the children before b and failed once it was added')
  expect(live.graph?.refs.par).toBe(mergeA)
})

// contract: a config is missing only when a listing of the tree git completed has no config path; a failed listing reads as unreadable
test('a config is missing only from a completed tree listing without its path', async (_$, on) => {
  const listing = { fails: false }
  const world = createWorld(on, delegationCheckout(), { session: coordinator,
    failRun: argv => listing.fails && argv.includes('ls-tree') ? { exitCode: 128, stderr: 'fatal: bad object' } : undefined })
  await world.ready
  const port = createTestPort(world)
  expect(await readVerifyConfig(port, 'p1')).toEqual({ kind: 'missing', fact: 'no verify command configured' })
  listing.fails = true
  const unreadable = await readVerifyConfig(port, 'p1')
  expect(unreadable.kind).toBe('unreadable')
  expect(unreadable.kind === 'unreadable' && unreadable.fact).toContain('listing the tree failed too: fatal: bad object')
})

// contract: a gate whose evidence write fails says so with the error, so the failed write is never silent, and the recall finds no pass and queues the gate again
test('a gate whose evidence write fails says so', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, renameFails: target => target.startsWith(`${records}/v/`) })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  await call.answer
  expect(await call.text()).toContain('The gate evidence of tree ')
  expect(await call.text()).toContain('was not written (')
  expect(await call.text()).toContain('gate queued for par')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: every gate of a bisection whose evidence write failed is named in the answer, the top's as well as a red prefix's
test('a bisection names the failed evidence write of the top and of the red prefix', async (_$, on) => {
  const { live, options } = twoChildren([mergeA, mergeB])
  const world = createWorld(on, live, { ...options, renameFails: target => target.startsWith(`${records}/v/`) })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  const result = await call.answer
  const text = await call.text()
  expect(text.split(/evidence was not written|gate evidence of tree \S+ was not written/)).toHaveLength(3)
  expect(text.split('The gate evidence of tree ')).toHaveLength(3)
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Bisected: Verify failed with only a')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a recall whose parent move exits nonzero, after a fresh gate pass, with the parent read back at its tip is unknown, since the write may have landed, and the consumed outcome names the run and its log
test('a recall whose parent move fails after a fresh pass is unknown, naming the run and its log', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions,
    failRun: argv => argv.includes('update-ref') && argv.includes('refs/heads/par') ? { exitCode: 128, stderr: 'fatal: cannot lock ref \'refs/heads/par\'' } : undefined })
  await seedDelegatedChild(world)
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect('isUnknown' in result).toBe(true)
  expect(text).toContain('(exit 128: fatal: cannot lock ref \'refs/heads/par\'), and par now points at p1, which proves nothing about the write, so whether a was merged is unknown')
  expect(text).toMatch(/Verify \S+ passed on tree \S+; log: \S+\.log/)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate whose cleanup cannot establish that its worktree is gone settles unknown, naming that check, and nothing moves
test('a gate cleanup it cannot establish settles unknown, naming its check', async (_$, on) => {
  const live = gatedCheckout()
  const phase = { spawned: false }
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, afterSpawn: () => { phase.spawned = true },
    failRun: argv => !phase.spawned ? undefined
      : argv.join(' ').includes('worktree remove --force /par.verify') ? { exitCode: 1, stderr: 'error: removal blocked' }
        : argv.join(' ').includes('worktree list --porcelain') ? { exitCode: 128, stderr: 'fatal: cannot list' } : undefined })
  await seedDelegatedChild(world)
  const result = await startMerge(world, ['a']).answer
  expect('isUnknown' in result).toBe(true)
  expect(readGateFile(world)?.outcome?.text).toContain('What the gate left is unknown: check git worktree list')
  expect(live.graph?.refs.par).toBe('p1')
})


/**
 * Counts the spawns of one gate command.
 * @param world - The world.
 * @param name - The command.
 * @returns How many ran.
 */
const countSpawns = (world: World, name: string): number => world.runs.filter(run => run.startsWith(`["${name}"`)).length

/**
 * Builds a world of one delegated child whose gate runs two commands.
 * @param on - The test's hook registration.
 * @param options - Overrides, such as the spawn's exit code or a hook on a process call.
 * @returns The world and its checkout.
 */
async function twoCommandGate(on: Parameters<typeof createWorld>[0], options: Options = {}): Promise<{ world: World; live: ReturnType<typeof gatedCheckout> }> {
  const live = gatedCheckout(git => git, twoCommands)
  const world = createWorld(on, live, { session: coordinator, verifyFile: twoCommands, approvedConfig: twoCommands, ...options })
  await seedDelegatedChild(world)
  return { world, live }
}

/**
 * Tells the first command's log close, which comes after its spawn returns and before the second command spawns.
 * @param argv - The process call.
 * @returns Whether it closes a command's log.
 */
const isLogClose = (argv: string[]): boolean => argv[0] === 'sh' && argv[3] === 'verify-log'

// contract: a gate whose first command passes and whose second exits non-zero is red, names the culprit and ran both
test('a gate whose second command fails is red naming the culprit after both ran', async (_$, on) => {
  const spawns = { count: 0 }
  const { world, live } = await twoCommandGate(on, { spawnCode: () => (spawns.count += 1) === 1 ? 0 : 1 })
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Verify failed on tree')
  expect(text).toContain('["./check"]')
  expect(text).toContain('Send this to a\'s unit')
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 1])
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate whose first command exits non-zero is red, names the culprit and never spawns the next command
test('a gate whose first command fails is red and never spawns the second', async (_$, on) => {
  const { world, live } = await twoCommandGate(on, { spawnCode: 1 })
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Verify failed on tree')
  expect(text).toContain('["./lint"]')
  expect(text).toContain('Send this to a\'s unit')
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 0])
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a lock lost after the gate's first command passed and before its second spawns is a stop saying the commands were stopped, naming the log and no child
test('a lock lost between two gate commands is a stop naming the log', async (_$, on) => {
  const kill = { isFired: false }
  const holder: { world?: World } = {}
  const { world, live } = await twoCommandGate(on, { beforeRun: argv => {
    if (kill.isFired || !isLogClose(argv) || !holder.world) return undefined
    kill.isFired = holder.world.hostLocks.kill(lock, 'sid/')
    return holder.world.clock.settle()
  } })
  holder.world = world
  const call = startMerge(world, ['a'])
  await settleByClock(world, call)
  const text = await call.text()
  expect(kill.isFired).toBe(true)
  expect(text).toMatch(/Verify lock lost: .* while the commands ran\b.*; log: \S+\.log/)
  expectNoCulprit(text)
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 0])
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate command whose log cannot be closed after its spawn leaves the gate unfinished: an unknown outcome naming the log and the worktree check, and no child
test('a gate command whose log cannot be closed is an unfinished call naming the log', async (_$, on) => {
  const { world, live } = await twoCommandGate(on, { failRun: argv => isLogClose(argv) ? { exitCode: 1, stderr: 'cannot write log' } : undefined })
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(text).toMatch(/the gate did not finish \(cannot write log\); log: \S+\.log/)
  expect('isUnknown' in result).toBe(true)
  expect(text).toMatch(/What the gate left is unknown: check git worktree list and \S+\.log/)
  expectNoCulprit(text)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate command that reaches the gate's deadline judges nothing: the gate is not verified, names no child, writes no evidence, moves nothing and allows one more call for the stack
test('a gate command that reaches the gate deadline is not verified and names no child', async (_$, on) => {
  const { world, live } = await twoCommandGate(on, { spawnGate: new Promise<void>(() => {}) })
  const evidence = readEvidencePaths(world)
  const call = startMerge(world, ['a'])
  const result = await settleByClock(world, call)
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(readGateFile(world)?.outcome?.end).toBe('not verified')
  expect(text).toContain('["./lint"] hit the gate deadline')
  expect(text).toMatch(/; log: \S+\.log/)
  expectNoCulprit(text)
  expectOneRecall(text)
  expect(readEvidencePaths(world)).toEqual(evidence)
  expect(countSpawns(world, './check')).toBe(0)
  expect(live.graph?.refs.par).toBe('p1')
})

/**
 * Lists the Verify evidence files the world holds, so a test can tell that a gate wrote none.
 * @param world - The world.
 * @returns Their paths, sorted.
 */
const readEvidencePaths = (world: World): string[] => [...world.files.keys()].filter(path => path.startsWith(`${records}/v/`)).sort()

/**
 * Asserts an answer that allows the coordinator one more merge_child call for the stack and sends a second not-verified outcome to the user.
 * @param text - The answer's text.
 */
function expectOneRecall(text: string): void {
  expect(text).toContain('call merge_child again once with')
  expect(text).toContain('a second not-verified outcome goes to the user')
}

// contract: a gate command that exits 75 failed only on per-test timeouts: the gate is not verified, names the command, the runner's timed-out tests, the load and the log, names no child, writes no evidence, moves nothing and allows one more call
test('a gate command that exits 75 is not verified, naming the timed-out tests and no child', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: coordinator, ...gateOptions, spawnCode: 75, spawnOutput: timedOutTail })
  await seedDelegatedChild(world)
  const evidence = readEvidencePaths(world)
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(readGateFile(world)?.outcome?.end).toBe('not verified')
  expect(text).toContain('["./check"] exited 75: only per-test timeouts failed')
  expect(text).toContain('Timed out: tests/a.test.ts › a slow test')
  expect(text).toContain('1-minute load 6.43')
  expect(text).toMatch(/\S+\.log/)
  expectNoCulprit(text)
  expectOneRecall(text)
  expect(readEvidencePaths(world)).toEqual(evidence)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a stack whose top gate exits 75 runs no bisection: it names no child, moves nothing and allows one more call
test('a stack whose top gate exits 75 runs no bisection', async (_$, on) => {
  const { live, options } = twoChildren()
  const world = createWorld(on, live, { ...options, spawnCode: 75, spawnOutput: timedOutTail })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  await call.answer
  const text = await call.text()
  expect(readGateFile(world)?.outcome?.end).toBe('not verified')
  expectNoCulprit(text)
  expectOneRecall(text)
  expect(countCommands(world)).toBe(1)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a red top whose prefix exits 75 names no child: the prefix judged nothing, so the answer names both gates, moves nothing and allows one more call
test('a red top whose prefix exits 75 names no child', async (_$, on) => {
  const { live, options } = twoChildren()
  const spawnCode = (): number => live.worktrees?.['/par.verify']?.head === mergeB ? 1 : 75
  const world = createWorld(on, live, { ...options, spawnCode, spawnOutput: timedOutTail })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  await call.answer
  const text = await call.text()
  expect(readGateFile(world)?.outcome?.end).toBe('not verified')
  expect(text).toContain('Verify failed on tree')
  expect(text).toContain('only per-test timeouts failed')
  expectNoCulprit(text)
  expectOneRecall(text)
  expect(text).toContain('the bisection judged nothing and the top\'s failure stands')
  expect(text).not.toContain('judged none of the children\'s code')
  expect(countCommands(world)).toBe(2)
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a prefix red on another command than the top's names no culprit: neither failure is evidence about the other, so the answer names both failing commands with their tails, moves nothing and has the children gated one at a time
test('a prefix red on another command than the top names no culprit', async (_$, on) => {
  const { live, options } = twoChildren()
  live.graph = gatedCheckout(git => git, twoCommands).graph
  const spawns = { count: 0 }
  // why: the top's ./lint passes and its ./check fails, then the prefix's ./lint fails, so the two reds are on different commands.
  const spawnCode = (): number => (spawns.count += 1) === 1 ? 0 : 1
  const world = createWorld(on, live, { ...options, verifyFile: twoCommands, approvedConfig: twoCommands, spawnCode })
  await seedTwoChildren(world)
  const call = startMerge(world, ['a', 'b'])
  await call.answer
  const text = await call.text()
  expect(text).toContain('["./check"]')
  expect(text).toContain('["./lint"]')
  expect(text.split('check: 1 failing')).toHaveLength(3)
  expect(text).toContain('failed on another command than the top')
  expectNoCulprit(text)
  expect(text).not.toContain('again once')
  expect(text).toContain('so neither failure is evidence about the other; this gate did not move par: the top\'s failure stands, so gate the children one at a time, each with its own merge_child call, to find the culprit.')
  expect(text).not.toContain('call merge_child again')
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([2, 1])
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a gate command that ends with no exit code and no signal judges nothing: it names no child and says nothing counts
test('a gate command that ends with no exit code names no child', async (_$, on) => {
  const { world, live } = await twoCommandGate(on, { spawnCode: null })
  const call = startMerge(world, ['a'])
  await call.answer
  const text = await call.text()
  expect(text).toContain('nothing counts')
  expectNoCulprit(text)
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 0])
  expect(live.graph?.refs.par).toBe('p1')
})

for (const end of ['signal', 'timeout'] as const) {
  // contract: a gate whose worktree add a signal or a timeout ended answers the gate's own unknown effect and still removes the worktree it may have added
  test(`a gate whose worktree add a ${end} ended is unknown and cleans up`, async (_$, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions,
      failRun: argv => argv.join(' ').includes('worktree add --detach /par.verify') ? end === 'signal' ? { signal: 'SIGKILL' } : { isHung: true } : undefined })
    await seedDelegatedChild(world)
    const call = startMerge(world, ['a'])
    const result = await settleByClock(world, call, 1000)
    const text = await call.text()
    expect('isUnknown' in result).toBe(true)
    expect(text).toContain('the gate did not finish (')
    expect(text).toContain(end === 'signal' ? 'SIGKILL' : 'timed out')
    expect(world.runs.some(run => run.includes('worktree remove --force /par.verify'))).toBe(true)
    expect(countCommands(world)).toBe(0)
    expect(live.graph?.refs.par).toBe('p1')
  })
}
