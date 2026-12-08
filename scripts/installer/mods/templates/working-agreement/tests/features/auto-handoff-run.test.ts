import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Next } from 'claude-code'
import { createFeaturePort } from '../../hooks/core/feature-port'
import { humanOnlyFlowCommands } from '../../hooks/domain/coordinator'
import { handoffResumeLead, startHandoff } from '../../hooks/features/handoff'
import { handleTurnComplete, handleTurnStart } from '../../hooks/handlers/turn'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { test } from '../support/kit'
import { mailBox, mailNudge, readBox } from '../support/mail'
import { advanceTicks, enterOwnPrompt, runFlowCommand, startSession, startSkill } from '../support/helpers'
import { createTestPort, createWorld, records } from '../support/world'
import type { Options, World } from '../support/world'
import { arrangeUnit, continuation, deliver, handoffRuns, handoffTurn, quiet, spawnFile, stop, turn, unitBox } from '../support/auto-handoff'
import type { Unit } from '../support/auto-handoff'
import { buildOwedFailure, compactDirect, completeTurnDirect, enterDirect, judgeAnswerDirect, runHandoffTurnDirect, startDirectHandoff, startTurnDirect, stopDirect, writeHandoffDocument } from '../support/auto-handoff-run'
import { judgeQuietAnswer } from '../support/transient-handoff'
import { handoffTurnText } from '../support/world'

/** A failure path: how it is arranged, how it fails, and the chat that shows it. */
interface FailurePath { name: string; changes?: (unit: { world?: World }) => Options; fail: (unit: Unit, $: Engine) => Promise<void>; chat: string; reason: RegExp }

/** The tail of every failure notice, which holds later automatic handoffs. */
const held = 'automatic handoffs stop in this session until /flow handoff'

const failures: FailurePath[] = [
  { name: 'the run rejected', changes: () => ({ failedCommand: 'handoff' }), fail: ({ world }, $) => turn($, world, 'w'), chat: 'sid', reason: /\S/ },
  {
    name: 'the continuation refused', changes: () => ({ promptAnswer: text => text.startsWith(handoffResumeLead) ? { drop: 'refused by the engine' } : undefined }),
    fail: async ({ world }, $) => { await turn($, world, 'w'); await handoffTurn($, world) }, chat: 'next', reason: /refused by the engine/,
  },
  {
    name: 'an incomplete rebind', changes: holder => ({ renameFails: target => target === spawnFile && holder.world?.chat.id === 'next' }),
    fail: async ({ world }, $) => { await turn($, world, 'w'); await handoffTurn($, world) }, chat: 'next', reason: /^cleared and carried #1; .*was not changed/,
  },
]

/**
 * Tells whether a command publishes into the coordinator's mailbox, which a fault fails as a full disk.
 * @param argv - The command.
 * @returns Whether it is that publication.
 */
const isNoticeSend = (argv: string[]): boolean => argv[0] === 'ln' && !!argv[3]?.startsWith(`${records}/mail/coordinator-coord/new/`)

/**
 * Tells whether a message still waits unread in the unit's mailbox.
 * @param world - The world.
 * @param id - The message's id.
 * @returns Whether it is in new/.
 */
const isUnread = (world: World, id: string): boolean => world.files.has(`${unitBox}/new/${id}.1.json`)

/**
 * Reads the coordinator mail whose body carries a text.
 * @param world - The world.
 * @param text - The text.
 * @returns The bodies.
 */
const noticesWith = (world: World, text: string): string[] => readBox(world, mailBox('coordinator-coord'), 'new').map(mail => mail.body).filter(body => body.includes(text))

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
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'h' } as never,
    (async () => ({ text: '' })) as unknown as Next<'turn.complete'>)
  await world.clock.settle()
  expect(judged).toEqual(['held: handoff under way'])
  expect(handoffRuns(world)).toBe(1)
  expect(world.prompts).toEqual([continuation])
})

// contract: a wake that starts a turn while a handoff holds the mail is told the mail is held until the continuation, never that no mail waits
test('a wake during a handoff is told its mail is held until the continuation', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; 'the cancel gate takes no mail…' drives the held mail through the engine.
  const { world } = arrangeUnit(on)
  const { harness } = await startDirectHandoff(world)
  deliver(world, 'm1', 'Held until the continuation.')
  const context = await enterDirect(harness, mailNudge)
  expect(context).toContain('A handoff is under way, so the mod holds any mail for this session until the handoff\'s continuation enters: '
    + 'do not resume work, call no tool and send nothing; end the turn with one short line.')
  expect(context).not.toContain('No mail is waiting')
})

// contract: a handoff notice owed by a session with no unit branch is dropped, never kept for a later unit; the failure shows its reason followed by the run's trail
test('a failed handoff in a session with no unit drops its notice', async ($, on) => {
  const world = createWorld(on, { branch: 'feat' })
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await handoffTurn($, world, { reason: 'aborted' })
  expectTrailedFailure(world, 'turn interrupted')
  expect(world.sessions.get('sid')?.handoffNotice).toBeUndefined()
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
  expect(humanOnlyFlowCommands).toContain('handoff')
  expect((await $.tool.call({ tool: 'Bash', command: 'herdr pane send-text w1:p2 \'/flow handoff\'' })).deny).toContain('/flow handoff is the user\'s alone')
})

// contract: from the trigger until the continuation enters, no prompt, Stop, cancel gate or compaction takes mail, nor a nudge between /clear and the continuation; the mail enters with the continuation
test('mail waits from the trigger until the continuation, which delivers it', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; 'the cancel gate takes no mail…' drives the held mail through the engine, and 'a completed automatic handoff notifies…' its delivery with the continuation.
  const { world } = arrangeUnit(on)
  const nudges: string[] = []
  // why: a nudge that enters while /clear runs, before the rebind and the continuation.
  const direct = await startDirectHandoff(world, async () => { nudges.push(await enterDirect(direct.harness, mailNudge)) })
  deliver(world, 'm1', 'Held until the continuation.')
  expect(await enterDirect(direct.harness, mailNudge)).not.toContain('Held until the continuation.')
  await startTurnDirect(direct.harness, 'd')
  expect(await stopDirect(direct.harness)).not.toContain('Held until the continuation.')
  await completeTurnDirect(direct.harness, 'd')
  expect(await compactDirect(direct.harness)).not.toContain('Held until the continuation.')
  expect(isUnread(world, 'm1')).toBe(true)
  await runHandoffTurnDirect(direct)
  expect(nudges).toHaveLength(1)
  expect(nudges[0]).not.toContain('Held until the continuation.')
  expect(isUnread(world, 'm1')).toBe(true)
  expect(await enterDirect(direct.harness, continuation)).toContain('Held until the continuation.')
  expect(isUnread(world, 'm1')).toBe(false)
})

// contract: the cancel gate's deny takes no mail while a handoff runs
test('the cancel gate takes no mail while a handoff runs', async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  deliver(world, 'c1', 'Stop.', 'cancel', 'cur')
  deliver(world, 'm1', 'Held until the continuation.')
  const denied = await $.tool.call({ tool: 'Bash', command: 'true' })
  expect(denied.deny ?? '').toContain('cancelled its work')
  expect(denied.deny ?? '').not.toContain('Held until the continuation.')
  expect(isUnread(world, 'm1')).toBe(true)
})

// contract: the /handoff turn's Stop adds no block: no mail, no stale Verify, no request for a message
test('the /handoff turn\'s Stop adds no block', async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  deliver(world, 'm1', 'Held until the continuation.')
  expect(await handoffTurn($, world)).toBeUndefined()
  expect(world.commands).toEqual(['handoff', 'clear'])
})

// contract: a delivery turn that starts before the queued /handoff run, whose skill expands before that turn ends, neither fails nor completes the handoff; the handoff completes after its own turn
test('a delivery turn ahead of the queued /handoff is not taken for its turn', async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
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

// contract: a /handoff that never starts fails the handoff after three ticks counted only while no main-agent turn runs, naming why and the document it looked for, followed by the run's trail, sends the coordinator exactly one failure notice when persisted, and mail flows again
test('a /handoff that never starts fails after three idle ticks, and mail flows again', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  deliver(world, 'm1', 'Held until the handoff fails.')
  await $.turn.start({ text: 'long work', turnId: 'x' })
  await advanceTicks(world, 3)
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'x' })
  await world.clock.settle()
  await advanceTicks(world, 3)
  expect(readFailure(world)).toMatch(/^\/handoff did not start within 3 ticks of the session being idle, and no handoff document was taken: looked for (\/tmp\/handoff-\S+\.md), where the \/handoff turn was asked to write it \(no file at \1\); start the handoff again: \/flow handoff; trail: \S/)
  const failed = noticesWith(world, 'handoff failed: ')
  expect(failed).toHaveLength(1)
  expect(failed[0]).toContain(held)
  expect(world.files.get(`${records}/notices/feature.json`)).toContain('handoff failed: ')
  expect(await enterOwnPrompt($, mailNudge)).toContain('Held until the handoff fails.')
})

for (const path of failures) {
  // contract: a failed handoff shows its reason, clears nothing before /clear, and sends the coordinator exactly one failure notice when persisted
  test(`a handoff failed by ${path.name} shows its reason and notifies once`, async ($, on) => {
    const holder: { world?: World } = {}
    const unit = arrangeUnit(on, ['next'], path.changes?.(holder) ?? {})
    holder.world = unit.world
    await path.fail(unit, $)
    expect(unit.world.chat.id).toBe(path.chat)
    if (path.chat === 'sid') expect(unit.world.commands).not.toContain('clear')
    expect(readFailure(unit.world)).toMatch(path.reason)
    const failed = noticesWith(unit.world, 'handoff failed: ')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toContain(held)
    expect(unit.world.files.get(`${records}/notices/feature.json`)).toContain('handoff failed: ')
  })
}

// contract: a /handoff turn that writes no document fails the handoff with that reason, followed by the run's trail, once its grace period ends, clears nothing, and sends the coordinator exactly one failure notice when persisted
test('a handoff failed by no single document shows its reason and notifies once', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; the failure paths above drive the failure and its notice through the engine.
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
  const failed = noticesWith(world, 'handoff failed: ')
  expect(failed).toHaveLength(1)
  expect(failed[0]).toContain(held)
  expect(world.files.get(`${records}/notices/feature.json`)).toContain('handoff failed: ')
})

// contract: a handoff an interrupted turn failed clears nothing and shows its reason followed by the run's trail, and its failure notice, whose send fails, is sent exactly once by the next tick; no automatic handoff starts later in that session, and a person's /flow handoff starts one with no second notice
test('a handoff failed by the turn interrupted notifies once by the tick, starts nothing by itself, and /flow handoff starts one', async ($, on) => {
  const fault = { isArmed: true }
  const { world } = arrangeUnit(on, ['next'], { failRun: argv => fault.isArmed && isNoticeSend(argv) ? { exitCode: 1, stderr: 'disk full' } : undefined })
  await startSession($)
  await turn($, world, 'w')
  await handoffTurn($, world, { reason: 'aborted' })
  expect(world.commands).not.toContain('clear')
  expectTrailedFailure(world, 'turn interrupted')
  expect(noticesWith(world, 'handoff failed: ')).toHaveLength(0)
  fault.isArmed = false
  await advanceTicks(world, 1)
  const failed = noticesWith(world, 'handoff failed: ')
  expect(failed).toHaveLength(1)
  expect(failed[0]).toContain(held)
  expect(world.files.get(`${records}/notices/feature.json`)).toContain('handoff failed: ')
  const runs = handoffRuns(world)
  await turn($, world, 'later')
  expect(handoffRuns(world)).toBe(runs)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(runs + 1)
  expect(noticesWith(world, 'handoff failed: ')).toHaveLength(1)
})

// contract: a reload after /clear and the carried unit's rebind, before the continuation is marked submitted, leaves the carried session failed, the new load's session start sends the failure notice with no later turn, and the replaced load submits no continuation
test('a reload between /clear and the continuation fails the handoff and notifies at once', async (_$, on) => {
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
  expect({ isArmed: armed.isOn, reason: readFailure(world, 'next'), notices: noticesWith(world, 'handoff failed: ').length, prompts: world.prompts }).toEqual({
    isArmed: false, notices: 1, prompts: [],
    reason: 'the load that cleared the session ended before its carry-over finished (mod reload), so its continuation may have been submitted: check the pane; its document is /tmp/handoff.md; start the handoff again: /flow handoff',
  })
})

// contract: a completed automatic handoff sends the coordinator exactly one notice naming its document, kept in the notice record /flow report reads, even with another notice in between and further ticks; the mail it held enters with the continuation
test('a completed automatic handoff notifies the coordinator once with its document', async ($, on) => {
  const { world } = arrangeUnit(on)
  await startSession($)
  await turn($, world, 'w')
  deliver(world, 'm1', 'Held until the continuation.')
  await handoffTurn($, world)
  expect(noticesWith(world, 'continued in a new session from /tmp/handoff.md')).toHaveLength(1)
  expect(await enterOwnPrompt($, continuation)).toContain('Held until the continuation.')
  await turn($, world, 'r', quiet, 'error')
  await advanceTicks(world, 2)
  expect(noticesWith(world, 'continued in a new session from /tmp/handoff.md')).toHaveLength(1)
  expect(noticesWith(world, 'is blocked')).toHaveLength(1)
  expect(world.files.get(`${records}/notices/feature.json`)).toContain('continued in a new session from /tmp/handoff.md')
})

// contract: a person's completed handoff sends no continuation notice
test('a person\'s completed handoff sends no continuation notice', async ($, on) => {
  const { world } = arrangeUnit(on)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await handoffTurn($, world)
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(noticesWith(world, 'continued in a new session')).toHaveLength(0)
})

// contract: a handoff notice whose send fails stays owed and the session tick sends it, once
test('a handoff notice whose send fails is sent by the tick', async ($, on) => {
  const fault = { isArmed: true }
  const { world } = arrangeUnit(on, ['next'], {
    session: { flow: 'fix', ...buildOwedFailure('turn interrupted') },
    failRun: argv => fault.isArmed && isNoticeSend(argv) ? { exitCode: 1, stderr: 'disk full' } : undefined,
  })
  await startSession($)
  expect(noticesWith(world, 'handoff failed: turn interrupted')).toHaveLength(0)
  fault.isArmed = false
  await advanceTicks(world, 1)
  expect(noticesWith(world, 'handoff failed: turn interrupted')).toHaveLength(1)
  await advanceTicks(world, 1)
  expect(noticesWith(world, 'handoff failed: turn interrupted')).toHaveLength(1)
})

// contract: with autoHandoff false nothing starts by itself, and /flow handoff still hands off
test('autoHandoff off starts nothing by itself, and /flow handoff still hands off', { options: { autoHandoff: false } }, async ($, on) => {
  const { world } = arrangeUnit(on)
  await turn($, world, 'w')
  expect(handoffRuns(world)).toBe(0)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await handoffTurn($, world)
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(world.prompts).toEqual([continuation])
})
