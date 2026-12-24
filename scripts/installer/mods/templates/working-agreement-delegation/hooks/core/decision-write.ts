import { composeClosing, composeDecision, findDecisionDefect, isRoutineDecision, listOpen, listReviewable, readReviewOutcome, readReviewedDecision, reviewLabel } from '../domain/delegated-decision'
import { readRecordKind } from '../domain/step-states'
import { setupHint } from '../domain/issue-fields'
import type { IssueInput } from '../domain/issue-fields'
import { isUnfinished, stop, unknown } from '../domain/outcome'
import { describeReadFailure } from '../domain/read-direction'
import { classifyDecision, costs, isCost } from '../domain/review-table'
import type { DecisionAction } from '../domain/review-table'
import { judgeUnlanded, readBackFailedWrite, settleSeconds } from '../lib/gh-call'
import { readIssue, readMarkedComments, runGh } from '../lib/github'
import type { MarkedComment } from '../lib/github'
import { runProcess } from '../lib/process'
import { matchRead } from '../lib/read'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { ProcessPort } from '../lib/process'
import { listSubjectRecords, readDecisionState, recordDecision, setDecisionState } from './decision-record'
import type { DecisionState } from './decision-record'
import type { EnginePort } from './engine-port'
import { UnansweredLinkError } from './host-lock'
import type { HeldLock } from './host-lock'
import { postComment } from './issue-comment-write'
import { UncertainCreationError } from './record-io'
import { trackEffect } from './spawn-effects'

/** What a review-label edit did: applied, refused with gh's error, or unknown with the phrase that says what may have changed and where to check. */
export type LabelEdit = { kind: 'applied' } | { kind: 'refused' | 'unknown'; error: string }

/** The decision fields a tool-bound action's caller gives: the rest the mod writes. */
export interface DecisionInput { alternatives: string; reason: string; cost: string }

/** A decision a tool-bound action posts: what the mod writes from the action, what the caller gave, and what a later decision supersedes it on. */
export interface BoundDecision extends DecisionInput {
  issue: number; action: DecisionAction; question: string; choice: string
  /** What a later decision on the same thing supersedes; none for an action that acts before it posts. */
  subject?: string
  /** The step command a unit's mod checks the record against; none for an action the posting tool runs itself. */
  step?: string
}

/** A posted bound decision: its URL, whether it is routine, and what its closing of superseded decisions noted. */
export interface PostedDecision { url: string; isRoutine: boolean; note: string }

/** A posted comment: its URL, and the text the tool's result shows. */
export interface Commented { url: string; text: string }

// why: a line that starts a `###` heading would add a section to the decision the mod writes, which its own parser then reads as malformed.
const headingLine = /^### /m
/** What to read after a decision record's link did not finish: the record and whether the decision reads as recorded. */
const uncertainRecordCheck = 'the record path named above, and /flow report'

/**
 * Refuses caller text that would add a heading to the decision the mod writes around it.
 * @param name - The field, for the refusal.
 * @param text - The text.
 * @returns The refusal, or undefined.
 */
export const findHeadingLine = (name: string, text: string): string | undefined =>
  headingLine.test(text) ? `${name} must not hold a line starting with "### ", which would add a section to the delegated decision; nothing was posted or done` : undefined

/**
 * Reads the decision fields a tool-bound action takes.
 * @param args - The call's arguments.
 * @returns The fields, or what is missing.
 */
export function readDecisionInput(args: Record<string, unknown>): Result<DecisionInput> {
  const { alternatives, reason, cost } = args
  if (typeof alternatives !== 'string' || !alternatives.trim()) return fail('alternatives must list the alternatives considered: this action records its own delegated decision')
  if (typeof reason !== 'string' || !reason.trim()) return fail('reason must say why: it is the delegated decision\'s Reason')
  if (typeof cost !== 'string' || !isCost(cost.trim().toLowerCase())) return fail(`cost must be the cost of going back, one of: ${costs.join(', ')}`)
  const heading = findHeadingLine('alternatives', alternatives) ?? findHeadingLine('reason', reason)
  if (heading) return fail(heading)
  return succeed({ alternatives: alternatives.trim(), reason: reason.trim(), cost: cost.trim().toLowerCase() })
}

/**
 * Words a subject a later decision supersedes.
 * @param issue - The issue.
 * @param what - What the decision is about, such as `approve` or `skip diagnose`.
 * @returns The subject, such as `(3, approve)`.
 */
export const nameSubject = (issue: number, what: string): string => `(${issue}, ${what})`

/**
 * Posts a tool-bound decision in the fixed order: checks, post, record, label (required decisions only); then closes the decisions it
 * supersedes. Acting is the caller's, and only once this succeeded.
 * @param port - The engine calls.
 * @param bound - The decision.
 * @returns The posted decision; a failure when nothing was posted; an unknown outcome when the post may have landed; a stop naming what landed.
 */
export function postBoundDecision(port: EnginePort, bound: BoundDecision): Promise<Result<PostedDecision>> {
  return postBound(port, bound, undefined)
}

/**
 * Posts a tool-bound decision as postBoundDecision does, under the spawn lock: every write is fenced by the hold or recorded in its
 * ledger, so a later throw under the hold names the decision posted.
 * @param held - The held spawn lock.
 * @param port - The engine calls.
 * @param bound - The decision.
 * @returns As postBoundDecision.
 */
export function postBoundDecisionHeld(held: HeldLock, port: EnginePort, bound: BoundDecision): Promise<Result<PostedDecision>> {
  return postBound(port, bound, held)
}

/**
 * Posts a tool-bound decision, the one implementation of its free and held forms.
 * @param port - The engine calls.
 * @param bound - The decision.
 * @param held - The held spawn lock of the held form; none for the free one.
 * @returns As postBoundDecision.
 */
async function postBound(port: EnginePort, bound: BoundDecision, held: HeldLock | undefined): Promise<Result<PostedDecision>> {
  const isRoutine = classifyDecision({ action: bound.action, cost: bound.cost }) === 'routine'
  if (!isRoutine) {
    const missing = await findMissingReviewLabel(port.processes)
    if (missing) return fail(missing)
  }
  const body = composeDecision(bound)
  // why: a decision the mod's own parser reads as malformed is never reviewable, open or shown to a unit, so it must never land.
  const defect = findDecisionDefect(body)
  if (defect) return fail(`the delegated decision the mod composed is malformed (${defect}); nothing was posted`)
  const posted = await trackEffect(held, `the post of #${bound.issue}'s delegated decision was under way`, `#${bound.issue}'s comments`,
    () => postComment(port, bound.issue, body), judgeComment('posted the delegated decision'))
  if (!posted.isOk) return posted
  const url = posted.value
  const facts = bound.subject ? { subject: bound.subject, ...bound.step ? { action: bound.step } : {} } : undefined
  const recorded = await recordDecision(port, bound.issue, url, body, facts, held).then(() => null, (error: unknown) => error)
  if (recorded instanceof UncertainCreationError) {
    return unknown(`decision posted ${url}; ${recorded.message}${await labelUnrecorded(port, bound.issue, !isRoutine, held)}; nothing applied`, uncertainRecordCheck)
  }
  // why: an unanswered link may have written the record, so the hold's ledger words that throw as unfinished, never as a stop.
  if (recorded instanceof UnansweredLinkError) throw recorded
  const unrecorded = recorded === null ? '' : formatErrorLine(recorded)
  if (unrecorded) return stop(`decision posted ${url}; its decision record was not written (${unrecorded})${await labelUnrecorded(port, bound.issue, !isRoutine, held)}; nothing applied`)
  if (!isRoutine) {
    const labelled = await editLabel(held, port, bound.issue, '--add-label')
    if (labelled.kind !== 'applied') {
      const marked = await settle(setDecisionState(port, url, 'not applied', held))
      const recorded = marked.isOk ? 'the decision is recorded not applied' : `recording it not applied failed (${marked.error})`
      // why: the label's state and the decision's record are independent facts, so an unknown label is its own clause.
      return stop(labelled.kind === 'refused' ? `decision posted ${url} and recorded; adding ${reviewLabel} failed (${labelled.error}); nothing applied, and ${recorded}`
        : `decision posted ${url} and recorded; nothing applied; ${recorded}; ${labelled.error}`)
    }
  }
  const note = bound.subject ? await closeSuperseded(port, bound.issue, bound.subject, url, held) : ''
  return succeed({ url, isRoutine, note })
}

/**
 * Settles a comment post's ledger entry from its result: done with its URL, not done when gh refused it, unknown when it may have landed.
 * @param verb - How the done entry names the post, such as `posted the delegated decision`.
 * @returns The judge.
 */
function judgeComment(verb: string): (posted: Result<string>) => string | null | undefined {
  return posted => posted.isOk ? `${verb} ${posted.value}` : isUnfinished(posted) ? undefined : null
}

/**
 * Adds or removes the delegated-review label, recorded in the hold's ledger when one is held.
 * @param held - The held spawn lock, if any.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param flag - --add-label or --remove-label.
 * @returns What the edit did.
 */
function editLabel(held: HeldLock | undefined, port: EnginePort, issue: number, flag: '--add-label' | '--remove-label'): ReturnType<typeof editReviewLabel> {
  const verb = flag === '--add-label' ? 'added' : 'removed'
  return trackEffect(held, `the edit of ${reviewLabel} on #${issue} was under way`, `gh issue view ${issue} --json labels`, () => editReviewLabel(port.processes, issue, flag),
    labelled => labelled.kind === 'applied' ? `${verb} ${reviewLabel} on #${issue}` : labelled.kind === 'refused' ? null : undefined)
}

/**
 * Labels a required decision whose record could not be written: it is posted and open, so it must still ask for the user's review.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param isRequired - Whether the decision is required.
 * @param held - The held spawn lock, if any.
 * @returns A phrase for the result, starting with `; `.
 */
async function labelUnrecorded(port: EnginePort, issue: number, isRequired: boolean, held?: HeldLock): Promise<string> {
  if (!isRequired) return '; no label, as the decision is routine'
  const labelled = await editLabel(held, port, issue, '--add-label')
  if (labelled.kind === 'applied') return `; ${reviewLabel} added`
  return labelled.kind === 'refused' ? `; adding ${reviewLabel} failed too (${labelled.error})` : `; ${labelled.error}`
}

/**
 * Words a posted decision for a tool's result.
 * @param posted - The decision.
 * @returns The phrase, such as `decision posted <url> (routine, no label)`.
 */
export const describePosted = (posted: PostedDecision): string =>
  `decision posted ${posted.url} (${posted.isRoutine ? 'routine, no label' : `required, ${reviewLabel} on the issue`})${posted.note}`

/**
 * Records what became of a posted decision's action, and words it for the result.
 * @param port - The engine calls.
 * @param url - The decision's URL.
 * @param state - What became of it.
 * @returns The phrase, naming a record that could not be written.
 */
export function settleDecision(port: EnginePort, url: string, state: DecisionState): Promise<string> {
  return settleState(port, url, state, undefined)
}

/**
 * Records what became of a posted decision's action under the spawn lock, the record write fenced by the hold.
 * @param held - The held spawn lock.
 * @param port - The engine calls.
 * @param url - The decision's URL.
 * @param state - What became of it.
 * @returns The phrase, naming a record that could not be written.
 */
export function settleDecisionHeld(held: HeldLock, port: EnginePort, url: string, state: DecisionState): Promise<string> {
  return settleState(port, url, state, held)
}

/**
 * Records what became of a posted decision's action, the one implementation of its free and held forms.
 * @param port - The engine calls.
 * @param url - The decision's URL.
 * @param state - What became of it.
 * @param held - The held spawn lock of the held form; none for the free one.
 * @returns The phrase, naming a record that could not be written.
 */
async function settleState(port: EnginePort, url: string, state: DecisionState, held: HeldLock | undefined): Promise<string> {
  const written = await settle(setDecisionState(port, url, state, held))
  return written.isOk ? `recorded ${state}` : `whose state ${state} could not be recorded (${written.error})`
}

/**
 * Closes, with the mod's own closing comment, every earlier open decision on the same subject whose record says not applied: a pending or
 * unknown decision stays for the user, and a routine one is never open.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param subject - The subject.
 * @param later - The superseding decision's URL.
 * @param held - The held spawn lock, if any, whose ledger records each closing.
 * @returns A note for the result: empty when nothing was closed.
 */
async function closeSuperseded(port: EnginePort, issue: number, subject: string, later: string, held: HeldLock | undefined): Promise<string> {
  const candidates = (await listSubjectRecords(port, issue, subject)).filter(record => record.url !== later && record.state === 'not applied')
  if (!candidates.length) return ''
  const comments = await readMarkedComments(port.processes, issue)
  if (!comments.isOk) return `; the superseded decisions were not closed (${comments.error})`
  const open = listOpen(comments.value)
  const closed: string[] = []
  const failed: string[] = []
  for (const record of candidates.filter(each => open.includes(each.url))) {
    const posted = await trackEffect(held, `the closing comment of ${record.url} was under way`, `#${issue}'s comments`,
      () => postComment(port, issue, composeClosing(record.url, later)), judgeComment(`closed ${record.url} as superseded with`))
    if (posted.isOk) closed.push(record.url)
    else failed.push(`${record.url} (${posted.error})`)
  }
  const label = closed.length ? await settleReviewLabel(port, issue, held) : ''
  return `${closed.length ? `; closed as superseded: ${closed.join(', ')}` : ''}${failed.length ? `; not closed: ${failed.join(', ')}` : ''}${label}`
}

/**
 * Takes the delegated-review label off an issue that holds no open decision, then, after the settle wait, reads the comments again and
 * puts it back if a writer meanwhile left an open one; an issue with an open decision keeps it.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param held - The held spawn lock, if any, whose ledger records the label edits.
 * @returns A note for the result, starting with `; `.
 */
async function settleReviewLabel(port: EnginePort, issue: number, held: HeldLock | undefined): Promise<string> {
  const before = await readMarkedComments(port.processes, issue)
  if (!before.isOk) return `; ${reviewLabel} left as it is (${before.error})`
  if (listOpen(before.value).length) return ''
  return removeReviewLabel(port, issue, held)
}

/**
 * Removes the delegated-review label, then reads the comments again after the settle wait and restores it if an open decision remains;
 * a removal whose outcome is unknown goes through the same re-read and restore.
 * @param port - The engine calls.
 * @param issue - The issue.
 * @param held - The held spawn lock, if any, whose ledger records the label edits.
 * @returns A note for the result, starting with `; `.
 */
async function removeReviewLabel(port: EnginePort, issue: number, held?: HeldLock): Promise<string> {
  const removed = await editLabel(held, port, issue, '--remove-label')
  if (removed.kind === 'refused') return `; removing ${reviewLabel} failed: ${removed.error} — ${setupHint}`
  const removal = removed.kind === 'applied' ? `${reviewLabel} removed` : removed.error
  // why: a writer that posted a required decision between the read and the removal added the label just before it came off.
  await runProcess(port.processes, ['sleep', String(settleSeconds)])
  const after = await readMarkedComments(port.processes, issue)
  if (!after.isOk) return `; ${removal}, but the comments could not be read again (${after.error}): check #${issue} for an open delegated decision`
  const open = listOpen(after.value)
  if (!open.length) return removed.kind === 'applied' ? `; #${issue} holds no open delegated decision, so ${reviewLabel} was removed` : `; #${issue} holds no open delegated decision; ${removal}`
  const restored = await editLabel(held, port, issue, '--add-label')
  if (restored.kind === 'applied') return `; ${reviewLabel} restored for the open decision ${open[0]!}`
  return restored.kind === 'refused' ? `; ${removal}, and restoring it for the open decision ${open[0]!} failed: ${restored.error}`
    : `; ${removal}; restoring it for the open decision ${open[0]!}: ${restored.error}`
}

/**
 * Judges a review against the decisions it names: the decision reviewable, a later superseding decision on the same issue, and an
 * outcome of not applied only where this clone's record says so.
 * @param port - The engine calls.
 * @param number - The issue.
 * @param body - The review's markdown.
 * @param comments - The issue's comments before it.
 * @returns The refusal, or undefined.
 */
async function judgeReview(port: EnginePort, number: number, body: string, comments: MarkedComment[]): Promise<string | undefined> {
  const decision = readReviewedDecision(body)
  if (!listReviewable(comments).includes(decision)) return `${decision} is not an unreviewed delegated decision on #${number}.`
  const outcome = readReviewOutcome(body)
  if (outcome.startsWith('superseded ')) {
    const later = outcome.slice('superseded '.length)
    const decisions = comments.filter(comment => readRecordKind(comment.body) === 'decision' && !findDecisionDefect(comment.body)).map(comment => comment.url)
    if (decisions.indexOf(later) <= decisions.indexOf(decision)) return `${later} is not a delegated decision on #${number} posted after ${decision}.`
  }
  if (outcome !== 'not applied') return undefined
  const unrecorded = `${decision} is not recorded not applied in this clone's decision records, so its review cannot say not applied.`
  return matchRead(await readDecisionState(port, decision), { found: state => state === 'not applied' ? undefined : unrecorded, absent: () => unrecorded,
    unreadable: failure => `${describeReadFailure(failure)}, so whether ${decision} is recorded not applied is unknown and its review cannot say not applied.` })
}

/**
 * Posts a comment on an issue of this repository; one marked as a delegated decision, review or closing must be well-formed. A required
 * decision puts the delegated-review label on the issue; a review that leaves no open decision takes it off, with a re-read that restores it.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @returns The comment's URL and the result's text, or the failure.
 */
export function commentIssue(port: EnginePort, input: IssueInput): Promise<Result<Commented>> {
  return commentWith(port, input, undefined)
}

/**
 * Posts a comment on an issue as commentIssue does, under the spawn lock: its post and label edits are recorded in the hold's ledger,
 * and its decision record is fenced by the hold.
 * @param held - The held spawn lock.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @returns As commentIssue.
 */
export function commentIssueHeld(held: HeldLock, port: EnginePort, input: IssueInput): Promise<Result<Commented>> {
  return commentWith(port, input, held)
}

/**
 * Posts a comment on an issue, the one implementation of its free and held forms.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @param held - The held spawn lock of the held form; none for the free one.
 * @returns As commentIssue.
 */
async function commentWith(port: EnginePort, input: IssueInput, held: HeldLock | undefined): Promise<Result<Commented>> {
  if (input.number === undefined || input.body === undefined) return fail('number and body are required.')
  const defect = findDecisionDefect(input.body)
  if (defect) return fail(defect)
  const kind = readRecordKind(input.body)
  const { number, body } = input
  const before = kind === 'review' ? await readMarkedComments(port.processes, number) : succeed([])
  if (!before.isOk) return before
  const refusal = kind === 'review' ? await judgeReview(port, number, input.body, before.value) : undefined
  if (refusal) return fail(refusal)
  const isRequired = kind === 'decision' && !isRoutineDecision(input.body)
  // why: a decision is all or nothing: one posted without its label stays out of the review queue, and a retry duplicates it.
  if (isRequired) {
    const missing = await findMissingReviewLabel(port.processes)
    if (missing) return fail(missing)
  }
  const posted = await trackEffect(held, `the post of a comment on #${number} was under way`, `#${number}'s comments`,
    () => postComment(port, number, body), judgeComment(`posted a comment on #${number}:`))
  if (!posted.isOk) return posted
  const url = posted.value
  const recorded = kind === 'decision' ? await recordDecision(port, number, url, input.body, undefined, held).then(() => null, (error: unknown) => error) : null
  if (recorded instanceof UncertainCreationError) {
    return unknown(`Commented ${url}; ${recorded.message}${await labelUnrecorded(port, number, isRequired, held)}`, uncertainRecordCheck)
  }
  // why: an unanswered link may have written the record, so the hold's ledger words that throw as unfinished, never as a stop.
  if (recorded instanceof UnansweredLinkError) throw recorded
  const unrecorded = recorded === null ? '' : formatErrorLine(recorded)
  if (unrecorded) return stop(`Commented ${url}, but its provenance record was not written (${unrecorded})${await labelUnrecorded(port, number, isRequired, held)} — tell the user.`)
  if (isRequired) {
    const labelled = await editLabel(held, port, number, '--add-label')
    if (labelled.kind === 'refused') return stop(`Commented ${url}, but gh issue edit --add-label ${reviewLabel} failed: ${labelled.error}.`)
    if (labelled.kind === 'unknown') return stop(`Commented ${url}, but ${labelled.error}.`)
    return succeed({ url, text: `Commented ${url} — #${number} carries ${reviewLabel}` })
  }
  if (kind !== 'review' || listOpen([...before.value, { url, body: input.body, writeId: null }]).length) return succeed({ url, text: `Commented ${url}` })
  return succeed({ url, text: `Commented ${url}${await removeReviewLabel(port, number, held)}` })
}

/**
 * Checks that the repository carries the delegated-review label a decision needs.
 * @param processes - The engine's process runner.
 * @returns Why a decision cannot be posted, or undefined when the label exists.
 */
export async function findMissingReviewLabel(processes: ProcessPort): Promise<string | undefined> {
  const labels = await runGh(processes, ['api', 'repos/{owner}/{repo}/labels', '--paginate', '--jq', '.[].name'], 'read')
  if (!labels.isOk) return `cannot read the repository labels: ${labels.error}`
  return labels.value.split('\n').includes(reviewLabel) ? undefined : `The repository lacks the label ${reviewLabel} — ${setupHint}.`
}

/**
 * Adds or removes the delegated-review label with the layer's own gh call; a failed edit is read back after the settle wait.
 * @param processes - The engine's process runner.
 * @param number - The issue.
 * @param flag - --add-label or --remove-label.
 * @returns Applied when gh succeeded or the labels read back as asked; unknown when they do not and the edit may still land, or the
 * read-back fails; refused otherwise.
 */
export async function editReviewLabel(processes: ProcessPort, number: number, flag: '--add-label' | '--remove-label'): Promise<LabelEdit> {
  const edited = await runGh(processes, ['issue', 'edit', String(number), flag, reviewLabel])
  if (edited.isOk) return { kind: 'applied' }
  const isAdd = flag === '--add-label'
  const after = await readBackFailedWrite(processes, reader => readIssue(reader, number))
  if (after.isOk && after.value.labels.includes(reviewLabel) === isAdd) return { kind: 'applied' }
  if (after.isOk && judgeUnlanded(edited) === 'refused') return { kind: 'refused', error: edited.error }
  const cause = after.isOk ? edited.error : `${edited.error}; ${after.error}`
  return { kind: 'unknown', error: `${reviewLabel} may have been ${isAdd ? 'added to' : 'removed from'} #${number} (${cause}): check with gh issue view ${number} --json labels` }
}
