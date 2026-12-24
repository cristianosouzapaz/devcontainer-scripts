import { expect } from 'claude-code/testing'

import { runQueuedCommands } from '../../hooks/core/queued-run'
import type { QueuedEnd, QueuedRun } from '../../hooks/core/queued-run'
import { buildChangedCheckout } from '../support/builders'
import { test } from '../support/kit'
import { common, createTestPort, createWorld } from '../support/world'
import type { Options, World } from '../support/world'

/** A queued run's world, its signals' controllers and how to start the run. */
interface Fixture { world: World; dispatch: AbortController; lost: AbortController; start: (overrides?: Partial<QueuedRun>) => Promise<QueuedEnd> }

const log = `${common}/working-agreement/runs/sid-queued.log`

/**
 * Builds a world and the signals of a held turn, with two commands to run.
 * @param on - The test's hook registration.
 * @param options - World overrides, such as the spawn's exit code.
 * @returns The fixture.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): Fixture {
  const world = createWorld(on, buildChangedCheckout(), options)
  const dispatch = new AbortController()
  const lost = new AbortController()
  const start = async (overrides: Partial<QueuedRun> = {}): Promise<QueuedEnd> => {
    await world.ready
    return runQueuedCommands(createTestPort(world), { sid: 'sid', commands: [['./a'], ['./b']], cwd: '/repo', tree: 't1', log,
      deadline: world.clock.now() + 600000, minutes: 10, signal: dispatch.signal, turn: { common, id: 'sid', lost: lost.signal }, ...overrides })
  }
  return { world, dispatch, lost, start }
}

/**
 * Lists the commands the world spawned.
 * @param world - The world.
 * @returns Each spawn's first argument.
 */
const spawned = (world: World): string[] => world.runs.filter(run => run.startsWith('["./')).map(run => (JSON.parse(run) as string[])[0] ?? '')

/**
 * Tells a command's log close, which follows its spawn's return.
 * @param argv - The process call.
 * @returns Whether it closes a command's log.
 */
const isLogClose = (argv: string[]): boolean => argv[0] === 'sh' && argv[3] === 'verify-log'

// contract: a dispatch cancelled before the first spawn ends cancelled, with nothing spawned and start none
test('a cancel before the first spawn spawns nothing', async (_$, on) => {
  const { world, dispatch, start } = arrange(on)
  dispatch.abort()
  expect(await start()).toEqual({ kind: 'cancelled', start: 'none' })
  expect(spawned(world)).toEqual([])
})

// contract: a dispatch cancelled while a command runs ends cancelled with start started
test('a cancel after a spawn reads as started', async (_$, on) => {
  const { world, dispatch, start } = arrange(on, { spawnGate: new Promise<void>(() => {}) })
  const end = start()
  await world.clock.settle()
  dispatch.abort()
  expect(await end).toEqual({ kind: 'cancelled', start: 'started' })
  expect(spawned(world)).toEqual(['./a'])
})

// contract: a lock lost before the first spawn ends lock lost, with nothing spawned and start none
test('a lock lost before the first spawn spawns nothing', async (_$, on) => {
  const { world, lost, start } = arrange(on)
  lost.abort()
  expect(await start()).toEqual({ kind: 'lock lost', start: 'none' })
  expect(spawned(world)).toEqual([])
})

// contract: a lock lost while a command runs ends lock lost with start started
test('a lock lost while a command runs reads as started', async (_$, on) => {
  const { world, lost, start } = arrange(on, { spawnGate: new Promise<void>(() => {}) })
  const end = start()
  await world.clock.settle()
  lost.abort()
  expect(await end).toEqual({ kind: 'lock lost', start: 'started' })
  expect(spawned(world)).toEqual(['./a'])
})

// contract: a lock lost after a passing command and before the next spawn ends lock lost with start started and spawns nothing more
test('a lock lost after a passing command spawns no next command', async (_$, on) => {
  const holder: { lost?: AbortController } = {}
  const fixture = arrange(on, { beforeRun: argv => { if (isLogClose(argv)) holder.lost?.abort() } })
  holder.lost = fixture.lost
  expect(await fixture.start()).toEqual({ kind: 'lock lost', start: 'started' })
  expect(spawned(fixture.world)).toEqual(['./a'])
})

// contract: a command request that ends unspawned keeps an earlier command's start
test('an unspawned request keeps an earlier start', async (_$, on) => {
  const { world, lost, start } = arrange(on)
  const end = await start({ onCommand: index => { if (index === 1) lost.abort() } })
  expect(end).toEqual({ kind: 'lock lost', start: 'started' })
  expect(spawned(world)).toEqual(['./a'])
})

// contract: commands that all pass end ran with every command, its execution and its pass outcome
test('commands that all pass are all returned', async (_$, on) => {
  const { world, start } = arrange(on)
  const end = await start()
  expect(end.kind).toBe('ran')
  expect(end.start).toBe('started')
  expect(end.kind === 'ran' && end.commands.map(({ argv, outcome, execution }) => ({ argv, outcome, kind: execution.run.kind }))).toEqual([
    { argv: ['./a'], outcome: { kind: 'pass' }, kind: 'ended' },
    { argv: ['./b'], outcome: { kind: 'pass' }, kind: 'ended' },
  ])
  expect(spawned(world)).toEqual(['./a', './b'])
})

// contract: a command that does not pass ends the loop: it is the last command returned and later commands never spawn
test('a fail stops the loop', async (_$, on) => {
  const { world, start } = arrange(on, { spawnCode: 1 })
  const end = await start()
  expect(end.kind === 'ran' && end.commands.map(({ argv, outcome }) => ({ argv, outcome }))).toEqual([
    { argv: ['./a'], outcome: { kind: 'fail', code: 1, signal: null } },
  ])
  expect(spawned(world)).toEqual(['./a'])
})

// contract: a throw from a command after its spawn propagates unchanged
test('a throw after the spawn propagates', async (_$, on) => {
  const { world, start } = arrange(on, { failRun: argv => isLogClose(argv) ? { exitCode: 1, stderr: 'cannot write log' } : undefined })
  const error = await start().then(() => null, (thrown: unknown) => thrown)
  expect(error instanceof Error && error.message).toBe('cannot write log')
  expect(spawned(world)).toEqual(['./a'])
})

// contract: a run whose deadline already passed spawns nothing: its first command reads as a timeout that never started, and the run ends there
test('a passed deadline spawns nothing', async (_$, on) => {
  const { world, start } = arrange(on)
  const end = await start({ deadline: -1 })
  expect(end.kind === 'ran' && { start: end.start, commands: end.commands.map(({ argv, outcome, execution }) => ({ argv, kind: outcome.kind, start: execution.run.start })) }).toEqual({
    start: 'none', commands: [{ argv: ['./a'], kind: 'timeout', start: 'unspawned' }],
  })
  expect(spawned(world)).toEqual([])
})

// contract: a fail-slow run whose red command ends past the deadline returns that red alone and never spawns the next command
test('a fail-slow red past the deadline spawns no later command', async (_$, on) => {
  const holder: { world?: World } = {}
  // why: the log close, whose own call times out at 15 s, carries the clock 11 s, past the 10 s deadline.
  const fixture = arrange(on, { spawnCode: 1, beforeRun: argv => isLogClose(argv) ? holder.world?.clock.advance(11000) : undefined })
  holder.world = fixture.world
  await fixture.world.ready
  const end = await fixture.start({ isFailSlow: true, deadline: fixture.world.clock.now() + 10000 })
  expect(end.kind === 'ran' && end.commands.map(({ argv, outcome }) => ({ argv, outcome }))).toEqual([
    { argv: ['./a'], outcome: { kind: 'fail', code: 1, signal: null } },
  ])
  expect(spawned(fixture.world)).toEqual(['./a'])
})
