import type { Args, EventResult, Frozen, HookFailure } from 'claude-code'
import type { WorkingAgreementIssueWrite } from '../../types'

import { listSubjectRecords, updateDecisionRecord } from '../core/decision-record'
import { commentIssue, nameSubject, settleDecision } from '../core/decision-write'
import { isOwnCoordinator, readOwnScope } from '../core/delegation'
import { coversUnit, freshParents, lookUpParents, readDelegation } from '../core/delegation-coverage'
import { addCreatedIssue } from '../core/delegation-write'
import { UncalledCoreError } from '../core/engine-port'
import type { EnginePort } from '../core/engine-port'
import { readCommonDir } from '../core/delegation-records'
import { readOwnRecord } from '../core/core-read'
import { decisionsSection, findDecisionDefect, hasReviewSection, isRoutineDecision, markAnswer, refuseReviewLabelRemoval } from '../domain/delegated-decision'
import { readRecordKind } from '../domain/step-states'
import { commentUrl } from '../domain/records'
import { judgeTriageChange, judgeTriageCreate } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { readIssueInput, triageLabels } from '../domain/issue-fields'
import type { IssueInput, issueTools } from '../domain/issue-fields'
import { answerTool, markForAgent, unknownToolAnswer } from '../domain/messages'
import { describeUnknown } from '../domain/outcome'
import { readIssue } from '../lib/github'
import { describeReadFailure } from '../domain/read-direction'
import { matchRead } from '../lib/read'
import { fail, formatError, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeUnjudged, readBoundary } from './delegation-flow'

/** One issue tool's name. */
type IssueTool = (typeof issueTools)[number]

/** The chain beneath the layer: the core's guard and the issue tool. */
type ToolChain = (event: Frozen<Args<'tool.call'>>) => Promise<EventResult<'tool.call'>>

/** What a required decision a coordinator posts with issue_comment is recorded on: the edit of its issue it lets one triage or body edit rest on. */
const pendingWhat = 'issue edit'

/**
 * Runs an issue tool through the delegation layer, beneath its guard: passes a call on where the session is not governed on a live copy, and
 * refuses it while that cannot be read; refuses what the layer keeps from it; posts a delegated
 * decision or review itself, recording a coordinator's required decision as pending so one triage or body edit of its issue can rest on
 * it; writes a coordinator's create through op 5, adding the created issue to its scope; answers through op 5 every edit it judges; and
 * passes the rest to the core.
 * @param port - The engine calls.
 * @param tool - The issue tool called.
 * @param event - The tool call.
 * @param next - The core's guard and the tool.
 * @returns The refusal, the layer's answer, or what the chain answers.
 */
export async function handleLayerIssueCall(port: EnginePort, tool: IssueTool, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  const input = readIssueInput(tool, { ...event })
  // why: a call whose fields do not read goes on to the core, which refuses it in its own words.
  if (!input.isOk) return next(event)
  const boundary = await readBoundary(port)
  if (typeof boundary === 'object') return { result: markForAgent(describeUnjudged(tool, boundary.why)), isError: true }
  // why: an inactive session, or one on a copy that is not live, is the core's to answer.
  if (boundary !== 'open') return next(event)
  const refusal = await judgeLayerWrite(port, tool, input.value)
  if (refusal) return answerTool(tool, fail(refusal))
  const fields: Record<string, unknown> = { ...event }
  if (tool === 'issue_comment') return isDelegatedRecord(input.value.body) ? postDelegatedRecord(port, input.value) : next(event)
  const isCoordinator = await settle(isOwnCoordinator(port))
  if (!isCoordinator.isOk) return input.value.triage === undefined && tool !== 'issue_edit' ? next(event) : answerTool(tool, fail(`Whether this session is the coordinator cannot be read (${isCoordinator.error}), so it is refused; nothing was written.`))
  if (tool === 'issue_create') {
    const created = await settle(judgeCreate(port, input.value, isCoordinator.value))
    if (!created.isOk) return answerTool(tool, fail(`Whether this create is delegated cannot be read (${created.error}), so it is refused; nothing was written.`))
    if (created.value) return answerTool(tool, fail(created.value))
    return isCoordinator.value ? createThroughCore(port, fields) : next(event)
  }
  if (tool === 'issue_edit') return editThroughCore(port, input.value, fields, isCoordinator.value, next, event)
  return next(event)
}

/**
 * Answers an issue tool whose layer hook failed: once the hook had passed the call on, with what the core answered; otherwise as a write
 * that may have landed, since the layer may have made it, and the call never goes on.
 * @param tool - The issue tool called.
 * @param event - The tool call.
 * @param failure - How the hook failed, and whether it had passed the call on.
 * @param next - The core's guard and the tool.
 * @returns The answer.
 */
export async function answerFailedIssueCall(tool: IssueTool, event: Frozen<Args<'tool.call'>>,
  failure: { readonly error: HookFailure; readonly called: boolean }, next: ToolChain): Promise<EventResult<'tool.call'>> {
  if (failure.called) return next(event)
  const { number } = { ...event } as Record<string, unknown>
  return unknownToolAnswer(tool, failure.error, nameCheck(tool, typeof number === 'number' ? number : undefined))
}

/**
 * Names what to read after an issue write that may have landed.
 * @param tool - The issue tool.
 * @param number - The issue written; none for a create that named none.
 * @returns The command.
 */
const nameCheck = (tool: IssueTool, number: number | undefined): string =>
  number === undefined ? 'gh issue list' : `gh issue view ${number}${tool === 'issue_comment' ? ' --comments' : ''}`

/**
 * Tells whether a comment is a delegated record the layer posts itself: a decision or a review.
 * @param body - The comment's markdown.
 * @returns Whether it is.
 */
const isDelegatedRecord = (body: string | undefined): boolean => body !== undefined && ['decision', 'review'].includes(readRecordKind(body) ?? '')

/**
 * Posts a delegated decision or review through the layer's writer, classed as an answer, and records a coordinator's required decision
 * as pending on its issue's edit.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @returns The answer, with a note when the decision could not be recorded pending.
 */
async function postDelegatedRecord(port: EnginePort, input: IssueInput): Promise<EventResult<'tool.call'>> {
  const posted = await commentIssue(port, markIssueAnswer(input))
  const answer = answerTool('issue_comment', posted.isOk ? succeed(posted.value.text) : posted)
  if (!posted.isOk || !isRequiredDecision(input.body)) return answer
  const marked = await settle(markPending(port, input.number ?? 0, posted.value.url))
  return marked.isOk ? answer : { ...answer, result: `${answer.result}\n(Its decision could not be recorded for an edit to rest on (${marked.error}): post it again before the edit.)` }
}

/**
 * Classes a delegated decision an agent posts as an answer, which the review table makes routine at cost low; a decision the mod
 * composed itself never comes through this entry, so it keeps the class its own action gave it.
 * @param input - The call's fields.
 * @returns The fields to post.
 */
const markIssueAnswer = (input: IssueInput): IssueInput => input.body === undefined ? input : { ...input, body: markAnswer(input.body) }

/**
 * Refuses a coordinator's create whose triage only the hand-over allows, or that the hand-over itself refuses; a delegated unit's spec
 * issue is created ready-for-agent by its own Spec step, so only the coordinator's creates are judged.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @param isCoordinator - Whether this session is the coordinator.
 * @returns The refusal, or undefined.
 */
async function judgeCreate(port: EnginePort, input: IssueInput, isCoordinator: boolean): Promise<string | undefined> {
  const to = input.triage
  if (!isCoordinator || to === undefined) return undefined
  const refusal = judgeTriageCreate(to, ((await readOwnScope(port))?.triage ?? []).length > 0)
  if (refusal) return refusal
  // why: a delegated triage rests on a decision posted on its issue first, which a new issue cannot carry.
  return judgeTriageCreate(to, false) === undefined ? undefined
    : `creating an issue as ${to} takes a triage only the hand-over allows, a delegated decision posted on the issue first: create it as needs-triage, ` +
      'post the "## Delegated decision" on it with issue_comment at cost medium or high, then set the triage with issue_edit.'
}

/**
 * Creates a coordinator's issue through op 5, then adds the created issue to its scope while the scope covers created issues.
 * @param port - The engine calls.
 * @param fields - The call's fields.
 * @returns The answer, naming a created issue that joined the scope.
 */
async function createThroughCore(port: EnginePort, fields: Record<string, unknown>): Promise<EventResult<'tool.call'>> {
  const written = await port.writeIssue({ tool: 'issue_create', fields }).catch(refuseUncalled)
  const answer = answerWrite('issue_create', written, written.number)
  // why: a create whose read-back failed still created the issue, so it is named like a confirmed one.
  if (written.number === undefined) return answer
  const text = typeof answer.result === 'string' ? answer.result : written.text
  const added = await settle(addCreatedIssue(port, written.number))
  if (!added.isOk) return { result: markForAgent(`${text}, but #${written.number} could not join the delegation scope: ${added.error} — tell the user.`), isError: true }
  return added.value ? { result: markForAgent(`${text} — #${written.number} is delegated.`), ...answer.isError ? { isError: true } : {} } : answer
}

/**
 * Takes a write the core never ran, since it is missing or another plugin denied the call, as refused: nothing was written.
 * @param error - What op 5 threw.
 * @returns The refusal.
 * @throws Any other error, after which the write may have landed.
 */
function refuseUncalled(error: unknown): WorkingAgreementIssueWrite {
  if (error instanceof UncalledCoreError) return { kind: 'refused', text: error.message }
  throw error
}

/**
 * Words op 5's answer as the tool's: applied as done, refused or not applied as a refusal, unknown as a call that did not finish.
 * @param tool - The issue tool.
 * @param written - Op 5's answer.
 * @param number - The issue written, which an unknown answer may not name; none for a create that named none.
 * @param note - What the layer adds after its text.
 * @returns The answer.
 */
function answerWrite(tool: IssueTool, written: WorkingAgreementIssueWrite, number: number | undefined, note = ''): EventResult<'tool.call'> {
  if (written.kind === 'applied') return answerTool(tool, succeed(`${written.text}${note}`))
  if (written.kind === 'unknown') return { result: markForAgent(describeUnknown(tool, `${written.text}${note}`, nameCheck(tool, number))), isError: true }
  return answerTool(tool, fail(`${written.text}${note}`))
}

/**
 * Answers through op 5 every edit the layer judges: a triage change in a coordinator or a delegated unit, and a coordinator's body edit of
 * an issue its scope covers; any other goes to the core. It reads the issue, judges the triage as the hand-over allows, refusing with
 * nothing written; takes the oldest pending decision a coordinator's delegated triage or body edit rests on, refusing with none; then
 * writes with the triage it read expected. A write refused, or never run by the core, leaves the decision pending; any other outcome
 * settles it, a throw as unknown.
 * @param port - The engine calls.
 * @param input - The edit's fields.
 * @param fields - The call's fields.
 * @param isCoordinator - Whether this session is the coordinator.
 * @param next - The core's guard and the tool.
 * @param event - The tool call.
 * @returns The answer.
 */
async function editThroughCore(port: EnginePort, input: IssueInput, fields: Record<string, unknown>, isCoordinator: boolean, next: ToolChain,
  event: Frozen<Args<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  const number = input.number
  const refuse = (error: string): EventResult<'tool.call'> => answerTool('issue_edit', fail(error))
  if (number === undefined) return next(event)
  const judged = await settle(judgeEdit(port, input, isCoordinator))
  if (!judged.isOk) return refuse(`Whether this edit is delegated cannot be read (${judged.error}), so it is refused; nothing was written.`)
  if (!judged.value) return next(event)
  const read = await readIssue(port.processes, number)
  if (!read.isOk) return refuse(`#${number} cannot be read (${read.error}), so the edit is refused; nothing was written.`)
  const from = read.value.labels.find(label => triageLabels.includes(label))
  const triage = input.triage === undefined ? undefined : judgeTriageChange(from, input.triage, judged.value.isHandedOver)
  if (triage) return refuse(triage)
  const decision = await takeDecision(port, input, read.value.labels, judged.value.scope)
  if (!decision.isOk) return refuse(decision.error)
  // why: after a throw of a call the core ran the edit may have landed, so its decision is settled as unknown and no later edit rests on it.
  const written = await port.writeIssue({ tool: 'issue_edit', fields, expectTriage: from ?? null }).catch(refuseUncalled)
    .catch((error: unknown): WorkingAgreementIssueWrite => ({ kind: 'unknown', text: formatError(error) }))
  // why: a write refused before gh ran, by a field check, a failed read or a triage that moved, changed nothing, so its decision stays pending for the corrected retry.
  if (!decision.value || written.kind === 'refused') return answerWrite('issue_edit', written, number)
  const settled = await settleDecision(port, decision.value, written.kind)
  return answerWrite('issue_edit', written, number, `; decision ${decision.value} taken, ${settled}`)
}

/**
 * Tells whether the layer judges an edit: a triage change in a coordinator or a delegated unit, or a coordinator's body edit of an issue
 * its scope covers; with whether the issue's triage was handed over and the coordinator's scope.
 * @param port - The engine calls.
 * @param input - The edit's fields.
 * @param isCoordinator - Whether this session is the coordinator.
 * @returns The judgement's parameters, or null when the core takes the edit as it is.
 * @throws When the session, a scope or a native parent cannot be read: an edit the mod cannot attribute must not change triage.
 */
async function judgeEdit(port: EnginePort, input: IssueInput, isCoordinator: boolean): Promise<{ isHandedOver: boolean; scope: DelegationScope | null } | null> {
  const number = input.number ?? 0
  if (!isCoordinator) return input.triage !== undefined && await isDelegated(port, (await readOwnRecord(port)).issues) ? { isHandedOver: false, scope: null } : null
  const scope = await readOwnScope(port)
  const isHandedOver = (scope?.triage ?? []).includes(number)
  if (input.triage !== undefined) return { isHandedOver, scope }
  return input.sections !== undefined && scope && await isCovered(port, scope, number) ? { isHandedOver, scope } : null
}

/**
 * Refuses, before the core writes, what the layer keeps from an issue tool: a delegated record posted as a closing comment, a comment
 * that writes the mod's own facts, a delegated review from the coordinator or a delegated unit, an agent's removal of the review label,
 * and a delegated unit's spec without its delegated decisions.
 * @param port - The engine calls.
 * @param tool - The issue tool called.
 * @param input - The call's fields.
 * @returns The refusal, or undefined.
 */
async function judgeLayerWrite(port: EnginePort, tool: IssueTool, input: IssueInput): Promise<string | undefined> {
  if (tool === 'issue_close' && input.comment?.trim().split('\n')[0]?.trim().startsWith('## Delegated')) {
    return 'a closing comment cannot be a delegated record: post a delegated decision or review with issue_comment, before closing.'
  }
  if (tool === 'issue_comment') return findForgedFact(input.body) ?? judgeReviewer(port, input.body)
  const removal = tool === 'issue_edit' ? refuseReviewLabelRemoval(input.removeLabels) : undefined
  if (removal) return removal
  if (input.kind !== 'spec' || input.sections?.[decisionsSection]?.trim()) return undefined
  // why: a spec the mod cannot tell apart from a delegated unit's must not skip its decisions, so an unreadable scope refuses it.
  const delegation = await settle(readOwnRecord(port).then(async session => isDelegated(port, session.issues)))
  if (!delegation.isOk) return `Whether this session is delegated cannot be read (${delegation.error}), so a spec without a ${decisionsSection} section is refused.`
  return delegation.value ? `A delegated unit's spec needs a ${decisionsSection} section: one line per decision, question → choice → reason → cost of going back.` : undefined
}

/**
 * Refuses, before any write, a comment an agent tool would write in the mod's place: a decision's routine marker and the mod's closing of a decision.
 * @param body - The comment's markdown, if any.
 * @returns The refusal, or undefined.
 */
function findForgedFact(body: string | undefined): string | undefined {
  if (body === undefined) return undefined
  if (readRecordKind(body) === 'closed') return 'only the mod closes a delegated decision: it posts that comment itself when a later decision supersedes one not applied.'
  return hasReviewSection(body) ? 'the ### Review section is the mod\'s: it adds it itself to a decision the review table classes routine.' : undefined
}

/**
 * Refuses a delegated review from a session that is not the user's own: the coordinator, or a delegated unit.
 * @param port - The engine calls.
 * @param body - The comment's markdown, if any.
 * @returns The refusal, or undefined when the comment is no review or the session may review.
 */
async function judgeReviewer(port: EnginePort, body: string | undefined): Promise<string | undefined> {
  if (body === undefined || readRecordKind(body) !== 'review') return undefined
  const refusal = 'A delegated review is the user\'s verdict'
  try {
    const session = await readOwnRecord(port)
    if (await isOwnCoordinator(port)) return `${refusal}: the coordinator took the decisions, so it cannot review them.`
    if (await isDelegated(port, session.issues)) return `${refusal}: a delegated unit cannot review the decisions taken on the user's behalf.`
    return undefined
  } catch (error) {
    // why: a review the mod cannot attribute to the user must not land, so an unreadable session or scope refuses it.
    return `${refusal}, and whether this session is delegated cannot be read (${formatError(error)}).`
  }
}

/**
 * Tells whether a scope delegates the session's issues, for a write the mod refuses when it cannot tell who it is for.
 * @param port - The engine calls.
 * @param issues - The session's issues.
 * @returns Whether one does.
 * @throws When the delegation could not be read, naming the read.
 */
async function isDelegated(port: EnginePort, issues: number[]): Promise<boolean> {
  // read site: delegation-issues.isDelegated
  return matchRead(await readDelegation(port, issues, freshParents(true)), { found: () => true, absent: () => false,
    unreadable: failure => { throw new Error(describeReadFailure(failure)) } })
}

/**
 * Tells whether a comment is a well-formed decision the review table makes required once posted as an answer.
 * @param body - The comment's markdown.
 * @returns Whether it is.
 */
const isRequiredDecision = (body: string | undefined): boolean =>
  body !== undefined && readRecordKind(body) === 'decision' && !findDecisionDefect(body) && !isRoutineDecision(markAnswer(body))

/**
 * Records a required decision a coordinator posted with issue_comment as pending on its issue's edit; the user's own sessions and units
 * write no decision record, so theirs is left as it is.
 * @param port - The engine calls.
 * @param issue - The issue commented on.
 * @param url - The comment's URL, as the answer names it.
 * @returns Once recorded, or when there is nothing to record.
 * @throws When the answer names no comment, or the record cannot be read or written.
 */
async function markPending(port: EnginePort, issue: number, url: string | undefined): Promise<void> {
  if (!await isOwnCoordinator(port)) return
  if (!url || !commentUrl.test(url)) throw new Error('the answer names no comment URL')
  const read = await readCommonDir(port)
  // read site: delegation-issues.markPending
  if (read.kind !== 'found') throw new Error(read.kind === 'unreadable' ? describeReadFailure(read.failure) : 'this session is in no repository')
  const update = await updateDecisionRecord(port, read.value, url, record => record.subject ? null : { ...record, subject: nameSubject(issue, pendingWhat) })
  if (update.kind === 'unreadable') throw new Error(`its decision record could not be read (${update.error})`)
  if (update.kind === 'none') throw new Error(`${url} has no decision record`)
}

/**
 * Takes the decision a coordinator's delegated triage or body edit rests on: the oldest required decision posted on its issue with
 * issue_comment that no edit took yet. An edit that is neither needs none.
 * @param port - The engine calls.
 * @param input - The edit's fields.
 * @param labels - The issue's labels as read before the edit.
 * @param scope - The coordinator's scope, null in a delegated unit.
 * @returns The decision's URL, none when the edit needs none, or the refusal; nothing is written on a refusal.
 */
async function takeDecision(port: EnginePort, input: IssueInput, labels: string[], scope: DelegationScope | null): Promise<Result<string | undefined>> {
  const asked = await settle(judgeAsked(port, input, labels, scope))
  if (!asked.isOk) return fail(`Whether this edit rests on a delegated decision cannot be read (${asked.error}), so it is refused; nothing was written.`)
  const number = input.number ?? 0
  if (!asked.value.length) return succeed(undefined)
  if (asked.value.length > 1) return fail('a delegated triage and an edit of a delegated issue\'s body each rest on their own delegated decision: make them in two issue_edit calls.')
  const records = await settle(listSubjectRecords(port, number, nameSubject(number, pendingWhat)))
  // why: GitHub numbers comments in the order they are posted, so the lowest id is the oldest even when two share a timestamp.
  const oldest = records.isOk ? records.value.filter(record => !record.state).sort((a, b) => commentId(a.url) - commentId(b.url))[0] : undefined
  if (!oldest) {
    return fail(`${asked.value[0]!} is a delegated decision the user reviews, and no decision posted on #${number} awaits it: post the "## Delegated decision" ` +
      `on #${number} with issue_comment at cost medium or high first, then edit; nothing was written.`)
  }
  return succeed(oldest.url)
}

/**
 * Names what of a coordinator's edit rests on a decision: its change of a handed-over triage that only the hand-over allows, and its
 * replacement of the body of an issue its scope covers, by number or as a native sub-issue read fresh from GitHub.
 * @param port - The engine calls.
 * @param input - The edit's fields.
 * @param labels - The issue's labels as read before the edit.
 * @param scope - The coordinator's scope, null in a delegated unit.
 * @returns One phrase per change that rests on a decision, none for any other edit.
 * @throws When a native parent cannot be read.
 */
async function judgeAsked(port: EnginePort, input: IssueInput, labels: string[], scope: DelegationScope | null): Promise<string[]> {
  const number = input.number
  if (number === undefined || !scope || (input.triage === undefined && input.sections === undefined)) return []
  const from = labels.find(label => triageLabels.includes(label))
  const isTriage = input.triage !== undefined && (scope.triage ?? []).includes(number) && judgeTriageChange(from, input.triage, false) !== undefined
  const isBody = input.sections !== undefined && await isCovered(port, scope, number)
  return [...isTriage ? [`Setting #${number}'s triage to ${input.triage ?? ''}`] : [], ...isBody ? [`Replacing delegated issue #${number}'s body`] : []]
}

/**
 * Reads a decision comment's id from its URL.
 * @param url - The comment's URL.
 * @returns The id.
 */
const commentId = (url: string): number => Number(/#issuecomment-(\d+)$/.exec(url)?.[1] ?? 0)

/**
 * Tells whether a scope covers an issue, by number or as a native sub-issue of one it holds, read fresh from GitHub as the unit tools
 * judge it: a sub-issue another session spawned is covered as much as one this session did.
 * @param port - The engine calls.
 * @param scope - This coordinator's scope.
 * @param issue - The issue.
 * @returns Whether it does.
 * @throws When a native parent cannot be read: an edit the mod cannot tell is delegated must not skip its decision.
 */
async function isCovered(port: EnginePort, scope: DelegationScope, issue: number): Promise<boolean> {
  const judged = await coversUnit(scope, [issue], lookUpParents(port, freshParents(true)))
  // read site: delegation-issues.isCovered
  if (judged.kind === 'unreadable') throw new Error(describeReadFailure(judged.failure))
  return judged.kind === 'yes'
}
