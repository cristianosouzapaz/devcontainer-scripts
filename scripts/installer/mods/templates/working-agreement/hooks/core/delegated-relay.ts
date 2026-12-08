import { matchRead } from '../lib/read'
import { bodyLimit, clipText, coordinatorAddress } from '../domain/mail'
import type { Envelope } from '../domain/mail'
import { deriveReplyId } from '../domain/mail-reply'
import { markForAgent } from '../domain/messages'
import { isStopped, stop } from '../domain/outcome'
import type { DecisionAction } from '../domain/review-table'
import { choiceRelayLimit, composeStepCommand, relayContract, nameStep } from '../domain/user-step'
import type { UserStep } from '../domain/user-step'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeReadFailure } from '../domain/read-direction'
import type { DecisionState } from './decision-record'
import { describePosted, postBoundDecision, postBoundDecisionHeld, settleDecision, settleDecisionHeld } from './decision-write'
import type { DecisionInput } from './decision-write'
import type { EnginePort } from './engine-port'
import type { HeldLock } from './host-lock'
import { hasMessage, readAllMail, sendMail, sendMailHeld } from './mailbox'
import { readDeadLetter } from './mail-retry'
import { readCommonDir } from './record-paths'
import { describeNoAddress, readSpawnedSessionId, resolveUnitAddress } from './spawn-record'

/** A step a coordinator relays, with the decision the mod writes for it: its question, its Choice and what a later decision supersedes it on. */
export interface RelayedStep {
  issue: number; step: UserStep; action: DecisionAction; question: string; choice: string; hasAmendments: boolean; subject: string
}

/**
 * Relays a user's step to a delegated unit: checks, then posts the decision the mod writes from the step (post, record, label), then
 * sends the step message. The message authorises nothing by itself: the unit's mod checks the recorded step command before it applies it.
 * @param port - The engine calls.
 * @param step - The step and the decision the mod writes for it.
 * @param input - The decision fields the coordinator gave.
 * @returns What was posted and sent, or the first unmet check, or where it stopped.
 */
export function relayStep(port: EnginePort, step: RelayedStep, input: DecisionInput): Promise<Result<string>> {
  return relayWith(port, step, input, undefined)
}

/**
 * Relays a user's step as relayStep does, under the spawn lock: the decision's writes and the step message are fenced by the hold or
 * recorded in its ledger, so a later throw under the hold names the decision posted and the step sent.
 * @param held - The held spawn lock.
 * @param port - The engine calls.
 * @param step - The step and the decision the mod writes for it.
 * @param input - The decision fields the coordinator gave.
 * @returns As relayStep.
 */
export function relayStepHeld(held: HeldLock, port: EnginePort, step: RelayedStep, input: DecisionInput): Promise<Result<string>> {
  return relayWith(port, step, input, held)
}

/**
 * Relays a user's step, the one implementation of its free and held forms.
 * @param port - The engine calls.
 * @param step - The step and the decision the mod writes for it.
 * @param input - The decision fields the coordinator gave.
 * @param held - The held spawn lock of the held form; none for the free one.
 * @returns As relayStep.
 */
async function relayWith(port: EnginePort, step: RelayedStep, input: DecisionInput, held: HeldLock | undefined): Promise<Result<string>> {
  const { issue } = step
  // read site: delegated-relay.relayStep
  const unsent = matchRead(await readSpawnedSessionId(port, issue), { found: () => null,
    absent: () => `#${issue} has no unit spawn started: start it with spawn`, unreadable: failure => `${describeReadFailure(failure)}; nothing sent` })
  if (unsent) return fail(unsent)
  // why: checked before the decision is posted, so a retiring unit, or one with no address of this lifetime, gets no decision and no step.
  const address = await resolveUnitAddress(port, issue)
  if (address.kind !== 'found') return fail(`${describeNoAddress(issue, address)}; nothing was posted`)
  const to = address.value
  const commonDir = await readCommonDir(port)
  // read site: delegated-relay.relayStep.common
  if (commonDir.kind === 'absent') return fail('this session is not inside a git repository, which holds the records')
  if (commonDir.kind === 'unreadable') return fail(`${describeReadFailure(commonDir.failure)}; nothing was posted`)
  if (step.choice.length > choiceRelayLimit) {
    return fail(`the decision's Choice would be ${step.choice.length} characters, over the ${choiceRelayLimit} a step carries to the unit whole; `
      + 'shorten the amendments and move the detail to a linked comment.')
  }
  const command = composeStepCommand(step.step)
  // why: sendMail refuses a message over bodyLimit only after the decision landed, which would leave a decision no step can use.
  if (command.length > bodyLimit) {
    return fail(`the step command would be ${command.length} characters, over the ${bodyLimit} a message carries; shorten the reason and move the detail to a linked comment; nothing was posted`)
  }
  const bound = { ...input, ...step, step: command }
  const posted = held ? await postBoundDecisionHeld(held, port, bound) : await postBoundDecision(port, bound)
  const settleState = (url: string, state: DecisionState): Promise<string> => held ? settleDecisionHeld(held, port, url, state) : settleDecision(port, url, state)
  if (!posted.isOk) return isStopped(posted) ? posted : 'isUnknown' in posted ? { ...posted, error: `${posted.error}; nothing was relayed` } : fail(`${posted.error}; nothing was posted`)
  // why: the caller judged this session's own scope, which names this session.
  const coordinator = coordinatorAddress(await port.readSessionId())
  // why: the step lifts the stop the unit reported, so it is that blocked's reply; its id is derived, so a relay tried again never sends a second one.
  const open = await settle(findOpenBlocked(port, to, coordinator))
  const lifted = open.isOk ? open.value?.id ?? null : null
  // why: the step answers whichever blocked is open, so the coordinator is told which, to see one the step does not lift.
  const answered = open.isOk && open.value ? ` It answers #${issue}'s open blocked ${open.value.id} ("${clipText(open.value.body.split('\n')[0] ?? '', 120)}").` : ''
  // why: a blocked that could not be read is not answered, which the answer names, since its repeat may then still come.
  const unread = open.isOk ? answered : ` Whether #${issue} has an open blocked could not be read (${open.error}), so the step answers none.`
  const message = { kind: 'step' as const, to, issue, body: command, refs: [posted.value.url, ...step.step.kind === 'approve' ? [step.step.diagnosis] : []],
    ...lifted ? { reply: { inReplyTo: lifted, id: deriveReplyId(lifted, coordinator), from: coordinator } } : {} }
  const sent = await settle(held ? sendMailHeld(held, port, message) : sendMail(port, message))
  // why: a send that threw may have written the step message, so its decision is unknown; a send refused before writing applied nothing.
  if (!sent.isOk) {
    return stop(`${describePosted(posted.value)}; sending ${nameStep(step.step)} did not finish (${sent.error}), so whether the unit got the step is unknown: `
      + `the decision ${posted.value.url} is ${await settleState(posted.value.url, 'unknown')}; check the unit's pane with unit_read before calling the tool again`)
  }
  if (!sent.value.isOk) {
    return stop(`${describePosted(posted.value)}; sending ${nameStep(step.step)} failed (${sent.value.error}), so nothing was applied: the decision `
      + `${posted.value.url} is ${await settleState(posted.value.url, 'not applied')}`)
  }
  return succeed(markForAgent(`${describePosted(posted.value)}; sent ${nameStep(step.step)} to #${issue} as step ${sent.value.value}: `
    + `decision posted, step relayed; the outcome comes in the done. ${relayContract} The done arrives in this session's mailbox.${unread}`))
}

/**
 * Finds the unit's newest blocked to this coordinator that is still open: not replied to, not dead-lettered, and sent from the unit's
 * current address, so a blocked of an earlier lifetime of the unit is never answered.
 * @param port - The engine calls.
 * @param unit - The unit's current address.
 * @param coordinator - This coordinator's address.
 * @returns The blocked, or null when none is open or outside a repository.
 * @throws When the common directory is unreadable.
 */
async function findOpenBlocked(port: EnginePort, unit: string, coordinator: string): Promise<Envelope | null> {
  const read = await readCommonDir(port)
  // read site: delegated-relay.findOpenBlocked
  if (read.kind === 'absent') return null
  if (read.kind === 'unreadable') throw new Error(describeReadFailure(read.failure))
  const common = read.value
  const blocked = (await readAllMail(port, common, coordinator))
    .filter(envelope => envelope.kind === 'blocked' && envelope.from === unit)
    .sort((left, right) => right.seq - left.seq)
  for (const envelope of blocked) {
    if (await hasMessage(port, common, unit, deriveReplyId(envelope.id, coordinator))) continue
    const letter = await readDeadLetter(port, common, envelope.id)
    if (letter.kind === 'unreadable') throw new Error(describeReadFailure(letter.failure))
    if (letter.kind === 'found') continue
    return envelope
  }
  return null
}
