import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Next } from 'claude-code'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { coreFlowSubcommands } from '../../hooks/domain/flow-subcommands'
import { handoffResumeLead, startHandoff } from '../../hooks/features/handoff'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { advanceTicks, runFlowCommand, startSession, startSkill } from '../support/helpers'
import { buildChangedCheckout, buildVerifyRun, verifyFile } from '../support/builders'
import { createTestPort, createWorld, handoffTurnText } from '../support/world'
import type { Options, World } from '../support/world'
import { arrangeUnit, continuation, handoffRuns, handoffTurn, quiet, stop, turn } from '../support/auto-handoff'
import { completeTurnDirect, enterDirect, judgeAnswerDirect, runHandoffTurnDirect, startDirectHandoff, startTurnDirect, writeHandoffDocument } from '../support/auto-handoff-run'
import { askAutomatic, expectHeld, judgeQuietAnswer, queueHandoff } from '../support/transient-handoff'

/** A failure path: the world it needs, whether its /handoff turn runs, the chat that shows the failure, and its reason. */
interface FailurePath { name: string; changes: () => Options; hasTurn: boolean; chat: string; reason: RegExp }

const failures: FailurePath[] = [
  { name: 'the run rejected', changes: () => ({ failedCommand: 'handoff' }), hasTurn: false, chat: 'sid', reason: /\S/ },
  { name: 'the continuation refused', changes: () => ({ promptAnswer: text => text.startsWith(handoffResumeLead) ? { drop: 'refused by the engine' } : undefined }),
    hasTurn: true, chat: 'next', reason: /refused by the engine/ },
]

/**
 * Reads the failed handoff a chat shows.
 * @param world - The world.
 * @param id - The chat.
 * @returns Its reason, or undefined when the chat shows none.
 */
const readFailure = (world: World, id = world.chat.id): string | undefined => {
  const handoff = world.sessions.get(id)?.handoff
  return handoff?.state === 'failed' ? handoff.reason : undefined
}

/**
 * Asserts that a chat shows a failed handoff whose reason opens with a bare reason and carries the run's event trail after it.
 * @param world - The world.
 * @param bare - The reason before the trail.
 */
const expectTrailedFailure = (world: World, bare: string): void => {
  const reason = readFailure(world) ?? ''
  expect(reason.startsWith(`${bare}; trail: `)).toBe(true)
  expect(reason.length).toBeGreaterThan(`${bare}; trail: `.length)
}

/**
 * Asserts that the current chat owes the notice of the failed handoff it shows, under that handoff's key and in its words.
 * @param world - The world.
 */
const expectOwedFailure = (world: World): void => {
  const saved = world.sessions.get(world.chat.id)
  expect(saved?.handoff?.key).toBeDefined()
  expect(saved?.handoffNotice).toEqual({ kind: 'failed', key: saved?.handoff?.key, reason: readFailure(world) })
}

/**
 * Runs a person's `/flow handoff` and lets its /handoff run queue.
 * @param $ - The engine.
 * @param world - The world.
 */
async function startPersonHandoff($: Engine, world: World): Promise<void> {
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
}

// contract: no second automatic handoff starts while a handoff carries on past /clear, before its continuation enters
test('a turn end in the carry window starts no second handoff', async (_$, on) => {
  const { world } = arrangeUnit(on)
  const judged: string[] = []
  const harness = createModuleHarness(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command === 'clear') world.chat.id = 'next'
    },
    // why: the continuation's submit waits for the session to be idle, so a quiet turn that ends after the rebind is judged before it enters.
    submitPrompt: async text => {
      if (text.startsWith(handoffResumeLead) && judged.length === 0) judged.push(await judgeQuietAnswer(port))
      world.prompts.push(text)
    },
  })
  await newProcess(harness)
  const port = createFeaturePort(harness.port)
  await startHandoff(port, true)
  await world.clock.settle()
  await handleTurnStart(harness.port, { text: handoffTurnText(harness.world), turnId: 'h' } as never, (async () => ({ turnId: 'h' })) as unknown as Next<'turn.start'>)
  await writeHandoffDocument(harness)
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'h' } as never, (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await world.clock.settle()
  expect(judged).toEqual(['held: handoff under way'])
  expect(handoffRuns(world)).toBe(1)
  expect(world.prompts).toEqual([continuation])
})

// contract: a handoff an interrupted /handoff turn failed shows its reason followed by the run's trail, and the chat owes one notice of it, under the handoff's own key
test('an interrupted /handoff turn fails the handoff with its trail, and its notice is owed', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' })
  await startPersonHandoff($, world)
  const key = world.sessions.get('sid')?.handoff?.key
  await handoffTurn($, world, { reason: 'aborted' })
  expectTrailedFailure(world, 'turn interrupted')
  expect(world.sessions.get('sid')?.handoffNotice).toEqual({ kind: 'failed', key, reason: readFailure(world) })
})

// contract: the continuation's own turn starts no handoff, though the context it reads is still long; the turn after it does
test('the continuation\'s own turn starts no handoff, and the next safe turn end does', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; auto-handoff-transient 'a completed handoff gives a later transient failure its retry again' drives the continuation's turn through the engine.
  const { world } = arrangeUnit(on)
  const direct = await startDirectHandoff(world)
  await runHandoffTurnDirect(direct)
  await enterDirect(direct.harness, continuation)
  await startTurnDirect(direct.harness, 'r')
  expect(await judgeAnswerDirect(direct.port, 'r')).toBe('held: continuation turn')
  await startTurnDirect(direct.harness, 's')
  expect(await judgeAnswerDirect(direct.port, 's')).toBe('started')
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(2)
})

// contract: handoff stays one of the user's /flow commands, so an agent cannot type it
test('handoff stays human-only: an agent typing /flow handoff is refused', async ($, on) => {
  arrangeUnit(on)
  expect(coreFlowSubcommands.humanOnly).toContain('handoff')
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr pane send-text w1:p2 \'/flow handoff\'' })).deny).toContain('/flow handoff is the user\'s alone')
})

// contract: the /handoff turn's Stop is not blocked for a stale Verify, which blocks an ordinary turn's, and the handoff clears after it
test('the /handoff turn\'s Stop is not blocked for a stale Verify', async ($, on) => {
  const world = createWorld(on, buildChangedCheckout(), { verifyFile, approvedConfig: verifyFile, unit: { verifyRuns: [buildVerifyRun({ tree: 'zero' })] } })
  await $.turn.start({ text: 'work', turnId: 'w' })
  // why: a stale Verify blocks only the Stop of a turn that called a tool, as the /handoff turn does to write its document.
  await $.tool.call({ tool: 'Write', file_path: '/tmp/notes.md', content: 'Notes.' })
  expect(await stop($, quiet)).toContain('Verify is stale')
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'w' })
  await startPersonHandoff($, world)
  expect(await handoffTurn($, world)).toBeUndefined()
  expect(world.commands).toEqual(['handoff', 'clear'])
})

// contract: a delivery turn that starts before the queued /handoff run, whose skill expands before that turn ends, neither fails nor completes the handoff; the handoff completes after its own turn
test('a delivery turn ahead of the queued /handoff is not taken for its turn', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startPersonHandoff($, world)
  await $.turn.start({ text: 'delivery', turnId: 'd' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/notes.md', content: 'Not the handoff.' })
  await stop($, quiet)
  await startSkill($, 'handoff')
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'd' })
  await world.clock.settle()
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running' })
  expect(world.commands).toEqual(['handoff'])
  await $.turn.start({ text: handoffTurnText(world), turnId: 'h' })
  await $.tool.call({ tool: 'Write', file_path: '/tmp/handoff.md', content: 'Continue.' })
  await stop($, quiet)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'h' })
  await world.clock.settle()
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(world.prompts).toEqual([continuation])
})

// contract: a /handoff that never starts fails the handoff after three ticks counted only while no main-agent turn runs, naming why and the document it looked for, followed by the run's trail; its notice is owed, and op 1, which answered the mail frozen while it was queued, answers it free
test('a /handoff that never starts fails after three idle ticks, its notice is owed and op 1 answers its mail free', { plugins: [nounCaller] }, async ($, on) => {
  const { world } = arrangeUnit(on)
  const askHandoff = (): Promise<unknown> => callNoun($, 'flow', { form: 'session', fields: ['handoff'] })
  await startSession($)
  await startPersonHandoff($, world)
  await $.turn.start({ text: 'long work', turnId: 'x' })
  await advanceTicks(world, 3)
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running' })
  expect(await askHandoff()).toMatchObject({ handoff: { kind: 'found', value: { mailFrozen: true } } })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'x' })
  await world.clock.settle()
  await advanceTicks(world, 3)
  expect(readFailure(world)).toMatch(/^\/handoff did not start within 3 ticks of the session being idle, and no handoff document was taken: looked for (\/tmp\/handoff-\S+\.md), where the \/handoff turn was asked to write it \(no file at \1\); start the handoff again: \/flow handoff; trail: \S/)
  expectOwedFailure(world)
  expect(await askHandoff()).toMatchObject({ handoff: { kind: 'found', value: { mailFrozen: false } } })
})

for (const path of failures) {
  // contract: a failed handoff shows its reason, clears nothing before /clear, and owes one notice of its failure in the chat that shows it
  test(`a handoff failed by ${path.name} shows its reason, and its notice is owed`, async ($, on) => {
    const { world } = arrangeUnit(on, ['next'], path.changes())
    await startPersonHandoff($, world)
    if (path.hasTurn) await handoffTurn($, world)
    expect(world.chat.id).toBe(path.chat)
    if (path.chat === 'sid') expect(world.commands).not.toContain('clear')
    expect(readFailure(world)).toMatch(path.reason)
    expectOwedFailure(world)
  })
}

// contract: a /handoff turn that writes no document fails the handoff with that reason, followed by the run's trail, once its grace period ends, clears nothing, and owes one notice of its failure
test('a handoff failed by no single document shows its reason, and its notice is owed', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; the failure paths above drive the failure and its owed notice through the engine.
  const { world } = arrangeUnit(on)
  const { harness } = await startDirectHandoff(world)
  await startTurnDirect(harness, 'h', handoffTurnText(world))
  await completeTurnDirect(harness, 'h')
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running' })
  await harness.tick()
  await harness.tick()
  await harness.tick()
  expect(world.commands).not.toContain('clear')
  expect(readFailure(world)).toMatch(/^no handoff document was taken: looked for (\/tmp\/handoff-\S+\.md), where the \/handoff turn was asked to write it \(no file at \1\); start the handoff again: \/flow handoff; trail: \S/)
  expectOwedFailure(world)
})

// contract: an automatic handoff an interrupted turn failed clears nothing and shows its reason followed by the run's trail; op 4 starts none later in that session, and a person's /flow handoff starts one
test('a handoff failed by the turn interrupted is started again by /flow handoff, never by op 4', { plugins: [nounCaller] }, async ($, on) => {
  const world = await queueHandoff($, on)
  await handoffTurn($, world, { reason: 'aborted' })
  expect(world.commands).not.toContain('clear')
  expectTrailedFailure(world, 'turn interrupted')
  await expectHeld($, world)
  const runs = handoffRuns(world)
  await startPersonHandoff($, world)
  expect(handoffRuns(world)).toBe(runs + 1)
})

// contract: a handoff failure whose notice was settled blocks no later carry-over: a person's /flow handoff after it clears the chat once and submits the continuation, and neither chat owes a notice again
test('a settled handoff failure blocks no later carry-over', { plugins: [nounCaller] }, async ($, on) => {
  const world = await queueHandoff($, on)
  await handoffTurn($, world, { reason: 'aborted' })
  expectOwedFailure(world)
  expect(await callNoun($, 'step', { form: 'settle', notice: world.sessions.get('sid')?.handoffNotice?.key })).toEqual({ kind: 'settled' })
  await startPersonHandoff($, world)
  await handoffTurn($, world, { turnId: 'h2' })
  expect(world.commands.filter(command => command === 'clear')).toHaveLength(1)
  expect(world.prompts).toEqual([continuation])
  expect({ sid: world.sessions.get('sid')?.handoffNotice, next: world.sessions.get('next')?.handoffNotice }).toEqual({ sid: undefined, next: undefined })
})

// contract: a reload after /clear and the carried unit's rebind, before the continuation is marked submitted, leaves the carried session failed by the new load's session start, which owes one notice of it, and the replaced load submits no continuation
test('a reload between /clear and the continuation fails the handoff at the new load\'s start, and its notice is owed', async (_$, on) => {
  const { world } = arrangeUnit(on)
  const base = createTestPort(world)
  const armed = { isOn: true }
  const harness: ModuleHarness = createModuleHarness(world, {
    runSlashCommand: async command => {
      world.commands.push(command)
      if (command === 'clear') world.chat.id = 'next'
    },
    // why: the load that cleared the session is replaced right before it marks the continuation submitted; a reload after that mark waits for the entry instead (handoff-follow-up).
    writeSessionState: async (value, expected) => {
      if (armed.isOn && (value as { handoffNotice?: { isSubmitted?: boolean } }).handoffNotice?.isSubmitted) {
        armed.isOn = false
        await reloadModule(harness)
      }
      return base.writeSessionState(value, expected)
    },
  })
  await newProcess(harness)
  await startHandoff(createFeaturePort(harness.port), true)
  await world.clock.settle()
  await startTurnDirect(harness, 'h', handoffTurnText(world))
  await writeHandoffDocument(harness)
  await completeTurnDirect(harness, 'h')
  const reason = 'the load that cleared the session ended before its carry-over finished (mod reload), so its continuation may have been submitted: check the pane; its document is /tmp/handoff.md; start the handoff again: /flow handoff'
  expect({ isArmed: armed.isOn, reason: readFailure(world, 'next'), notice: world.sessions.get('next')?.handoffNotice, prompts: world.prompts })
    .toEqual({ isArmed: false, reason, notice: { kind: 'failed', key: world.sessions.get('sid')?.claim?.key, reason }, prompts: [] })
})

// contract: an automatic handoff whose settle misses once is settled by the next tick, never only at the next session start, and the cleared chat then owes one notice that it continued from its document
test('an automatic handoff whose settle misses once is settled by the tick, which leaves its continuation notice owed', { plugins: [nounCaller] }, async ($, on) => {
  const fault = { isArmed: false }
  // why: armed by the continuation's submit, so only the settle that turns the pending notice into the continued one misses.
  const world = await queueHandoff($, on, {
    missSessionWrite: value => fault.isArmed && value.sessionId === 'next' && value.handoffNotice?.kind === 'continued',
    beforePromptSubmit: text => {
      if (text.startsWith(handoffResumeLead)) fault.isArmed = true
    },
  })
  await handoffTurn($, world)
  expect(world.sessions.get('next')?.handoffNotice?.kind).toBe('pending')
  fault.isArmed = false
  await advanceTicks(world, 1)
  expect(world.sessions.get('next')?.handoffNotice).toEqual({ kind: 'continued', key: world.sessions.get('sid')?.claim?.key, document: '/tmp/handoff.md' })
})

// contract: a person's completed handoff leaves the cleared chat with the unit and no notice owed, neither that it continued nor any other
test('a person\'s completed handoff owes no continuation notice', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startPersonHandoff($, world)
  await handoffTurn($, world)
  expect(world.commands).toEqual(['handoff', 'clear'])
  const cleared = world.sessions.get('next')
  expect({ unit: cleared?.unit, notice: cleared?.handoffNotice }).toEqual({ unit: { branch: 'feature', issues: [1] }, notice: undefined })
})

// contract: the core by itself never starts a handoff: a long unit's quiet answered turn end and the tick after it run no command, though op 4, asked for that same turn end, starts one
test('with the core alone, there is no automatic handoff', { plugins: [nounCaller] }, async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  await advanceTicks(world, 1)
  expect(world.commands).toEqual([])
  expect(await askAutomatic($, 'w')).toEqual({ kind: 'started' })
})
