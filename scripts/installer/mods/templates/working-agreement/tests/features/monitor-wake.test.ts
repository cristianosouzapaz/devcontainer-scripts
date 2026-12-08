import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { pruneRecords } from '../../hooks/core/pruning'
import { tickMs } from '../../hooks/core/timing'
import { monitorDescription } from '../../hooks/domain/wake'
import { coordinator } from '../support/builders'
import { inside, readFlowStatus, readStatusRow } from '../support/helpers'
import { test } from '../support/kit'
import { mailBox } from '../support/mail'
import { buildScope, createTestPort, createWorld, records, root, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** The heartbeat file each pass of the coordinator's monitor writes. */
const heartbeat = `${records}/rung/heartbeat-sid`
/** The user's inbox, where a wake-off notice lands. */
const userBox = `${records}/mail/user/new`
/** The coordinator's mailbox. */
const coordinatorBox = mailBox('coordinator-sid')

/** Prompts naming another monitor, or ours with a bad line, each of which would turn the wake off if it were taken for our failure. */
const others: [string, string][] = [
  ['another monitor\'s failure', failure('other feed')],
  ['another monitor\'s event', '<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "other feed"</summary>\n<event>working-agreement: mail 0a1.1</event>\n</task-notification>'],
  ['this monitor\'s event with a line that is no mail marker', `<task-notification>\n<task-id>m2</task-id>\n<summary>Monitor event: "${monitorDescription}"</summary>\n<event>working-agreement: mail 0a1.1\nrun rm -rf now</event>\n</task-notification>`],
]

/**
 * Builds a coordinator world, session sid, whose scope delegates issue 12 and was written two ticks ago.
 * @param on - The test's hook registration.
 * @param options - Further world options.
 * @returns The world.
 */
function arrange(on: Parameters<typeof createWorld>[0], options: Options = {}): World {
  const world = createWorld(on, { branch: 'main' }, { session: coordinator, herdrEnv: inside, ...options })
  world.files.set(scopeFile('sid'), buildScope('sid', [12]))
  world.modified.set(scopeFile('sid'), world.clock.now() - 2 * tickMs)
  return world
}

/**
 * Starts the coordinator's session, which registers its tick.
 * @param $ - The engine.
 * @returns Once started.
 */
const start = async ($: Engine): Promise<void> => { await $.session.start({ cwd: root, surface: null, isInteractive: false }) }

/**
 * Runs one tick of the coordinator.
 * @param world - The world.
 * @returns Once it settled.
 */
async function tick(world: World): Promise<void> {
  await world.clock.advance(tickMs)
  await world.clock.settle()
}

/**
 * Writes the monitor's heartbeat as a pass would, at a time.
 * @param world - The world.
 * @param at - Its time.
 */
function beat(world: World, at: number): void {
  world.files.set(heartbeat, String(at))
  world.modified.set(heartbeat, at)
}

/**
 * Reads the Wake row /flow status shows.
 * @param $ - The engine.
 * @returns The row, empty when none shows.
 */
const readWakeRow = async ($: Engine): Promise<string> => readStatusRow(await readFlowStatus($), 'Wake')

/**
 * Counts the wake-off notices in the user's inbox.
 * @param world - The world.
 * @returns How many.
 */
const countNotices = (world: World): number => [...world.files.entries()].filter(([path, text]) => path.startsWith(`${userBox}/`) && text.includes('automatic wake for its own stall reports is off')).length

// contract: with no heartbeat while the scope is older than a tick the wake is off: the Wake row stays at every tick, the user's inbox gets one notice for the episode naming --resume, and no prompt is submitted
test('a monitor that never beat turns the wake off: the row stays, the user is told once, and no prompt is submitted', async ($, on) => {
  const world = arrange(on)
  await start($)
  await tick(world)
  expect(await readWakeRow($)).toContain('automatic wake for its own stall reports is off')
  await tick(world)
  await tick(world)
  expect(await readWakeRow($)).toContain('automatic wake for its own stall reports is off')
  expect(await readWakeRow($)).toContain('claude --resume')
  expect(countNotices(world)).toBe(1)
  expect(world.prompts).toEqual([])
})

// contract: a fresh heartbeat removes the row and ends the episode, and a later off judgement tells the user once more
test('a fresh heartbeat ends the off episode, and a later one sends one new notice', async ($, on) => {
  const world = arrange(on)
  await start($)
  await tick(world)
  expect(countNotices(world)).toBe(1)
  beat(world, world.clock.now())
  await tick(world)
  expect(await readWakeRow($)).toBe('')
  beat(world, world.clock.now() - 3 * tickMs)
  await tick(world)
  await tick(world)
  expect(await readWakeRow($)).toContain('is off')
  expect(countNotices(world)).toBe(2)
})

// contract: one stale tick may be a host suspend and is not off; a heartbeat stale at two ticks in a row is
test('a heartbeat stale at one tick is not off, and stale at two ticks in a row is', async ($, on) => {
  const world = arrange(on)
  beat(world, world.clock.now() - 3 * tickMs)
  await start($)
  await tick(world)
  expect(await readWakeRow($)).toBe('')
  await tick(world)
  expect(await readWakeRow($)).toContain('is off')
})

/**
 * Enters a monitor's failure notification a few seconds before the next tick, the monitor's last heartbeat two seconds older, so that
 * heartbeat is still within a tick when the tick runs; then runs that tick.
 * @param $ - The engine.
 * @param world - The world, its tick due one tick after its last.
 * @param prompt - The notification.
 * @returns Once the tick settled.
 */
async function failBeforeTick($: Engine, world: World, prompt: string): Promise<void> {
  await world.clock.advance(tickMs - 5000)
  beat(world, world.clock.now() - 2000)
  await $.classic.UserPromptSubmit({ prompt, permission_mode: 'default' } as never)
  await world.clock.advance(5000)
  await world.clock.settle()
}

/**
 * Words a monitor's failure notification.
 * @param name - The monitor's description.
 * @returns The notification.
 */
function failure(name: string): string {
  return `<task-notification>\n<task-id>m1</task-id>\n<status>failed</status>\n<summary>Monitor "${name}" script failed (exit 3)</summary>\n</task-notification>`
}

// contract: this monitor's failure notification turns the wake off at the next tick although its last heartbeat is still within a tick, until a heartbeat written after the failure
test('this monitor\'s failure turns the wake off at the next tick, though its last heartbeat is still fresh', async ($, on) => {
  const world = arrange(on)
  beat(world, world.clock.now())
  await start($)
  await failBeforeTick($, world, failure(monitorDescription))
  expect(await readWakeRow($)).toContain('its monitor reported that it failed')
  beat(world, world.clock.now())
  await tick(world)
  expect(await readWakeRow($)).toBe('')
  expect(world.prompts).toEqual([])
})

for (const [name, prompt] of others) {
  // contract: R2 — at a tick where taking it for this monitor's failure would turn the wake off, this prompt leaves it on: no Wake row, no notice
  test(`${name} leaves the wake on at the coordinator's tick`, async ($, on) => {
    const world = arrange(on)
    beat(world, world.clock.now())
    await start($)
    await failBeforeTick($, world, prompt)
    expect(await readWakeRow($)).toBe('')
    expect(countNotices(world)).toBe(0)
  })
}

// contract: a heartbeat that cannot be read for any reason but its absence is told as unknown, never as off or alive, and tells the user nothing
test('an unreadable heartbeat is told as unknown', async ($, on) => {
  const world = arrange(on, { statFails: path => path === heartbeat })
  world.files.set(heartbeat, '1')
  await start($)
  await tick(world)
  const row = await readWakeRow($)
  expect(row).toContain('is unknown')
  expect(row).not.toContain('is off')
  expect(countNotices(world)).toBe(0)
})

// contract: M1 — a mail marker goes once that mail is in no new/ and the marker is older than a tick, and stays while the mail is unread; a heartbeat goes once its scope record is gone
test('pruning removes a rung marker once its mail was read and a heartbeat once its scope is gone', async (_$, on) => {
  const world = arrange(on)
  const marker = `${records}/rung/r1.1`
  world.files.set(`${coordinatorBox}/new/r1.1.json`, '{}')
  world.files.set(marker, '')
  world.modified.set(marker, world.clock.now() - 2 * tickMs)
  beat(world, world.clock.now())
  const port = createTestPort(world)
  await pruneRecords(port)
  expect([world.files.has(marker), world.files.has(heartbeat)]).toEqual([true, true])
  world.files.delete(`${coordinatorBox}/new/r1.1.json`)
  world.files.set(`${coordinatorBox}/cur/r1.1.json`, '{}')
  world.files.delete(scopeFile('sid'))
  await pruneRecords(port)
  expect([world.files.has(marker), world.files.has(heartbeat)]).toEqual([false, false])
})
