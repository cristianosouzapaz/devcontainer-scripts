import { expect } from 'claude-code/testing'

import { mergeChildren } from '../../hooks/core/child-merge'
import { tickMergeGates } from '../../hooks/core/gate-runner'
import { tickGateRuns } from '../../.claude-plugin/types/working-agreement/hooks/core/gate-runs'
import { hostLockPath } from '../../.claude-plugin/types/working-agreement/hooks/core/record-paths'
import { isStopped, stop, unknown } from '../../hooks/domain/outcome'
import type { Result } from '../../hooks/lib/result'
import type { GateRunRecord } from '../../types'
import { coordinator } from '../support/builders'
import { buildCorePort } from '../support/core-noun'
import { seedVerifyHolder } from '../support/helpers'
import { driveDirectGate, readGateFile, readRecall } from '../support/gates'
import { test } from '../support/kit'
import { gatedCheckout, gateOptions, seedDelegatedChild, seedTwoChildren, tipA, tipB, twoChildren } from '../support/parallel-worktrees'
import { common, configBlob, createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'

/** A merge_child call made through a direct port: its answer, and its text once settled. */
interface Call { answer: Promise<Result<string>>; text: () => Promise<string> }

/** The host's Verify lock, which a gate holds while its commands run. */
const lock = hostLockPath(common, 'verify')
/** How long a gate waits in the queue, and its commands run, under a config that sets no timeout. */
const gateDeadlineMs = 30 * 60000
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
 * Runs the coordinator's tick, then the core's, which the kit does not load beside the layer, and lets what they started go as far as it
 * can with the clock still.
 * @param world - The world.
 * @returns Once the gate's run waits for the clock or for the row.
 */
async function tickBoth(world: World): Promise<void> {
  await tickMergeGates(createTestPort(world))
  await tickGateRuns(buildCorePort(world))
  await world.clock.settle()
}

/**
 * Starts merge_child through a direct port of the world's coordinator session and, when it queues a gate, runs the gate through that
 * port's tick: a passing gate, or a red one with a green prefix, is answered by the recall with the children its outcome names; any
 * other outcome is answered as the outcome, a stop for a red or unverified gate and unknown for one that did not finish.
 * @param world - The world.
 * @param children - The children, stacked in order, each given at its tip.
 * @param during - What happens while the top's run is under way, before the gate's driver moves the clock.
 * @returns The call and its text once settled.
 */
function startMerge(world: World, children: ('a' | 'b')[], during?: () => unknown): Call {
  const port = createTestPort(world)
  const { signal } = new AbortController()
  const answer = (async (): Promise<Result<string>> => {
    const first = await mergeChildren(port, children.map(branch => ({ branch, tip: branch === 'a' ? tipA : tipB })), signal)
    if (!first.isOk || !first.value.includes('gate queued for')) return first
    if (during) {
      await tickBoth(world)
      await during()
    }
    const outcome = (await driveDirectGate(world, port))?.outcome
    if (!outcome) return unknown('the gate did not settle', 'plan')
    const recall = readRecall(outcome.text)
    if (recall.length && outcome.end !== 'unknown') return mergeChildren(port, recall, signal)
    return outcome.end === 'unknown' ? unknown(outcome.text, 'plan') : stop(outcome.text)
  })()
  return { answer, text: async () => { const result = await answer; return result.isOk ? result.value : result.error } }
}

/**
 * Settles the pending gate's run as the core leaves one it refused, before its commands could run.
 * @param world - The world.
 * @param why - Why the core refused it, which is also the run's text.
 * @throws When the gate has no run.
 */
function refuseRun(world: World, why: string): void {
  const path = `${records}/gates/${encodeURIComponent(readGateFile(world)?.runId ?? '')}.json`
  const text = world.files.get(path)
  if (text === undefined) throw new Error('the gate has no run to settle')
  const settled: GateRunRecord['settled'] = { end: { kind: 'refused', why }, effect: { kind: 'none' }, evidenceUnwritten: [], text: why, commands: [], ci: null, slot: null, start: 'none' }
  world.files.set(path, JSON.stringify({ ...JSON.parse(text) as GateRunRecord, state: 'settled', settled, settledAt: world.clock.now() }))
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
 * Asserts an answer that allows the coordinator one more merge_child call for the stack and sends a second not-verified outcome to the user.
 * @param text - The answer's text.
 */
function expectOneRecall(text: string): void {
  expect(text).toContain('call merge_child again once with')
  expect(text).toContain('a second not-verified outcome goes to the user')
}

/**
 * Counts the spawns of one gate command.
 * @param world - The world.
 * @param name - The command.
 * @returns How many ran.
 */
const countSpawns = (world: World, name: string): number => world.runs.filter(run => run.startsWith(`["${name}"`)).length

/**
 * Counts the gate commands the world spawned.
 * @param world - The world.
 * @returns How many ran.
 */
const countCommands = (world: World): number => countSpawns(world, './check')

/**
 * Builds a world of one delegated child whose gate runs two commands.
 * @param on - The test's hook registration.
 * @param options - Overrides, such as the spawn's exit code.
 * @returns The world and its checkout.
 */
async function twoCommandGate(on: Parameters<typeof createWorld>[0], options: Options = {}): Promise<{ world: World; live: ReturnType<typeof gatedCheckout> }> {
  const live = gatedCheckout(git => git, twoCommands)
  const world = createWorld(on, live, { session: coordinator, verifyFile: twoCommands, approvedConfig: twoCommands, ...options })
  await seedDelegatedChild(world)
  return { world, live }
}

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
    return () => world.hostLocks.kill(lock, 'sid/')
  }, 'Verify lock lost before any command ran'],
  ['a queue timeout', (world: World) => { seedVerifyHolder(world); return () => world.clock.advance(gateDeadlineMs) }, 'timed out after 30 min in the queue'],
  ['a queue that could not be joined', (_world: World, options: Options) => {
    options.failRun = argv => argv[0] === 'mkdir' && argv.at(-1)?.endsWith('/working-agreement/locks') ? { exitCode: 1, stderr: 'mkdir: cannot create directory: Read-only file system' } : undefined
    return undefined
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
    const call = startMerge(world, ['a', 'b'], arrange(world, gated))
    await call.answer
    expect(readGateFile(world)?.outcome?.end).toBe('not verified')
    expect(await call.text()).toContain(expected)
    expectNoCulprit(await call.text())
    expect(await call.text()).not.toContain('again once')
    expect(countCommands(world)).toBe(0)
    expect(live.graph?.refs.par).toBe('p1')
  })
}

// contract: a top whose run the core refused names no child: the outcome carries the run's words, runs no prefix, moves nothing and offers the same call again with no limit
test('a stack whose top the core refused names no child', async (_$, on) => {
  const { live, options } = twoChildren()
  const world = createWorld(on, live, options)
  await seedTwoChildren(world)
  const port = createTestPort(world)
  const why = 'Verify of the merged tree timed out after 30 min in the queue'
  await mergeChildren(port, [{ branch: 'a', tip: tipA }, { branch: 'b', tip: tipB }], new AbortController().signal)
  await tickMergeGates(port)
  refuseRun(world, why)
  const outcome = (await driveDirectGate(world, port))?.outcome
  expect(outcome).toMatchObject({ end: 'not verified', text: `${why}\nNothing was merged: this gate did not move par; call merge_child again with a@${tipA}, b@${tipB}.` })
  expect(countCommands(world)).toBe(0)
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
  const call = startMerge(world, ['a', 'b'], async () => {
    // why: the top is red by now, so this tick starts the prefix, whose command then waits on the spawn gate under the lock.
    await tickBoth(world)
    expect(countCommands(world), 'the prefix gate\'s command did not start').toBe(2)
    expect(world.hostLocks.kill(lock, 'sid/'), 'no Verify lock ticket of this session to kill').toBe(true)
  })
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Verify failed on tree')
  expect(text).toContain('Verify lock lost')
  expect(text).toContain('no culprit could be named; this gate did not move par')
  expect(text).not.toContain('Send this to')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: a top the core did not verify although its command ran, as one a signal from outside ended, is no red: the outcome carries the run's words, names no child, runs no prefix and moves nothing
test('a stack whose top a signal ended names no child and runs no prefix', async (_$, on) => {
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
    expect(await call.text()).toContain(`The last gate for par ended: ${line}`)
    expect(countCommands(world)).toBe(1)
  })
}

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

// contract: an outcome names each tree whose evidence the core could not write, with the error, and the recall finds no pass on that tree and queues the gate again
test('a gate whose evidence was not written says so, and its recall queues the gate again', async (_$, on) => {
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

// contract: a gate whose run leaves its effect unknown settles unknown whatever its commands said, naming the run's check, and nothing moves
test('a gate whose run left an unknown effect settles unknown, naming its check', async (_$, on) => {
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

// contract: a single child whose gate is red on its second command is the culprit: a stop that names the command and the child's unit and moves nothing
test('a gate red on its second command names the culprit', async (_$, on) => {
  const spawns = { count: 0 }
  const { world, live } = await twoCommandGate(on, { spawnCode: () => (spawns.count += 1) === 1 ? 0 : 1 })
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Verify failed on tree')
  expect(text).toContain('["./check"]')
  expect(text).toContain('Send this to a\'s unit')
  expect(live.graph?.refs.par).toBe('p1')
})

// contract: the top's run is asked for with every command to run, so one red on its first command still runs the next, and the outcome names the culprit
test('a top gate red on its first command still runs the second and names the culprit', async (_$, on) => {
  const { world, live } = await twoCommandGate(on, { spawnCode: 1 })
  const call = startMerge(world, ['a'])
  const result = await call.answer
  const text = await call.text()
  expect(isStopped(result)).toBe(true)
  expect(text).toContain('Verify failed on tree')
  expect(text).toContain('["./lint"]')
  expect(text).toContain('Send this to a\'s unit')
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 1])
  expect(live.graph?.refs.par).toBe('p1')
})

for (const [end, options, during] of [
  ['reaches the gate deadline', { spawnGate: new Promise<void>(() => {}) }, (world: World) => world.clock.advance(gateDeadlineMs)],
  ['exits 75', { spawnCode: 75, spawnOutput: timedOutTail }, undefined],
] as const) {
  // contract: a gate whose command reached the deadline or exited 75 judged nothing: its outcome is not verified, names no child, moves nothing and allows one more merge_child call
  test(`a gate command that ${end} names no child and may be called once more`, async (_$, on) => {
    const live = gatedCheckout()
    const world = createWorld(on, live, { session: coordinator, ...gateOptions, ...options })
    await seedDelegatedChild(world)
    const call = startMerge(world, ['a'], during && (() => during(world)))
    const result = await call.answer
    const text = await call.text()
    expect(isStopped(result)).toBe(true)
    expect(readGateFile(world)?.outcome?.end).toBe('not verified')
    expectNoCulprit(text)
    expectOneRecall(text)
    expect(live.graph?.refs.par).toBe('p1')
  })
}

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
  expect(text).toContain('exited 75; its last lines say why')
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
