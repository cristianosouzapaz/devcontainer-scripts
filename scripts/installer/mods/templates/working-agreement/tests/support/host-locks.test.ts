import type { On, ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'
import { expect, mock } from 'claude-code/testing'
import type { MockClock } from 'claude-code/testing'

import { test } from './kit'
import { createHostLocks } from './host-locks'

/** A fake holder's stream, pulled by hand. */
type Stream = AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>

/** The locks under test and the reads a test pulls their stream with. */
interface Rig {
  locks: ReturnType<typeof createHostLocks>
  names: Set<string>
  /** Reads a pulled line, or 'pending' once the event loop settled with the pull still open. */
  lineOf: (next: Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>>) => Promise<string>
  /** Pulls a stream's next line, or 'pending'. */
  pull: (stream: Stream) => Promise<string>
}

/** The watched directory of the tests that watch one. */
const watched = '/records/verify'

/**
 * Builds a clock that never moves: a pull that reaches a sleep stays pending, so only an event can carry a holder on.
 * @returns The clock.
 */
function stillClock(): MockClock {
  const pending = (): Promise<void> => new Promise<void>(() => {})
  return { now: () => 0, sleep: pending, advance: pending, set: pending, settle: async () => {} }
}

/**
 * Builds the host locks over a still clock and a directory of names the test writes.
 * @param on - The test's `on`, for the kit clock whose settle tells a pending pull: no real timer is on the fake's path.
 * @returns The locks, the names under the watched directory, and the pulls.
 */
function setUp(on: On): Rig {
  const names = new Set<string>()
  const locks = createHostLocks(stillClock(), dir => [...names].filter(path => path.startsWith(`${dir}/`)).sort().join('\0'),
    { take: () => undefined, rename: () => null, link: () => null })
  const settled = mock.clock(on)
  const lineOf: Rig['lineOf'] = async next => Promise.race([
    next.then(result => result.done === true ? 'done' : result.value.text.trimEnd()),
    settled.settle().then(() => 'pending'),
  ])
  return { locks, names, lineOf, pull: async stream => lineOf(stream.next()) }
}

// contract: a release that lands while a waiter's position line is being pulled hands it the lock at its next pull, without the clock moving.
test('a waiter takes the lock released while its position was pulled', async (_$, on) => {
  const { locks, pull } = setUp(on)
  const first = locks.seed('/locks/verify', 'first')
  const stream = locks.hold(['perl', '/m/host-lock.pl', 'hold', '/locks/verify', 'second'], new AbortController().signal)
  expect(await pull(stream)).toBe('pid 40000')
  expect(await pull(stream)).toBe('pos 2 2')
  locks.end('/locks/verify', first)
  expect(await pull(stream)).toBe('pos 1 1')
  expect(await pull(stream)).toBe('locked')
})

// contract: a write under a watched directory that lands while the holder's poke is being pulled pokes it again at its next pull, though it holds the lock.
test('a holder pokes again for a watched write landed while its poke was pulled', async (_$, on) => {
  const { locks, names, lineOf, pull } = setUp(on)
  const stream = locks.hold(['perl', '/m/host-lock.pl', 'hold', '/locks/verify', 'only', '--watch', watched], new AbortController().signal)
  expect(await pull(stream)).toBe('pid 40000')
  expect(await pull(stream)).toBe('pos 1 1')
  expect(await pull(stream)).toBe('locked')
  const sleeping = stream.next()
  expect(await lineOf(sleeping)).toBe('pending')
  names.add(`${watched}/cancel`)
  locks.touch(`${watched}/cancel`)
  expect(await lineOf(sleeping)).toBe('')
  expect(await pull(stream)).toBe('poke')
  names.add(`${watched}/release`)
  expect(await pull(stream)).toBe('poke')
})
