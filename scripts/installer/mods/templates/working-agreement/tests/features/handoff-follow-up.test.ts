import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { Next } from 'claude-code'

import type { EnginePort } from '../../hooks/core/engine-port'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { handoffResumeLead, startHandoff } from '../../hooks/features/handoff'
import { writeHandoffDocument } from '../support/auto-handoff-run'
import { handleMailPromptSubmit } from '../../hooks/handlers/mail'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { arrangeUnit, continuation, enterPrompt, enterQueuedHandoff, quiet, stop, turn } from '../support/auto-handoff'
import { advanceTicks, runFlowCommand, startSession, startSkill } from '../support/helpers'
import { test } from '../support/kit'
import { become, mailBox, readBox, unitAt } from '../support/mail'
import { createModuleHarness, newProcess, nextTurnId, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { createTestPort, createWorld, markSpawned } from '../support/world'
import type { World } from '../support/world'
import { handoffTurnText } from '../support/world'

/** The document a /handoff turn writes in the direct-dispatch tests. */
const documentPath = '/tmp/handoff.md'

/**
 * Builds the continuation prompt for a document.
 * @param path - The document.
 * @returns The prompt.
 */
const continuationFor = (path: string): string => `${handoffResumeLead}${path}. Read it first, then follow its suggested skills.`

/**
 * Reads the document path a run's /handoff arguments name.
 * @param args - The arguments.
 * @returns The path.
 */
const namedPath = (args: string): string => /at (\/\S+\.md)/.exec(args)?.[1] ?? ''

/**
 * Reads the coordinator mail whose body carries a text.
 * @param world - The world.
 * @param text - The text.
 * @returns The messages.
 */
const noticesWith = (world: World, text: string): { from: string; body: string }[] =>
  readBox(world, mailBox('coordinator-coord'), 'new').filter(mail => mail.body.includes(text))

/**
 * Reads a chat's handoff failure.
 * @param world - The world.
 * @param chat - The chat's session id.
 * @returns The reason, empty when none.
 */
function readReason(world: World, chat = 'sid'): string {
  const handoff = world.sessions.get(chat)?.handoff
  return handoff?.state === 'failed' ? handoff.reason : ''
}

/**
 * Counts the `/clear` runs the engine recorded.
 * @param world - The world.
 * @returns The count.
 */
const clears = (world: World): number => world.commands.filter(command => command === 'clear').length

/**
 * Moves the chat to the session a /clear starts, whose process state the host holds empty, as it holds that state per session.
 * @param world - The world.
 * @param id - The cleared chat's session id.
 */
function clearChat(world: World, id: string): void {
  become(world, id)
  world.processState.value = undefined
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
  await handleTurnStart(harness.port, { text: handoffTurnText(harness.world), turnId: nextTurnId(harness) } as never, (async () => ({ turnId: harness.turns.last })) as unknown as Next<'turn.start'>)
}

/**
 * Ends the main loop's last turn, with an answer unless told otherwise, as the engine does.
 * @param harness - The harness.
 * @param reason - How the turn ends.
 * @returns Once the turn's end settled.
 */
async function completeTurn(harness: ModuleHarness, reason = 'answer'): Promise<void> {
  await handleTurnComplete(harness.port, { reason, answer: '', durationMs: 0, isAborted: reason === 'aborted', turnId: harness.turns.last } as never,
    (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await harness.world.clock.settle()
}

/**
 * Runs a main turn through the engine that writes nothing and ends with an answer after a quiet Stop.
 * @param $ - The engine.
 * @param world - The world.
 * @param turnId - The turn.
 * @param text - The prompt the turn proceeds with.
 * @param during - What happens inside the turn, before its Stop.
 */
async function quietTurn($: Engine, world: World, turnId: string, text: string, during: () => Promise<unknown> = async () => {}): Promise<void> {
  await $.turn.start({ text, turnId })
  await during()
  await stop($, quiet)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId })
  await world.clock.settle()
}

/**
 * Runs the /handoff turn of a queued run through the engine, in its observed order: its prompt enters, its skill expands, its turn starts
 * with the command envelope, writes the document and ends.
 * @param $ - The engine.
 * @param world - The world.
 * @param args - The /handoff arguments of the run it belongs to.
 * @param turnId - The turn.
 * @param write - The document tool call: Write by default.
 */
async function runHandoffPrompt($: Engine, world: World, args: string, turnId: string,
  write: () => Promise<unknown> = () => $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })): Promise<void> {
  await enterQueuedHandoff($, args, turnId)
  await write()
  await stop($, quiet)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId })
  await world.clock.settle()
}

// group: Which turn is the /handoff turn
// contract: an automatic handoff whose skill expanded before a peer wake's turn started is not failed by that turn's end, and its own /handoff turn's Write completes it
test('a wake turn that starts after the handoff skill expanded is not taken for the /handoff turn', async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await startSkill($, 'handoff')
  await quietTurn($, world, 'd', 'mail 0e1.1 for 1')
  await runHandoffPrompt($, world, args, 'h')
  expect({ reason: readReason(world), commands: world.commands, prompts: world.prompts }).toEqual({ reason: '', commands: ['handoff', 'clear'], prompts: [continuation] })
})

// contract: the agent's own Skill('handoff') inside another turn while a handoff is queued binds no later turn but the /handoff prompt's own
test('an agent\'s own handoff skill while a handoff is queued binds no other turn', async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await quietTurn($, world, 'd', 'mail 0e1.1 for 1', () => startSkill($, 'handoff'))
  await quietTurn($, world, 'e', 'mail 0e2.1 for 1')
  await runHandoffPrompt($, world, args, 'h')
  expect({ reason: readReason(world), commands: world.commands, prompts: world.prompts }).toEqual({ reason: '', commands: ['handoff', 'clear'], prompts: [continuation] })
})

// contract: a stale /handoff of a run that locked up, running after /flow handoff started a new run, does not complete the new run; the new run's own /handoff turn does
test('a stale /handoff of a locked-up run does not complete the next run', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const stale = world.commandArgs.at(-1) ?? ''
  await advanceTicks(world, 3)
  expect(readReason(world)).toContain('did not start')
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const fresh = world.commandArgs.at(-1) ?? ''
  await runHandoffPrompt($, world, stale, 's')
  const afterStale = clears(world)
  await runHandoffPrompt($, world, fresh, 'h')
  expect({ afterStale, clears: clears(world), isRunDistinct: stale !== fresh }).toEqual({ afterStale: 0, clears: 1, isRunDistinct: true })
})

// group: The grace period and the decision on disk
// contract: a turn whose text quotes the run's document path outside the /handoff command envelope is never bound, and the /handoff turn's own end completes the run at once
test('a turn quoting the document path outside the /handoff envelope is not bound', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await quietTurn($, world, 'n', `mail 0e1.1 for 1: the handoff document is ${namedPath(args)}`)
  await runHandoffPrompt($, world, args, 'h', () => $.tool.call({ tool: 'Write', file_path: namedPath(args), content: 'Continue.' }))
  expect({ reason: readReason(world), commands: world.commands }).toEqual({ reason: '', commands: ['handoff', 'clear'] })
})

// contract: a /handoff turn that ends before its document is written leaves the run waiting, unfailed, and a later main turn's Write of the named path completes it by the lock-up
test('a document written in a turn after the /handoff turn completes the run', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await runHandoffPrompt($, world, args, 'h', async () => {})
  const waiting = readReason(world)
  await quietTurn($, world, 'c', '', () => $.tool.call({ tool: 'Write', file_path: namedPath(args), content: 'Continue.' }))
  await advanceTicks(world, 3)
  expect({ waiting, reason: readReason(world), commands: world.commands }).toEqual({ waiting: '', reason: '', commands: ['handoff', 'clear'] })
})

// contract: a run whose document is never written fails only once the grace period ends, and its failure names the path it looked for and carries the run's event trail
test('a run whose document is never written fails after the grace period with its trail', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await runHandoffPrompt($, world, args, 'h', async () => {})
  const waiting = readReason(world)
  await advanceTicks(world, 3)
  const reason = readReason(world)
  expect({ waiting, named: reason.includes(namedPath(args)), trail: reason.includes('trail:'), start: reason.includes('turn.start h'), end: reason.includes('turn.complete h'), commands: world.commands })
    .toEqual({ waiting: '', named: true, trail: true, start: true, end: true, commands: ['handoff'] })
})

// contract: a run waiting after its /handoff turn takes no Markdown file a later turn writes in the temporary directory: it fails visibly at the lock-up, naming its path, and never clears the chat
test('a later turn\'s unrelated Markdown write is not taken as the waiting run\'s document', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await runHandoffPrompt($, world, args, 'h', async () => {})
  await quietTurn($, world, 'c', 'write the PR body', () => $.tool.call({ tool: 'Write', file_path: '/tmp/pr-body.md', content: 'Body.' }))
  await advanceTicks(world, 3)
  const reason = readReason(world)
  expect({ named: reason.includes(namedPath(args)), commands: world.commands }).toEqual({ named: true, commands: ['handoff'] })
})

// contract: a run whose /handoff turn is never bound, as when another hook rewrote its arguments, completes at the lock-up when its named document is on disk
test('an unbound run whose named document is on disk completes at the lock-up', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await quietTurn($, world, 'x', 'go on', () => $.tool.call({ tool: 'Write', file_path: namedPath(args), content: 'Continue.' }))
  await advanceTicks(world, 3)
  expect({ reason: readReason(world), commands: world.commands }).toEqual({ reason: '', commands: ['handoff', 'clear'] })
})

for (const order of [
  { name: 'its entry was heard', isHeardFirst: true },
  { name: 'it was still held', isHeardFirst: false },
]) {
  // contract: a reload after the continuation was submitted and before the carry-over settled records the handoff completed once the continuation's entry is heard by either load: no failure, and exactly one "continued" notice
  test(`a reload after the continuation was submitted, when ${order.name}, records the handoff completed`, async (_$, on) => {
    const world = arrangeUnit(on).world
    const armed = { isOn: true }
    const enter = (harness: ModuleHarness): Promise<unknown> => handleMailPromptSubmit(harness.port, { prompt: continuationFor(documentPath), permission_mode: 'default' } as never,
      (async () => ({})) as unknown as Next<'classic.UserPromptSubmit'>)
    const harness: ModuleHarness = arrange(world, {
      submitPrompt: async text => {
        world.prompts.push(text)
        if (!armed.isOn || !text.startsWith(handoffResumeLead)) return
        armed.isOn = false
        // why: the engine raises the continuation's UserPromptSubmit before submitPrompt resolves, unless the prompt is held behind a running turn.
        if (order.isHeardFirst) await enter(harness)
        await reloadModule(harness)
      },
    })
    await bindHandoff(harness, true)
    await writeHandoffDocument(harness, documentPath)
    await completeTurn(harness)
    if (!order.isHeardFirst) await enter(harness)
    await harness.tick()
    await harness.tick()
    expect({ isArmed: armed.isOn, next: readReason(world, 'next'), failed: noticesWith(world, 'handoff failed').length, continued: noticesWith(world, 'continued in a new session').length })
      .toEqual({ isArmed: false, next: '', failed: 0, continued: 1 })
  })
}

for (const moment of [
  { name: 'inside /clear', isAtClear: true },
  { name: 'once the cleared chat\'s record is written', isAtClear: false },
]) {
  for (const shape of [{ name: 'with a unit', hasUnit: true }, { name: 'with no unit', hasUnit: false }]) {
    // group: The continuation after /clear
    // contract: an automatic handoff submits its continuation once in the cleared chat and settles its pending notice, whenever after /clear the host starts that chat's process state empty, with a unit or without
    test(`a process state emptied ${moment.name} still continues the handoff once, ${shape.name}`, async (_$, on) => {
      const world = shape.hasUnit ? arrangeUnit(on).world : createWorld(on, { branch: 'feature' }, { session: { flow: 'fix' } })
      const base = createTestPort(world)
      const armed = { isOn: !moment.isAtClear }
      const harness = arrange(world, {
        runSlashCommand: async command => {
          world.commands.push(command)
          if (command === 'clear' && moment.isAtClear) clearChat(world, 'next')
          else if (command === 'clear') become(world, 'next')
        },
        writeSessionState: async (value, version) => {
          const written = await base.writeSessionState(value, version)
          if (armed.isOn && written && value.sessionId === 'next' && value.handoffNotice?.kind === 'pending') {
            armed.isOn = false
            world.processState.value = undefined
          }
          return written
        },
      })
      await bindHandoff(harness, true)
      await writeHandoffDocument(harness, documentPath)
      await completeTurn(harness)
      expect({ isArmed: armed.isOn, reason: readReason(world, 'next'), prompts: world.prompts, notice: world.sessions.get('next')?.handoffNotice,
        continued: noticesWith(world, 'continued in a new session').length })
        .toEqual({ isArmed: false, reason: '', prompts: [continuationFor(documentPath)], notice: undefined, continued: shape.hasUnit ? 1 : 0 })
    })
  }
}

for (const shape of [{ name: 'with a unit', hasUnit: true }, { name: 'with no unit', hasUnit: false }]) {
  // contract: an automatic handoff whose pending notice is gone from the cleared chat's record with no load having reported it fails there, naming its document, submits no continuation, and tells a delegated unit's coordinator
  test(`a pending notice lost after /clear with no failure reported fails the handoff naming its document, ${shape.name}`, async (_$, on) => {
    const world = shape.hasUnit ? arrangeUnit(on).world : createWorld(on, { branch: 'feature' }, { session: { flow: 'fix' } })
    const base = createTestPort(world)
    const armed = { isOn: true }
    const harness = arrange(world, {
      writeSessionState: async (value, version) => {
        const written = await base.writeSessionState(value, version)
        if (armed.isOn && written && value.sessionId === 'next' && value.handoffNotice?.kind === 'pending') {
          armed.isOn = false
          await base.writeSessionState({ ...value, handoffNotice: undefined }, version + 1)
        }
        return written
      },
    })
    await bindHandoff(harness, true)
    await writeHandoffDocument(harness, documentPath)
    await completeTurn(harness)
    expect({ isArmed: armed.isOn, document: readReason(world, 'next').includes(documentPath), prompts: world.prompts,
      told: noticesWith(world, `handoff failed: the handoff was claimed, but its carry-over was lost after /clear`).length })
      .toEqual({ isArmed: false, document: true, prompts: [], told: shape.hasUnit ? 1 : 0 })
  })
}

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
test('a failure notice with a full trail is delivered', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  const args = world.commandArgs.at(-1) ?? ''
  await enterQueuedHandoff($, args, 'h')
  for (const index of Array.from({ length: 40 }, (_, at) => at)) {
    await $.tool.call({ tool: 'Write', file_path: `/tmp/${'x'.repeat(300)}-${index}.md`, content: 'Draft.' })
  }
  await stop($, quiet)
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 0, isAborted: true, turnId: 'h' })
  await world.clock.settle()
  await advanceTicks(world, 1)
  expect({ failed: readReason(world).length > 8000, told: noticesWith(world, 'handoff failed').length }).toEqual({ failed: true, told: 1 })
})

// contract: a reload after a failure notice was sent and before it was cleared as owed leaves the coordinator holding that notice once, and the retry that follows clears it as owed
test('a reload between a failure notice\'s send and its clearing tells the coordinator once', async (_$, on) => {
  const world = arrangeUnit(on).world
  const base = createTestPort(world)
  const armed = { isOn: true }
  const harness: ModuleHarness = arrange(world, {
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

// group: The document a /handoff turn leaves
// contract: in a session continued from a handoff document, a manual /flow handoff whose turn updates that document with Edit completes from it
test('a /handoff turn that edits the document its session continued from completes the handoff', async ($, on) => {
  const { world } = arrangeUnit(on)
  const previous = '/tmp/handoff-1.md'
  world.files.set(previous, 'Before.')
  world.modified.set(previous, world.clock.now())
  await startSession($)
  await enterPrompt($, continuationFor(previous))
  await world.clock.advance(1000)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  const args = world.commandArgs.at(-1) ?? ''
  await runHandoffPrompt($, world, args, 'h', async () => {
    await $.tool.call({ tool: 'Edit', file_path: previous, old_string: 'Before.', new_string: 'Continue.' })
    // why: the world's tool calls write nothing, so the edit's effect on disk is set here.
    world.files.set(previous, 'Continue.')
    world.modified.set(previous, world.clock.now())
  })
  expect({ reason: readReason(world), commands: world.commands, prompts: world.prompts }).toEqual({ reason: '', commands: ['handoff', 'clear'], prompts: [continuationFor(previous)] })
})
