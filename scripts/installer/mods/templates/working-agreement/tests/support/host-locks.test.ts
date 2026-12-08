import type { ProcessSpawnChunk, ProcessSpawnResult } from 'claude-code'
import { expect } from 'claude-code/testing'
import type { MockClock } from 'claude-code/testing'

import { test } from './kit'
import { createHostLocks } from './host-locks'

declare function setTimeout(handler: () => void, delayMs: number): unknown

/** A fake holder's stream, pulled by hand. */
type Stream = AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>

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
 * @returns The locks, and the names under the watched directory.
 */
function setUp(): { locks: ReturnType<typeof createHostLocks>; names: Set<string> } {
  const names = new Set<string>()
  const locks = createHostLocks(stillClock(), dir => [...names].filter(path => path.startsWith(`${dir}/`)).sort().join('\0'),
    { take: () => undefined, rename: () => null, link: () => null })
  return { locks, names }
}

/**
 * Reads a pulled line, or reports that the pull stays pending once every queued task ran: no real timer is on the fake's path.
 * @param next - The pull.
 * @returns The line, or 'pending'.
 */
async function lineOf(next: Promise<IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>>): Promise<string> {
  const still = new Promise<string>(resolve => { setTimeout(() => { resolve('pending') }, 0) })
  return Promise.race([next.then(result => result.done === true ? 'done' : result.value.text.trimEnd()), still])
}

/**
 * Pulls a stream's next line, or reports that the pull stays pending.
 * @param stream - The stream.
 * @returns The line, or 'pending'.
 */
async function pull(stream: Stream): Promise<string> {
  return lineOf(stream.next())
}

// contract: a release that lands while a waiter's position line is being pulled hands it the lock at its next pull, without the clock moving.
test('a waiter takes the lock released while its position was pulled', async () => {
  const { locks } = setUp()
  const first = locks.seed('/locks/verify', 'first')
  const stream = locks.hold(['perl', '/m/host-lock.pl', 'hold', '/locks/verify', 'second'], new AbortController().signal)
  expect(await pull(stream)).toBe('pid 40000')
  expect(await pull(stream)).toBe('pos 2 2')
  locks.end('/locks/verify', first)
  expect(await pull(stream)).toBe('pos 1 1')
  expect(await pull(stream)).toBe('locked')
})

// contract: a write under a watched directory that lands while the holder's poke is being pulled pokes it again at its next pull, though it holds the lock.
test('a holder pokes again for a watched write landed while its poke was pulled', async () => {
  const { locks, names } = setUp()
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
