import { expect } from 'claude-code/testing'
import type { Next } from 'claude-code'

import { endHandoffTurn } from '../../hooks/features/handoff'
import { handleStopFailure, handleTurnComplete } from '../../hooks/handlers/turn'
import { test } from '../support/kit'
import { mailBox, readBox } from '../support/mail'
import { reloadModule } from '../support/reload'
import { advanceTicks, enterOwnPrompt, runFlowCommand, startSession } from '../support/helpers'
import { createGate, records } from '../support/world'
import type { World } from '../support/world'
import { arrangeUnit, continuation, enterPrompt, handoffRuns, handoffTurn, quiet, spawnFile, stop, stopFailure, turn } from '../support/auto-handoff'
import { expectHeld, failureNotices, judgeQuietAnswer, onRetry, queueHandoff, readFailure, readHandoffRow, startDirect, transient, unknownYet }
  from '../support/transient-handoff'
import { arrangeFailed, buildFirstFailure, judgeTurnEnd, startDirectWith, tickDirect, writeFailure } from '../support/auto-handoff-transient'

/** The engine's next StopFailure hook, which answers nothing. */
const nextStopFailure = (async () => ({})) as unknown as Next<'classic.StopFailure'>

/** The engine's next turn.complete hook, which answers nothing. */
const nextTurnComplete = (async () => ({ text: '' })) as unknown as Next<'turn.complete'>

// contract: the /handoff prompt entered while its run is queued records its prompt id on the running handoff, which the earlier prompt's id never stands for
test('the /handoff prompt records its prompt id on the running handoff', async ($, on) => {
  const world = await queueHandoff($, on)
  await enterPrompt($, `/handoff ${world.commandArgs.at(-1) ?? ''}`, 'P')
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running', promptId: 'P' })
})

// contract: a StopFailure of a transient kind with the /handoff prompt's id, then its turn's error end, words a retry everywhere: the failed record, the Handoff row and the coordinator's notice
test('a rate_limit StopFailure before the /handoff turn\'s error end words a retry everywhere', async ($, on) => {
  const kind = 'rate_limit'
  const { world } = arrangeUnit(on, ['next', 'third'])
  // why: the wording never depends on who started the handoff, and the earlier prompt lets the /handoff prompt record its id (noteHandoffPrompt)
  await enterPrompt($, 'work', 'Q')
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await handoffTurn($, world, { promptId: 'P', reason: 'error', failure: kind })
  expect(readFailure(world)).toBe(transient(kind))
  expect(await readHandoffRow($)).toBe(`Handoff     not completed · ${transient(kind)}`)
  expect(failureNotices(world)).toEqual([`#1 handoff failed: ${transient(kind)}`])
})

// contract: a first attempt a transient kind failed is retried only by the next quiet answer of the main agent, once: never by a tick, a subagent's answer, or a turn that ends with an error or aborted
test('a transient failure is retried at the next quiet answer of the main agent, once', async (_$, on) => {
  // why: direct dispatch through the real tick and turn-end handlers; the engine keeps the error and aborted gates in auto-handoff-safe-point's 'a turn aborted' and 'a turn ended with an error' rows, and the one retry in 'a completed handoff gives a later transient failure its retry again'.
  const { harness, port } = await startDirect(on)
  const world = harness.world
  await handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await world.clock.settle()
  expect(readFailure(world)).toBe(transient('rate_limit'))
  const runs = handoffRuns(world)
  await tickDirect(harness)
  await tickDirect(harness)
  await handleTurnComplete(harness.port, { reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 's', agentId: 'sub' } as never, nextTurnComplete)
  expect(await judgeTurnEnd(port, 'e', 'error')).toBe('held: turn ended with error')
  expect(await judgeTurnEnd(port, 'a', 'aborted')).toBe('held: turn ended with aborted')
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(runs)
  expect(await judgeTurnEnd(port, 'later', 'answer')).toBe('started')
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(runs + 1)
  expect(await judgeTurnEnd(port, 'again', 'answer')).toBe('held: handoff under way')
})

// contract: server_error is transient as rate_limit is: worded as retried, and the next quiet answer retries
test('a server_error StopFailure of the /handoff turn is retried at the next quiet answer', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; 'the retry of a transient failure completes the handoff' and 'a completed handoff gives a later transient failure its retry again' drive the retry through the engine.
  const { harness, port } = await startDirect(on)
  await handleStopFailure(harness.port, { error: 'server_error', prompt_id: 'P' } as never, nextStopFailure)
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await harness.world.clock.settle()
  expect(failureNotices(harness.world)).toEqual([`#1 handoff failed: ${transient('server_error')}`])
  expect(await judgeQuietAnswer(port)).toBe('started')
})

// contract: overloaded is transient as rate_limit is: worded as retried, and the next quiet answer retries
test('an overloaded StopFailure of the /handoff turn is retried at the next quiet answer', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; 'a rate_limit StopFailure before the /handoff turn's error end words a retry everywhere' drives a transient kind's wording through the engine, and 'the retry of a transient failure completes the handoff' its retry.
  const { harness, port } = await startDirect(on)
  await handleStopFailure(harness.port, { error: 'overloaded', prompt_id: 'P' } as never, nextStopFailure)
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await harness.world.clock.settle()
  expect(failureNotices(harness.world)).toEqual([`#1 handoff failed: ${transient('overloaded')}`])
  expect(await judgeQuietAnswer(port)).toBe('started')
})

// contract: after a /handoff turn's error end left its kind not known, a late transient kind sends a correction, rewords the row, and the turn under way retries when it answers quietly
test('a transient StopFailure after the /handoff turn ended corrects the notice and retries', async ($, on) => {
  // why: the failed record is written as the error end leaves it, so the test pays no handoff start; auto-handoff-transient-held's 'an earlier turn's delayed StopFailure leaves the handoff held' and 'a delivery turn's StopFailure carrying the /handoff prompt id is not the handoff's' drive the error end and its not-yet-known record.
  const world = await arrangeFailed($, on, buildFirstFailure())
  await startSession($)
  await $.turn.start({ text: 'work', turnId: 'u' })
  await stopFailure($, 'rate_limit', { promptId: 'P' })
  expect(failureNotices(world)).toEqual(['#1 handoff failure: the API error was rate_limit; automatic handoff retries at the next quiet turn that answers'])
  expect(await readHandoffRow($)).toBe(`Handoff     not completed · ${transient('rate_limit')}`)
  await stop($, quiet)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'u' })
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(1)
})

// contract: a correction that arrives while the failure notice's send is in flight is sent after it, never lost, and nothing stays owed
test('a correction raised during the failure notice\'s send follows it', async (_$, on) => {
  const gate = createGate()
  const reached = createGate()
  const holder: { world?: World } = {}
  // why: only the failure notice's publication is held, so the correction is raised while that send is in flight.
  const isFailureSend = (argv: string[]): boolean => argv[0] === 'ln' && !!argv[3]?.startsWith(`${records}/mail/coordinator-coord/new/`)
    && !!holder.world?.files.get(argv[2] ?? '')?.includes('handoff failed')
  const armed = { isOn: true }
  const { harness } = await startDirectWith(on, { beforeRun: argv => {
    if (!armed.isOn || !isFailureSend(argv)) return undefined
    reached.open()
    return gate.promise
  } })
  const world = harness.world
  holder.world = world
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await reached.promise
  expect(failureNotices(world)).toEqual([])
  const raised = handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  armed.isOn = false
  gate.open()
  await raised
  await world.clock.settle()
  await tickDirect(harness)
  expect(failureNotices(world)).toEqual([`#1 handoff failed: ${unknownYet}`,
    '#1 handoff failure: the API error was rate_limit; automatic handoff retries at the next quiet turn that answers'])
  expect(world.sessions.get('sid')?.handoffNotice).toBeUndefined()
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})

// contract: a reload between the /handoff turn's error end and its late transient StopFailure still attaches the kind, and the next quiet answer retries
test('a late transient kind attaches across a reload and retries', async (_$, on) => {
  const { harness, port } = await startDirect(on)
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await harness.world.clock.settle()
  expect(readFailure(harness.world)).toBe(unknownYet)
  await reloadModule(harness)
  await handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  expect(readFailure(harness.world)).toBe(transient('rate_limit'))
  expect(await judgeQuietAnswer(port)).toBe('started')
  expect(harness.world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running', isRetry: true })
})

// contract: the retry hands off as any handoff does: its document, /clear, the continuation, the rebound spawn record and the continued notice, with the failed record gone
test('the retry of a transient failure completes the handoff', async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
  await turn($, world, 'later')
  await handoffTurn($, world, { promptId: 'P2', turnId: 'h2' })
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(world.prompts).toEqual([continuation])
  expect(JSON.parse(world.files.get(spawnFile) ?? '{}')).toMatchObject({ sessionId: 'next' })
  expect(readBox(world, mailBox('coordinator-coord'), 'new').filter(mail => mail.body.includes('continued in a new session from /tmp/handoff.md'))).toHaveLength(1)
  expect(world.sessions.get('next')?.handoff).toBeUndefined()
})

// contract: a retry a transient StopFailure of its own prompt fails holds after a quiet answer, worded on its retry with the kind, never promising another
test('a retry a transient error fails holds until /flow handoff', async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
  await turn($, world, 'later')
  await handoffTurn($, world, { promptId: 'P2', reason: 'error', failure: 'rate_limit', turnId: 'h2' })
  expect(readFailure(world)).toBe(onRetry('rate_limit'))
  expect(failureNotices(world).at(-1)).toBe(`#1 handoff failed: ${onRetry('rate_limit')}`)
  await expectHeld($, world)
})

// contract: a retry a non-transient StopFailure fails holds, worded on its retry with that kind
test('a retry a non-transient error fails is worded on its retry', async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
  await turn($, world, 'later')
  await handoffTurn($, world, { promptId: 'P2', reason: 'error', failure: 'billing_error', turnId: 'h2' })
  expect(readFailure(world)).toBe(onRetry('billing_error'))
  expect(failureNotices(world).at(-1)).toBe(`#1 handoff failed: ${onRetry('billing_error')}`)
  await expectHeld($, world)
})

// contract: a retry whose turn ends on an API error before any kind is worded as not known on its retry; a late transient kind sends no correction and it stays held
test('a retry\'s late transient kind sends no correction and stays held', async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
  await turn($, world, 'later')
  await handoffTurn($, world, { promptId: 'P2', reason: 'error', turnId: 'h2' })
  expect(failureNotices(world).at(-1)).toBe(`#1 handoff failed: ${onRetry('kind not known')}`)
  await stopFailure($, 'rate_limit', { promptId: 'P2' })
  expect(failureNotices(world).filter(body => body.includes('handoff failure:'))).toEqual([])
  await expectHeld($, world)
})

// contract: after /flow handoff completes a handoff, a new first attempt a transient error fails is retried once again
test('a completed handoff gives a later transient failure its retry again', async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('invalid_request'))
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await handoffTurn($, world, { turnId: 'h3' })
  expect(world.chat.id).toBe('next')
  expect(world.sessions.get('next')?.handoff).toBeUndefined()
  await enterOwnPrompt($, continuation)
  await turn($, world, 'r')
  const runs = handoffRuns(world)
  await writeFailure(world, buildFirstFailure('rate_limit', 'next:0'))
  await turn($, world, 'later2')
  expect(handoffRuns(world)).toBe(runs + 1)
  expect(world.sessions.get('next')?.handoff).toMatchObject({ state: 'running', isRetry: true })
})

// contract: a correction whose send failed and is still owed when the retry starts is never delivered afterwards
test('a correction still owed when the retry starts is dropped unsent', async ($, on) => {
  const fault = { isArmed: false }
  const world = await arrangeFailed($, on, buildFirstFailure(), {
    failRun: argv => fault.isArmed && argv[0] === 'ln' && argv[3]?.startsWith(`${records}/mail/coordinator-coord/new/`) ? { exitCode: 1, stderr: 'disk full' } : undefined,
  })
  await startSession($)
  fault.isArmed = true
  await stopFailure($, 'rate_limit', { promptId: 'P' })
  await turn($, world, 'later')
  expect(handoffRuns(world)).toBe(1)
  fault.isArmed = false
  await advanceTicks(world, 2)
  expect(failureNotices(world).filter(body => body.includes('handoff failure:'))).toEqual([])
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})

// contract: a StopFailure raised while the failure's write waits at the record lock still attaches its kind, and the next quiet answer retries
test('a StopFailure racing the failure\'s write still attaches', async (_$, on) => {
  const gate = createGate()
  const reached = createGate()
  const armed = { isOn: true }
  // why: the failure's write is held inside the record lock, where the StopFailure's own write waits behind it.
  const { harness, port } = await startDirectWith(on, {}, world => ({ writeSessionState: async (value, expected) => {
    if (armed.isOn && value.handoff?.state === 'failed') {
      reached.open()
      await gate.promise
    }
    return world.directSessionState.writeSessionState(value, expected)
  } }))
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await reached.promise
  const raised = handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  armed.isOn = false
  gate.open()
  await raised
  await harness.world.clock.settle()
  expect(readFailure(harness.world)).toBe(transient('rate_limit'))
  expect(await judgeQuietAnswer(port)).toBe('started')
})

// contract: a retry recorded after the correction's initial check and before its publication stops that send: the correction is never delivered
test('a retry started during the correction\'s send stops it', async ($, on) => {
  const gate = createGate()
  const armed = { isOn: false }
  // why: the coordinator mailbox's creation is reached only by the send, after the correction's initial check and before the publication lock.
  const world = await arrangeFailed($, on, buildFirstFailure(), { beforeRun: argv => {
    if (!armed.isOn || argv[0] !== 'mkdir' || !argv.includes(`${records}/mail/coordinator-coord/new`)) return undefined
    armed.isOn = false
    return gate.promise
  } })
  await startSession($)
  armed.isOn = true
  const raised = stopFailure($, 'rate_limit', { promptId: 'P' })
  await world.clock.settle()
  expect(armed.isOn).toBe(false)
  await turn($, world, 'later')
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running', isRetry: true })
  gate.open()
  await raised
  await advanceTicks(world, 2)
  expect(failureNotices(world).filter(body => body.includes('handoff failure:'))).toEqual([])
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})

// contract: a retry recorded while the StopFailure's pane refresh reads stops the correction its stale snapshot still owes
test('a retry started during the StopFailure\'s refresh stops the stale correction', async ($, on) => {
  const gate = createGate()
  const armed = { isOn: false }
  // why: the pane refresh's read of the coordinator's delegation holds the StopFailure's dispatch after its session snapshot was taken.
  const world = await arrangeFailed($, on, buildFirstFailure(), { beforeRead: path => {
    if (!armed.isOn || path !== `${records}/delegation/coord.json`) return undefined
    armed.isOn = false
    return gate.promise
  } })
  await startSession($)
  armed.isOn = true
  const raised = stopFailure($, 'rate_limit', { promptId: 'P' })
  await world.clock.settle()
  expect(armed.isOn).toBe(false)
  await turn($, world, 'later')
  expect(handoffRuns(world)).toBe(1)
  gate.open()
  await raised
  await advanceTicks(world, 2)
  expect(failureNotices(world).filter(body => body.includes('handoff failure:'))).toEqual([])
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})
