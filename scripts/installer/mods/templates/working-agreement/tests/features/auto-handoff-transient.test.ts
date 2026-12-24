import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { Next } from 'claude-code'

import { endHandoffTurn } from '../../hooks/features/handoff'
import { handleStopFailure } from '../../hooks/handlers/turn'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { reloadModule } from '../support/reload'
import { enterOwnPrompt, runFlowCommand, startSession } from '../support/helpers'
import { createGate, records } from '../support/world'
import type { World } from '../support/world'
import { arrangeUnit, continuation, enterPrompt, handoffRuns, handoffTurn, quiet, stop, stopFailure, turn } from '../support/auto-handoff'
import { askAutomatic, expectHeld, judgeQuietAnswer, onRetry, queueHandoff, readFailure, readHandoffRow, startDirect, transient, unknownYet }
  from '../support/transient-handoff'
import { arrangeFailed, buildFirstFailure, judgeTurnEnd, startDirectWith, writeFailure } from '../support/auto-handoff-transient'

/** The engine's next StopFailure hook, which answers nothing. */
const nextStopFailure = (async () => ({})) as unknown as Next<'classic.StopFailure'>

/**
 * Asserts that the current chat shows a failed handoff and owes the notice of it, both in words that themselves say what comes next.
 * @param world - The world.
 * @param reason - The words.
 */
const expectWordedFailure = (world: World, reason: string): void => {
  const saved = world.sessions.get(world.chat.id)
  expect(readFailure(world)).toBe(reason)
  expect(saved?.handoffNotice).toEqual({ kind: 'failed', key: saved?.handoff?.key, reason, isOutcomeWorded: true })
}

/**
 * Asks op 4 at the end of a quiet answered turn, which starts the one retry of the failure the chat shows. The test loads `nounCaller`.
 * @param $ - The engine.
 * @param world - The world.
 */
async function startRetry($: Engine, world: World): Promise<void> {
  await turn($, world, 'retry')
  expect(await askAutomatic($, 'retry')).toEqual({ kind: 'started' })
  await world.clock.settle()
}

// contract: the /handoff prompt entered while its run is queued records its prompt id on the running handoff, which the earlier prompt's id never stands for
test('the /handoff prompt records its prompt id on the running handoff', { plugins: [nounCaller] }, async ($, on) => {
  const world = await queueHandoff($, on)
  await enterPrompt($, `/handoff ${world.commandArgs.at(-1) ?? ''}`, 'P')
  expect(world.sessions.get('sid')?.handoff).toMatchObject({ state: 'running', promptId: 'P' })
})

// contract: a StopFailure of a transient kind with the /handoff prompt's id, then its turn's error end, of a handoff the user typed names /flow handoff everywhere, and no automatic handoff: the failed record, the notice it owes and the Handoff row
test('a rate_limit StopFailure of a typed /flow handoff names the command that tries again on the record, its owed notice and the row', async ($, on) => {
  const { world } = arrangeUnit(on, ['next', 'third'])
  const reason = 'the /handoff turn ended on an API error (rate_limit); /flow handoff tries again'
  // why: the earlier prompt lets the /handoff prompt record its id (noteHandoffPrompt)
  await enterPrompt($, 'work', 'Q')
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await handoffTurn($, world, { promptId: 'P', reason: 'error', failure: 'rate_limit' })
  expectWordedFailure(world, reason)
  expect(await readHandoffRow($)).toContain(`not completed · ${reason}`)
})

// contract: op 4 retries a first attempt a transient kind failed at the next turn end that answers, once: never at one that ends with an error or aborted, nor while the retry runs
test('op 4 retries a transient failure at the next turn end that answers, once', async (_$, on) => {
  // why: direct dispatch, so the test pays no engine start; auto-handoff-safe-point asks op 4 after 'a turn aborted' and 'a turn ended with an error' through the engine, and 'a completed handoff gives a later transient failure its retry again' the retry.
  const { harness, port } = await startDirect(on)
  const world = harness.world
  await handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await world.clock.settle()
  expect(readFailure(world)).toBe(transient('rate_limit'))
  const runs = handoffRuns(world)
  expect(await judgeTurnEnd(port, 'e', 'error')).toBe('held: turn ended with error')
  expect(await judgeTurnEnd(port, 'a', 'aborted')).toBe('held: turn ended with aborted')
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(runs)
  expect(await judgeTurnEnd(port, 'later', 'answer')).toBe('started')
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(runs + 1)
  expect(await judgeTurnEnd(port, 'again', 'answer')).toBe('held: handoff under way')
})

for (const kind of ['server_error', 'overloaded']) {
  // contract: server_error and overloaded are transient as rate_limit is: the failure and the notice it owes are worded as retried, and the next quiet answer retries
  test(`the /handoff turn's ${kind} StopFailure is worded as retried, and the next quiet answer retries`, async (_$, on) => {
    // why: direct dispatch, so the test pays no engine start; 'the retry of a transient failure completes the handoff' and 'a completed handoff gives a later transient failure its retry again' drive the retry through the engine.
    const { harness, port } = await startDirect(on)
    await handleStopFailure(harness.port, { error: kind, prompt_id: 'P' } as never, nextStopFailure)
    expect(endHandoffTurn('h', 'error')).toBe(true)
    await harness.world.clock.settle()
    expectWordedFailure(harness.world, transient(kind))
    expect(await judgeQuietAnswer(port)).toBe('started')
  })
}

// contract: after a /handoff turn's error end left its kind not known, a late transient kind rewords the record and the Handoff row, owes a correction, and op 4 retries at the end of the turn under way once it answers quietly
test('a transient StopFailure after the /handoff turn ended rewords the failure, owes a correction and is retried', { plugins: [nounCaller] }, async ($, on) => {
  // why: the failed record is written as the error end leaves it, so the test pays no handoff start; auto-handoff-transient-held's 'an earlier turn's delayed StopFailure leaves the handoff held' and 'a delivery turn's StopFailure carrying the /handoff prompt id is not the handoff's' drive the error end and its not-yet-known record.
  const world = await arrangeFailed($, on, buildFirstFailure())
  await $.turn.start({ text: 'work', turnId: 'u' })
  await stopFailure($, 'rate_limit', { promptId: 'P' })
  expect({ reason: readFailure(world), correction: world.sessions.get('sid')?.handoffCorrection })
    .toEqual({ reason: transient('rate_limit'), correction: { key: 'sid:0', kind: 'rate_limit' } })
  expect(await readHandoffRow($)).toBe(`Handoff     not completed · ${transient('rate_limit')}`)
  await stop($, quiet)
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 'u' })
  await world.clock.settle()
  expect(await askAutomatic($, 'u')).toEqual({ kind: 'started' })
  await world.clock.settle()
  expect(handoffRuns(world)).toBe(1)
})

// contract: a typed /flow handoff whose API error has no kind yet, and then a late transient one, names only the command that tries again, before and after the kind is known
test('a late kind of a typed /flow handoff keeps naming the command that tries again', async (_$, on) => {
  const { harness } = await startDirect(on, false, false)
  expect(endHandoffTurn('h', 'error')).toBe(true)
  await harness.world.clock.settle()
  expect(readFailure(harness.world)).toBe('the /handoff turn ended on an API error whose kind is not known yet; /flow handoff tries again')
  await handleStopFailure(harness.port, { error: 'rate_limit', prompt_id: 'P' } as never, nextStopFailure)
  expect(readFailure(harness.world)).toBe('the /handoff turn ended on an API error (rate_limit); /flow handoff tries again')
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

// contract: the retry hands off as any automatic handoff does: its document, /clear and the continuation, with the failed record gone from the cleared chat, which owes the notice that it continued
test('the retry of a transient failure completes the handoff', { plugins: [nounCaller] }, async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
  await startRetry($, world)
  await handoffTurn($, world, { promptId: 'P2', turnId: 'h2' })
  expect(world.commands).toEqual(['handoff', 'clear'])
  expect(world.prompts).toEqual([continuation])
  const cleared = world.sessions.get('next')
  expect({ handoff: cleared?.handoff, notice: cleared?.handoffNotice })
    .toEqual({ handoff: undefined, notice: { kind: 'continued', key: world.sessions.get('sid')?.claim?.key, document: '/tmp/handoff.md' } })
})

for (const kind of ['rate_limit', 'billing_error']) {
  // contract: a retry a StopFailure of its own prompt fails, transient or not, stays held after a quiet answer; the failure and the notice it owes are worded on its retry with that kind, never promising another
  test(`a retry failed by ${kind} is worded on its retry and stays held`, { plugins: [nounCaller] }, async ($, on) => {
    const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
    await startRetry($, world)
    await handoffTurn($, world, { promptId: 'P2', reason: 'error', failure: kind, turnId: 'h2' })
    expectWordedFailure(world, onRetry(kind))
    await expectHeld($, world)
  })
}

// contract: a retry whose turn ends on an API error before any kind is worded, with the notice it owes, as not known on its retry; a late transient kind rewords the record, owes no correction, and it stays held
test('a retry\'s late transient kind owes no correction and stays held', { plugins: [nounCaller] }, async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('rate_limit'))
  await startRetry($, world)
  await handoffTurn($, world, { promptId: 'P2', reason: 'error', turnId: 'h2' })
  expectWordedFailure(world, onRetry('kind not known'))
  await stopFailure($, 'rate_limit', { promptId: 'P2' })
  expect({ reason: readFailure(world), correction: world.sessions.get('sid')?.handoffCorrection }).toEqual({ reason: onRetry('rate_limit'), correction: undefined })
  await expectHeld($, world)
})

// contract: after /flow handoff completes a handoff, op 4 starts nothing at the continuation's own turn end, and a new first attempt a transient error fails is retried once again
test('a completed handoff gives a later transient failure its retry again', { plugins: [nounCaller] }, async ($, on) => {
  const world = await arrangeFailed($, on, buildFirstFailure('invalid_request'))
  await runFlowCommand($, 'handoff')
  await world.clock.settle()
  await handoffTurn($, world, { turnId: 'h3' })
  expect(world.chat.id).toBe('next')
  expect(world.sessions.get('next')?.handoff).toBeUndefined()
  await enterOwnPrompt($, continuation)
  await turn($, world, 'r')
  expect(await askAutomatic($, 'r')).toMatchObject({ kind: 'held', gate: 'continuation turn' })
  const runs = handoffRuns(world)
  await writeFailure(world, buildFirstFailure('rate_limit', 'next:0'))
  await startRetry($, world)
  expect(handoffRuns(world)).toBe(runs + 1)
  expect(world.sessions.get('next')?.handoff).toMatchObject({ state: 'running', isRetry: true })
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

// contract: op 4 starts the retry while the StopFailure's pane refresh still reads, and the correction that StopFailure owed is then stale: op 4 settles it as such and drops it
test('a retry started during the StopFailure\'s refresh makes its correction stale, which op 4 drops', { plugins: [nounCaller] }, async ($, on) => {
  const gate = createGate()
  const armed = { isOn: false }
  // why: the pane refresh's listing of the dismissals holds the StopFailure's dispatch after its session snapshot was taken.
  const world = await arrangeFailed($, on, buildFirstFailure(), { beforeList: directory => {
    if (!armed.isOn || directory !== `${records}/d`) return undefined
    armed.isOn = false
    return gate.promise
  } })
  await startSession($)
  armed.isOn = true
  const raised = stopFailure($, 'rate_limit', { promptId: 'P' })
  await world.clock.settle()
  expect(armed.isOn).toBe(false)
  await startRetry($, world)
  expect(handoffRuns(world)).toBe(1)
  gate.open()
  await raised
  expect(world.sessions.get('sid')?.handoffCorrection).toEqual({ key: 'sid:0', kind: 'rate_limit' })
  expect(await callNoun($, 'step', { form: 'settle', correction: 'sid:0' })).toEqual({ kind: 'stale' })
  expect(world.sessions.get('sid')?.handoffCorrection).toBeUndefined()
})
