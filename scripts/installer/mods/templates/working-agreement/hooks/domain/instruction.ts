import { describeCiBlocker } from './ci-blocker'
import { readPending } from './pending'
import { formatIssueReferences, markForAgent } from './messages'
import type { Session } from './records'
import { describeRequirement } from './requirements'
import { checkoutOf, describeUnknownEnd, formatStepLabel, isCiWait } from './step-states'
import type { DiagnoseMiss, DiagnoseNeed, Position } from './step-states'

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
 * Writes the line that tells the agent its current step and next action.
 *
 * @param position - The unit's position.
 * @param session - The session.
 * @returns The instruction, without the `[working-agreement]` prefix the agent reads it with.
 */
export function composeInstruction(position: Position, session: Session): string {
  const git = checkoutOf(position)
  const checkout = session.unit && git && session.unit.branch !== git.branch
    ? ` checked out: ${git.branch} (not this unit's branch).` : ''
  return composeUnitInstruction(position, session) + checkout
}

/**
 * Writes the text that starts the current step after a user command moved the unit, the flow line in it, as a Stop's block carries it,
 * or says why none can be written: a unit that concluded or has no current step has nothing to start, while one whose history was
 * rewritten or whose integration end is unknown has a step that is not known yet.
 *
 * @param position - The unit's position after the command.
 * @param session - The session with the declared issues.
 * @param lead - What the command did, as the prompt's first sentence.
 * @returns The prompt, or the refusal with its reason and whether it ends the start rather than holding it.
 */
export function composeStart(position: Position, session: Session, lead: string): StartComposition {
  const { pullRequest, current } = position
  if (position.isConcluded) return { kind: 'refused', isFinal: true, reason: 'the unit concluded before its turn came' }
  if (position.slice?.isRewritten) return { kind: 'refused', isFinal: false, reason: 'the branch history it was declared on was rewritten, so which step is current is not known yet' }
  if (position.integration?.state === 'unknown-end') return { kind: 'refused', isFinal: false, reason: 'whether its integration ended is not known yet, so which step is current is not known' }
  if (!current) return { kind: 'refused', isFinal: true, reason: 'the unit had no current step left to start when its turn came' }
  const stop = /[.!?]$/.test(lead) ? '' : '.'
  const source = session.issues.length ? ' from the issue' : ''
  return { kind: 'prompt', text: `${lead}${stop}${startMarker}${formatStepLabel(current.step, pullRequest)})${source}. ${composeFlowLine(position, session)}` }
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
 * @returns The instruction, marked as the working agreement's.
 */
export const composeFlowLine = (position: Position, session: Session): string =>
  markForAgent(composeInstruction(position, session))

/**
 * Directs the agent to the unit's next unmet requirement and any following human handover.
 * @param position - The unit's judged position.
 * @param session - The session's declared issues and facts.
 * @returns The flow instruction, including completion or blocked-state notices.
 */
function composeUnitInstruction(position: Position, session: Session): string {
  const { flow, pullRequest, current } = position
  const issue = session.issues.length ? ` ${formatIssueReferences(session.issues, ' ')}` : ''
  if (position.isConcluded) return `${flow.label}${issue} — Unit finished.`
  if (position.slice?.isRewritten) return `${flow.label}${issue} — branch history rewritten since this unit was declared — re-declare.`
  // why: A deleted branch empties every slice fact, so the step it leaves current would send the agent to work that cannot land.
  if (position.integration?.state === 'unknown-end') return `${flow.label}${issue} — ${describeUnknownEnd(position.integration.end)}; stop and tell the user.`
  if (!current && position.integration?.state === 'delivered') return `${flow.label}${issue} — Unit finished.`
  if (!current) {
    return position.integration?.state === 'integrated'
      ? `${flow.label}${issue} — integrated into ${position.integration.parent}; delivered by the Close out on ${position.integration.parent}.`
      : `${flow.label}${issue} — all steps done.`
  }
  if (isCiWait(position)) {
    const { reason, action } = describeCiBlocker(position.checks, `#${pullRequest?.number ?? ''}`)
    return `${flow.label}${issue} — current step: ${formatStepLabel(current.step, pullRequest)}. ${current.detail ?? current.fact ?? reason}: ${action}; do not report the unit as done before every check passes.`
  }
  // why: unless a following human step is named now, the agent closes this step by offering to run it itself.
  const next = position.states.slice(position.states.indexOf(current) + 1).find(state => state.state === 'pending')
  const handover = next?.step.isHuman && next.step.skill
    ? ` When it is done, do not run or offer ${next.step.skill} yourself: the next step is the user's — tell them to run /${next.step.skill}.`
    : ''
  const requirement = describeRequirement(current, session, position)
  const detail = current.step.isInWorktree ? describeDiagnoseNeed(current.need, session.issues, current.miss) : current.detail ?? current.fact
  const fact = detail && detail !== requirement ? ` ${detail}.` : ''
  // why: a claimed issue is named until it is bound, so the agent never creates a second one nor takes the unit for issue-less.
  const pending = position.unit.claim ? readPending(session, position.unit, position.isClaimInFlight === true) : null
  const claimed = pending ? ` Produced issue: ${pending}.` : ''
  return `${flow.label}${issue} — current step: ${formatStepLabel(current.step, pullRequest)}.${fact} Next action: ${requirement}.${handover}${claimed}`
}
