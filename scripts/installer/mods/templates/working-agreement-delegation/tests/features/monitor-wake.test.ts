import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { pruneLayerRecords } from '../../hooks/core/delegation-pruning'
import { tickMs } from '../../hooks/core/timing'
import { monitorDescription } from '../../hooks/domain/wake'
import { coordinator } from '../support/builders'
import { enterOwnPrompt, inside, readFlowReport, readStatusRow } from '../support/helpers'
import { test } from '../support/kit'
import { mailBox } from '../support/mail'
import { buildScope, createTestPort, createWorld, records, root, scopeFile } from '../support/world'
import type { Options, World } from '../support/world'

/** The Wake fault as each of the layer's surfaces shows it, empty where none does. */
interface WakeFault { report: string; prompt: string }

/** The heartbeat file each pass of the coordinator's monitor writes. */
const heartbeat = `${records}/rung/heartbeat-sid`
/** The coordinator's mailbox. */
const coordinatorBox = mailBox('coordinator-sid')
/** The Wake fault of a wake that is off, which names how it is restored. */
const wakeOff = /automatic wake for its own stall reports is off .+claude --resume/
/** What both surfaces show while the wake is on. */
const noFault: WakeFault = { report: '', prompt: '' }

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
 * Reads the Wake fault where the layer shows it: its row in /flow report, and its line at the next prompt.
 * @param $ - The engine.
 * @returns What each shows.
 */
async function readWake($: Engine): Promise<WakeFault> {
  const report = readStatusRow(await readFlowReport($), 'Wake')
  const context = await enterOwnPrompt($, 'go on')
  return { report, prompt: context.split('\n').find(line => line.includes('The delegation layer has a fault: Wake: ')) ?? '' }
}

// contract: with no heartbeat while the scope is older than a tick the wake is off: at every tick /flow report's Wake row and the next prompt say so, naming claude --resume, and no prompt is submitted
test('a monitor that never beat turns the wake off: the report and the prompt say so at every tick, and no prompt is submitted', async ($, on) => {
  const world = arrange(on)
  await start($)
  await tick(world)
  expect(await readWake($)).toEqual({ report: expect.stringMatching(wakeOff), prompt: expect.stringMatching(wakeOff) })
  await tick(world)
  await tick(world)
  expect(await readWake($)).toEqual({ report: expect.stringMatching(wakeOff), prompt: expect.stringMatching(wakeOff) })
  expect(world.prompts).toEqual([])
})

// contract: a fresh heartbeat removes the Wake fault from /flow report and the prompt and ends the episode, and two later stale ticks show it on both again
test('a fresh heartbeat ends the off episode, and two later stale ticks show the fault again', async ($, on) => {
  const world = arrange(on)
  await start($)
  await tick(world)
  beat(world, world.clock.now())
  await tick(world)
  expect(await readWake($)).toEqual(noFault)
  beat(world, world.clock.now() - 3 * tickMs)
  await tick(world)
  await tick(world)
  expect(await readWake($)).toEqual({ report: expect.stringMatching(wakeOff), prompt: expect.stringMatching(wakeOff) })
})

// contract: one stale tick may be a host suspend and is not off, so neither /flow report nor the prompt shows a Wake fault; a heartbeat stale at two ticks in a row is, and both show it
test('a heartbeat stale at one tick is not off, and stale at two ticks in a row is', async ($, on) => {
  const world = arrange(on)
  beat(world, world.clock.now() - 3 * tickMs)
  await start($)
  await tick(world)
  expect(await readWake($)).toEqual(noFault)
  await tick(world)
  expect(await readWake($)).toEqual({ report: expect.stringMatching(wakeOff), prompt: expect.stringMatching(wakeOff) })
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

// contract: this monitor's failure notification turns the wake off at the next tick although its last heartbeat is still within a tick, said in /flow report and at the prompt until a heartbeat written after the failure, and no prompt is submitted
test('this monitor\'s failure turns the wake off at the next tick, though its last heartbeat is still fresh', async ($, on) => {
  const world = arrange(on)
  beat(world, world.clock.now())
  await start($)
  await failBeforeTick($, world, failure(monitorDescription))
  const failed = 'its monitor reported that it failed'
  expect(await readWake($)).toEqual({ report: expect.stringContaining(failed), prompt: expect.stringContaining(failed) })
  beat(world, world.clock.now())
  await tick(world)
  expect(await readWake($)).toEqual(noFault)
  expect(world.prompts).toEqual([])
})

for (const [name, prompt] of others) {
  // contract: R2 — at a tick where taking it for this monitor's failure would turn the wake off, this prompt leaves it on: no Wake fault in /flow report or at the prompt
  test(`${name} leaves the wake on at the coordinator's tick`, async ($, on) => {
    const world = arrange(on)
    beat(world, world.clock.now())
    await start($)
    await failBeforeTick($, world, prompt)
    expect(await readWake($)).toEqual(noFault)
  })
}

// contract: a heartbeat that cannot be read for any reason but its absence is told as unknown in /flow report and at the prompt, never as off or alive
test('an unreadable heartbeat is told as unknown', async ($, on) => {
  const world = arrange(on, { statFails: path => path === heartbeat })
  world.files.set(heartbeat, '1')
  await start($)
  await tick(world)
  const { report, prompt } = await readWake($)
  for (const shown of [report, prompt]) {
    expect(shown).toContain('is unknown')
    expect(shown).not.toContain('is off')
  }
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
  await pruneLayerRecords(port)
  expect([world.files.has(marker), world.files.has(heartbeat)]).toEqual([true, true])
  world.files.delete(`${coordinatorBox}/new/r1.1.json`)
  world.files.set(`${coordinatorBox}/cur/r1.1.json`, '{}')
  world.files.delete(scopeFile('sid'))
  await pruneLayerRecords(port)
  expect([world.files.has(marker), world.files.has(heartbeat)]).toEqual([false, false])
})
