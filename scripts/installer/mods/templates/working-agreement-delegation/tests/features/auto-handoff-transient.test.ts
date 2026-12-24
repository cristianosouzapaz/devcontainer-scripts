import { expect } from 'claude-code/testing'
import type { Next } from 'claude-code'

import { endHandoffTurn } from '../../.claude-plugin/types/working-agreement/hooks/features/handoff'
import { handleStopFailure } from '../../.claude-plugin/types/working-agreement/hooks/handlers/turn'
import { test } from '../support/kit'
import { mailBox, readBox } from '../support/mail'
import { advanceTicks, startSession } from '../support/helpers'
import { createGate, records } from '../support/world'
import type { Options, World } from '../support/world'
import { arrangeUnit, handoffRuns, quiet, stop, turn } from '../support/auto-handoff'
import { failureNotices, judgeQuietAnswer, onRetry, transient, unknownYet } from '../support/transient-handoff'
import { arrangeFailed, buildFirstFailure, startDirectWith, tickDirect } from '../support/auto-handoff-transient'

/** The engine's next StopFailure hook, which answers nothing. */
const nextStopFailure = (async () => ({})) as unknown as Next<'classic.StopFailure'>

/**
 * Builds a delegated, long unit whose first automatic handoff failed on an API error a late StopFailure proved transient: its failure's
 * notice is sent, and the core owes the correction, as its StopFailure hook, which does not run beneath the layer here, leaves it.
 * @param on - The test's hook registration.
 * @param changes - World options added to the unit's.
 * @returns The world.
 */
const arrangeOwedCorrection = (on: Parameters<typeof arrangeUnit>[0], changes: Options = {}): World =>
  arrangeUnit(on, ['next'], { ...changes, session: { flow: 'fix', isLong: true, handoff: buildFirstFailure('rate_limit'), handoffCorrection: { key: 'sid:0', kind: 'rate_limit' } } }).world

/**
 * Tells whether a command publishes into the coordinator's mailbox, which a fault fails as a full disk.
 * @param argv - The command.
 * @returns Whether it is that publication.
 */
const isNoticeSend = (argv: string[]): boolean => argv[0] === 'ln' && !!argv[3]?.startsWith(`${records}/mail/coordinator-coord/new/`)

/**
 * Reads the handoff texts the layer kept for the unit's branch before their sends.
 * @param world - The world.
 * @returns The kept texts.
 */
const keptMails = (world: World): { key: string; kind: string; mailId: string; isSent: boolean }[] =>
  (JSON.parse(world.files.get(`${records}/notices/handoff-feature.json`) ?? '{"mails":[]}') as { mails: { key: string; kind: string; mailId: string; isSent: boolean }[] }).mails

// contract: an owed failure notice whose reason itself says what comes next is mailed as that reason alone, never followed by the word that automatic handoffs stop
test('a failure notice that words its own outcome is mailed as its reason alone', async ($, on) => {
  const reason = transient('rate_limit')
  const { world } = arrangeUnit(on, ['next'], { session: { flow: 'fix', handoff: buildFirstFailure('rate_limit'), handoffNotice: { kind: 'failed', key: 'sid:0', reason, isOutcomeWorded: true } } })
  await startSession($)
  expect(failureNotices(world)).toEqual([`#1 handoff failed: ${reason}`])
})

// contract: a failure op 4 would retry is retried neither at the layer's ticks nor at a turn end a subagent's id names; the same turn end of the main agent retries it
test('neither a tick nor a subagent\'s turn end retries a transient failure, which the main agent\'s does', async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
  await startSession($)
  await advanceTicks(world, 2)
  await $.turn.start({ text: 'work', turnId: 'w' })
  await stop($, quiet)
  // why: both ends name the turn whose Stop was quiet, so the subagent's id alone holds the retry back, never a turn with no Stop of its own.
  const ended = { reason: 'answer' as const, answer: '', durationMs: 0, isAborted: false, turnId: 'w' }
  await $.turn.complete({ ...ended, agentId: 'sub' })
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(0)
  await $.turn.complete(ended)
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(1)
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running', isRetry: true })
})

// contract: an owed correction is mailed once over the session's start and the ticks after it, naming the API error's kind and the retry it brings, and nothing stays owed
test('an owed correction is mailed once, naming the API error\'s kind', async ($, on) => {
  const world = arrangeOwedCorrection(on)
  await startSession($)
  await advanceTicks(world, 2)
  expect(failureNotices(world)).toEqual(['#1 handoff failure: the API error was rate_limit; automatic handoff retries at the next quiet turn that answers'])
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})

// contract: a correction that arrives while the failure notice's send is in flight is sent after it, never lost, and nothing stays owed
test('a correction raised during the failure notice\'s send follows it', async (_$, on) => {
  const gate = createGate()
  const reached = createGate()
  const holder: { world?: World } = {}
  // why: only the failure notice's publication is held, so the correction is raised while that send is in flight.
  const isFailureSend = (argv: string[]): boolean => isNoticeSend(argv) && !!holder.world?.files.get(argv[2] ?? '')?.includes('handoff failed')
  const armed = { isOn: true }
  const { harness } = await startDirectWith(on, { beforeRun: argv => {
    if (!armed.isOn || !isFailureSend(argv)) return undefined
    reached.open()
    return gate.promise
  } })
  const world = harness.world
  holder.world = world
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await world.clock.settle()
  // why: the layer sends the owed notice at its tick, whose send the gate holds.
  const ticked = tickDirect(harness)
  await reached.promise
  expect(failureNotices(world)).toEqual([])
  const raised = handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  armed.isOn = false
  gate.open()
  await raised
  await ticked
  await world.clock.settle()
  await tickDirect(harness)
  expect(failureNotices(world)).toEqual([`#1 handoff failed: ${unknownYet}`,
    '#1 handoff failure: the API error was rate_limit; automatic handoff retries at the next quiet turn that answers'])
  expect(world.sessions.get('sid')?.handoffNotice).toBeUndefined()
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})

// contract: a failed handoff that owes neither a notice nor a correction, as a retry whose kind came late, mails its coordinator nothing over the session's start, a turn end and a tick, and op 4 holds it at that turn end, so no handoff starts
test('a failed retry that owes no correction mails the coordinator nothing and stays held', async ($, on) => {
  const { world } = arrangeUnit(on, ['next'], { session: { flow: 'fix', isLong: true, handoff: { ...buildFirstFailure('rate_limit'), reason: onRetry('rate_limit'), isRetry: true } } })
  await startSession($)
  await turn($, world, 'later')
  await advanceTicks(world, 1)
  expect(readBox(world, mailBox('coordinator-coord'), 'new')).toEqual([])
  expect(handoffRuns(world)).toBe(0)
})

// contract: a correction whose send failed and is still owed when the retry starts is never delivered afterwards
test('a correction still owed when the retry starts is dropped unsent', async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeOwedCorrection(on, { failRun: argv => fault.isArmed && isNoticeSend(argv) ? { exitCode: 1, stderr: 'disk full' } : undefined })
  await startSession($)
  expect(keptMails(world)).toMatchObject([{ kind: 'correction', isSent: false }])
  await turn($, world, 'later')
  expect(handoffRuns(world)).toBe(1)
  fault.isArmed = false
  await advanceTicks(world, 2)
  expect(failureNotices(world)).toEqual([])
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})

// contract: a correction whose send failed is mailed at a later tick under the mail id the layer kept before its first attempt, and the core's correction field, settled before that attempt, stays cleared
test('a correction whose send failed is mailed at a later tick under the same mail id', async ($, on) => {
  const fault = { isArmed: true }
  const world = arrangeOwedCorrection(on, { failRun: argv => fault.isArmed && isNoticeSend(argv) ? { exitCode: 1, stderr: 'disk full' } : undefined })
  await startSession($)
  const kept = keptMails(world).find(mail => mail.kind === 'correction')
  expect({ kept, field: world.sessions.get('sid')?.handoffCorrection, mailed: failureNotices(world).filter(body => body.includes('handoff failure:')) })
    .toEqual({ kept: expect.objectContaining({ isSent: false }), field: undefined, mailed: [] })
  fault.isArmed = false
  await advanceTicks(world, 1)
  expect(failureNotices(world).filter(body => body.includes('handoff failure:'))).toHaveLength(1)
  expect([...world.files.keys()].filter(path => path.startsWith(`${records}/mail/coordinator-coord/new/${kept?.mailId ?? 'none'}`))).toHaveLength(1)
  expect({ kept: keptMails(world).find(mail => mail.kind === 'correction'), field: world.sessions.get('sid')?.handoffCorrection })
    .toEqual({ kept: expect.objectContaining({ mailId: kept?.mailId, isSent: true }), field: undefined })
})

// contract: a correction is not mailed while its failure notice is owed; once the notice is sent, the correction follows it
test('a correction waits while its failure notice is owed', async (_$, on) => {
  const holder: { world?: World } = {}
  const armed = { isOn: true }
  // why: only the failure notice's publication fails, so the correction's own send would land if the layer sent it.
  const isFailureSend = (argv: string[]): boolean => isNoticeSend(argv) && !!holder.world?.files.get(argv[2] ?? '')?.includes('handoff failed')
  const { harness } = await startDirectWith(on, { failRun: argv => armed.isOn && isFailureSend(argv) ? { exitCode: 1, stderr: 'disk full' } : undefined })
  const world = harness.world
  holder.world = world
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await world.clock.settle()
  await handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  await tickDirect(harness)
  expect(failureNotices(world)).toEqual([])
  armed.isOn = false
  await tickDirect(harness)
  await tickDirect(harness)
  expect(failureNotices(world)).toEqual([`#1 handoff failed: ${unknownYet}`,
    '#1 handoff failure: the API error was rate_limit; automatic handoff retries at the next quiet turn that answers'])
})

// contract: a retry recorded after the correction's settle and before its publication stops that send: the correction is never delivered
test('a retry started during the correction\'s send stops it', async (_$, on) => {
  const gate = createGate()
  const reached = createGate()
  const armed = { isOn: false }
  // why: the coordinator mailbox's creation is reached only by the send, after the correction's settle and before the publication lock; the layer's own turn end waits for that send, so the retry is judged directly, as another load's turn end judges it.
  const { harness, port } = await startDirectWith(on, { beforeRun: argv => {
    if (!armed.isOn || argv[0] !== 'mkdir' || !argv.includes(`${records}/mail/coordinator-coord/new`)) return undefined
    armed.isOn = false
    reached.open()
    return gate.promise
  } })
  const world = harness.world
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await world.clock.settle()
  await handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  await tickDirect(harness)
  expect(failureNotices(world)).toEqual([`#1 handoff failed: ${unknownYet}`])
  armed.isOn = true
  const ticking = tickDirect(harness)
  await reached.promise
  expect(await judgeQuietAnswer(port)).toBe('started')
  gate.open()
  await ticking
  await tickDirect(harness)
  expect(failureNotices(world)).toEqual([`#1 handoff failed: ${unknownYet}`])
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})
