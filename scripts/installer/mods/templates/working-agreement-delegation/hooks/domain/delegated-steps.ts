import type { WorkingAgreementPosition, WorkingAgreementRoute } from '../../types'
import { composeDelegatedLine } from './delegated-decision'
import { markForAgent } from './messages'
import { describeReadFailure } from './read-direction'
import { assertNever } from '../lib/read'
import type { Judgement, ReadFailure } from '../lib/read'

/** What a unit's lines are composed from, as op 1 answers it: the branch its flow line took, its position, and its issues. */
export interface RouteView { route: WorkingAgreementRoute; position: WorkingAgreementPosition | null; issues: number[] }

/** The line every prompt of a delegated unit carries, which overrides the core's user path for the user's steps and the commit. */
const delegatedLine = markForAgent('This unit is delegated: the user\'s steps /to-spec, /to-tickets, /flow approve <comment URL>, /flow skip and /flow follow-up are the coordinator\'s — ' +
  'where the flow says to ask the user for one, ask the coordinator for it with send; it relays the step with its own tools, and this session\'s mod checks the delegated decision and applies it itself, so you never type it. The commit tool waits for a diagnosis approval. The Verify config approval stays the user\'s, from their own terminal with the command the pane names. ' +
  'At Commit, once Verify passes on the tip tree, stage the finished work with git add and commit it with the commit tool, without stopping; never push. ' +
  'This overrides the Commit step\'s and AGENTS.md\'s rule that commits are the user\'s.')

/** What an unreadable delegation is called, which opens the stop and the note alike. */
const unknownDelegationLead = 'whether this unit is delegated is unknown'

/** The PR facts whose action the core words alike for every unit, so delegation changes nothing there. */
const sharedPullRequestFacts = ['github-unreachable', 'read-failed', 'pr-ambiguous', 'child-end-unknown', 'child-unmerged', 'base-mismatch']

/**
 * Composes the lines a delegated unit's text carries before the core's: the superseding line of the branch op 1's route names, then the
 * commit and decision routing; a unit whose delegation could not be read gets the stop at a step whose action depends on it, the PR step
 * included, or the note elsewhere; one not delegated, none.
 * @param view - The route, the position and the issues, as op 1 answered them.
 * @param delegated - Whether a live coordinator delegates the unit, or the read that left it unknown.
 * @returns The lines, marked as the working agreement's.
 */
export function composeDelegatedLines(view: RouteView, delegated: Judgement): string[] {
  if (delegated.kind === 'no') return []
  const current = view.position?.current ?? null
  const label = current?.label ?? ''
  if (delegated.kind === 'unreadable') {
    // why: a delegated unit's PR writes are refused by the guard, so the PR's own action depends on delegation, but for the facts the core words alike for every unit.
    const isPullRequest = current?.step.observe === 'pr.created' && view.route.kind !== 'hold' && !sharedPullRequestFacts.includes(current.factCode ?? '')
    return [markForAgent(current && (isPullRequest || describeDelegatedAction(view.route) !== null) && view.route.kind !== 'ponytail'
      ? `At ${label}, ${describeUnknownStop(delegated.failure, view.route)}; this replaces the flow line's next action.`
      : `Delegation: ${unknownDelegationLead} — ${describeReadFailure(delegated.failure)}; the action named in the flow line is valid whether or not this unit is delegated, so go on; the guards hold as for a delegated unit.`)]
  }
  const action = current ? describeDelegatedAction(view.route) : null
  const step = action ? [markForAgent(`This unit is delegated, so at ${label} the next action is instead: ${action}.`)] : []
  return [...step, delegatedLine, composeDelegatedLine(view.issues)]
}

/**
 * Words a delegated unit's action at the branch op 1's route names: the ponytail start without the user, the Verify config's approval
 * and the hierarchy's hold through the coordinator, the commit with the commit tool, and the coordinator's merge.
 * @param route - The branch the core's flow line took.
 * @returns The action, or null when the core's action holds for a delegated unit too.
 */
function describeDelegatedAction(route: WorkingAgreementRoute): string | null {
  switch (route.kind) {
    case 'hold': return `send a question to the coordinator naming the hold (${route.hold}), then end your turn (never merge or open the PR yourself)`
    case 'ponytail': return 'if the ponytail skill is not active in your context, start it first with the Skill tool, never by asking the user, then follow the flow line'
    // why: nothing wakes a delegated unit when the user approves in their own terminal, so its coordinator, told by the question, wakes it after the approval.
    case 'verify-approval': return `send a question to the coordinator naming the command the user runs from their own terminal to approve the Verify config (${route.approval ?? 'the command the pane names'}), then end your turn: its message after the approval wakes this session to call the verify tool`
    // why: Delegation exists to take the user out of the loop; a unit told to hand the commit over stalls until someone notices.
    case 'commit': {
      const message = !route.skill ? '' : route.isSkillRun ? ` with the message ${route.skill} produced` : ` with the message the ${route.skill} skill produces`
      return `stage the finished work with git add, commit it with the commit tool${message} and go on (never hand the commands to the user, never push)`
    }
    case 'integrate': return `the coordinator's step: reply done to its assignment; the coordinator integrates this unit into ${route.parent} with merge_child (never merge yourself)`
    case 'none': return null
    default: return assertNever(route)
  }
}

/**
 * Words what a unit does when whether it is delegated could not be read at a step whose action depends on it.
 * @param failure - The read that failed.
 * @param route - The branch the core's flow line took.
 * @returns The action, as an imperative phrase.
 */
function describeUnknownStop(failure: ReadFailure, route: WorkingAgreementRoute): string {
  const stop = `${unknownDelegationLead} — ${describeReadFailure(failure)}: retry; if it keeps failing, stop and tell the user`
  return route.kind === 'verify-approval' ? `${stop}; the Verify config's approval is the user's, from their own terminal: ${route.approval ?? 'the command the pane names'}` : stop
}
