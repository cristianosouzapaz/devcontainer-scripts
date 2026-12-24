import { expect } from 'claude-code/testing'
import type { Next } from 'claude-code'

import type { EnginePort } from '../../hooks/core/engine-port'
import { createFeaturePort } from '../../.claude-plugin/types/working-agreement/hooks/core/feature-port'
import { applyUserStep } from '../../.claude-plugin/types/working-agreement/hooks/core/noun-step'
import { startHandoff } from '../../.claude-plugin/types/working-agreement/hooks/features/handoff'
import { writeHandoffDocument } from '../support/auto-handoff-run'
import { handleTurnComplete, handleTurnStart } from '../../.claude-plugin/types/working-agreement/hooks/handlers/turn'
import { arrangeUnit } from '../support/auto-handoff'
import { test } from '../support/kit'
import { become, mailBox, readBox, unitAt } from '../support/mail'
import { createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { createTestPort, markSpawned, records } from '../support/world'
import { handoffEndWaitMs } from '../../hooks/core/timing'
import { noticeHandoff } from '../../hooks/core/coordinator-notice'
import type { World } from '../support/world'
import { handoffTurnText } from '../support/world'
import { handleLayerTurnStart, handleLayerTurnComplete } from '../../hooks/handlers/delegation'

/** The document a /handoff turn writes in the direct-dispatch tests. */
const documentPath = '/tmp/handoff.md'

/**
 * Reads the coordinator mail whose body carries a text.
 * @param world - The world.
 * @param text - The text.
 * @returns The messages.
 */
const noticesWith = (world: World, text: string): { from: string; body: string }[] =>
  readBox(world, mailBox('coordinator-coord'), 'new').filter(mail => mail.body.includes(text))

/**
 * Reads the first chat's handoff failure.
 * @param world - The world.
 * @returns The reason, empty when none.
 */
function readReason(world: World): string {
  const handoff = world.sessions.get('sid')?.handoff
  return handoff?.state === 'failed' ? handoff.reason : ''
}

/**
 * Builds a direct-dispatch harness whose /clear moves the chat to `next`.
 * @param world - The world.
 * @param overrides - Engine calls the test replaces.
 * @returns The harness.
 */
function arrange(world: World, overrides: Partial<EnginePort> = {}): ModuleHarness {
  return createModuleHarness(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command === 'clear') become(world, 'next')
    },
    ...overrides,
  })
}

/**
 * Starts a handoff in a new process and runs it up to its bound /handoff turn, through the direct-dispatch handlers.
 * @param harness - The harness.
 * @param isAutomatic - Whether the mod starts it by itself.
 * @returns Once the turn is bound.
 */
async function bindHandoff(harness: ModuleHarness, isAutomatic = false): Promise<void> {
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port), isAutomatic)
  await harness.world.clock.settle()
  await handleLayerTurnStart(harness.port, { text: handoffTurnText(harness.world), turnId: nextTurnId(harness) } as never, started => handleTurnStart(harness.port, started, (async () => ({ turnId: harness.turns.last })) as unknown as Next<'turn.start'>))
}

/**
 * Ends the main loop's last turn, with an answer unless told otherwise, as the engine does.
 * @param harness - The harness.
 * @param reason - How the turn ends.
 * @returns Once the turn's end settled.
 */
async function completeTurn(harness: ModuleHarness, reason = 'answer'): Promise<void> {
  await handleLayerTurnComplete(harness.port, { reason, answer: '', durationMs: 0, isAborted: reason === 'aborted', turnId: harness.turns.last } as never, ended => handleTurnComplete(harness.port, ended, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>))
  await harness.world.clock.settle()
}

// contract: a handoff notice owed by a unit no coordinator delegates is mailed to nobody and settled, so nothing stays owed
test('an undelegated unit\'s owed handoff notice is mailed to nobody and settled', async (_$, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: { flow: 'fix', handoffNotice: { kind: 'continued', key: 'sid:1', document: documentPath } } }, false)
  await world.ready
  await noticeHandoff(createTestPort(world))
  expect({ mail: [...world.files.keys()].filter(path => path.startsWith(`${records}/mail/`)), owed: world.sessions.get('sid')?.handoffNotice }).toEqual({ mail: [], owed: undefined })
})

// contract: an automatic handoff's continuation notice, which its carry-over settles after the turn's end hook returned, reaches the coordinator exactly once, through the turn end and the ticks after it
test('a continuation notice settled after the turn end is sent exactly once', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world)
  await bindHandoff(harness, true)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  await harness.tick()
  await harness.tick()
  expect({ notice: world.sessions.get('next')?.handoffNotice, continued: noticesWith(world, 'continued in a new session').length })
    .toEqual({ notice: undefined, continued: 1 })
})

/**
 * Arranges a delegated unit's automatic handoff whose /clear holds until the test releases it, so its turn end's carry-over runs as long as the test says.
 * @param world - The world.
 * @returns The harness, and the release of /clear.
 */
function arrangeHeldClear(world: World): { harness: ModuleHarness; release: () => void } {
  const gate: { release: () => void } = { release: () => undefined }
  const held = new Promise<void>(resolve => { gate.release = resolve })
  const harness = arrange(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command !== 'clear') return
      become(world, 'next')
      await held
    },
  })
  return { harness, release: () => { gate.release() } }
}

/**
 * Tells whether the world logged a turn end leaving the handoff end to the tick for the given reason.
 * @param world - The world.
 * @param reason - The reason's words.
 * @returns Whether it did.
 */
const isEndLeftToTick = (world: World, reason: string): boolean => world.logs.some(entry => entry.text.includes(`the handoff end is ${reason}`))

// contract: a turn end whose /handoff end runs past op 1's bound sends nothing, logs the end as still running, never as unreadable, and the next tick sends the notice exactly once
test('a handoff end still running past op 1\'s bound leaves its notice to the tick, which sends it once', async (_$, on) => {
  const world = arrangeUnit(on).world
  const { harness, release } = arrangeHeldClear(world)
  await bindHandoff(harness, true)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  await world.clock.advance(handoffEndWaitMs)
  await world.clock.settle()
  expect({ continued: noticesWith(world, 'continued in a new session').length, running: isEndLeftToTick(world, 'still running after') })
    .toEqual({ continued: 0, running: true })
  release()
  await world.clock.settle()
  await harness.tick()
  await harness.tick()
  expect({ continued: noticesWith(world, 'continued in a new session').length, unreadable: isEndLeftToTick(world, 'unreadable') }).toEqual({ continued: 1, unreadable: false })
})

// contract: a turn end whose /handoff end settles within op 1's bound sends the notice at that turn end, with no tick
test('a handoff end settled within op 1\'s bound sends its notice at that turn end', async (_$, on) => {
  const world = arrangeUnit(on).world
  const { harness, release } = arrangeHeldClear(world)
  await bindHandoff(harness, true)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  await world.clock.advance(handoffEndWaitMs - 1000)
  release()
  await world.clock.settle()
  expect({ continued: noticesWith(world, 'continued in a new session').length, running: isEndLeftToTick(world, 'still running after') })
    .toEqual({ continued: 1, running: false })
})

// contract: a send of the owed handoff texts in flight from before the /handoff end settled, as the cleared chat's start sends them, is run once more for the turn end's send, so the notice goes out exactly once at that turn end, with no tick
test('a handoff send in flight while the /handoff end settles runs again for the turn end, which sends the notice once', async (_$, on) => {
  const world = arrangeUnit(on).world
  const base = createTestPort(world)
  const read: { isArmed: boolean; release: () => void } = { isArmed: false, release: () => undefined }
  const held = new Promise<void>(resolve => { read.release = resolve })
  const clear: { release: () => void } = { release: () => undefined }
  const clearing = new Promise<void>(resolve => { clear.release = resolve })
  const harness = arrange(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command !== 'clear') return
      become(world, 'next')
      await clearing
    },
    // why: the send in flight holds what it read before the end settled, as a start's send that read the notice still pending does.
    readFlow: async args => {
      const answer = await base.readFlow(args)
      if (!read.isArmed || args.form === 'list' || !args.fields?.includes('unit.declaration') || !args.fields.includes('handoff')) return answer
      read.isArmed = false
      await held
      return answer
    },
  })
  await bindHandoff(harness, true)
  await writeHandoffDocument(harness, documentPath)
  await completeTurn(harness)
  read.isArmed = true
  const inFlight = noticeHandoff(harness.port)
  await world.clock.settle()
  clear.release()
  await world.clock.settle()
  read.release()
  await inFlight
  await world.clock.settle()
  expect({ isArmed: read.isArmed, continued: noticesWith(world, 'continued in a new session').length }).toEqual({ isArmed: false, continued: 1 })
  await harness.tick()
  expect(noticesWith(world, 'continued in a new session')).toHaveLength(1)
})

// group: The coordinator's handoff notices
// contract: a person's failed handoff in a session that no spawn started on a delegated unit's branch sends no notice from the unit's mailbox, and the session still shows the failure
test('a failed handoff in a session spawn did not start is not told from the unit\'s mailbox', async (_$, on) => {
  const world = arrangeUnit(on).world
  markSpawned(world, [1], 'unit-1')
  const harness = arrange(world)
  await bindHandoff(harness)
  await completeTurn(harness, 'aborted')
  await harness.tick()
  expect({ failed: readReason(world) !== '', fromUnit: noticesWith(world, 'handoff failed').filter(mail => mail.from === unitAt(1)).length })
    .toEqual({ failed: true, fromUnit: 0 })
})

// contract: a failed handoff whose trail would carry its notice past the mail body limit still reaches the coordinator
test('a failure notice with a full trail is delivered', async (_$, on) => {
  const world = arrangeUnit(on).world
  const harness = arrange(world)
  await bindHandoff(harness, true)
  for (const index of Array.from({ length: 40 }, (_, at) => at)) await writeHandoffDocument(harness, `/tmp/${'x'.repeat(300)}-${index}.md`)
  await completeTurn(harness, 'aborted')
  await harness.tick()
  expect({ failed: readReason(world).length > 8000, told: noticesWith(world, 'handoff failed').length }).toEqual({ failed: true, told: 1 })
})

// contract: a reload after a failure notice was sent and before it was cleared as owed leaves the coordinator holding that notice once, and the retry that follows clears it as owed
test('a reload between a failure notice\'s send and its clearing tells the coordinator once', async (_$, on) => {
  const world = arrangeUnit(on).world
  const base = createTestPort(world)
  const armed = { isOn: true }
  const harness: ModuleHarness = arrange(world, {
    // why: op 4 clears the notice; the world runs it on a port of its own, so it is routed through this one, as the engine runs it in this process.
    applyUserStep: args => applyUserStep(harness.port, args),
    writeSessionState: async (value, version) => {
      const isClearing = !value.handoffNotice && noticesWith(world, 'handoff failed').length > 0
      if (!armed.isOn || !isClearing) return base.writeSessionState(value, version)
      armed.isOn = false
      await reloadModule(harness)
      throw new Error('the replaced load ended before it cleared the notice')
    },
  })
  await bindHandoff(harness, true)
  await completeTurn(harness, 'aborted')
  await harness.tick()
  await harness.tick()
  expect({ isArmed: armed.isOn, failed: noticesWith(world, 'handoff failed').length, owed: world.sessions.get('sid')?.handoffNotice })
    .toEqual({ isArmed: false, failed: 1, owed: undefined })
})
