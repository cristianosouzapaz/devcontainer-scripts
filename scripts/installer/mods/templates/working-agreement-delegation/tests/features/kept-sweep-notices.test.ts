import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { tickMs } from '../../hooks/core/timing'
import { coordinator } from '../support/builders'
import { enterOwnPrompt, inside, readPromptContext } from '../support/helpers'
import { createHerdr } from '../support/herdr'
import type { HerdrWorkspace } from '../support/herdr'
import { test } from '../support/kit'
import { common, buildScope, createWorld, records, root, scopeFile } from '../support/world'
import { deriveSessionId } from '../../hooks/core/spawn-record'
import type { Options, World } from '../support/world'

/** A fault a test turns on and off while the world runs. */
interface Fault { isOn: boolean }

/** The faults of a sweep: unit 2's pane read before its close, unit 3's spawn record read, unit 4's closing-mark clear, unit 5's lock lost while it closes, and the scope read. */
interface Faults { close: Fault & { stderr: string }; record: Fault; mark: Fault; lock: Fault; scope: Fault }

/** A coordinator world whose integrated units 2, 3 and 4 are marked to be closed, and its faults. */
interface Scene { world: World; faults: Faults; workspaces: HerdrWorkspace[] }

/** The wake prompt a coordinator woken only by mail enters with. */
const wake = 'mail waits'

/** The spawn lock a close holds. */
const spawnLock = `${records}/locks/spawn`

/** The start of unit 2's close-failure notice, whatever its cause. */
const notClosed2 = '#2\'s integrated unit\'s session is not closed'

/**
 * Names a unit's spawn record.
 * @param issue - The unit's issue.
 * @returns The path.
 */
const spawnFile = (issue: number): string => `${records}/spawn/${issue}.json`

/**
 * Builds a coordinator, session sid, inside herdr, delegating units whose spawned sessions merge_child marked to be closed, each idle in
 * its workspace, with every fault off.
 * @param $ - The engine.
 * @param on - The test's hook registration.
 * @param issues - The units marked to be closed.
 * @returns The scene, its session started so its ticks run.
 */
async function arrange($: Engine, on: Parameters<typeof createWorld>[0], issues: number[] = [2]): Promise<Scene> {
  const faults: Faults = { close: { isOn: false, stderr: 'no server' }, record: { isOn: false }, mark: { isOn: false }, lock: { isOn: false }, scope: { isOn: false } }
  const holder: { world?: World } = {}
  const closed4 = { isOn: false, renames: 0 }
  const workspaces: HerdrWorkspace[] = issues.map(issue => ({ id: `w${issue}`, label: `wa-spawn:${issue}`, path: `/wt/${issue}`, agent: { status: 'idle', name: `issue-${issue}` } }))
  const herdr = createHerdr({ workspaces })
  const options: Options = {
    session: coordinator, herdrEnv: inside,
    herdrReply: args => {
      const call = args.join(' ')
      // why: any answer to a close is a dispatch the listing settles, so a close proven not to happen fails at the pane read before it.
      if (faults.close.isOn && call.startsWith('pane list') && args.includes('w2')) return { exitCode: 1, stderr: faults.close.stderr }
      if (call.startsWith('workspace close w4')) Object.assign(closed4, { isOn: true, renames: 0 })
      // why: the holder ends between the round trips around the close, so whether the session was closed is unknown.
      if (faults.lock.isOn && call.startsWith('workspace close w5')) holder.world?.hostLocks.kill(spawnLock, 'sid')
      return herdr(args)
    },
    failRead: path => (faults.record.isOn && path === spawnFile(3)) || (faults.scope.isOn && path === scopeFile('sid')),
    // why: after unit 4's close, the first rename of its record clears the dispatched close and the later ones, its retry included, its closing mark; only those fail.
    renameFails: target => faults.mark.isOn && target === spawnFile(4) && closed4.isOn && ++closed4.renames >= 2,
  }
  const world = createWorld(on, { branch: 'main' }, options)
  holder.world = world
  world.files.set(scopeFile('sid'), buildScope('sid', issues))
  for (const issue of issues) world.files.set(spawnFile(issue), JSON.stringify({ isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, issue), isPrompted: true, isClosing: true, path: `/wt/${issue}` }))
  await $.session.start({ cwd: root, surface: null, isInteractive: false })
  return { world, faults, workspaces }
}

/**
 * Lets the coordinator's tick run, which sweeps the units marked to be closed.
 * @param world - The world.
 * @returns Once the tick settled.
 */
async function tick(world: World): Promise<void> {
  await world.clock.advance(tickMs)
  await world.clock.settle()
}

/**
 * Counts how often a text occurs in what the coordinator was shown.
 * @param shown - The contexts.
 * @param text - The text.
 * @returns The occurrences.
 */
const countIn = (shown: string[], text: string): number => shown.join('\n').split(text).length - 1

/**
 * Lists the texts of the messages the world's mailboxes hold, to prove the sweep notices are never mailed.
 * @param world - The world.
 * @returns Each message file's text.
 */
const listMail = (world: World): string[] => [...world.files].filter(([path]) => path.startsWith(`${records}/mail/`) && path.endsWith('.json')).map(([, text]) => text)

// contract: guard: a close failure a tick kept is dropped once a later tick closes the unit, so neither a mail injection nor the next prompt shows it as not closed
test('guard: a kept close failure is dropped once a later tick closes the unit', async ($, on) => {
  const { world, faults } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  faults.close.isOn = false
  await tick(world)
  expect(await enterOwnPrompt($, wake)).not.toContain('not closed')
  expect(await readPromptContext($)).not.toContain('not closed')
})

// contract: a sweep-level failure a tick kept is shown once; an unseen one a later completed sweep dropped before any delivery is never shown
test('a kept sweep-level failure is shown once, and an unseen one is dropped by a later completed sweep', async ($, on) => {
  const { world, faults } = await arrange($, on)
  faults.scope.isOn = true
  await tick(world)
  faults.scope.isOn = false
  const shown = [await enterOwnPrompt($, wake), await enterOwnPrompt($, wake)]
  expect(countIn(shown, `${scopeFile('sid')} is unreadable: the read failed (no implementation for fs.read)`)).toBe(1)
  const scope = world.files.get(scopeFile('sid')) ?? ''
  world.files.set(scopeFile('sid'), '{')
  await tick(world)
  world.files.set(scopeFile('sid'), scope)
  await tick(world)
  expect(await enterOwnPrompt($, wake)).not.toContain(`${scopeFile('sid')} is unreadable`)
})

// contract: a notice two ticks report before any delivery keeps one stable key, and a kept notice already shown is not kept again while later ticks still report it
test('a kept close failure is shown once across ticks before and after it is shown', async ($, on) => {
  const { world, faults } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  await tick(world)
  const shown = [await enterOwnPrompt($, wake)]
  await tick(world)
  await tick(world)
  shown.push(await enterOwnPrompt($, wake))
  expect(countIn(shown, notClosed2)).toBe(1)
})

// contract: a shown notice whose unit a later sweep reported without it, its close put off while the unit works, is shown again when it recurs
test('a shown close failure that cleared and recurs is shown again', async ($, on) => {
  const { world, faults, workspaces } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  const shown = [await enterOwnPrompt($, wake)]
  // why: the fault fails the pane read the agent's state comes from, so the unit is seen working only with it off.
  faults.close.isOn = false
  workspaces[0]!.agent!.status = 'working'
  await tick(world)
  faults.close.isOn = true
  workspaces[0]!.agent!.status = 'idle'
  await tick(world)
  shown.push(await enterOwnPrompt($, wake))
  expect(countIn(shown, notClosed2)).toBe(2)
})

// contract: guard: an unshown kept notice is dropped by a later sweep that puts its unit's close off while it works
test('guard: a kept close failure is dropped by a later close put off', async ($, on) => {
  const { world, faults, workspaces } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  faults.close.isOn = false
  workspaces[0]!.agent!.status = 'working'
  await tick(world)
  expect(await enterOwnPrompt($, wake)).not.toContain(notClosed2)
})

// contract: an unshown kept notice is replaced by its unit's newer notice, so only the newer text is shown
test('a kept close failure is replaced by its unit\'s newer failure', async ($, on) => {
  const { world, faults } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  faults.close.stderr = 'socket gone'
  await tick(world)
  const shown = await enterOwnPrompt($, wake)
  expect(countIn([shown], notClosed2)).toBe(1)
  expect(shown).toContain('socket gone')
  expect(shown).not.toContain('exit 1: no server; check unit_read 2')
})

// contract: guard: an unshown kept notice is dropped once its unit's closing mark is gone, as the unit is no longer swept
test('guard: a kept close failure is dropped once its closing mark is gone', async ($, on) => {
  const { world, faults } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  world.files.set(spawnFile(2), JSON.stringify({ isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 2), isPrompted: true, path: '/wt/2' }))
  await tick(world)
  expect(await enterOwnPrompt($, wake)).not.toContain(notClosed2)
})

// contract: each kept kind, a failed close, an unknown close, an unreadable closing mark and an unmarked close, is shown exactly once across several ticks and mail injections, and none is mailed
test('each kept kind, failed, unknown, unreadable and unmarked, is shown exactly once across ticks and mail injections, never mailed', async ($, on) => {
  const { world, faults } = await arrange($, on, [2, 3, 4, 5])
  Object.assign(faults, { close: { ...faults.close, isOn: true }, record: { isOn: true }, mark: { isOn: true }, lock: { isOn: true } })
  await tick(world)
  faults.mark.isOn = false
  faults.lock.isOn = false
  const shown = [await enterOwnPrompt($, wake), await enterOwnPrompt($, wake)]
  await tick(world)
  await tick(world)
  shown.push(await enterOwnPrompt($, wake), await enterOwnPrompt($, wake))
  expect(countIn(shown, notClosed2)).toBe(1)
  expect(countIn(shown, '#3: whether merge_child marked its unit\'s session to be closed is unknown')).toBe(1)
  expect(countIn(shown, '#4\'s session closed, but its closing mark could not be cleared')).toBe(1)
  expect(countIn(shown, '#5: whether its integrated unit\'s session was closed is unknown')).toBe(1)
  expect(listMail(world).filter(text => /not closed|closing mark|was closed is unknown/.test(text))).toEqual([])
})

// contract: an unconfirmed close a sweep settles, a dispatched close whose workspace is still listed, is never kept by ticks nor shown at a prompt or in a mail injection, and is never closed again, while a kept kind beside it is still shown
test('an unconfirmed close is never kept nor shown, while a kept kind beside it is', async ($, on) => {
  const { world, faults } = await arrange($, on, [2, 3])
  const closeDispatched = { since: '2026-01-01T00:00:00.000Z', handle: 'workspace:w2', origin: 'merge' }
  world.files.set(spawnFile(2), JSON.stringify({ isStarted: true, mode: 'default', model: 'default', sessionId: await deriveSessionId(common, 2), isPrompted: true, isClosing: true, closeDispatched, path: '/wt/2' }))
  faults.record.isOn = true
  await tick(world)
  await tick(world)
  const shown = [await enterOwnPrompt($, wake), await readPromptContext($)]
  await tick(world)
  shown.push(await enterOwnPrompt($, wake), await readPromptContext($))
  expect(shown[0]).toContain('#3: whether merge_child marked its unit\'s session to be closed is unknown')
  expect(shown.join('\n')).not.toContain('unconfirmed')
  expect(shown.join('\n')).not.toContain('merge_child for #2\'s branch')
  expect(world.runs.filter(run => run.startsWith('herdr workspace close'))).toEqual([])
  expect(JSON.parse(world.files.get(spawnFile(2)) ?? '{}')).toMatchObject({ isClosing: true, closeDispatched })
})

// contract: a coordinator that only receives mail sees a kept notice among the mail-delivery notes, once
test('a coordinator woken only by mail sees a kept close failure among the mail notes, once', async ($, on) => {
  const { world, faults } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  const first = await enterOwnPrompt($, wake)
  expect(first).toContain(notClosed2)
  expect(first).toContain('check unit_read 2 and the unit host\'s list of units')
  expect(first).toContain('not closed')
  expect(await enterOwnPrompt($, wake)).not.toContain('not closed')
})

// contract: guard: a composer prompt shows a kept notice its own sweep repeats once, marks it shown so no mail injection repeats it, and a later prompt's own sweep still reports it
test('guard: a composer prompt shows a kept failure its own sweep repeats once, and later prompts still report it', async ($, on) => {
  const { world, faults } = await arrange($, on)
  faults.close.isOn = true
  await tick(world)
  expect(countIn([await readPromptContext($)], notClosed2)).toBe(1)
  await tick(world)
  expect(await enterOwnPrompt($, wake)).not.toContain(notClosed2)
  expect(countIn([await readPromptContext($)], notClosed2)).toBe(1)
})

// contract: guard: only the kinds of a failed, unknown, unreadable or unmarked close are kept: a close that succeeded at a tick is never shown later
test('guard: a close a tick made is never kept', async ($, on) => {
  const { world } = await arrange($, on)
  await tick(world)
  expect(await enterOwnPrompt($, wake)).not.toContain('#2\'s turn ended')
})
