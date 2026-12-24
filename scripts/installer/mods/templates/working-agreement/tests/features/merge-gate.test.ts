import { expect } from 'claude-code/testing'

import type { EnginePort } from '../../hooks/core/engine-port'
import { enqueueRun, readTreeVerdict, tickGateRuns } from '../../hooks/core/gate-runs'
import { hostLockPath } from '../../hooks/core/record-paths'
import { readVerifyConfig } from '../../hooks/core/verify-config'
import type { GateRunEnqueue, GateRunSettled } from '../../types'
import { buildChangedCheckout, coordinator, noFlow } from '../support/builders'
import { driveGateRun } from '../support/gate-runs'
import { test } from '../support/kit'
import { delegationCheckout, gatedCheckout, gateOptions, tipA } from '../support/parallel-worktrees'
import { common, createGate, createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'

/** The host's Verify lock, which a gate holds while its commands run. */
const lock = hostLockPath(common, 'verify')
/** The gate of child `a`'s tip over `par`'s, asked for as the top of a stack: every command runs whatever an earlier one ended with. */
const request: GateRunEnqueue = { key: 'g1:0', target: tipA, base: 'p1', root: '/par', origin: { branch: 'a', issues: [2] }, isFailSlow: true }
/** How long a gate's commands have from their start, under a config that sets no timeout. */
const gateDeadlineMs = 30 * 60000
/** What gh prints when the CI lookup hits GitHub's rate limit. */
const ciError = 'gh: API rate limit exceeded (HTTP 403)'
/** The CI line of a gate whose CI lookup failed, with the rate-limit classification the lookup makes before it gives up. */
const ciLine = `CI state unknown (rate limited, retry later: ${ciError})`
/** What the Mods runner prints as its last lines when its only failures are timeouts. */
const timedOutTail = 'Timed out: tests/a.test.ts › a slow test\nMod tests failed only on timeouts, 1-minute load 6.43: exit 75, nothing about the code is judged'
/** A gate config of two commands, so the gate's loop runs past its first command. */
const twoCommands = JSON.stringify({ always: [['./lint'], ['./check']] })
/** A worktree an earlier gate left at the gate's path. */
const leftWorktree = { '/par.verify': { branch: 'HEAD', head: 'p1' } }

/**
 * Builds a gate config that waits for CI on the home runner.
 * @returns The config text.
 */
const ciConfig = (): string => JSON.stringify({ always: [['./check']], waitForCiLabels: ['home'] })

/**
 * Enqueues the gate and runs it as far as it goes with the clock still, so a row can act on a gate under way; settleGate then finishes
 * that same run, since its key answers it again.
 * @param world - The world.
 * @param port - The direct port whose load runs the gate.
 * @returns Once the gate waits for the clock or for the row.
 */
async function startGate(world: World, port: EnginePort): Promise<void> {
  await enqueueRun(port, request)
  await tickGateRuns(port)
  await world.clock.settle()
}

/**
 * Runs the gate to its end.
 * @param world - The world.
 * @param port - The direct port whose load runs the gate.
 * @returns Its outcome as op 2 reads it.
 * @throws When the gate never settled.
 */
async function settleGate(world: World, port: EnginePort = createTestPort(world)): Promise<GateRunSettled> {
  const read = await driveGateRun(world, port, request)
  if (read.kind !== 'settled') throw new Error(`the gate did not settle: ${JSON.stringify(read)}`)
  return read.run
}

/**
 * Counts the spawns of one gate command.
 * @param world - The world.
 * @param name - The command.
 * @returns How many ran.
 */
const countSpawns = (world: World, name = './check'): number => world.runs.filter(run => run.startsWith(`["${name}"`)).length

/**
 * Builds a world whose gate runs two commands.
 * @param on - The test's hook registration.
 * @param options - Overrides, such as the spawn's exit code or a hook on a process call.
 * @returns The world.
 */
const createTwoCommandWorld = (on: Parameters<typeof createWorld>[0], options: Options = {}): World =>
  createWorld(on, gatedCheckout(git => git, twoCommands), { session: noFlow, verifyFile: twoCommands, approvedConfig: twoCommands, ...options })

/**
 * Tells a gate command's log close, which comes after its spawn returns and before the next command spawns.
 * @param argv - The process call.
 * @returns Whether it closes a command's log.
 */
const isLogClose = (argv: string[]): boolean => argv[0] === 'sh' && argv[3] === 'verify-log'

/**
 * Lists the Verify evidence files the world holds, so a test can tell that a gate wrote none.
 * @param world - The world.
 * @returns Their paths.
 */
const readEvidencePaths = (world: World): string[] => [...world.files.keys()].filter(path => path.startsWith(`${records}/v/`))

// contract: a gate whose lock is lost after its checkout and before its first spawn says no command ran and cites no log, never that its commands were stopped while they ran, and leaves its worktree to the next holder
test('a gate whose lock is lost before its first spawn says no command ran', async (_$, on) => {
  const kill = { isFired: false }
  const world: World = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, beforeRun: argv => {
    if (kill.isFired || !argv.includes('worktree') || !argv.includes('add')) return undefined
    kill.isFired = world.hostLocks.kill(lock, 'sid/')
    // why: the checkout comes after the grant and before the spawn, and it lasts a second more, so the gate has heard of the loss once it ends.
    return world.clock.sleep(1000)
  } })
  const run = await settleGate(world)
  expect(kill.isFired).toBe(true)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, effect: { kind: 'changed' }, start: 'none' })
  expect(run.text).toContain('worktree left at /par.verify')
  expect(run.text).toContain('Verify lock lost before any command ran: the host process holding it ended, so nothing ran')
  expect(run.text).not.toContain('while the commands ran')
  expect(run.text).not.toContain('/working-agreement/runs/')
  expect(countSpawns(world)).toBe(0)
})

// contract: a gate whose first command's spawn rejects its first pull is not verified with no command started: it cites no log, runs no group kill, and its CI line does not say ran anyway
test('a gate whose spawn cannot start says no command started, cites no log and runs no group kill', async (_$, on) => {
  const config = ciConfig()
  const world = createWorld(on, gatedCheckout(git => git, config), { session: noFlow, verifyFile: config, approvedConfig: config, actionsJobs: ciError, spawnStart: 'fork-fails' })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, start: 'none', ci: ciLine })
  expect(run.text).toContain('the gate did not finish (fork failed: resource temporarily unavailable); no command started')
  expect(run.text).not.toContain('/working-agreement/runs/')
  expect(world.runs.some(command => command.includes('verify-kill'))).toBe(false)
})

// contract: a gate whose lock is lost between the spawn and the start token is not verified, never refused, with whether a command started unknown, its log if it exists, the worktree an earlier gate left, and a CI line that does not claim a run
test('a gate whose lock is lost before its start token is not verified with an unknown start', async (_$, on) => {
  const config = ciConfig()
  const live = gatedCheckout(git => git, config)
  live.worktrees = { ...live.worktrees, ...leftWorktree }
  const world = createWorld(on, live, { session: noFlow, verifyFile: config, approvedConfig: config, actionsJobs: ciError, holdStart: new Promise(() => {}) })
  const port = createTestPort(world)
  await startGate(world, port)
  expect(world.hostLocks.kill(lock, 'sid/')).toBe(true)
  const run = await settleGate(world, port)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, start: 'unknown', ci: `${ciLine}, whether a command then ran is unknown`,
    effect: { kind: 'unknown', check: expect.stringMatching(/^git worktree list and \S+\.log$/) } })
  expect(run.text).toContain('whether a command started is unknown; log, if it exists: ')
  expect(run.text).toContain('this gate removed the worktree an earlier gate left at /par.verify')
})

// contract: a gate that throws after its command's start token cites the log, and its CI line says it ran anyway
test('a gate that throws after its start token cites its log and says it ran anyway', async (_$, on) => {
  const config = ciConfig()
  const phase = { isSpawned: false }
  const world = createWorld(on, gatedCheckout(git => git, config), { session: noFlow, verifyFile: config, approvedConfig: config, actionsJobs: ciError, afterSpawn: () => { phase.isSpawned = true } })
  const base = createTestPort(world)
  // why: the first clock read once the command spawned, which times its end, rejects, after the start token was seen.
  const run = await settleGate(world, { ...base, now: async () => {
    if (phase.isSpawned) throw new Error('clock unreadable')
    return base.now()
  } })
  expect(run).toMatchObject({ start: 'started', ci: `${ciLine}, ran anyway` })
  expect(run.text).toMatch(/the gate did not finish \(clock unreadable\); log: \S+\.log/)
})

// contract: a gate that throws after a deadline passed before its start token discloses that whether a command started is unknown, its log if it exists, and the worktree an earlier gate left that it removed, and is never refused
test('a gate that throws on a deadline before its start token discloses the unknown start and the removed worktree', async (_$, on) => {
  const config = JSON.stringify({ always: [['./check']], timeoutMinutes: 0.01 })
  const live = gatedCheckout(git => git, config)
  live.worktrees = { ...live.worktrees, ...leftWorktree }
  const world = createWorld(on, live, { session: noFlow, verifyFile: config, approvedConfig: config, holdStart: new Promise(() => {}) })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, start: 'unknown' })
  expect(run.text).toContain('the gate did not finish (')
  expect(run.text).toContain('; whether a command started is unknown; log, if it exists: ')
  expect(run.text).toContain('this gate removed the worktree an earlier gate left at /par.verify')
})

// contract: a gate whose group kill fails leaves its effect unknown, naming the failed kill and what to check, never only that its commands were stopped
test('a gate whose group kill fails leaves its effect unknown, naming the failed kill', async (_$, on) => {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, spawnGate: new Promise<void>(() => {}),
    failRun: argv => argv[3] === 'verify-kill' ? { exitCode: 1, stderr: 'kill: operation not permitted' } : undefined })
  const port = createTestPort(world)
  await startGate(world, port)
  expect(world.hostLocks.kill(lock, 'sid/')).toBe(true)
  const run = await settleGate(world, port)
  expect(run.effect).toEqual({ kind: 'unknown', check: expect.stringMatching(/^its process group and \S+\.log$/) })
  expect(run.text).toContain('the group kill failed (kill: operation not permitted), so whether its command still runs is unknown')
})

// contract: a gate command ended by a signal from outside is not red: the gate is not verified, names the signal and says nothing counts
test('a gate command ended by a signal is not verified and nothing counts', async (_$, on) => {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, spawnCode: null, spawnSignal: 'SIGKILL' })
  const run = await settleGate(world)
  expect(run.end).toEqual({ kind: 'not-verified', cause: 'other' })
  expect(run.text).toContain('["./check"] ended by signal SIGKILL, so nothing counts')
  expect(countSpawns(world)).toBe(1)
})

// contract: a gate that loses its lock mid-run leaves the worktree at its path to the next holder and says so
test('a gate that loses its lock mid-run does not remove the worktree a later holder uses', async (_$, on) => {
  const live = gatedCheckout()
  const world = createWorld(on, live, { session: noFlow, ...gateOptions, spawnGate: new Promise<void>(() => {}) })
  const port = createTestPort(world)
  await startGate(world, port)
  expect(world.hostLocks.kill(lock, 'sid/')).toBe(true)
  // why: the next holder removes the worktree it finds and checks out its own tree at the same path.
  live.worktrees = { ...live.worktrees, ...leftWorktree }
  const run = await settleGate(world, port)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, effect: { kind: 'changed' } })
  expect(run.text).toContain('worktree left at /par.verify')
  expect(live.worktrees?.['/par.verify']).toEqual(leftWorktree['/par.verify'])
})

// contract: a worktree an earlier gate left that cannot be removed ends the gate before any command runs, naming the worktree left and the error, never as a refusal, which would read as nothing left
test('a failed removal of a worktree an earlier gate left stops before any command runs, naming the worktree left', async (_$, on) => {
  const live = gatedCheckout()
  live.worktrees = { ...live.worktrees, ...leftWorktree }
  const world = createWorld(on, live, { session: noFlow, ...gateOptions,
    failRun: argv => argv.join(' ').includes('worktree remove --force /par.verify') ? { exitCode: 1, stderr: 'error: worktree is locked' } : undefined })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, effect: { kind: 'changed' } })
  expect(run.text).toContain('could not be removed')
  expect(run.text).toContain('worktree left at /par.verify (error: worktree is locked)')
  expect(countSpawns(world)).toBe(0)
  expect(live.worktrees?.['/par.verify']).toEqual(leftWorktree['/par.verify'])
})

// contract: a gate that removed a worktree an earlier gate left and then cannot check its tree out names that removal and is never refused, since the worktree is gone for good
test('a removal of an earlier gate\'s worktree followed by a failed checkout names the removal and is no refusal', async (_$, on) => {
  const live = gatedCheckout()
  live.worktrees = { ...live.worktrees, ...leftWorktree }
  const world = createWorld(on, live, { session: noFlow, ...gateOptions,
    failRun: argv => argv.join(' ').includes('worktree add --detach /par.verify') ? { exitCode: 128, stderr: 'fatal: cannot add' } : undefined })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, effect: { kind: 'changed' } })
  expect(run.text).toContain('cannot check tree')
  expect(run.text).toContain('this gate removed the worktree an earlier gate left at /par.verify')
  expect(countSpawns(world)).toBe(0)
})

// contract: a CI state the wait could not establish survives a later failure the gate catches, so the outcome still carries it
test('a gate that throws after an unknown CI state still carries the CI line', async (_$, on) => {
  const config = ciConfig()
  const world = createWorld(on, gatedCheckout(git => git, config), { session: noFlow, verifyFile: config, approvedConfig: config, actionsJobs: ciError,
    beforeRun: argv => { if (argv.includes('worktree') && argv.includes('add')) throw new Error('worktree add threw') } })
  const run = await settleGate(world)
  expect(run.ci).toBe(ciLine)
  expect(run.text).toContain('the gate did not finish (worktree add threw)')
})

// contract: a gate whose worktree removal fails names the worktree left and the error, and reads as a change even when its commands passed, never as nothing changed
test('a failed worktree removal is named with its error and reads as a change', async (_$, on) => {
  const phase = { isSpawned: false }
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, afterSpawn: () => { phase.isSpawned = true },
    failRun: argv => phase.isSpawned && argv.join(' ').includes('worktree remove --force /par.verify') ? { exitCode: 1, stderr: 'error: removal blocked' } : undefined })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'pass' }, effect: { kind: 'changed' } })
  expect(run.text).toContain('worktree left at /par.verify (error: removal blocked)')
})

for (const [when, isAfter, wrong, end] of [
  ['after', true, 'changed tree', { kind: 'not-verified', cause: 'other' }],
  ['before', false, 'does not hold', { kind: 'refused', why: expect.stringContaining('could not be read') }],
] as const) {
  // contract: a tree that cannot be read around the gate's commands answers that it could not be read, never a change or a mismatch, and is never red: not verified once a command ran, refused before any did
  test(`a tree read fault ${when} the commands answers could not be read`, async (_$, on) => {
    const phase = { isSpawned: false }
    const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, afterSpawn: () => { phase.isSpawned = true },
      failRun: argv => phase.isSpawned === isAfter && argv.includes('write-tree') && argv.includes('/par.verify') ? { exitCode: 128, stderr: 'fatal: index file corrupt' } : undefined })
    const run = await settleGate(world)
    expect(run.end).toEqual(end)
    expect(run.text).toContain('the tree at /par.verify could not be read (')
    expect(run.text).toContain('fatal: index file corrupt')
    expect(run.text).toContain('nothing counts')
    expect(run.text).not.toContain(wrong)
  })
}

// contract: a config read that fails with the path present reads as unreadable with its error, never missing, both in a gate's run and in the verdict op 2 gives its tree
test('a failed config read in the gate answers unreadable, never missing', async (_$, on) => {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions,
    failRun: argv => argv.includes('cat-file') && argv.at(-1)?.endsWith(':.claude/working-agreement.json') ? { exitCode: 128, stderr: 'fatal: unable to read 0123abcd' } : undefined })
  const port = createTestPort(world)
  const refused = { kind: 'refused', why: expect.stringContaining('Verify config unreadable — `fatal: unable to read 0123abcd`; check `git cat-file -p ') }
  expect(await readTreeVerdict(port, { target: tipA, base: 'p1' })).toEqual(refused)
  const run = await settleGate(world, port)
  expect(run.end).toEqual(refused)
  expect(run.text).not.toContain('no verify command configured')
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

// contract: a CI line says ran anyway only when a command then started
test('a gate whose CI lookup fails and that runs no command leaves out ran anyway', async (_$, on) => {
  const config = ciConfig()
  const world = createWorld(on, gatedCheckout(git => git, config), { session: noFlow, verifyFile: config, approvedConfig: config, actionsJobs: ciError,
    failRun: argv => argv.join(' ').includes('worktree add --detach /par.verify') ? { exitCode: 128, stderr: 'fatal: cannot add' } : undefined })
  const run = await settleGate(world)
  expect(run).toMatchObject({ start: 'none', ci: ciLine })
  expect(countSpawns(world)).toBe(0)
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

// contract: a gate whose evidence write fails is a pass that names the tree and the error of the evidence it could not write, and its tree still reads as unverified
test('a gate whose evidence write fails is a pass with that evidence unwritten', async (_$, on) => {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, renameFails: target => target.startsWith(`${records}/v/`) })
  const port = createTestPort(world)
  const run = await settleGate(world, port)
  expect(run.end).toEqual({ kind: 'pass' })
  expect(run.evidenceUnwritten).toEqual([{ tree: expect.any(String), error: expect.stringContaining('rename failed') }])
  expect(await readTreeVerdict(port, { target: tipA, base: 'p1' })).toEqual({ kind: 'unverified' })
})

// contract: a gate whose cleanup cannot establish that its worktree is gone keeps its commands' end and leaves its effect unknown, with what to check
test('a gate cleanup it cannot establish leaves the effect unknown, naming its check', async (_$, on) => {
  const phase = { isSpawned: false }
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, afterSpawn: () => { phase.isSpawned = true },
    failRun: argv => !phase.isSpawned ? undefined
      : argv.join(' ').includes('worktree remove --force /par.verify') ? { exitCode: 1, stderr: 'error: removal blocked' }
        : argv.join(' ').includes('worktree list --porcelain') ? { exitCode: 128, stderr: 'fatal: cannot list' } : undefined })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'pass' }, effect: { kind: 'unknown', check: 'git worktree list' } })
  expect(run.text).toContain('worktree may be left at /par.verify (error: removal blocked; the worktree list could not be read: ')
})

// contract: a gate whose first command passes and whose second exits non-zero is red on the second, names it and ran both
test('a gate whose second command fails is red on it after both ran', async (_$, on) => {
  const spawns = { count: 0 }
  const world = createTwoCommandWorld(on, { spawnCode: () => (spawns.count += 1) === 1 ? 0 : 1 })
  const run = await settleGate(world)
  expect(run.end).toEqual({ kind: 'red', redArgv: ['./check'] })
  expect(run.text).toMatch(/Verify failed on tree \S+: \["\.\/check"\]/)
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 1])
})

// contract: a top gate whose first command exits non-zero is red on that command and still runs the next one
test('a top gate whose first command fails is red on it and still runs the second', async (_$, on) => {
  const world = createTwoCommandWorld(on, { spawnCode: 1 })
  const run = await settleGate(world)
  expect(run.end).toEqual({ kind: 'red', redArgv: ['./lint'] })
  expect(run.text).toMatch(/Verify failed on tree \S+: \["\.\/lint"\]/)
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 1])
})

// contract: a top gate whose red command ends past the gate deadline starts no later command: the gate stays red on that command, and the next one never spawns
test('a top gate whose red command ends past the deadline starts no later command', async (_$, on) => {
  const end = createGate()
  const world: World = createTwoCommandWorld(on, { spawnCode: 1, spawnGate: end.promise, beforeRun: argv => isLogClose(argv) ? world.clock.sleep(14000) : undefined })
  const port = createTestPort(world)
  await startGate(world, port)
  // why: ./lint ends red 12 s short of the deadline and its log close, whose own call times out at 15 s, takes 14 s, so the next command's turn comes past the deadline.
  await world.clock.advance(gateDeadlineMs - 12000)
  end.open()
  const run = await settleGate(world, port)
  expect(run.end).toEqual({ kind: 'red', redArgv: ['./lint'] })
  expect(run.text).toContain('Verify failed on tree')
  expect(run.text).toContain('["./check"] not run: gate deadline passed')
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 0])
})

// contract: a lock lost after the gate's first command passed and before its second spawns is not verified, saying the commands were stopped and naming the log, and the second command never spawns
test('a lock lost between two gate commands says they were stopped, naming the log', async (_$, on) => {
  const kill = { isFired: false }
  const world: World = createTwoCommandWorld(on, { beforeRun: argv => {
    if (kill.isFired || !isLogClose(argv)) return undefined
    kill.isFired = world.hostLocks.kill(lock, 'sid/')
    // why: the log close lasts a second more, so the gate has heard of the loss once it ends.
    return world.clock.sleep(1000)
  } })
  const run = await settleGate(world)
  expect(kill.isFired).toBe(true)
  expect(run.end).toEqual({ kind: 'not-verified', cause: 'other' })
  expect(run.text).toMatch(/Verify lock lost: .* while the commands ran\b.*; log: \S+\.log/)
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 0])
})

// contract: a gate command whose log cannot be closed after its spawn leaves the gate unfinished: not verified, naming the log, with its effect unknown and the worktree and that log to check
test('a gate command whose log cannot be closed leaves the gate unfinished, naming the log', async (_$, on) => {
  const world = createTwoCommandWorld(on, { failRun: argv => isLogClose(argv) ? { exitCode: 1, stderr: 'cannot write log' } : undefined })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'other' }, effect: { kind: 'unknown', check: expect.stringMatching(/^git worktree list and \S+\.log$/) } })
  expect(run.text).toMatch(/the gate did not finish \(cannot write log\); log: \S+\.log/)
})

// contract: a gate command that reaches the gate's deadline judges nothing: the gate is not verified by the deadline, told apart from an exit of 75, carries the slot load and its log, writes no evidence and starts no later command
test('a gate command that reaches the gate deadline is not verified by the deadline', async (_$, on) => {
  const world = createTwoCommandWorld(on, { spawnGate: new Promise<void>(() => {}) })
  const port = createTestPort(world)
  await startGate(world, port)
  await world.clock.advance(gateDeadlineMs)
  const run = await settleGate(world, port)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'deadline' }, slot: expect.stringContaining('working-agreement.verifySlots') })
  expect(run.text).toMatch(/\["\.\/lint"\] hit the gate deadline after 30 min.*; log: \S+\.log/)
  expect(readEvidencePaths(world)).toEqual([])
  expect(countSpawns(world, './check')).toBe(0)
})

// contract: a gate command that exits 75 judged no tree: the gate is not verified by that exit, names the command, says its last lines say why with neither a cause nor the verifySlots advice, shows those lines (the runner's timed-out tests and the load) and the log, and writes no evidence
test('a gate command that exits 75 is not verified, pointing at its last lines', async (_$, on) => {
  const world = createWorld(on, gatedCheckout(), { session: noFlow, ...gateOptions, spawnCode: 75, spawnOutput: timedOutTail })
  const run = await settleGate(world)
  expect(run).toMatchObject({ end: { kind: 'not-verified', cause: 'exit-75' }, slot: null })
  expect(run.text).toContain('["./check"] exited 75; its last lines say why')
  expect(run.text).not.toContain('only per-test timeouts')
  expect(run.text).not.toContain('verifySlots')
  expect(run.text).toContain('Timed out: tests/a.test.ts › a slow test')
  expect(run.text).toContain('1-minute load 6.43')
  expect(run.text).toMatch(/\S+\.log/)
  expect(readEvidencePaths(world)).toEqual([])
})

// contract: a gate command that ends with no exit code and no signal judges nothing: the gate is not verified and says nothing counts, and the top still runs the next command
test('a gate command that ends with no exit code is not verified, and the top runs on', async (_$, on) => {
  const world = createTwoCommandWorld(on, { spawnCode: null })
  const run = await settleGate(world)
  expect(run.end).toEqual({ kind: 'not-verified', cause: 'other' })
  expect(run.text).toContain('nothing counts')
  expect([countSpawns(world, './lint'), countSpawns(world, './check')]).toEqual([1, 1])
})

for (const [end, answer, said] of [['signal', { signal: 'SIGKILL' }, 'SIGKILL'], ['timeout', { isHung: true }, 'timed out']] as const) {
  // contract: a gate whose worktree add a signal or a timeout ended answers the gate's own unknown effect, runs no command and still removes the worktree the add left
  test(`a gate whose worktree add a ${end} ended is unknown and cleans up`, async (_$, on) => {
    const live = gatedCheckout()
    // why: git may have added the worktree before its end, so the add lands here and only its answer is lost.
    const world = createWorld(on, live, { session: noFlow, ...gateOptions, failRun: argv => {
      if (!argv.join(' ').includes('worktree add --detach /par.verify')) return undefined
      live.worktrees = { ...live.worktrees, '/par.verify': { branch: 'HEAD', head: tipA } }
      return answer
    } })
    const run = await settleGate(world)
    expect(run.effect).toEqual({ kind: 'unknown', check: 'git worktree list' })
    expect(run.text).toContain('the gate did not finish (')
    expect(run.text).toContain(said)
    expect(live.worktrees?.['/par.verify']).toBeUndefined()
    expect(countSpawns(world)).toBe(0)
  })
}
