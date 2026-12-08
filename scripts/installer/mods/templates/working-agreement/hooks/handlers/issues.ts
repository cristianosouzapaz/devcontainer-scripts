import type { Args, EventResult, Frozen } from 'claude-code'

import { commentIssue, nameSubject, postBoundDecision, readDecisionInput, settleDecision } from '../core/decision-write'
import type { DecisionInput } from '../core/decision-write'
import { readOwnScope } from '../core/delegation'
import { addCreatedIssue } from '../core/delegation-write'
import { freshParents, readDelegation } from '../core/delegation-coverage'
import type { EnginePort } from '../core/engine-port'
import { closeIssue, createIssue, editIssue, readIssuesConfig } from '../core/issue-write'
import type { EditDecision, EditGuard, GuardedIssue, IssueWrite } from '../core/issue-write'
import { bindClaim, describeBinding, endClaimCall, markUncertain, recordClaimNumber, recordCreated, releaseUnsent, stageCreated, takeClaim, unstageCreated } from '../core/produced'
import { judgeStepWrite } from '../core/user-step-guard'
import { findProducingKind } from '../domain/step-guards'
import type { StepWrite } from '../domain/step-guards'
import { readUnit } from '../core/branch-units'
import { readSession } from '../core/session-records'
import { oweComment } from '../core/user-inbox'
import { composeDecision, decisionsSection, hasReviewSection, readRecordKind } from '../domain/delegated-decision'
import { judgeTriageChange, judgeTriageCreate } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { describeReadFailure } from '../domain/read-direction'
import { readIssueInput, triageLabels } from '../domain/issue-fields'
import type { IssueInput, IssuesConfig } from '../domain/issue-fields'
import { isCoordinatorSession } from '../domain/coordinator'
import type { issueTools } from '../domain/coordinator'
import { answerTool, markForAgent } from '../domain/messages'
import { describeOutcome, isStopped } from '../domain/outcome'
import { classifyDecision } from '../domain/review-table'
import type { DecisionAction } from '../domain/review-table'
import { commentMarker } from '../domain/user-inbox'
import { matchRead } from '../lib/read'
import type { Read } from '../lib/read'
import { fail, formatError, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'

/** One issue tool's name. */
type IssueTool = (typeof issueTools)[number]

/** What a coordinator's write of an issue decides for the user: the action, its question and Choice, and what a later decision supersedes it on. */
interface IssueDecision { action: DecisionAction; question: string; choice: string; subject: string }

/** A write's outcome, with the claimed issue the call binds once the issue exists. */
interface FieldsWrite extends IssueWrite { bind?: { flow: string; writeId: string; number: number } }

/** How a triage is judged: refused, a guard for an edit that may need a decision, or a creation that posts its decision once the issue exists. */
type TriageJudgement = { kind: 'refused'; error: string } | { kind: 'edit'; guard: EditGuard; isHandedOver: boolean } | { kind: 'created'; to: string } | { kind: 'none' }

/**
 * Runs an issue tool: refuses at its entry point a comment that writes the mod's own facts, checks its fields against the config and the
 * repository, writes, and reads the issue back.
 * @param port - The engine calls.
 * @param tool - The issue tool called.
 * @param event - The tool call.
 * @returns The written issue or comment, or an error result; nothing written is reported as success unless it read back.
 */
export async function handleIssueCall(port: EnginePort, tool: IssueTool, event: Frozen<Args<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  const input = readIssueInput(tool, { ...event })
  const forged = input.isOk ? findForgedFact(tool, input.value) : undefined
  const { result, written, bind }: FieldsWrite = !input.isOk ? { result: input, written: null }
    : forged ? { result: fail(forged), written: null }
      : tool === 'issue_close' ? { result: await closeIssue(port, input.value), written: null }
        : tool === 'issue_comment' ? { result: await judgeReviewer(port, input.value.body) ?? await commentIssue(port, input.value).then(posted => posted.isOk ? succeed(posted.value.text) : posted), written: null }
          : await writeFields(port, tool, input.value)
  const text = describeOutcome(tool, result)
  const isError = !result.isOk
  // why: a create whose read-back failed still created the issue, so it is named like a confirmed one.
  const created = tool === 'issue_create' ? written : 0
  if (created) {
    const added = await settle(addCreatedIssue(port, created))
    if (!added.isOk) return { result: markForAgent(`${text}, but #${created} could not join the delegation scope: ${added.error} — tell the user.`), isError: true }
    if (added.value) return { result: markForAgent(`${text} — #${created} is delegated.`), ...(isError ? { isError: true } : {}) }
  }
  // why: the produced issue binds itself as declare_flow binds it, after the create is recorded and outside every lock the create held.
  const binding = bind ? describeBinding(bind.flow, bind.number, await bindClaim(port, bind.writeId, bind.number)) : ''
  return answerTool(tool, binding && result.isOk ? succeed(`${result.value}${binding}`) : binding && !result.isOk ? { ...result, error: `${result.error}${binding}` } : result)
}

/**
 * Refuses, before any write, a comment an agent tool would write in the mod's place: a decision's routine marker, the mod's closing of a
 * decision, and any delegated record posted as a closing comment.
 * @param tool - The issue tool called.
 * @param input - The call's fields.
 * @returns The refusal, or undefined.
 */
function findForgedFact(tool: IssueTool, input: IssueInput): string | undefined {
  if (tool === 'issue_close' && input.comment?.trim().split('\n')[0]?.trim().startsWith('## Delegated')) {
    return 'a closing comment cannot be a delegated record: post a delegated decision or review with issue_comment, before closing.'
  }
  if (tool !== 'issue_comment' || input.body === undefined) return undefined
  if (readRecordKind(input.body) === 'closed') return 'only the mod closes a delegated decision: it posts that comment itself when a later decision supersedes one not applied.'
  return hasReviewSection(input.body) ? 'the ### Review section is the mod\'s: only a tool-bound action it classifies as routine carries it, so a decision posted here is required.' : undefined
}

/**
 * Creates or edits an issue under the repository's issues config; a delegated unit's spec must carry its delegated decisions, and a
 * coordinator's delegated triage or body edit records its own delegated decision.
 * @param port - The engine calls.
 * @param tool - issue_create or issue_edit.
 * @param input - The call's fields.
 * @returns The write's confirmation, or the refusal.
 */
async function writeFields(port: EnginePort, tool: IssueTool, input: IssueInput): Promise<FieldsWrite> {
  const refuse = (error: string): IssueWrite => ({ result: fail(error), written: null })
  const config = await readIssuesConfig(port)
  if (!config.isOk) return refuse(config.error)
  if (input.kind === 'spec' && !input.sections?.[decisionsSection]?.trim()) {
    // why: a spec the mod cannot tell apart from a delegated unit's must not skip its decisions, so an unreadable scope refuses it.
    // read site: issues.writeFields
    const delegation = await settle(readSession(port).then(async session => isFound(await readDelegation(port, session.issues, freshParents(true)))))
    if (!delegation.isOk) return refuse(`Whether this session is delegated cannot be read (${delegation.error}), so a spec without a ${decisionsSection} section is refused.`)
    if (delegation.value) return refuse(`A delegated unit's spec needs a ${decisionsSection} section: one line per decision, question → choice → reason → cost of going back.`)
  }
  // why: a create is judged now, an edit once the issue is read, and before the triage guard either way, so a step's skill is checked first.
  const stepRefusal = tool === 'issue_create' ? await settle(judgeStepWrite(port, describeCreate(input))) : succeed(undefined)
  if (!stepRefusal.isOk) return refuse(`Where this write stands in the flow cannot be read (${stepRefusal.error}), so it is refused.`)
  if (stepRefusal.value) return refuse(stepRefusal.value)
  const triage = await settle(judgeTriage(port, tool, input))
  if (!triage.isOk) return refuse(`Whether this session is delegated cannot be read (${triage.error}), so a triage change is refused.`)
  if (triage.value.kind === 'refused') return refuse(triage.value.error)
  if (tool === 'issue_create') return triage.value.kind === 'created' ? createTriaged(port, config.value, input, triage.value.to) : createProduced(port, config.value, input)
  const fields = readOptionalDecision(input)
  const body = await settle(isDelegatedBody(port, input))
  if (!body.isOk) return refuse(`Whether this session is delegated cannot be read (${body.error}), so an edit of the body is refused.`)
  const judged = triage.value.kind === 'edit' ? triage.value : null
  const decide: EditDecision = async current => {
    const from = current.find(label => triageLabels.includes(label))
    const isDelegatedTriage = judged !== null && input.triage !== undefined && judged.isHandedOver && judgeTriageChange(from, input.triage, false) !== undefined
    const asked = [...isDelegatedTriage ? [composeTriageDecision(input.number ?? 0, from, input.triage ?? '')] : [], ...body.value ? [composeBodyDecision(input)] : []]
    if (!asked.length) return succeed(undefined)
    if (asked.length > 1) return fail('a delegated triage and an edit of a delegated issue\'s body are each their own delegated decision: make them in two issue_edit calls.')
    if (!fields.isOk) return fail(`${asked[0]!.question.replace(/\?$/, '')} is a delegated decision this edit records itself: ${fields.error}`)
    const posted = await postBoundDecision(port, { ...fields.value, ...asked[0]!, issue: input.number ?? 0, hasAmendments: false })
    if (!posted.isOk) return isStopped(posted) || 'isUnknown' in posted ? posted : fail(`${posted.error}; nothing was posted`)
    return succeed(posted.value.url)
  }
  const guard: EditGuard = async current => {
    const step = await settle(judgeStepWrite(port, describeEdit(input, current)))
    if (!step.isOk) return `Where this write stands in the flow cannot be read (${step.error}), so it is refused.`
    return step.value ?? judged?.guard(current)
  }
  const { decision, ...edited } = await editIssue(port, config.value, input, guard, decide)
  if (!decision) return edited
  // why: a plain refusal of the edit changed nothing; a stop or an unknown outcome may have changed part of the issue.
  const state = edited.result.isOk ? 'applied' : isStopped(edited.result) || 'isUnknown' in edited.result ? 'unknown' : 'not applied'
  const settled = await settleDecision(port, decision, state)
  const note = `decision posted ${decision}, ${settled}`
  return { ...edited, result: edited.result.isOk ? succeed(`${edited.result.value}; ${note}`) : { ...edited.result, error: `${edited.result.error}; ${note}` } }
}

/**
 * Describes a create for the step guard: a new issue with the triage, parent and labels it is created with.
 * @param input - The call's fields.
 * @returns The write as it leaves the issue.
 */
const describeCreate = (input: IssueInput): StepWrite => ({ tool: 'issue_create', kind: input.kind, setsTriage: input.triage, addsLabels: input.labels ?? [],
  result: { isNew: true, triage: input.triage, parent: input.parent ?? null, labels: [...input.triage ? [input.triage] : [], ...input.labels ?? []] } })

/**
 * Describes an edit for the step guard: the issue as the edit leaves it, its triage, parent and labels after the change.
 * @param input - The call's fields.
 * @param current - The issue as read before the edit.
 * @returns The write as it leaves the issue.
 */
function describeEdit(input: IssueInput, current: GuardedIssue): StepWrite {
  const kept = current.labels.filter(label => !input.removeLabels?.includes(label) && !(input.triage !== undefined && triageLabels.includes(label)))
  const labels = [...new Set([...kept, ...input.triage ? [input.triage] : [], ...input.labels ?? []])]
  const parent = input.removeParent ? null : input.parent ?? current.parent
  return { tool: 'issue_edit', kind: input.kind, setsTriage: input.triage, addsLabels: input.labels ?? [],
    result: { isNew: false, ...input.number === undefined ? {} : { number: input.number }, triage: labels.find(label => triageLabels.includes(label)), parent, labels } }
}

/**
 * Creates an issue and records it as this unit's; a producing create first claims the unit's produced issue, then records the number its
 * create returned, so the call binds it: a create refused before gh ran releases the claim, and one that may have landed keeps it uncertain.
 * @param port - The engine calls.
 * @param config - The issues config.
 * @param input - The call's fields.
 * @returns The creation, with the claim the call binds.
 */
async function createProduced(port: EnginePort, config: IssuesConfig, input: IssueInput): Promise<FieldsWrite> {
  const session = await readSession(port)
  const producing = findProducingKind(session.flow, session.issues, input.kind, input.labels ?? [])
  const same = findProducingKind(session.flow, [], input.kind, input.labels ?? [])
  // why: a unit produces one issue; once it is bound, another of its kind is a new unit, never a second one this unit claims.
  const produced = !producing && same && session.unit ? (await readUnit(port, session.unit)).created?.find(entry => entry.isProduced && entry.number !== undefined) : undefined
  if (produced && same) return { result: fail(`this session produced #${produced.number ?? 0}; a second ${same.kind} is a new unit in a fresh session`), written: null }
  if (!producing) {
    const writeId = crypto.randomUUID()
    // why: a coordinator declares no unit, so nothing it creates is ever judged as a unit's own.
    if (isCoordinatorSession(session)) return createIssue(port, config, input, writeId)
    // why: the write id is on record before gh runs, so an issue that lands after a stop or a timeout still turns up as this session's.
    await stageCreated(port, writeId)
    const created = await createIssue(port, config, input, writeId)
    if (created.written) await recordCreated(port, writeId, created.written)
    else if (!created.isSent) await unstageCreated(port, writeId)
    return created
  }
  const claimed = await takeClaim(port, producing, crypto.randomUUID())
  if (!claimed.isOk) return { result: claimed, written: null }
  const claim = claimed.value
  try {
    const created = await createIssue(port, config, input, claim.writeId)
    if (!created.written) {
      await (created.isSent ? markUncertain(port, claim.writeId, created.page ?? "the repository's issues") : releaseUnsent(port, claim.writeId))
      return created
    }
    await recordClaimNumber(port, claim.writeId, created.written)
    return { ...created, bind: { flow: producing.flow, writeId: claim.writeId, number: created.written } }
  } finally {
    endClaimCall(claim)
  }
}

/**
 * Tells whether a delegation read found a scope, for a write the mod refuses when it cannot tell who it is for.
 * @param read - The delegation read.
 * @returns Whether a scope delegates the session's unit.
 * @throws When the delegation could not be read, naming the read.
 */
function isFound(read: Read<DelegationScope>): boolean {
  return matchRead(read, { found: () => true, absent: () => false, unreadable: failure => { throw new Error(describeReadFailure(failure)) } })
}

/**
 * Reads the decision fields an issue write may need, without requiring them: only a delegated decision does.
 * @param input - The call's fields.
 * @returns The fields, or what is missing.
 */
const readOptionalDecision = (input: IssueInput): Result<DecisionInput> => readDecisionInput({ alternatives: input.alternatives, reason: input.reason, cost: input.cost })

/**
 * Tells whether an edit replaces the body of an issue this coordinator delegates.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @returns Whether it does.
 */
async function isDelegatedBody(port: EnginePort, input: IssueInput): Promise<boolean> {
  if (input.sections === undefined || input.number === undefined || !isCoordinatorSession(await readSession(port))) return false
  return (await readOwnScope(port))?.issues.includes(input.number) ?? false
}

/**
 * Words the decision of a delegated triage.
 * @param issue - The issue.
 * @param from - Its triage label now.
 * @param to - The label it gets.
 * @returns The decision's action, question, Choice and subject.
 */
const composeTriageDecision = (issue: number, from: string | undefined, to: string): IssueDecision => ({ action: 'delegated triage',
  question: `Change #${issue}'s triage to ${to}?`, choice: `Set #${issue}'s triage from ${from ?? 'none'} to ${to}.`, subject: nameSubject(issue, 'triage') })

/**
 * Words the decision of a coordinator's edit of a delegated issue's body.
 * @param input - The call's fields.
 * @returns The decision's action, question, Choice and subject.
 */
const composeBodyDecision = (input: IssueInput): IssueDecision => ({ action: 'body edit', question: `Replace the body of delegated issue #${input.number ?? 0}?`,
  choice: `Replace #${input.number ?? 0}'s body with a ${input.kind ?? 'body'} of the sections: ${Object.keys(input.sections ?? {}).join(', ')}.`,
  subject: nameSubject(input.number ?? 0, 'body') })

/**
 * Creates an issue with a triage only the hand-over allows, then records that triage as the delegated decision it was: a post that does not
 * land is owed, and the coordinator's tick posts it.
 * @param port - The engine calls.
 * @param config - The issues config.
 * @param input - The call's fields.
 * @param to - The triage label.
 * @returns The creation, with its decision posted or owed.
 */
async function createTriaged(port: EnginePort, config: IssuesConfig, input: IssueInput, to: string): Promise<IssueWrite> {
  const fields = readOptionalDecision(input)
  if (!fields.isOk) return { result: fail(`creating an issue as ${to} takes a triage only the hand-over allows, a delegated decision this call records itself: ${fields.error}`), written: null }
  const created = await createIssue(port, config, input)
  if (!created.written) return created
  const id = `triage-${created.written}`
  const isRoutine = classifyDecision({ action: 'triage at creation', cost: fields.value.cost, hasAmendments: false }) === 'routine'
  const body = composeDecision({ question: `Create #${created.written} with triage ${to}?`, alternatives: fields.value.alternatives,
    choice: `Created #${created.written} as ${to}. ${commentMarker(id)}`, reason: fields.value.reason, cost: fields.value.cost, isRoutine })
  const owed = await oweComment(port, created.written, id, body)
  const note = owed.note ? `; its delegated decision is owed:${owed.note}` : `; its delegated decision is posted ${owed.url}`
  return { ...created, result: created.result.isOk ? succeed(`${created.result.value}${note}`) : { ...created.result, error: `${created.result.error}${note}` } }
}

/**
 * Keeps triage the user's in the coordinator and in delegated units: a new issue's label is judged now, an edit's once its labels are read;
 * a change only `/flow delegate triage` allows is a delegated triage, which records its own decision.
 * @param port - The engine calls.
 * @param tool - issue_create or issue_edit.
 * @param input - The call's fields.
 * @returns The refusal, the edit's guard, a creation that records its decision, or none in the user's own sessions and for writes that leave triage alone.
 * @throws When the session or a delegation scope cannot be read: a write the mod cannot attribute must not change triage.
 */
async function judgeTriage(port: EnginePort, tool: IssueTool, input: IssueInput): Promise<TriageJudgement> {
  const to = input.triage
  if (to === undefined) return { kind: 'none' }
  const session = await readSession(port)
  const isCoordinator = isCoordinatorSession(session)
  // read site: issues.judgeTriage
  if (!isCoordinator && !isFound(await readDelegation(port, session.issues, freshParents(true)))) return { kind: 'none' }
  // why: only the coordinator takes a handed-over triage; a delegated unit stays strict.
  const handedOver = isCoordinator ? (await readOwnScope(port))?.triage ?? [] : []
  // why: a delegated unit's spec issue is created ready-for-agent by its own Spec step; only the coordinator's creates stay untriaged.
  if (tool === 'issue_create') {
    if (!isCoordinator) return { kind: 'none' }
    const refusal = judgeTriageCreate(to, handedOver.length > 0)
    if (refusal) return { kind: 'refused', error: refusal }
    return judgeTriageCreate(to, false) === undefined ? { kind: 'none' } : { kind: 'created', to }
  }
  const isHandedOver = input.number !== undefined && handedOver.includes(input.number)
  return { kind: 'edit', isHandedOver, guard: async current => judgeTriageChange(current.labels.find(label => triageLabels.includes(label)), to, isHandedOver) }
}

/**
 * Refuses a delegated review from a session that is not the user's own: the coordinator, or a delegated unit.
 * @param port - The engine calls.
 * @param body - The comment's markdown, if any.
 * @returns The refusal, or undefined when the comment is no review or the session may review.
 */
async function judgeReviewer(port: EnginePort, body: string | undefined): Promise<Result<string> | undefined> {
  if (body === undefined || readRecordKind(body) !== 'review') return undefined
  const refusal = 'A delegated review is the user\'s verdict'
  try {
    const session = await readSession(port)
    if (isCoordinatorSession(session)) return fail(`${refusal}: the coordinator took the decisions, so it cannot review them.`)
    // read site: issues.judgeReviewer
    if (isFound(await readDelegation(port, session.issues, freshParents(true)))) return fail(`${refusal}: a delegated unit cannot review the decisions taken on the user's behalf.`)
    return undefined
  } catch (error) {
    // why: a review the mod cannot attribute to the user must not land, so an unreadable session or scope refuses it.
    return fail(`${refusal}, and whether this session is delegated cannot be read (${formatError(error)}).`)
  }
}
