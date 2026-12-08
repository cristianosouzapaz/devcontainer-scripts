import { describeCiBlocker } from './ci-blocker'
import { readPending } from './pending'
import { formatIssueReferences, markForAgent } from './messages'
import type { Session } from './records'
import { describeRequirement, describeUnknownDelegationNote, isUnknownDelegationStop, notDelegated } from './requirements'
import type { Judgement } from '../lib/read'
import { checkoutOf, describeUnknownEnd, formatStepLabel, isCiWait } from './step-states'
import type { DiagnoseMiss, DiagnoseNeed, Position } from './step-states'

/** A unit's cancel state that could not be read, by its cause and check. */
interface UnknownCancels { unknown: string }

/** The ids of the cancels a unit owes a done, or the failed read that left them unknown. */
export type OwedCancels = readonly string[] | UnknownCancels

/** A successful declaration: the reply that lists its steps, and the prompt that starts its current step, null when none is current. */
export interface DeclaredFlow { reply: string; start: string | null }

/** A start prompt composed, or why none could be: a refusal that is final ends the start, any other holds it until the step is known. */
export type StartComposition = { kind: 'prompt'; text: string } | { kind: 'refused'; isFinal: boolean; reason: string }

/** Separates a composed start's lead from the step it starts, so the prompt the mod submits can carry the lead alone. */
const startMarker = ' Start the current step ('
/** Ends the start prompt the mod submits; its step instruction, when the unit has one, is added only as it enters. */
const startTail = ' Start the current step.'

/**
 * Names the agent's next Diagnose requirement independently of the pane wording.
 * @param need - The first unmet Diagnose requirement, or undefined after completion.
 * @param issues - The declared issues that can receive the diagnosis comment.
 * @param miss - The approved comment the judged comments lack, and the session whose cache lacks it.
 * @returns The agent-facing sentence without its final period.
 */
export function describeDiagnoseNeed(need: DiagnoseNeed | undefined, issues: number[], miss?: DiagnoseMiss): string {
  if (need === undefined) return 'Diagnose is done'
  const issueRefs = formatIssueReferences(issues, ' or ')
  const approval = miss?.approval ?? 'the approved comment'
  switch (need) {
    case 'red': return 'Diagnose next needs a failing red run through the run tool'
    case 'issue': return 'Diagnose next needs the issue to exist, for the diagnosis comment'
    case 'comments': return `Diagnose cannot read the comments on ${issueRefs} yet; retry, and if it keeps failing, stop and tell the user`
    case 'comment': return `Diagnose next needs a diagnosis comment on ${issueRefs} after the red run, then the user's /flow approve <comment URL>`
    case 'approval': return miss ? `a fresh read of ${issueRefs}'s comments lacks the approved comment ${approval}, so Diagnose waits for the user's /flow approve of its replacement`
      : "Diagnose next needs the user's /flow approve <comment URL> naming the diagnosis comment after the red run"
    case 'refresh': {
      const session = miss?.sessionId ?? 'this session'
      return `Diagnose cannot find the approved comment ${approval} among the comments session ${session} caches for ${issueRefs}; run /flow status in session ${session} to retry `
        + `refreshing; a failed refresh retains the cache and proves no absence; if a successful fresh read of ${issueRefs}'s comments still lacks the approved comment and holds no `
        + "replacement after the red, post a new diagnosis comment after the red run for the user's /flow approve"
    }
    case 'reapprove': return `a fresh read of ${issueRefs}'s comments lacks the approved comment ${approval}: post a new diagnosis comment after the red run, then the user's /flow approve <comment URL>`
  }
}

/**
 * Writes what a unit that owes cancels does instead of its step's next action.
 * @param ids - The owed cancels' ids.
 * @returns The sentence.
 */
export const describeOwedCancels = (ids: readonly string[]): string => `The coordinator cancelled this unit's open work (cancel ${ids.join(', ')}): `
  + `reply ${ids.map(id => `send with kind done and in_reply_to ${id}`).join(', then ')}, saying where you stopped, then end the turn; `
  + 'do not resume the cancelled work unless the coordinator assigns it again.'

/**
 * Writes what a unit whose cancel state cannot be read does instead of its step's next action.
 * @param cause - The failed read, with its check.
 * @returns The clause, starting in lower case so it reads after a lead.
 */
export const describeUnknownCancel = (cause: string): string => `whether this unit owes a cancel is unknown (${cause}). `
  + 'Do not resume the step\'s work: stop now and tell the user, who runs that check in their own shell, since your tools but send are denied.'

/**
 * Writes the line a prompt carries for a unit's cancel state when it has no flow line to put it in.
 * @param cancels - The owed cancels' ids, or the read that left them unknown.
 * @returns The line, or undefined when no cancel is owed.
 */
export function composeCancelLine(cancels: OwedCancels): string | undefined {
  const sentence = describeCancelState(cancels)
  return sentence ? markForAgent(sentence) : undefined
}

/**
 * Writes what a unit's cancel state asks of it, the sentence its flow line and its cancel line both carry.
 * @param cancels - The owed cancels' ids, or the read that left them unknown.
 * @returns The sentence, or undefined when no cancel is owed.
 */
function describeCancelState(cancels: OwedCancels): string | undefined {
  if (isUnknownCancels(cancels)) return `This unit's mail cannot be read, so ${describeUnknownCancel(cancels.unknown)}`
  return cancels.length ? describeOwedCancels(cancels) : undefined
}

/**
 * Tells an unknown cancel state from the owed cancels' ids.
 * @param cancels - The cancel state.
 * @returns Whether it is unknown.
 */
const isUnknownCancels = (cancels: OwedCancels): cancels is UnknownCancels => !Array.isArray(cancels)

/**
 * Writes the line that tells the agent its current step and next action, or the done its owed cancels need instead.
 *
 * @param position - The unit's position.
 * @param session - The session.
 * @param isDelegated - Whether a live coordinator delegates the unit, or the read that left it unknown.
 * @param cancels - The ids of the cancels the unit owes a done, lifted or not.
 * @returns The instruction, without the `[working-agreement]` prefix the agent reads it with.
 */
export function composeInstruction(position: Position, session: Session, isDelegated: Judgement = notDelegated, cancels: OwedCancels = []): string {
  const git = checkoutOf(position)
  const checkout = session.unit && git && session.unit.branch !== git.branch
    ? ` checked out: ${git.branch} (not this unit's branch).` : ''
  return composeUnitInstruction(position, session, isDelegated, cancels) + checkout
}

/**
 * Writes the text that starts the current step after a user command moved the unit, the flow line in it, as a Stop's block carries it,
 * or says why none can be written: a unit that concluded or has no current step has nothing to start, while one whose history was
 * rewritten or whose integration end is unknown has a step that is not known yet.
 *
 * @param position - The unit's position after the command.
 * @param session - The session with the declared issues.
 * @param lead - What the command did, as the prompt's first sentence.
 * @param isDelegated - Whether a live coordinator delegates the unit, or the read that left it unknown.
 * @param cancels - The ids of the cancels the unit owes a done.
 * @returns The prompt, or the refusal with its reason and whether it ends the start rather than holding it.
 */
export function composeStart(position: Position, session: Session, lead: string, isDelegated: Judgement = notDelegated, cancels: OwedCancels = []): StartComposition {
  const { pullRequest, current } = position
  if (position.isConcluded) return { kind: 'refused', isFinal: true, reason: 'the unit concluded before its turn came' }
  if (position.slice?.isRewritten) return { kind: 'refused', isFinal: false, reason: 'the branch history it was declared on was rewritten, so which step is current is not known yet' }
  if (position.integration?.state === 'unknown-end') return { kind: 'refused', isFinal: false, reason: 'whether its integration ended is not known yet, so which step is current is not known' }
  if (!current) return { kind: 'refused', isFinal: true, reason: 'the unit had no current step left to start when its turn came' }
  const stop = /[.!?]$/.test(lead) ? '' : '.'
  const source = session.issues.length ? ' from the issue' : ''
  return { kind: 'prompt', text: `${lead}${stop}${startMarker}${formatStepLabel(current.step, pullRequest)})${source}. ${composeFlowLine(position, session, isDelegated, cancels)}` }
}

/**
 * Reads the lead of a start prompt composeStart wrote.
 *
 * @param text - A prompt's text.
 * @returns The lead with its closing stop, or undefined when the text is no start prompt.
 */
export function readStartLead(text: string): string | undefined {
  const index = text.indexOf(startMarker)
  return index > 0 ? text.slice(0, index) : undefined
}

/**
 * Writes the prompt the mod submits for a start: a start composeStart wrote loses its step, which the prompt's entry adds from the
 * position then, since a prompt may queue past a turn that moves the unit; any other prompt is submitted as it is.
 *
 * @param start - The prompt composed.
 * @returns The prompt to submit.
 */
export function composeStartPrompt(start: string): string {
  const lead = readStartLead(start)
  return lead ? `${lead}${startTail}` : start
}

/**
 * Writes the flow line a prompt carries for the agent.
 *
 * @param position - The unit's position.
 * @param session - The session.
 * @param isDelegated - Whether a live coordinator delegates the unit, or the read that left it unknown.
 * @param cancels - The ids of the cancels the unit owes a done.
 * @returns The instruction, marked as the working agreement's.
 */
export const composeFlowLine = (position: Position, session: Session, isDelegated: Judgement = notDelegated, cancels: OwedCancels = []): string =>
  markForAgent(composeInstruction(position, session, isDelegated, cancels))

/**
 * Directs the agent to the unit's next unmet requirement and any following human handover.
 * @param position - The unit's judged position.
 * @param session - The session's declared issues and facts.
 * @param isDelegated - Whether a live coordinator delegates the unit, or the read that left it unknown.
 * @param cancels - The ids of the cancels the unit owes a done.
 * @returns The flow instruction, including completion or blocked-state notices.
 */
function composeUnitInstruction(position: Position, session: Session, isDelegated: Judgement, cancels: OwedCancels): string {
  const { flow, pullRequest, current } = position
  const issue = session.issues.length ? ` ${formatIssueReferences(session.issues, ' ')}` : ''
  const cancel = describeCancelState(cancels)
  // why: a cancel the unit owes, or a cancel state it cannot read, is said on every line, an early one included, since the tools stay denied until it is answered.
  const withCancel = (line: string): string => cancel ? `${line} ${cancel}` : line
  if (position.isConcluded) return withCancel(`${flow.label}${issue} — Unit finished.`)
  if (position.slice?.isRewritten) return withCancel(`${flow.label}${issue} — branch history rewritten since this unit was declared — re-declare.`)
  // why: A deleted branch empties every slice fact, so the step it leaves current would send the agent to work that cannot land.
  if (position.integration?.state === 'unknown-end') return withCancel(`${flow.label}${issue} — ${describeUnknownEnd(position.integration.end)}; stop and tell the user.`)
  if (!current && position.integration?.state === 'delivered') return withCancel(`${flow.label}${issue} — Unit finished.`)
  if (!current) return withCancel(position.integration?.state === 'integrated'
    ? `${flow.label}${issue} — integrated into ${position.integration.parent}; delivered by the Close out on ${position.integration.parent}.`
    : `${flow.label}${issue} — all steps done.`)
  // why: a cancel stops the unit's open work and the user's lift restores its tools only, so the step's action waits for the cancel's done.
  if (cancel) return `${flow.label}${issue} — current step: ${formatStepLabel(current.step, pullRequest)}. ${cancel}`
  if (isCiWait(position)) {
    const { reason, action } = describeCiBlocker(position.checks, `#${pullRequest?.number ?? ''}`)
    return `${flow.label}${issue} — current step: ${formatStepLabel(current.step, pullRequest)}. ${current.detail ?? current.fact ?? reason}: ${action}; do not report the unit as done before every check passes.`
  }
  // why: unless a following human step is named now, the agent closes this step by offering to run it itself.
  const next = position.states.slice(position.states.indexOf(current) + 1).find(state => state.state === 'pending')
  const handover = next?.step.isHuman && next.step.skill
    ? ` When it is done, do not run or offer ${next.step.skill} yourself: the next step is the user's — tell them to run /${next.step.skill}.`
    : ''
  const requirement = describeRequirement(current, session, position, isDelegated)
  const detail = current.step.isInWorktree ? describeDiagnoseNeed(current.need, session.issues, current.miss) : current.detail ?? current.fact
  const fact = detail && detail !== requirement ? ` ${detail}.` : ''
  // why: a step whose action depends on delegation carries the stop as its requirement; every other step only notes the unknown, and the two never share a line.
  const unknown = isDelegated.kind === 'unreadable' && !isUnknownDelegationStop(requirement)
    ? ` Delegation: ${describeUnknownDelegationNote(isDelegated.failure)}.` : ''
  // why: a claimed issue is named until it is bound, so the agent never creates a second one nor takes the unit for issue-less.
  const pending = position.unit.claim ? readPending(session, position.unit, position.isClaimInFlight === true) : null
  const claimed = pending ? ` Produced issue: ${pending}.` : ''
  return `${flow.label}${issue} — current step: ${formatStepLabel(current.step, pullRequest)}.${fact} Next action: ${requirement}.${handover}${claimed}${unknown}`
}
