import type { Args, EventResult, Frozen } from 'claude-code'

import { maxBatchChildren, mergeChildren } from '../core/child-merge'
import type { ChildTip } from '../core/child-merge'
import { judgeOwnCoordinator } from '../core/delegation'
import { composePlan } from '../core/plan'
import { UncalledCoreError } from '../core/engine-port'
import type { EnginePort } from '../core/engine-port'
import { isRegisteredNudge } from '../core/nudge'
import { askCore, holdAnswer, readHeldRecord } from '../core/core-read'
import { readUnitHost } from '../core/unit-host'
import { delegationMemory } from '../core/delegation-memory'
import { coordinatorDeny, explainCoordinatorDeny, isAllowedForCoordinator, judgeCoordinatorCall } from '../domain/coordinator'
import { answerSettledTool, markForAgent } from '../domain/messages'
import { describeOutcome } from '../domain/outcome'
import { describeReadFailure } from '../domain/read-direction'
import type { Judgement, ReadFailure } from '../lib/read'
import type { Result } from '../lib/result'
import { isRecord } from '../lib/guards'
import { fail, formatErrorLine, settle } from '../lib/result'
import type { WorkingAgreementBeat } from '../../types'

/** What a coordinator reads before retrying a merge_child that did not finish: the parent may have moved and the children's sessions closed. */
export const mergeChildCheck = 'plan and git log -1 on the parent branch'

/**
 * Judges whether this session holds the coordinator role, from the layer's role record once the raw engine state is seeded; it never
 * throws. An unseeded state is seeded once and read again on every call, an op 1 that failed is asked once more, and an unknown role is never kept.
 * @param port - The engine calls.
 * @param known - The session id the caller read before the op-1 answer its port holds, read here when not given.
 * @returns Yes once the user ran `/flow coordinate` in this session, no otherwise, or unreadable when the state is still unseeded or the
 * role record, or the git common directory it lives under, cannot be read.
 */
async function judgeCoordinator(port: EnginePort, known?: Result<string>): Promise<Judgement> {
  // why: read before op 1, so a /clear between the two never pairs the cleared chat's id with the state of the session before it.
  const id = known ?? await settle(port.readSessionId())
  // why: the seeding read and the id the state names come from one answer, so the role is judged on the state that was read.
  const answer = await settle(askCore(port, { form: 'session', fields: ['session', 'stateOwner'] }))
  if (!answer.isOk) return { kind: 'unreadable', failure: { what: "this session's engine state", error: answer.error, check: '', isVerbatim: true } }
  const reading = holdAnswer(port, answer.value)
  const held = await readHeldRecord(reading)
  if (held.kind !== 'found') return held
  // why: an unseeded session outside every repository may be a coordinator resumed there; a role cached from its empty read would pass its calls on doubt once it is back.
  if (held.isUnseeded) return { kind: 'no' }
  const judged = await judgeOwnCoordinator(reading, id)
  if (judged.kind === 'unreadable') return judged
  const isRole = judged.kind === 'yes'
  // why: a check that cannot answer later classifies its call by the role, without a read of its own.
  delegationMemory.role = isRole ? 'coordinator' : 'other'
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
  if (event.isReadOnly) return next(event)
  const hostCommands = (await readUnitHost(port))?.readCommands ?? []
  if (isAllowedForCoordinator(event.tool, event.input, hostCommands)) return next(event)
  const role = await judgeCoordinator(port)
  if (role.kind === 'no') return next(event)
  return { decision: 'deny', reason: role.kind === 'yes' ? explainCoordinatorDeny(event.tool, event.input, hostCommands) : describeUnknownRole(role.failure) }
}

/**
 * Names the deny of a coordinator call no permission check reaches: the mod's own tools, MCP tools, isolated agents and workflows.
 * @param port - The engine calls.
 * @param event - The tool call.
 * @param known - The session id the caller read before the op-1 answer its port holds, read here when not given.
 * @returns The deny reason, or undefined when the call goes on.
 */
export async function denyCoordinatorCall(port: EnginePort, event: Frozen<Args<'tool.call'>>, known?: Result<string>): Promise<string | undefined> {
  const reason = judgeCoordinatorCall(event.tool, { ...event })
  const role = await judgeCoordinator(port, known)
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
 * Answers the coordinator's plan: the core's beat, then each delegated issue's blockers and unit states, and which ones spawn would start now.
 * @param port - The engine calls.
 * @param readBeat - Calls the core's noun for its beat; it throws when the core is missing or its call fails.
 * @returns The plan, or the refusal.
 */
export async function handlePlanCall(port: EnginePort, readBeat: () => Promise<WorkingAgreementBeat>): Promise<EventResult<'tool.call'>> {
  const plan = await composePlan(port).catch((error: unknown) => fail(formatErrorLine(error)))
  if (!plan.isOk) return { result: markForAgent(describeOutcome('plan', plan)), isError: true }
  return { result: `${await describeCoreBeat(readBeat)}\n${plan.value}` }
}

/**
 * Describes the core's beat, so a coordinator can tell a core whose tick stopped or that is missing.
 * @param readBeat - Calls the core's noun for its beat.
 * @returns The plan's head line.
 */
async function describeCoreBeat(readBeat: () => Promise<WorkingAgreementBeat>): Promise<string> {
  try {
    const beat = await readBeat()
    return beat.kind === 'beat' ? `core tick: last ran ${new Date(beat.at).toISOString()}` : 'core tick: not run yet in this session'
  } catch (error) {
    // why: a call that never ran names its own cause and way out, and a denied one is no missing core.
    if (error instanceof UncalledCoreError) return `core tick: unknown (${formatErrorLine(error)})`
    return `core tick: unknown (${formatErrorLine(error)}); the working-agreement core is missing or failed: start a new Claude Code session; if it persists, reinstall the mod`
  }
}
