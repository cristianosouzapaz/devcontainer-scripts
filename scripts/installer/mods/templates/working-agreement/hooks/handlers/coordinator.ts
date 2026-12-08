import type { Args, EventResult, Frozen } from 'claude-code'

import { maxBatchChildren, mergeChildren } from '../core/child-merge'
import type { ChildTip } from '../core/child-merge'
import { composePlan } from '../core/plan'
import type { EnginePort } from '../core/engine-port'
import { isRegisteredNudge } from '../core/nudge'
import { boxDiffers, offerInBox } from '../core/prompt-box'
import { readSeededState, readSession } from '../core/session-records'
import { sessionMemory } from '../core/session-memory'
import { coordinatorDeny, explainCoordinatorDeny, isAllowedForCoordinator, isCoordinatorSession, judgeCoordinatorCall } from '../domain/coordinator'
import { answerSettledTool, markForAgent } from '../domain/messages'
import { describeOutcome } from '../domain/outcome'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, ReadFailure } from '../lib/read'
import { isIssueNumber, isRecord } from '../lib/guards'
import { fail, formatErrorLine, settle } from '../lib/result'

/** What a coordinator reads before retrying a merge_child that did not finish: the parent may have moved and the children's sessions closed. */
export const mergeChildCheck = 'plan and git log -1 on the parent branch'

/**
 * Judges whether this session holds the coordinator role, from the raw engine state, which needs neither the declaration file nor the
 * git common directory; it never throws. An unseeded state is seeded once and read again on every call, and an unknown role is never kept.
 * @param port - The engine calls.
 * @returns Yes once the user ran `/flow coordinate` in this session, no otherwise, or unreadable when the state is still unseeded.
 */
async function judgeCoordinator(port: EnginePort): Promise<Judgement> {
  const held = await readSeededState(port)
  if (held.kind !== 'found') return held
  const isRole = isCoordinatorSession(held.value)
  // why: a check that cannot answer later classifies its call by the role, without a read of its own.
  sessionMemory.role = isRole ? 'coordinator' : 'other'
  return { kind: isRole ? 'yes' : 'no' }
}

/**
 * Words the deny of a call the coordinator guard judges while the role cannot be read.
 * @param failure - The failed read.
 * @returns The deny's text.
 */
const describeUnknownRole = (failure: ReadFailure): string => markForAgent(`Whether this session is the coordinator is unknown (${describeReadFailure(failure)}), `
  + 'so a call the coordinator guard judges is denied: stop and tell the user.')

/**
 * Denies, in a coordinator session, every call that is neither read-only by the tool's own word nor allowlisted, in any loop.
 * @param port - The engine calls.
 * @param event - The permission question.
 * @param next - The rest of the chain, which decides any other call.
 * @returns The deny, or what the chain decides.
 */
export async function handleToolCheck(port: EnginePort, event: Frozen<Args<'tool.check'>>, next: (event: Frozen<Args<'tool.check'>>) => Promise<EventResult<'tool.check'>>): Promise<EventResult<'tool.check'>> {
  // why: the mod's own nudge rides the coordinator's SendMessage tool path, and only a text it registered for the send passes.
  if (event.tool === 'SendMessage' && isRegisteredNudge(isRecord(event.input) ? event.input.message : undefined)) return next(event)
  if (event.isReadOnly || isAllowedForCoordinator(event.tool, event.input)) return next(event)
  const role = await judgeCoordinator(port)
  if (role.kind === 'no') return next(event)
  return { decision: 'deny', reason: role.kind === 'yes' ? explainCoordinatorDeny(event.tool, event.input) : describeUnknownRole(role.failure) }
}

/**
 * Names the deny of a coordinator call no permission check reaches: the mod's own tools, MCP tools, isolated agents and workflows.
 * @param port - The engine calls.
 * @param event - The tool call.
 * @returns The deny reason, or undefined when the call goes on.
 */
export async function denyCoordinatorCall(port: EnginePort, event: Frozen<Args<'tool.call'>>): Promise<string | undefined> {
  const reason = judgeCoordinatorCall(event.tool, { ...event })
  const role = await judgeCoordinator(port)
  // why: the role is read for every call, so a later check that cannot answer finds it in memory; a call the guard does not judge goes on whatever it reads.
  if (!reason || role.kind === 'no') return undefined
  return role.kind === 'yes' ? reason : describeUnknownRole(role.failure)
}

/**
 * Refuses a teammate started from a coordinator session: it would run outside the session's checks.
 * @param port - The engine calls.
 * @param event - The spawn.
 * @param next - The rest of the chain, which starts the agent.
 * @returns The deny, or the started agent.
 */
export async function handleAgentSpawn(port: EnginePort, event: Frozen<Args<'agent.spawn'>>, next: (event: Frozen<Args<'agent.spawn'>>) => Promise<EventResult<'agent.spawn'>>): Promise<EventResult<'agent.spawn'>> {
  const role = event.isTeammate ? await judgeCoordinator(port) : null
  if (role && role.kind !== 'no') return { deny: role.kind === 'yes' ? coordinatorDeny : describeUnknownRole(role.failure) }
  return next(event)
}

/**
 * Proposes `/flow coordinate` in the prompt box, which only the user's submit turns into the role.
 * @param port - The engine calls.
 * @returns The tool result the agent reads.
 */
export async function handleSuggestCall(port: EnginePort): Promise<EventResult<'tool.call'>> {
  const session = await readSession(port)
  if (isCoordinatorSession(session)) return { result: markForAgent('This session is already the coordinator.') }
  if (session.flow) return { result: markForAgent('This session has a declared flow, so it cannot become the coordinator — the user starts a fresh session for that.'), isError: true }
  return await offerCommand(port, '/flow coordinate', 'to make this session the coordinator; the role is not set until they do')
}

/**
 * Proposes `/flow delegate` for the named issues in the prompt box; only the user's submit delegates anything.
 * @param port - The engine calls.
 * @param event - The tool call, whose `issues` are the ones the user said they delegate.
 * @returns The tool result the agent reads.
 */
export async function handleSuggestDelegateCall(port: EnginePort, event: Frozen<Args<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  if (!isCoordinatorSession(await readSession(port))) {
    return { result: markForAgent('Only a coordinator delegates — call suggest_coordinate first; the user submits /flow coordinate, then /flow delegate.'), isError: true }
  }
  const issues: unknown = ({ ...event } as Record<string, unknown>).issues ?? []
  if (!Array.isArray(issues) || !issues.every(isIssueNumber)) {
    return { result: markForAgent('issues must be a list of issue numbers.'), isError: true }
  }
  const command = ['/flow delegate', ...issues.map(issue => `#${String(issue)}`)].join(' ')
  return await offerCommand(port, command, 'to delegate; nothing is delegated until they do')
}

/**
 * Puts a `/flow` command in the prompt box for the user to submit, and tells the agent where it ended up.
 * @param port - The engine calls.
 * @param command - The command.
 * @param purpose - What submitting it does, as the agent tells the user.
 * @returns The tool result the agent reads.
 */
async function offerCommand(port: EnginePort, command: string, purpose: string): Promise<EventResult<'tool.call'>> {
  const offer = await offerInBox(port, command)
  if (offer.kind === 'ready') return { result: markForAgent(`${command} is in the prompt box, ready for Enter: tell the user to submit it ${purpose}.`) }
  const why = offer.kind === 'kept' ? 'The user\'s draft in the prompt box was kept, so the command was not put there'
    : offer.kind === 'differs' ? boxDiffers
      : `The prompt box took nothing: ${offer.cause}`
  return { result: markForAgent(`${why} — tell the user to type ${command} ${purpose}.`) }
}

/**
 * Tells a git branch name from anything else a tool call may carry.
 * @param name - The untrusted value.
 * @returns Whether it is a branch name; one starting with a dash would reach git as an option.
 */
const isBranchName = (name: unknown): name is string => typeof name === 'string' && /^[\w.][\w./-]*$/.test(name)

/**
 * Tells a full commit SHA from anything else a tool call may carry, such as an abbreviation or a branch name.
 * @param sha - The untrusted value.
 * @returns Whether it is 40 lower-case hex digits.
 */
const isFullSha = (sha: unknown): sha is string => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha)

/**
 * Tells one `children` entry of merge_child from anything else.
 * @param entry - The untrusted value.
 * @returns Whether it is a branch name with a full SHA as its tip.
 */
const isChildTip = (entry: unknown): entry is ChildTip => typeof entry === 'object' && entry !== null && !Array.isArray(entry)
  && isBranchName((entry as Record<string, unknown>).branch) && isFullSha((entry as Record<string, unknown>).tip)

/**
 * Runs the coordinator's merge of finished child units into their parent branch, which the mod refuses for any pair it does not know.
 * @param port - The engine calls.
 * @param event - The tool call, whose `child` and `tip` name one child, or whose `children` are up to three `{ branch, tip }` stacked in order.
 * @param signal - The call's cancellation signal.
 * @returns The merge, or the refusal the agent reports to the user.
 */
export async function handleMergeChildCall(port: EnginePort, event: Frozen<Args<'tool.call'>>, signal: AbortSignal): Promise<EventResult<'tool.call'>> {
  const input = { ...event } as Record<string, unknown>
  const children: unknown = input.children ?? (input.child === undefined ? undefined : [{ branch: input.child, tip: input.tip }])
  const isSingle = input.child !== undefined
  // why: the batch's shape is checked before dispatch, so a malformed call gets its usage, never an answer from a read it should not have made.
  if (isSingle === (input.children !== undefined) || (!isSingle && input.tip !== undefined) || !Array.isArray(children) || !children.every(isChildTip)
    || !children.length || children.length > maxBatchChildren || new Set(children.map(child => child.branch)).size !== children.length) {
    return { result: markForAgent(`give child with tip, or children as 1 to ${maxBatchChildren} { branch, tip } entries; tip is the full 40-hex SHA from the review's GO, `
      + 'never an abbreviation or a branch name.'), isError: true }
  }
  return answerSettledTool('merge_child', await settle(mergeChildren(port, children, signal)), mergeChildCheck)
}

/**
 * Answers the coordinator's plan: each delegated issue's blockers and unit states, and which ones spawn would start now.
 * @param port - The engine calls.
 * @returns The plan, or the refusal.
 */
export async function handlePlanCall(port: EnginePort): Promise<EventResult<'tool.call'>> {
  const plan = await composePlan(port).catch((error: unknown) => fail(formatErrorLine(error)))
  return plan.isOk ? { result: plan.value } : { result: markForAgent(describeOutcome('plan', plan)), isError: true }
}
