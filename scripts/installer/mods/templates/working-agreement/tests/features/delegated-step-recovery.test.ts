import { expect } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { tickMs } from '../../hooks/core/timing'
import type { WorkingAgreementStepArgs } from '../../types'
import { diagnoseRuns, diagnosisComment, noFlow } from '../support/builders'
import { startSession } from '../support/helpers'
import { test } from '../support/kit'
import { callNoun, nounCaller } from '../support/noun-caller'
import { createWorld } from '../support/world'
import type { Checkout, Options, World } from '../support/world'

/** What every way of offering a start holds while none is offered. */
const noStart = { prompts: [], suggested: [], shown: [], fills: [], box: '' }
/** The open PR that closes issue 1 from the checked-out branch, which a Follow-up needs. */
const closing = { number: 5, state: 'OPEN', headRefName: 'feature', isCrossRepository: false, baseRepository: { nameWithOwner: 'owner/repo' } }
/** A Fix on issue 1 whose diagnosis waits for its approval. */
const waiting: Options = {
  session: { flow: 'fix', info: { 1: { title: 'bug', labels: ['ready-for-agent'] } } },
  unit: { runs: [diagnoseRuns[0]!] }, comments: { 1: [diagnosisComment] }, issueLabels: { 1: ['ready-for-agent'] },
}

/**
 * Applies a step through op 4 in a started session, as another plugin's hook does, then starts and ends the turn it came with.
 * @param $ - The engine, loaded with the caller plugin.
 * @param args - The step.
 * @returns Op 4's answer.
 */
async function applyInTurn($: Engine, args: WorkingAgreementStepArgs): Promise<unknown> {
  await startSession($)
  const answer = await callNoun($, 'step', args)
  await $.turn.start({ text: 'go on', turnId: 't' })
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 0, isAborted: false, turnId: 't' })
  return answer
}

/**
 * Reads every way a start prompt can reach the person.
 * @param world - The world.
 * @returns The prompts submitted, the suggestions, the prompt box's writes and its text.
 */
const readStarts = (world: World): Record<keyof typeof noStart, unknown> =>
  ({ prompts: world.prompts, suggested: world.suggestions, shown: world.shownSuggestions, fills: world.fills, box: world.box.text })

for (const [name, checkout, options, args, applied] of [
  ['an approval', { branch: 'fix' }, waiting, { form: 'apply', step: 'approve', diagnosis: diagnosisComment.url, cited: ['./check'] }, `Diagnosis approved: ${diagnosisComment.url}`],
  ['a skip', { branch: 'fix' }, waiting, { form: 'apply', step: 'skip', args: 'diagnose no command reproduces it' }, 'Skipped Diagnose: no command reproduces it'],
  ['a follow-up', { branch: 'feature', ahead: 2 }, { session: noFlow, closingPrs: { 1: [closing] } }, { form: 'apply', step: 'follow-up', args: '#1' }, 'Flow declared: Follow-up'],
] as [string, Checkout, Options, WorkingAgreementStepArgs, string][]) {
  // group: Start of a step applied through op 4
  // contract: a step op 4 applies for another plugin, whatever its kind, offers no start, neither submitted nor pre-filled: the call, the core's turn start and end and a settled clock submit and pre-fill nothing
  test(`op 4 applies ${name} and offers no start prompt, submitted or pre-filled, through its turn's end`, { plugins: [nounCaller] }, async ($, on) => {
    const world = createWorld(on, checkout, options)
    expect(await applyInTurn($, args)).toEqual({ kind: 'applied', text: expect.stringContaining(applied) })
    await world.clock.settle()
    expect(readStarts(world)).toEqual(noStart)
  })

  // contract: a step op 4 applies for another plugin, whatever its kind, offers no start later either: a tick of the core after the turn's end, with no further prompt, submits and pre-fills nothing
  test(`op 4 applies ${name} and offers no start prompt at a tick after its turn's end`, { plugins: [nounCaller] }, async ($, on) => {
    const world = createWorld(on, checkout, options)
    expect(await applyInTurn($, args)).toEqual({ kind: 'applied', text: expect.stringContaining(applied) })
    await world.clock.advance(tickMs)
    await world.clock.settle()
    expect(readStarts(world)).toEqual(noStart)
  })
}
