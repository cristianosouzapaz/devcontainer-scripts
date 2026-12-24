import type { Args, EventResult, Frozen } from 'claude-code'

import type { EnginePort } from '../core/engine-port'
import { postComment } from '../core/issue-comment-write'
import { closeIssue, createIssue, editIssue, readIssuesConfig } from '../core/issue-write'
import type { EditGuard, GuardedIssue, IssueWrite } from '../core/issue-write'
import { bindClaim, describeBinding, endClaimCall, markUncertain, recordClaimNumber, recordCreated, releaseUnsent, stageCreated, takeClaim, unstageCreated } from '../core/produced'
import { judgeStepWrite } from '../core/user-step-guard'
import { findProducingKind } from '../domain/step-guards'
import type { StepWrite } from '../domain/step-guards'
import { readUnit } from '../core/branch-units'
import { readSession } from '../core/session-records'
import { readIssueInput, triageLabels } from '../domain/issue-fields'
import type { IssueInput, IssuesConfig, issueTools } from '../domain/issue-fields'
import { answerTool } from '../domain/messages'
import { fail, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'

/** One issue tool's name. */
export type IssueTool = (typeof issueTools)[number]

/** A write's outcome, with the claimed issue the call binds once the issue exists. */
export interface FieldsWrite extends IssueWrite { bind?: { flow: string; writeId: string; number: number } }

/**
 * Runs an issue tool: checks its fields against the config and the repository, writes, and reads the issue back.
 * @param port - The engine calls.
 * @param tool - The issue tool called.
 * @param event - The tool call.
 * @returns The written issue or comment, or an error result; nothing written is reported as success unless it read back.
 */
export async function handleIssueCall(port: EnginePort, tool: IssueTool, event: Frozen<Args<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  const { result, bind } = await runIssueTool(port, tool, { ...event })
  // why: the produced issue binds itself as declare_flow binds it, after the create is recorded and outside every lock the create held.
  const binding = bind ? describeBinding(bind.flow, bind.number, await bindClaim(port, bind.writeId, bind.number)) : ''
  return answerTool(tool, binding && result.isOk ? succeed(`${result.value}${binding}`) : binding && !result.isOk ? { ...result, error: `${result.error}${binding}` } : result)
}

/**
 * Runs an issue tool's guards and write, as its tool call does, without the call's own answer: op 4's issue-write path shares it.
 * @param port - The engine calls.
 * @param tool - The issue tool.
 * @param args - The tool's fields.
 * @returns The write's outcome, with the claimed issue to bind once it exists.
 */
export async function runIssueTool(port: EnginePort, tool: IssueTool, args: Record<string, unknown>): Promise<FieldsWrite> {
  const input = readIssueInput(tool, args)
  return !input.isOk ? { result: input, written: null }
    : tool === 'issue_close' ? { result: await closeIssue(port, input.value), written: null }
      : tool === 'issue_comment' ? { result: await commentOn(port, input.value), written: null }
        : writeFields(port, tool, input.value)
}

/**
 * Posts a comment through the core's own writer.
 * @param port - The engine calls.
 * @param input - The call's fields.
 * @returns The confirmation, or the failure.
 */
async function commentOn(port: EnginePort, input: IssueInput): Promise<Result<string>> {
  if (input.number === undefined || input.body === undefined) return fail('number and body are required.')
  const posted = await postComment(port, input.number, input.body)
  return posted.isOk ? succeed(`Commented ${posted.value}`) : posted
}

/**
 * Creates or edits an issue under the repository's issues config.
 * @param port - The engine calls.
 * @param tool - issue_create or issue_edit.
 * @param input - The call's fields.
 * @returns The write's confirmation, or the refusal.
 */
async function writeFields(port: EnginePort, tool: IssueTool, input: IssueInput): Promise<FieldsWrite> {
  const refuse = (error: string): IssueWrite => ({ result: fail(error), written: null })
  const config = await readIssuesConfig(port)
  if (!config.isOk) return refuse(config.error)
  // why: a create is judged now, an edit once the issue is read, and before the triage guard either way, so a step's skill is checked first.
  const stepRefusal = tool === 'issue_create' ? await settle(judgeStepWrite(port, describeCreate(input))) : succeed(undefined)
  if (!stepRefusal.isOk) return refuse(`Where this write stands in the flow cannot be read (${stepRefusal.error}), so it is refused.`)
  if (stepRefusal.value) return refuse(stepRefusal.value)
  if (tool === 'issue_create') return createProduced(port, config.value, input)
  const guard: EditGuard = async current => {
    const step = await settle(judgeStepWrite(port, describeEdit(input, current)))
    if (!step.isOk) return `Where this write stands in the flow cannot be read (${step.error}), so it is refused.`
    return step.value
  }
  return editIssue(port, config.value, input, guard)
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
