import type { DelegationScope, FlowRow, FlowView, GithubFailure } from '../../types'
import { describePushRuleset } from '../domain/delegation'
import { rowKinds, toFlowRow } from '../domain/rows'
import { describeReadFailure } from '../domain/read-direction'
import type { Session } from '../domain/records'
import { formatLocalTime } from '../lib/time'
import { firstLineOf } from '../lib/result'
import { checkoutOf, formatStepLabel, isUnitFinished, listDeclaredLabels, markStep, projectDisplayStates } from '../domain/step-states'
import type { Position } from '../domain/step-states'
import type { Judgement } from '../lib/read'
import { facts } from '../domain/facts'
import { readPending } from '../domain/pending'
import { symbol } from './symbols'
import { pluralize } from '../domain/messages'

/** Holds the user's open questions, the answers not yet recorded on their issues, the dead letters, null when they cannot be read, and those with a notice owed or unknown. */
interface InboxCounts { open: number; unrecorded: number; deadLetters: number | null; untold: number }

/**
 * Lists issue numbers, a run of three or more consecutive ones as a range, so a wide scope stays a few pane lines.
 * @param issues - The issue numbers, ascending.
 * @returns The numbers, `#<first>–#<last>` for a run.
 */
function formatIssueRanges(issues: number[]): string {
  const runs = issues.reduce<number[][]>((found, issue) => {
    const last = found.at(-1)
    return last && last.at(-1) === issue - 1 ? [...found.slice(0, -1), [...last, issue]] : [...found, [issue]]
  }, [])
  return runs.flatMap(run => run.length >= 3 ? [`#${run[0]}–#${run.at(-1)}`] : run.map(issue => `#${issue}`)).join(' ')
}

/**
 * Words a coordinator's scope as its pane rows: what it delegates, then the issues whose triage it handed over.
 * @param scope - The coordinator's scope.
 * @returns The Delegating row, and a Triage row while triage is handed over.
 */
export function scopeRows(scope: DelegationScope): FlowRow[] {
  const value = [formatIssueRanges(scope.issues), scope.coversCreated ? 'issues it creates' : '', describePushRuleset(scope)].filter(Boolean).join(' · ')
  return [toFlowRow({ kind: 'delegating', value }), ...scope.triage?.length ? [toFlowRow({ kind: 'triage', value: formatIssueRanges(scope.triage) })] : []]
}

/**
 * Words a coordinator's inbox row: the questions waiting for the user, which never expire, the issue comments not yet recorded, and the
 * messages about its issues dead-lettered to the user, marking those whose notice was not delivered.
 * @param counts - The open questions, the unrecorded comments, the dead letters and those with an undelivered notice.
 * @returns The Inbox row.
 */
export function inboxRow(counts: InboxCounts): FlowRow {
  const value = [`${pluralize(counts.open, 'open question')} for you`, ...counts.open ? ['/flow inbox'] : [],
    ...counts.unrecorded ? [`${counts.unrecorded} not recorded on the issue`] : [], ...counts.deadLetters === null ? ['dead letters unreadable · /flow status'] : counts.deadLetters ? [pluralize(counts.deadLetters, 'dead letter')] : [],
    ...counts.untold ? [`${counts.untold} with a notice not delivered · /flow status`] : []].join(' · ')
  return toFlowRow(counts.open || counts.unrecorded || counts.deadLetters !== 0 ? { kind: 'inbox-waiting', value } : { kind: 'inbox', value })
}

/**
 * Keeps handoff failures visible even when carry-over left no declared unit.
 * @param session - The current session.
 * @returns The failure note, or no notes after success.
 */
export function handoffNotes(session: Session): FlowRow[] {
  if (session.handoff?.state !== 'failed') return []
  // why: the row shows its action itself, so a reason that ends in that action, as the coordinator's notice needs, shows it once.
  const tail = `; ${rowKinds.handoff.action}`
  const reason = session.handoff.reason.endsWith(tail) ? session.handoff.reason.slice(0, -tail.length) : session.handoff.reason
  return [toFlowRow({ kind: 'handoff', value: `not completed · ${reason}` })]
}

/**
 * Words a GitHub failure for the pane's GitHub row, in the phrase `/flow status` uses.
 * @param failure - The failure.
 * @returns The row's text: the reason's first line, as the row is one line of the pane, and the time of the kept issue facts when known.
 */
function formatGithubFailure(failure: GithubFailure): string {
  return `read failed (${firstLineOf(failure.reason)})${failure.readAt === null ? '' : ` · facts from ${formatLocalTime(failure.readAt, false)}`}`
}

/**
 * Builds what the Flow pane shows for the session's unit.
 *
 * @param session - The session.
 * @param position - The unit's position.
 * @param githubFailure - Why the latest GitHub read failed, null while GitHub answers.
 * @param isTreeChanged - Whether the last Verify run changed the tree and so left no record.
 * @param delegated - Whether the unit is delegated, which makes its merge the coordinator's.
 * @returns The pane's view.
 */
export function buildView(session: Session, position: Position, githubFailure: GithubFailure | null, isTreeChanged: boolean, delegated: Judgement = { kind: 'no' }): FlowView {
  const meta: FlowRow[] = []
  const notes: FlowRow[] = []
  const git = checkoutOf(position)
  if (session.unit || git) {
    const value = session.unit?.branch ?? git?.branch ?? ''
    // why: an ancestry git could not answer leaves the history unknown, never rewritten, so the row names the read and asks for no re-declare.
    meta.push(toFlowRow(position.sliceFailure?.read === 'ancestry' ? { kind: 'branch-history', value, suffix: 'history unreadable' }
      : position.slice?.isRewritten ? { kind: 'branch-rewritten', value, suffix: 'rewritten' }
      // why: an end left unknown by a failed ancestry read says nothing about the branch, so only a deleted one paints it deleted.
      : position.integration?.state === 'unknown-end' && position.integration.end.kind !== 'unreadable' || position.integration?.state === 'deleted-unmerged' ? { kind: 'branch-deleted', value, suffix: 'deleted' }
      : position.slice?.isFrozen ? { kind: 'branch-frozen', value, suffix: 'frozen' } : { kind: 'branch', value }))
  }
  if (session.unit && git && session.unit.branch !== git.branch) {
    notes.push(toFlowRow({ kind: 'checkout', value: `${git.branch}, not this unit's branch` }))
  }
  if (githubFailure) meta.push(toFlowRow({ kind: 'github', value: formatGithubFailure(githubFailure) }))
  const { edits } = session.blocked
  if (edits) notes.push(toFlowRow({ kind: 'blocked', value: pluralize(edits, 'edit') }))
  // why: a held unit's merge is the one the hierarchy refuses, so its command is never offered.
  const pendingMerge = position.current?.step.observe === 'integrated' && position.integration?.state === 'pending' && !position.hierarchyHold ? position.integration.command : undefined
  // why: a delegated unit's merge is its coordinator's, run behind its Verify gate, so its command is never offered; an unread delegation keeps it, as an unread fact never reads as a no.
  if (pendingMerge && delegated.kind === 'yes') notes.push(toFlowRow({ kind: 'merge-coordinator', value: 'merge by the coordinator' }))
  // why: the merge is someone's routine step, so it warns only once the idle unit waits on it, as an approval does.
  else if (pendingMerge) notes.push(toFlowRow(position.isWorking ? { kind: 'merge', value: pendingMerge } : { kind: 'merge-waiting', value: pendingMerge }))
  // why: a queued call waits only for another session's call or for CI, so nobody has to act and it stays info; a queue that cannot be read is no wait, so it warns.
  const queued = position.verify.queued
  if (queued) notes.push(toFlowRow({ kind: queued.kind === 'waiting' ? 'queue' : 'queue-unreadable', value: queued.pane }))
  // why: an unread delegation or record sets Verify aside nowhere, so the note names the read whatever Verify's state, current or pending.
  const unread = position.verify.unread
  if (unread) notes.push(toFlowRow({ kind: 'verify-unread', value: `not set aside: ${describeReadFailure(unread)}` }))
  // why: the approval is the user's, in their own terminal, so the note names the command and warns once the unit waits for it.
  const approval = position.verify.approval
  if (approval) notes.push(toFlowRow(position.verify.isWaitingApproval && !position.isWorking ? { kind: 'approve-waiting', value: approval } : { kind: 'approve', value: approval }))
  notes.push(...handoffNotes(session))
  const isFinished = !position.slice?.isRewritten && isUnitFinished(position)
  const states = projectDisplayStates(position.states)
  // why: every step before the current one is settled and none after it has been reached, so the current index counts the settled steps.
  const currentIndex = states.findIndex(entry => entry.state === 'current')
  const settled = currentIndex >= 0 ? currentIndex : states.filter(entry => entry.state !== 'pending').length
  return {
    flow: position.flow.label,
    progress: `${settled}/${states.length}`,
    issues: session.issues.map(issueNumber => {
      const info = session.info[issueNumber]
      return info && 'title' in info ? { number: issueNumber, title: info.title, url: info.url ?? '' } : { number: issueNumber, title: '', url: '' }
    }),
    pending: readPending(session, position.unit, position.isClaimInFlight === true),
    meta,
    labels: listDeclaredLabels(session),
    steps: states.map(entry => {
      const { mark, isMerged, isFailed, isRunUnrecorded, isRewritten } = markStep(entry, position, isTreeChanged)
      const isCurrentFact = !isRewritten && !isRunUnrecorded && !isMerged && entry.state === 'current'
      return {
        id: entry.step.id,
        symbol: symbol[mark],
        label: formatStepLabel(entry.step, position.pullRequest),
        state: entry.state,
        isError: isFailed,
        isMerged,
        isRewritten,
        detail: isRewritten ? undefined : isRunUnrecorded ? facts.verifyTreeChangedInRun : isMerged ? (entry.step.observe === 'integrated' ? entry.fact : facts.merged)
          : entry.state === 'skipped' ? entry.reason
          : entry.state === 'current' ? entry.fact
          // why: an integrated child's Integrate names where its delivery stands, because the unit is finished and shows no current step.
          : entry.state === 'done' && entry.step.observe === 'integrated' ? entry.fact
          // why: a Verify done with nothing run locally passed on no command, so it keeps saying its checks were left to CI.
          : entry.state === 'done' && entry.fact === facts.leftToCi ? entry.fact : undefined,
        ...(entry.detail && (isCurrentFact || (!isRewritten && entry.state === 'skipped') || (entry.state === 'done' && entry.step.observe === 'integrated')) ? { fullDetail: entry.detail } : {}),
      }
    }),
    notes,
    footer: isFinished || session.isLong || session.handoff
      ? { action: session.handoff?.state === 'running' ? 'continue' : isFinished ? 'start' : 'continue', isRunning: session.handoff?.state === 'running' }
      : null,
  }
}
