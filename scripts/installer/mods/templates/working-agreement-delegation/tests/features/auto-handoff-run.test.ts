import { expect } from 'claude-code/testing'

import { createFeaturePort } from '../../.claude-plugin/types/working-agreement/hooks/core/feature-port'
import { armHandoffTurn, startHandoff } from '../../.claude-plugin/types/working-agreement/hooks/features/handoff'
import { createModuleHarness, newProcess, reloadModule } from '../support/reload'
import type { ModuleHarness } from '../support/reload'
import { test } from '../support/kit'
import { mailBox, mailNudge, readBox } from '../support/mail'
import { advanceTicks, runFlowCommand, startSession } from '../support/helpers'
import { createTestPort, handoffTurnText, records } from '../support/world'
import type { World } from '../support/world'
import { arrangeUnit, continuation, deliver, handoffRuns, quiet, stop, turn, unitBox } from '../support/auto-handoff'
import { buildOwedFailure, compactDirect, completeTurnDirect, enterDirect, runHandoffTurnDirect, startDirectHandoff, startTurnDirect, stopDirect, writeHandoffDocument } from '../support/auto-handoff-run'
import { noticeHandoff } from '../../hooks/core/coordinator-notice'
import { readFault } from '../../hooks/core/delegation-faults'
import type { EnginePort } from '../../hooks/core/engine-port'
import { settle } from '../../hooks/lib/result'

/** A way the owed handoff texts cannot be sent: the port the send runs on, built over the world's. */
interface UnsentClass { name: string; port: (world: World) => EnginePort }

/** The tail of every failure notice, which holds later automatic handoffs. */
const held = 'automatic handoffs stop in this session until /flow handoff'

/** The ways the owed handoff texts cannot be sent, one per class of read the send needs. */
const unsentClasses: UnsentClass[] = [
  { name: 'op 1\'s handoff unreadable', port: world => ({ ...createTestPort(world), readFlow: async () => ({ handoff: { kind: 'unreadable', why: 'EIO' } }) }) },
  {
    name: 'the common directory unreadable',
    port: world => {
      const base = createTestPort(world)
      // why: a fresh cwd reader keys a fresh common-directory memo, so the read the send makes is not answered from op 1's.
      return { ...base, readCwd: () => base.readCwd(), processes: { ...base.processes,
        run: (argv, options) => argv.includes('--git-common-dir') ? Promise.resolve({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository', isStdoutTruncated: false, isStderrTruncated: false }) : base.processes.run(argv, options) } }
    },
  },
  {
    name: 'one bad entry in the handoff mail record',
    port: world => {
      world.files.set(`${records}/notices/handoff-feature.json`, JSON.stringify({ v: 1, mails: [{ key: 'x' }] }))
      return createTestPort(world)
    },
  },
  {
    name: 'the coordinator\'s mailbox cannot be written',
    port: world => {
      const base = createTestPort(world)
      return { ...base, processes: { ...base.processes, run: (argv, options) => argv[0] === 'ln' && !!argv[3]?.startsWith(`${records}/mail/coordinator-coord/new/`)
        ? Promise.resolve({ exitCode: 1, stdout: '', stderr: 'disk full', isStdoutTruncated: false, isStderrTruncated: false }) : base.processes.run(argv, options) } }
    },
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

// contract: a wake that starts a turn while a handoff holds the mail is told the mail is held until the continuation, never that no mail waits
test('a wake during a handoff is told its mail is held until the continuation', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; 'the /handoff turn\'s Stop takes no mail and asks for no message' drives the held mail through the engine.
  const { world } = arrangeUnit(on)
  const { harness } = await startDirectHandoff(world)
  deliver(world, 'm1', 'Held until the continuation.')
  const context = await enterDirect(harness, mailNudge)
  expect(context).toContain('A handoff is under way, so the mod holds any mail for this session until the handoff\'s continuation enters: '
    + 'do not resume work, call no tool and send nothing; end the turn with one short line.')
  expect(context).not.toContain('No mail is waiting')
})

// contract: from the trigger until the continuation enters, no prompt, Stop or compaction takes mail, nor a nudge between /clear and the continuation; the mail enters with the continuation
test('mail waits from the trigger until the continuation, which delivers it', async (_$, on) => {
  // why: direct dispatch, so the core's turns and carry-over run beneath the layer's hooks; 'the /handoff turn\'s Stop takes no mail and asks for no message' drives the held mail through the engine.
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

// contract: while op 1 names the running turn as the /handoff turn, its Stop takes no mail and asks for no message; once that handoff is reset, the turn's next Stop takes the mail and the one after it asks for a message
test('the /handoff turn\'s Stop takes no mail and asks for no message', async ($, on) => {
  const { world } = arrangeUnit(on)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  deliver(world, 'm1', 'Held until the continuation.')
  const text = handoffTurnText(world)
  await $.turn.start({ text, turnId: 'h' })
  // why: the core's own turn start, which binds the /handoff turn op 1 names, does not run beneath the layer here.
  armHandoffTurn('h', text)
  expect(await stop($, quiet)).toBeUndefined()
  expect(isUnread(world, 'm1')).toBe(true)
  await runFlowCommand($, 'handoff cancel')
  expect(await stop($, quiet)).toContain('Held until the continuation.')
  expect(await stop($, quiet)).toContain('with no message to its coordinator')
})

// contract: a /handoff that never starts is told to the coordinator exactly once, worded as holding later automatic handoffs and kept in the notice record /flow report reads, and the mail it held enters at the next prompt
test('a /handoff that never starts is told to the coordinator once, and the mail it held enters at the next prompt', async (_$, on) => {
  // why: direct dispatch, so the core's tick, which fails the handoff, and the layer's, which tells of it, both run.
  const { world } = arrangeUnit(on)
  const { harness } = await startDirectHandoff(world)
  deliver(world, 'm1', 'Held until the handoff fails.')
  expect(await enterDirect(harness, mailNudge)).not.toContain('Held until the handoff fails.')
  await harness.tick()
  await harness.tick()
  await harness.tick()
  await harness.tick()
  const failed = noticesWith(world, 'handoff failed: /handoff did not start within 3 ticks')
  expect(failed).toHaveLength(1)
  expect(failed[0]).toContain(held)
  expect(world.files.get(`${records}/notices/feature.json`)).toContain('handoff failed: ')
  expect(await enterDirect(harness, mailNudge)).toContain('Held until the handoff fails.')
})

// contract: an owed handoff failure is told to the coordinator once over the session's start and the ticks after it, in its own words followed by what it holds back, and kept in the notice record /flow report reads
test('an owed handoff failure is told once, worded as holding later automatic handoffs, and kept in the notice record', async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: { flow: 'fix', ...buildOwedFailure('refused by the engine') } })
  await startSession($)
  await advanceTicks(world, 2)
  expect(noticesWith(world, 'handoff failed: ')).toEqual([`#1 handoff failed: refused by the engine; ${held}`])
  expect(world.files.get(`${records}/notices/feature.json`)).toContain('handoff failed: refused by the engine')
})

// contract: a handoff failure already told to the coordinator is not told again once a person's /flow handoff starts another handoff
test('a told handoff failure is not told again once /flow handoff starts another handoff', async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: { flow: 'fix', ...buildOwedFailure('turn interrupted') } })
  await startSession($)
  expect(noticesWith(world, 'handoff failed: ')).toHaveLength(1)
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(1)
  await advanceTicks(world, 2)
  expect(noticesWith(world, 'handoff failed: ')).toHaveLength(1)
})

// contract: a handoff failure the core's part of a session start records, as after a reload between /clear and the continuation, is told to the coordinator by the layer's part of that same start, with no later turn and no tick
test('a handoff a reload fails between /clear and the continuation is told to the coordinator by that session start', async (_$, on) => {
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
  expect({ isArmed: armed.isOn, notices: noticesWith(world, 'handoff failed: the load that cleared the session ended before its carry-over finished (mod reload)').length })
    .toEqual({ isArmed: false, notices: 1 })
})

// contract: a completed automatic handoff sends the coordinator exactly one notice naming its document, kept in the notice record /flow report reads, even with another notice in between and further ticks; the mail it held enters with the continuation
test('a completed automatic handoff notifies the coordinator once with its document', async (_$, on) => {
  // why: direct dispatch, so the core's turn end and carry-over, which owe the notice, run beneath the layer's hooks.
  const { world } = arrangeUnit(on)
  const direct = await startDirectHandoff(world)
  deliver(world, 'm1', 'Held until the continuation.')
  await runHandoffTurnDirect(direct)
  await direct.harness.tick()
  expect(noticesWith(world, 'continued in a new session from /tmp/handoff.md')).toHaveLength(1)
  expect(await enterDirect(direct.harness, continuation)).toContain('Held until the continuation.')
  await startTurnDirect(direct.harness, 'r')
  await completeTurnDirect(direct.harness, 'r', 'error')
  await direct.harness.tick()
  await direct.harness.tick()
  expect(noticesWith(world, 'continued in a new session from /tmp/handoff.md')).toHaveLength(1)
  expect(noticesWith(world, 'is blocked')).toHaveLength(1)
  expect(world.files.get(`${records}/notices/feature.json`)).toContain('continued in a new session from /tmp/handoff.md')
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

// contract: a handoff notice kept by a failed send and kept again by the tick's resend keeps one record under one mail id, which the delivered mail carries
test('a handoff notice kept twice keeps the mail id of its first keep', async ($, on) => {
  const fault = { isArmed: true }
  const { world } = arrangeUnit(on, ['next'], {
    session: { flow: 'fix', ...buildOwedFailure('turn interrupted') },
    failRun: argv => fault.isArmed && isNoticeSend(argv) ? { exitCode: 1, stderr: 'disk full' } : undefined,
  })
  const kept = (): { key: string; mailId: string }[] =>
    (JSON.parse(world.files.get(`${records}/notices/handoff-feature.json`) ?? '{"mails":[]}') as { mails: { key: string; mailId: string }[] }).mails
  await startSession($)
  const first = kept()
  fault.isArmed = false
  await advanceTicks(world, 1)
  expect({ first: first.length, kept: kept().map(mail => mail.mailId), sent: readBox(world, mailBox('coordinator-coord'), 'new').filter(mail => mail.body.includes('handoff failed: turn interrupted')).map(mail => mail.id) })
    .toEqual({ first: 1, kept: [first[0]?.mailId], sent: [first[0]?.mailId] })
})

for (const unsent of unsentClasses) {
  // group: Owed handoff texts that cannot be sent
  // contract: owed handoff texts that cannot be sent stay owed, fail the send so its caller logs it, and hold the layer's fault, which the next prompt and /flow report show, until a send runs through, which sends the notice once
  test(`owed handoff texts that cannot be sent are reported and stay owed: ${unsent.name}`, async (_$, on) => {
    const { world } = arrangeUnit(on, ['next'], { session: { flow: 'fix', ...buildOwedFailure('turn interrupted') } })
    await world.ready
    const failed = await settle(noticeHandoff(unsent.port(world)))
    expect({ isOk: failed.isOk, fault: readFault('handoff-notice') !== null, sent: noticesWith(world, 'handoff failed: turn interrupted').length })
      .toEqual({ isOk: false, fault: true, sent: 0 })
    world.files.delete(`${records}/notices/handoff-feature.json`)
    await noticeHandoff(createTestPort(world))
    expect({ fault: readFault('handoff-notice'), sent: noticesWith(world, 'handoff failed: turn interrupted').length }).toEqual({ fault: null, sent: 1 })
  })
}

// contract: a session that owes no handoff text sends nothing and raises no fault, even while another session's mirror cannot be read
test('an unreadable mirror of another session raises no handoff-notice fault in a session that owes nothing', async (_$, on) => {
  const mirror = `${records}/s/other.json`
  const { world } = arrangeUnit(on, ['next'], { failRead: path => path === mirror })
  world.files.set(mirror, '{}')
  await world.ready
  const sent = await settle(noticeHandoff(createTestPort(world)))
  expect({ isOk: sent.isOk, fault: readFault('handoff-notice') }).toEqual({ isOk: true, fault: null })
})

// contract: with autoHandoff false, a long delegated unit's quiet answered turn end, which starts a handoff with the option on, starts none
test('autoHandoff off starts no handoff at a turn end', { options: { autoHandoff: false } }, async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: { flow: 'fix', isLong: true } })
  await turn($, world, 'w')
  expect({ runs: handoffRuns(world), handoff: world.sessions.get('sid')?.handoff }).toEqual({ runs: 0, handoff: undefined })
})
