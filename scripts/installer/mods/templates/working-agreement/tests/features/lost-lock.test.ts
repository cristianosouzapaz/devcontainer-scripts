import type { On } from 'claude-code'
import { expect } from 'claude-code/testing'

import { withHostLock } from '../../hooks/core/host-lock'
import type { HeldLock } from '../../hooks/core/host-lock'
import { updateSession } from '../../hooks/core/session-records'
import { publishLockPath } from '../../hooks/core/session-publish'
import { reread } from '../../hooks/core/pane-view'
import { createEmptySession } from '../../hooks/domain/records'
import { coordinator } from '../support/builders'
import { inside, unitSession } from '../support/helpers'
import { test } from '../support/kit'
import { createModuleHarness, newProcess } from '../support/reload'
import { common, createTestPort, createWorld, markSpawned, records } from '../support/world'
import type { Options, World } from '../support/world'

/**
 * Reads the mirror publish's rows of a pane.
 * @param world - The world.
 * @param key - The row's key.
 * @returns The rows' values.
 */
const readRows = (world: World, key: string): string[] => (world.views.at(-1)?.notes ?? []).filter(note => note.key === key).map(note => note.value)

/**
 * Builds a unit session's world: issue 12 spawned under its session, which this chat is.
 * @param on - The test's hook registration.
 * @param options - The options the world reads, which the test may change later.
 * @returns The world.
 */
function arrangeUnit(on: On, options: Options = {}): World {
  // why: the world reads the options the caller holds, so one it changes later, as a fault it arms, reaches the world.
  const world = createWorld(on, { branch: 'main' }, Object.assign(options, { session: coordinator, herdrEnv: inside, herdrReply: () => '{}' }))
  markSpawned(world, [12], unitSession)
  world.seedChat(unitSession, createEmptySession(unitSession))
  world.chat.id = unitSession
  return world
}

// contract: two requests made at once on one hold each get their own answer, and once the holder ended before serving them neither is done
test('two requests on one hold each get their own answer, and neither once the holder ended', async (_$, on) => {
  const lock = `${records}/locks/probe`
  const cut = { isArmed: false }
  const holder: { world?: World } = {}
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, afterWrite: path => {
    if (!cut.isArmed || !path.endsWith('.mv') || !holder.world) return
    cut.isArmed = false
    holder.world.hostLocks.kill(lock, 'sid')
  } })
  holder.world = world
  await world.ready
  for (const name of ['a', 'b', 'c', 'd']) world.files.set(`${records}/${name}`, name)
  const failure = (error: unknown): string => error instanceof Error ? error.constructor.name : 'thrown'
  const outcome = await withHostLock(createTestPort(world), lock, 'sid', async (held: HeldLock) => {
    const both = await Promise.all([held.rename(`${records}/a`, `${records}/a2`).then(() => 'renamed'), held.link(`${records}/b`, `${records}/b2`).then(String)])
    cut.isArmed = true
    const after = await Promise.all([held.rename(`${records}/c`, `${records}/c2`).then(() => 'renamed', failure), held.link(`${records}/d`, `${records}/d2`).then(String, failure)])
    return { both, after, pinged: await held.ping() }
  }, { renames: true })
  expect(outcome).toEqual({ kind: 'done', value: { both: ['renamed', 'true'], after: ['LostLockError', 'LostLockError'], pinged: false } })
  expect(['a2', 'b2', 'c', 'd', 'c2', 'd2'].map(name => world.files.has(`${records}/${name}`))).toEqual([true, true, true, true, false, false])
})

// contract: a request whose write failed may have reached the holder, so it is unknown, worded as a write that could not be confirmed, and a write that landed is served; every later request of that hold is refused as never submitted, writes nothing and changes nothing, never answered by another's reply
test('a request whose write throws is unknown and the next one is refused as never submitted', async (_$, on) => {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator })
  await world.ready
  const lock = `${records}/locks/probe`
  for (const name of ['a', 'b']) world.files.set(`${records}/${name}`, name)
  const base = createTestPort(world)
  const cut = { isArmed: true, writes: 0 }
  const port = { ...base, files: { ...base.files, write: async (path: string, text: string) => {
    if (path.endsWith('.mv')) cut.writes += 1
    await base.files.write(path, text)
    if (cut.isArmed && path.endsWith('.mv')) { cut.isArmed = false; throw new Error('the write was cut') }
  } } }
  const failure = (error: unknown): string => error instanceof Error ? error.constructor.name : 'thrown'
  const messages: string[] = []
  const noted = (error: unknown): string => { messages.push(error instanceof Error ? error.message : ''); return failure(error) }
  const outcome = await withHostLock(port, lock, 'sid', async (held: HeldLock) => [
    await held.rename(`${records}/a`, `${records}/a2`).then(() => 'renamed', noted),
    await held.rename(`${records}/b`, `${records}/b2`).then(() => 'renamed', noted),
  ], { renames: true })
  expect(outcome).toEqual({ kind: 'done', value: ['UnansweredRenameError', 'Error'] })
  expect(messages[0]).toMatch(/^the request write for the rename of .*\/a2 could not be confirmed \(the write was cut\), so whether it was written is unknown$/)
  expect(messages[1]).toMatch(/^the rename of .*\/b2 was never submitted to the lock holder, since an earlier request write of this hold could not be confirmed, so it changed nothing$/)
  expect(cut.writes).toBe(1)
  expect([world.files.has(`${records}/a`), world.files.get(`${records}/a2`)]).toEqual([false, 'a'])
  expect([world.files.get(`${records}/b`), world.files.has(`${records}/b2`)]).toEqual(['b', false])
})

// group: Publish fence
// contract: a publish whose lock holder ends as its rename is asked renames nothing, as only the holder renames
test('a publish whose lock is lost as its rename is asked renames nothing', async (_$, on) => {
  const world = arrangeUnit(on)
  const path = `${records}/s/${unitSession}.json`
  const lock = publishLockPath(common, unitSession)
  const cut = { isArmed: false }
  const base = createModuleHarness(world).port
  const loseLock = (): void => {
    cut.isArmed = false
    world.hostLocks.kill(lock, `${unitSession}/publish`)
  }
  const harness = createModuleHarness(world, {
    processes: { ...base.processes, run: async (argv, options) => {
      if (cut.isArmed && argv[0] === 'mv' && argv.at(-1) === path) loseLock()
      return base.processes.run(argv, options)
    } },
    files: { ...world.boundaries.files, write: async (file, text) => {
      if (cut.isArmed && file.endsWith('.mv')) loseLock()
      await world.boundaries.files.write(file, text)
    } },
  })
  await newProcess(harness)
  const before = world.files.get(path)
  cut.isArmed = true
  await updateSession(harness.port, session => ({ ...session, isLong: true }))
  expect(world.files.get(path)).toBe(before)
})

// contract: a publish whose lock holder renamed the record and ended before answering is shown with the record's state unknown, naming it, never as nothing written
test('a publish whose rename was never answered is shown unknown, not as nothing written', async (_$, on) => {
  const options: Options = {}
  const world = arrangeUnit(on, options)
  const harness = createModuleHarness(world)
  await newProcess(harness)
  const path = `${records}/s/${unitSession}.json`
  const cut = { isArmed: true }
  // why: the holder ends right after this rename, before it answers; every lock this session waits on is cut, as the hold names its own.
  options.renameFails = target => {
    if (cut.isArmed && target === path) {
      cut.isArmed = false
      for (const lock of world.hostLocks.queues.keys()) world.hostLocks.kill(lock, unitSession)
    }
    return false
  }
  await updateSession(harness.port, session => ({ ...session, isLong: true }))
  await reread(harness.port, true)
  expect(readRows(world, 'Process').filter(each => each.includes(path))).toEqual([expect.stringContaining('was written is unknown: inspect it')])
})

