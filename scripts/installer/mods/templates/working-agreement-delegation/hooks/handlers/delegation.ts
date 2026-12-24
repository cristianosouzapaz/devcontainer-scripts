import type { Args, EventResult, Frozen, HookFailure, Next } from 'claude-code'

import { isAllowedForCoordinator } from '../domain/coordinator'
import { issueTools } from '../domain/issue-fields'
import { classifyDoubt } from '../domain/doubt'
import { answerSettledTool, configNotApproved, describeHookError, describeInactiveAnswer, describeNotLive, markForAgent, ponytailUserRoute } from '../domain/messages'
import { coreToolPrefix, pluginName, toolPrefix } from '../domain/plugin'
import { formatErrorLine, settle } from '../lib/result'
import { toStringOrEmpty } from '../lib/json'
import { denyUnapprovedCommit } from '../core/approval-gate'
import { bestEffort, logFailure, logStep } from '../core/best-effort'
import { noticeHandoff, noticePermission, noticeRebind, noticeToolsFailure, noticeTurnEnd } from '../core/coordinator-notice'
import { denyUnrebound, describeUnrebound, rebindCarried, rebindLogged } from '../core/rebind'
import { judgeEarlyBash, runsGitCommit } from '../core/command-judge'
import { callKey, describeDropped, stopCalls } from '../core/tool-run-pure'
import type { StoppableCalls } from '../core/tool-run-pure'
import { commitCheck, commitDelegated, denyDelegatedCommand, judgeDelegatedUnit } from '../core/delegated-commits'
import type { UnitJudgement } from '../core/delegated-commits'
import { judgeLiveDelegated, recordedParents, tellMerger } from '../core/delegation-coverage'
import { findHeldIssue } from '../core/delegation-liveness'
import { UnansweredCoreError, askCore, holdAnswer, readOwnSession } from '../core/core-read'
import { handoffEndWaitMs } from '../core/timing'
import { UncalledCoreError } from '../core/engine-port'
import type { EnginePort } from '../core/engine-port'
import { logLayerEvent } from '../core/delegation-log'
import { isRegisteredNudge } from '../core/nudge'
import { isOwnSpawnedUnit } from '../core/mailbox'
import { describeParentConflicts } from '../core/parent-merge'
import { describeEscalationStop } from '../core/escalation'
import { moduleState } from '../lib/module-state'
import { delegationMemory } from '../core/delegation-memory'
import { spawnConfig } from '../core/spawn-config'
import { endLayerTurn, noteEnteringPrompt, noteWorked, startLayerTurn } from '../core/turn-evidence'
import { ensureLayerHost } from '../core/delegation-host'
import { findStopNoise, recordTurnStart } from '../core/stop-record'
import { denyUnanswered, denyUnitWithoutRecords, denyUnreadableState, isLeftToAgent } from '../core/unit-records-gate'
import { toolClasses } from '../core/delegation-tools'
import { describeUnjudged, readBoundary, refuseNotLive, takeBoundary } from './delegation-flow'
import { appendUnitLines, composeFaultLines } from './delegation-prompt'
import { showOwnState } from './own-display'
import { declareThenAuthorize, judgeDelegableSkill } from './delegation-skills'
import { describeDeclareFirst, isUserStepSkill } from '../domain/step-guards'
import { handleMailPromptSubmit } from './mail'
import { denyCoordinatorCall } from './coordinator'

/** A hook the layer runs around the core's, its engine calls first. */
type LayerHook<A extends unknown[], R> = (port: EnginePort, ...args: A) => Promise<R>

/** The chain beneath the layer's guard: the hook's `next`, or a guard retry's stand-in for it. */
type ToolChain = (event: Frozen<Args<'tool.call'>>) => Promise<EventResult<'tool.call'>>

/** A Verify call's one state: passed on to the core's Verify by the layer's wrapper, or answered that nothing ran. */
type VerifyCallState = 'started' | 'refused'

/** What the layer adds to a Verify the unapproved config refused: a delegated unit's way to the user, which the core's words leave out. */
const delegatedApprovalLine = 'In a delegated unit, send a question to the coordinator naming that command, then end your turn: its message after the approval wakes this session to call the verify tool again.'

/** Each Verify call's state, by its event and by its tool use id, so the wrapper and the `.catch` that answers for it settle one state per call. */
const verifyCalls = moduleState(() => ({ events: new WeakMap<object, VerifyCallState>(), ids: new Map<string, VerifyCallState>() }))

/** The stops of the layer's own long tool dispatches in flight. */
export const dispatches = moduleState(() => ({ stoppable: new Map() as StoppableCalls }))

/** The `/flow` subcommands the delegation layer answers, as the command's description and its argument hint list them. */
const layerSubcommands = { description: 'report | coordinate | delegate [#n …|triage #n …|stop] | retire #n [id] | ', hint: 'report|coordinate|delegate [#n …|triage #n …|stop]|retire #n [id]|' }

/**
 * Tells a delegated unit's coordinator of a permission dialog that holds the unit mid-turn, once the rest of the chain ran, so it hears of
 * it here rather than at the turn end.
 * @param port - The engine calls.
 * @param event - The notification.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handlePermissionDialog(port: EnginePort, event: Frozen<Args<'classic.Notification'>>, next: Next<'classic.Notification'>): Promise<EventResult<'classic.Notification'>> {
  const done = await next(event)
  if (event.notification_type === 'permission_prompt') await bestEffort(port, 'coordinator notice', () => noticePermission(port, event.message), undefined)
  return done
}

/**
 * Adds the layer's `/flow` subcommands to the core's description of the command, after its status.
 * @param event - The command as the core describes it.
 * @returns The command with both sides' subcommands.
 */
export function describeLayerFlow(event: Frozen<Args<'command.describe'>>): Frozen<Args<'command.describe'>> {
  return { ...event, description: event.description.replace('status | ', `status | ${layerSubcommands.description}`),
    ...event.argumentHint === undefined ? {} : { argumentHint: event.argumentHint.replace('[status|', `[status|${layerSubcommands.hint}`) } }
}

/**
 * Runs the commit tool: checks the call's shape, then commits on the delegated unit's own branch.
 * @param port - The engine calls.
 * @param event - The tool call.
 * @returns The commit, or the refusal the agent reads.
 */
export async function handleCommitCall(port: EnginePort, event: Frozen<Args<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  const { message, paths } = { ...event } as Record<string, unknown>
  if (typeof message !== 'string' || !message.trim()) return { result: markForAgent('message must be the commit message.'), isError: true }
  if (paths !== undefined && (!Array.isArray(paths) || !paths.length || !paths.every(path => typeof path === 'string' && path))) {
    return { result: markForAgent('paths must be a non-empty list of file paths.'), isError: true }
  }
  return answerSettledTool('commit', await settle(commitDelegated(port, message, paths as string[] | undefined)), commitCheck)
}

/**
 * Runs around the core's Verify: an escalation refuses the run or wraps its answer in its notes, and a delegated branch that no longer
 * merges into its parent's tip is refused before the run is wasted.
 * @param port - The engine calls.
 * @param event - The tool call.
 * @param verify - Runs the core's Verify on the call.
 * @returns The refusal, or the core's answer with the layer's notes.
 */
export async function wrapVerify(port: EnginePort, event: object, verify: () => Promise<EventResult<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  // why: an inactive session, or one on a copy that is not live, is the core's to answer, so the layer reads and refuses nothing there.
  const boundary = await readBoundary(port)
  if (typeof boundary === 'object') return { result: markForAgent(describeUnjudged('verify', boundary.why)), isError: true }
  if (boundary !== 'open') return noteVerifyStarted(event) ? verify() : { result: markForAgent('Verify was refused before Verify ran; nothing ran.'), isError: true }
  const escalation = await describeEscalationStop(port)
  if (escalation?.kind === 'refused') return { result: escalation.text }
  const conflicts = await describeParentConflicts(port)
    .catch((error: unknown) => `Verify refused: whether this branch still merges into its parent's tip is unknown (${formatErrorLine(error)}); no record written.`)
  if (conflicts) return { result: conflicts }
  // why: a wrapper that outran its budget was already answered that nothing ran, so the call never reaches the core's Verify after it.
  if (!noteVerifyStarted(event)) return { result: markForAgent('Verify was refused before Verify ran; nothing ran.'), isError: true }
  const answer = await verify()
  if (!('result' in answer) || typeof answer.result !== 'string') return answer
  const { result } = answer
  // why: no session is woken by the approval itself, so a delegated unit waits on its coordinator, whose message after the approval wakes it.
  const waiting = result.startsWith(configNotApproved) ? [delegatedApprovalLine] : []
  // why: a fact the mod could not read goes before the reply, so it is never taken for the tail of a passing result.
  return { ...answer, result: [...escalation?.leading ?? [], result, ...waiting, ...escalation?.trailing ?? []].join('\n') }
}

/**
 * Tells whether a call whose check could not answer passes the layer on doubt: a coordinator's call outside its allow-list, a call while
 * the role is unknown, or a mod tool not classed read is refused.
 * @param event - The call.
 * @returns Whether it passes.
 */
export function passesOnDoubt(event: Frozen<Args<'tool.call'>>): boolean {
  return classifyDoubt(event.tool, { ...event }, delegationMemory.role, name => toolClasses.get(name) === 'read', isAllowedForCoordinator) === 'pass'
}

/**
 * Tells whether a hook of the layer answers a call beneath its guard: every tool of its own, the issue tools and `verify`.
 * @param event - The call.
 * @returns Whether one does.
 */
export const isAnsweredByLayer = (event: Frozen<Args<'tool.call'>>): boolean =>
  event.tool.startsWith(toolPrefix) || [...issueTools, 'verify'].some(tool => event.tool === `${coreToolPrefix}${tool}`)

/**
 * Answers a call of one of the layer's own tools the guard had passed on when its hooks failed, stopping the dispatch it can stop.
 * @param event - The call.
 * @param error - How the hooks failed.
 * @returns The answer's text, or undefined for a tool that is not the layer's.
 */
export function answerLayerDropped(event: Frozen<Args<'tool.call'>>, error: HookFailure): string | undefined {
  const tool = event.tool.startsWith(toolPrefix) ? event.tool.slice(toolPrefix.length) : undefined
  return tool !== undefined && toolClasses.has(tool) ? describeDropped(tool, error, () => stopCalls(dispatches.stoppable, callKey(event))) : undefined
}

/**
 * Answers one of the layer's own tools outside a repository, or on a copy that is not live, as the core's guard answers its own.
 * @param port - The engine calls.
 * @param tool - The tool, without the layer's prefix.
 * @param boundary - Why the session is not judged as usual.
 * @returns The answer's text, or undefined for a tool that only reads, which answers for itself on a copy that is not live.
 */
async function answerOwnBoundary(port: EnginePort, tool: string, boundary: 'inactive' | 'not-live'): Promise<string | undefined> {
  if (boundary === 'inactive') return describeInactiveAnswer(tool)
  return toolClasses.get(tool) === 'read' ? undefined : refuseNotLive(port, tool)
}

/**
 * Judges a tool call for the delegation layer before the core's guard sees it, on one answer of op 1: the boundary for a mod tool, where,
 * with the session not governed on a live copy, a core tool passes on untouched and one of the layer's own is answered here; then the coordinator guard, the carried unit's rebind and the
 * unit-records gate; then the layer's rules on the tool itself. A missing core, or a denied call of it, refuses every call but one that only
 * reads the layer's own records; an op 1 that failed twice is refused by the records gate, or left to the guard's doubt rule.
 * @param port - The engine calls.
 * @param event - The tool call.
 * @param next - The rest of the chain: the core's guard and the tool.
 * @returns The refusal, or what the chain answers.
 * @throws An UnansweredCoreError when op 1 failed twice in a session whose records the gate does not guard.
 */
export async function guardLayerCall(port: EnginePort, event: Frozen<Args<'tool.call'>>, next: ToolChain): Promise<EventResult<'tool.call'>> {
  const own = event.tool.startsWith(toolPrefix) ? event.tool.slice(toolPrefix.length) : undefined
  const coreTool = event.tool.startsWith(coreToolPrefix) ? event.tool.slice(coreToolPrefix.length) : undefined
  const tool = own ?? coreTool
  const args: Readonly<Record<string, unknown>> = event
  // why: the mod's own nudge rides the sender's SendMessage tool path; it is no work of the turn, so it records nothing and no guard of the layer judges it.
  if (event.tool === 'SendMessage' && isRegisteredNudge(args.message)) return next(event)
  const isRead = own !== undefined && toolClasses.get(own) === 'read'
  // why: read before op 1, so a /clear between the two never pairs the cleared chat's id with the state of the session before it.
  const sessionId = await settle(port.readSessionId())
  const core = await askCore(port, { form: 'session', fields: [...tool === undefined ? [] : ['boundary' as const], 'session', 'stateOwner', 'carriedFrom'] })
    .catch((error: unknown) => { if (error instanceof UncalledCoreError || error instanceof UnansweredCoreError) return error; throw error })
  if (core instanceof UncalledCoreError) {
    // why: nothing the layer guards can be judged without the core, so only a tool that writes nothing, and a subagent's handback, go on, each answering for itself.
    return isRead || (tool === undefined && isLeftToAgent(event.tool, event.agentId)) ? next(event) : { deny: markForAgent(`${event.tool} is refused: ${core.message}.`) }
  }
  if (core instanceof UnansweredCoreError) {
    const unanswered = denyUnanswered(event.tool, event.agentId, sessionId, core)
    if (unanswered) return { deny: unanswered }
    // why: thrown to the guard's .catch, which classifies the call on doubt, so an ordinary call of a session no record guards still runs.
    throw core
  }
  if (tool !== undefined) {
    const boundary = takeBoundary(core)
    if (typeof boundary === 'object' && !isRead) return { deny: markForAgent(describeUnjudged(tool, boundary.why)) }
    // why: a layer tool answers above the core's guard, so nothing beneath would refuse it here; a core tool skips the layer's gates, and the core's guard answers it.
    const refusal = own !== undefined && (boundary === 'inactive' || boundary === 'not-live') ? await answerOwnBoundary(port, own, boundary) : undefined
    if (refusal !== undefined) return { result: markForAgent(refusal), isError: true }
    if (boundary !== 'open') return next(event)
  }
  // why: a model that works after an empty doorbell makes it a work turn, which its Stop holds like any other.
  if (!event.agentId) noteWorked()
  // why: each gate judges, and denies, on the one answer read above, never on a later read that may have recovered.
  const judging = holdAnswer(port, core)
  // why: the mod's own tools answer without next, so no permission check reaches them, and the coordinator guard must run first.
  const coordinatorDeny = await denyCoordinatorCall(judging, event, sessionId)
  if (coordinatorDeny) return { deny: coordinatorDeny }
  // why: before the records gate, which reads the spawn record as naming this session only once the carry-over is rebound.
  const unrebound = await denyUnrebound(judging, event.tool, event.agentId)
  if (unrebound) return { deny: unrebound }
  const recordsDeny = await denyUnitWithoutRecords(judging, event.tool, event.agentId, sessionId)
  if (recordsDeny) return { deny: recordsDeny }
  // why: the layer's own hook on an issue tool runs beneath and makes the write, so the call counts as passed on and its failure is answered as a write that may have landed.
  if (issueTools.some(name => name === coreTool)) return withUnitLines(port, await next(event), 'error')
  if (coreTool === 'declare_flow') {
    // why: a running delegated unit holds its issues from its spawn, so another session's declaration of one is refused before the core declares it.
    const held = event.agentId ? null : await findHeldIssue(port, readDeclaredIssues(args.issues))
    if (!held) return withUnitLines(port, await declareThenAuthorize(port, event, next), 'any')
    // why: the transition log records every refused declaration, as the core's declare_flow does.
    logLayerEvent(port, 'deny', { tool: event.tool, reason: held })
    return withUnitLines(port, { deny: markForAgent(held) }, 'any')
  }
  if (event.tool === 'Skill') {
    const skill = toStringOrEmpty(args.skill).split(':').pop() ?? ''
    // why: a spawned unit's start assignment tells it to declare first, so a user step's skill before its flow is refused so, for its subagents too; the core would answer it as the user's step.
    if (isUserStepSkill(skill) && !(await readOwnSession(port)).flow && await isOwnSpawnedUnit(port)) return withUnitLines(port, { deny: markForAgent(describeDeclareFirst(skill)) })
    return withUnitLines(port, await judgeDelegableSkill(port, skill, event, next))
  }
  if (event.tool !== 'Bash') return withUnitLines(port, await dropUserRoute(port, await next(event)))
  const command = toStringOrEmpty(args.command)
  // why: the core's early Bash guards kept their precedence over the layer's before the split, so a command they deny goes to the core's guard, which denies it in their words.
  if (await judgeEarlyBash(port, command)) return next(event)
  const delegatedDeny = await denyDelegatedCommand(port, command)
  if (delegatedDeny) return { deny: await wordForCopy(port, delegatedDeny) }
  const unapprovedDeny = await runsGitCommit(port, command) ? await denyUnapprovedCommit(port) : undefined
  if (unapprovedDeny) return { deny: await wordForCopy(port, unapprovedDeny) }
  return withUnitLines(port, await next(event))
}

/**
 * Words a write guard's deny on a copy that is not live as that copy's refusal, which names the marker's state.
 * @param port - The engine calls.
 * @param deny - The guard's deny.
 * @returns The not-live refusal, or the guard's own deny on a live copy or while the marker cannot be asked for.
 */
async function wordForCopy(port: EnginePort, deny: string): Promise<string> {
  const read = await settle(port.readFlow({ form: 'session', fields: ['liveCopy'] }))
  const live = read.isOk ? read.value.liveCopy : undefined
  return live?.kind === 'found' && live.value.kind === 'not-live' ? markForAgent(describeNotLive(live.value.state, 'this command, which a write guard judges,')) : deny
}

/**
 * Appends a delegated unit's lines to a refusal the core passed back, and to the tool's own answer where it carries a step's next action.
 * @param port - The engine calls.
 * @param result - What the chain answered.
 * @param carried - Which of the tool's own answers carry them too: any, as a declaration's reply does, or an error, as an issue write's refusal.
 * @returns The answer, with the lines.
 */
async function withUnitLines(port: EnginePort, result: EventResult<'tool.call'>, carried: 'none' | 'any' | 'error' = 'none'): Promise<EventResult<'tool.call'>> {
  if ('deny' in result && typeof result.deny === 'string') return { ...result, deny: await appendUnitLines(port, result.deny) }
  if (carried === 'none' || !('result' in result) || typeof result.result !== 'string') return result
  return carried === 'any' || result.isError === true ? { ...result, result: await appendUnitLines(port, result.result) } : result
}

/**
 * Ends the main agent's turn through the core's turn end, then has a delegated unit tell its coordinator of tools that did not register and
 * of a turn end the agent does not report, and judges the automatic handoff.
 * @param port - The engine calls.
 * @param event - The completed turn.
 * @param next - The core's turn end and the rest of the chain.
 * @returns What the chain answers.
 */
export async function handleLayerTurnComplete(port: EnginePort, event: Frozen<Args<'turn.complete'>>,
  next: (event: Frozen<Args<'turn.complete'>>) => Promise<EventResult<'turn.complete'>>): Promise<EventResult<'turn.complete'>> {
  if (!event.agentId) endLayerTurn(event.turnId)
  const done = await next(event)
  if (event.agentId) return done
  logFailure(port, 'tools notice', await settle(noticeToolsFailure(port)))
  await bestEffort(port, 'coordinator notice', () => noticeTurnEnd(port, { reason: event.reason }), undefined)
  // why: a carried unit's session that runs turns with no prompt intake is rebound here too.
  await rebindLogged(port)
  // why: after the core's turn end, which recorded whether the session has grown long; the handoff's start takes the record lock itself.
  const judged = await settle(judgeAutoHandoff(port, event.turnId, event.reason))
  logFailure(port, 'automatic handoff', judged)
  if (judged.isOk && judged.value && await isWatched(port)) port.logDebug(`${pluginName}: no automatic handoff at this turn end: ${judged.value}`)
  const send = async (): Promise<void> => logFailure(port, 'handoff notice', await settle(noticeHandoff(port)))
  // why: after the judgement, so a correction that a retry started here made stale is dropped unsent; and after this turn's /handoff end, whose carry-over settles its notice once this hook returned, so the send waits for it unawaited: awaiting it would hold this hook, which that end waits for. The notice stays owed until its send lands, so a process that ends first leaves it to the tick.
  const read = await settle(port.readFlow({ form: 'session', fields: ['handoff'] }))
  const handoff = read.isOk ? read.value.handoff : undefined
  if (handoff?.kind === 'found' && handoff.value.isEnding) {
    void settle(port.readFlow({ form: 'session', fields: ['handoffEnd'] })).then(async ended => {
      const end = ended.isOk ? ended.value.handoffEnd : { kind: 'unreadable' as const, why: ended.error }
      // why: op 1 waits for the end only within its hook's budget; the notice stays owed, so the tick sends it once that end settled.
      const held = end?.kind === 'unreadable' ? `unreadable (${end.why})` : end?.kind === 'found' && end.value === 'running' ? `still running after ${handoffEndWaitMs / 1000} s` : null
      if (held === null) return send()
      port.logDebug(`${pluginName}: the handoff end is ${held}; the tick sends what it owes`)
    })
  } else await send()
  return done
}

/**
 * Tells whether a turn end's automatic-handoff gate is worth a log line: the session is long and has a flow, as op 4 judges it.
 * @param port - The engine calls.
 * @returns Whether it is; false when the session cannot be read.
 */
async function isWatched(port: EnginePort): Promise<boolean> {
  const read = await settle(readOwnSession(port))
  return read.isOk && read.value.isLong && !!read.value.flow
}

/**
 * Hands a delegated unit off by itself at a safe turn end: the option is on, the turn's Stop left nothing in flight but the layer's
 * monitor, a live coordinator delegates the unit and the records gate lets it Write its document; then op 4's automatic form judges the
 * core's own gates and starts it.
 * @param port - The engine calls.
 * @param turnId - The turn that ended.
 * @param reason - How it ended.
 * @returns Null once op 4 started it, may have started it, or held it in a session it does not watch, else the gate that held it.
 */
async function judgeAutoHandoff(port: EnginePort, turnId: string, reason: string): Promise<string | null> {
  if (!spawnConfig.isAutoHandoff) return 'option off'
  const noise = await findStopNoise(port, turnId)
  if (noise !== null) return noise
  const unit = (await port.readFlow({ form: 'session', fields: ['unit.identity'] }))['unit.identity']
  if (unit?.kind !== 'found') return unit?.kind === 'unreadable' ? `unit unreadable (${unit.why})` : 'no unit'
  // read site: delegation.judgeAutoHandoff
  const delegated = await judgeLiveDelegated(port, unit.value.identity.issues, recordedParents('read'))
  if (delegated.kind !== 'yes') return `not delegated (${delegated.kind})`
  if (await denyUnitWithoutRecords(port, 'Write', undefined, await settle(port.readSessionId()))) return 'records gate denies Write'
  const step = await port.applyUserStep({ form: 'automatic', turnId, reason })
  // why: a handoff that may have started is news whatever the session's length, and nothing starts it again here: the next turn end judges the session as it then stands.
  if (step.kind === 'unfinished') {
    port.logDebug(`${pluginName}: the automatic handoff may have run, or may still be running: ${step.why}`)
    return null
  }
  // why: a session op 4 does not watch, not long or with no flow, holds every turn end, so its gate is no news worth a line.
  return step.kind === 'started' ? null : step.kind === 'held' ? (step.isWatched ? step.gate : null) : step.kind
}

/**
 * Starts the main agent's turn for the layer, then runs the core's: the turn the layer's flags belong to begins, and the session's Stop
 * record reads running, since the coordinator's idle judgement reads a running record as a turn it cannot see end.
 * @param port - The engine calls.
 * @param event - The starting turn.
 * @param next - The core's turn start and the rest of the chain.
 * @returns What the chain answers.
 */
export async function handleLayerTurnStart(port: EnginePort, event: Frozen<Args<'turn.start'>>,
  next: (event: Frozen<Args<'turn.start'>>) => Promise<EventResult<'turn.start'>>): Promise<EventResult<'turn.start'>> {
  if (event.agentId) return next(event)
  startLayerTurn(event.turnId)
  logFailure(port, 'Stop record', await settle(recordTurnStart(port, event.turnId)))
  return next(event)
}

/**
 * Notes the permission mode a finished tool call reports, which spawn passes on to a unit; the engine has no call that reads it.
 * @param _port - The engine calls, which the host stamp around it uses.
 * @param event - The finished tool call.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export function handleLayerPostToolUse(_port: EnginePort, event: Frozen<Args<'classic.PostToolUse'>>, next: Next<'classic.PostToolUse'>): Promise<EventResult<'classic.PostToolUse'>> {
  delegationMemory.permissionMode = event.permission_mode ?? null
  return next(event)
}

/**
 * Notes the permission mode a prompt reports, rebinds a carried unit, then takes the mail with it; the classic event, unlike prompt.submit,
 * fires for the mod's own prompts, so spawn takes the mode the session last reported, at most one tool call old. A retiring carried unit's
 * prompt is blocked, naming the retirement; a failed rebind enters with its line and tells the coordinator, unless this session's own state
 * cannot be read: it then enters with the records gate's words and tells no one. Each prompt tells the core who merges the unit and carries a
 * line per fault the layer holds. Where the session is not governed on a live copy the prompt
 * passes on untouched, and while that cannot be read it takes no mail and says that the delegation state is unknown.
 * @param port - The engine calls.
 * @param event - The classic prompt submit.
 * @param next - The rest of the chain.
 * @returns What the mail intake answers.
 */
export async function handleLayerPrompt(port: EnginePort, event: Frozen<Args<'classic.UserPromptSubmit'>>, next: Next<'classic.UserPromptSubmit'>): Promise<EventResult<'classic.UserPromptSubmit'>> {
  delegationMemory.permissionMode = event.permission_mode ?? null
  const boundary = await readBoundary(port)
  if (typeof boundary === 'object') {
    // why: no mail is taken and no step applied on doubt, so the turn this prompt starts is an ordinary one, told that its delegation is unknown.
    noteEnteringPrompt(null)
    const passed = await next(event)
    // why: never awaited, since a display holds back no prompt and no mail.
    void logStep(port, 'own display', () => showOwnState(port, () => readBoundary(port)))
    return { ...passed, additionalContext: [...passed.additionalContext ?? [], markForAgent(`This session's delegation state is unknown (${boundary.why}), so no mail was taken with this prompt and no delegated step applied; the next prompt tries again.`)] }
  }
  if (boundary !== 'open') return next(event)
  const rebound = event.agent_id ? null : await rebindCarried(port, 'intake')
  // why: a unit being retired takes no more work, so the prompt that would go on with it, the handoff's continuation included, never enters.
  if (rebound?.kind === 'retiring') {
    // why: the chain runs first, so the core notes the continuation that arrived and no longer holds back this session's mail.
    await next(event)
    return { block: describeUnrebound(rebound) }
  }
  // why: the one prompt event the mod's own prompts and the first one after a /clear raise too; after the rebind, which makes the spawn record name this session; never awaited, since a pane fact holds back no prompt and no mail.
  void logStep(port, 'merger', () => tellMerger(port))
  const result = await handleMailPromptSubmit(port, event, next)
  // why: an unreadable state is the first real cause, as the guard words it; the rebind's line and its notice would send the session and its coordinator after a rebind that state hides.
  const unreadable = rebound?.kind === 'failed' ? await denyUnreadableState(port) : undefined
  const failed = unreadable ? [unreadable] : rebound?.kind === 'failed' || rebound?.kind === 'foreign' ? [describeUnrebound(rebound)] : []
  if (!unreadable && (rebound?.kind === 'failed' || rebound?.kind === 'foreign')) logFailure(port, 'rebind notice', await settle(noticeRebind(port, rebound.text)))
  // why: never awaited, since a display holds back no prompt and no mail.
  void logStep(port, 'own display', () => showOwnState(port, () => readBoundary(port)))
  const added = [...failed, ...composeFaultLines()]
  return added.length ? { ...result, additionalContext: [...result.additionalContext ?? [], ...added] } : result
}

/**
 * Wraps a layer hook so it first stamps this session's host record, once a load.
 * @param hook - The hook.
 * @returns The hook, stamping first; a failed stamp never stops it.
 */
export function stamped<A extends unknown[], R>(hook: LayerHook<A, R>): LayerHook<A, R> {
  return async (port, ...args) => {
    await logStep(port, 'layer host', () => ensureLayerHost(port))
    return hook(port, ...args)
  }
}

/**
 * Settles a Verify call's one state, by the event and by its tool use id, for an engine that hands the `.catch` a copy of the event; a
 * call already settled keeps its state.
 * @param event - The call.
 * @param state - The state to settle it in.
 * @returns The call's state: the one given, or the one it already had.
 */
function settleVerifyCall(event: object, state: VerifyCallState): VerifyCallState {
  const id = (event as Record<string, unknown>).tool_use_id
  const key = typeof id === 'string' && id ? id : undefined
  const held = verifyCalls.events.get(event) ?? (key === undefined ? undefined : verifyCalls.ids.get(key))
  if (held) return held
  verifyCalls.events.set(event, state)
  if (key !== undefined) verifyCalls.ids.set(key, state)
  return state
}

/**
 * Notes that the layer's Verify wrapper passes a call on to the core's Verify, unless the call was already answered that nothing ran.
 * @param event - The call.
 * @returns Whether the call may be passed on.
 */
export function noteVerifyStarted(event: object): boolean {
  return settleVerifyCall(event, 'started') === 'started'
}

/**
 * Answers a Verify call whose layer wrapper failed: before it passed the call on, nothing ran, and the wrapper never passes it on after;
 * after, the call gets what the core's Verify answers.
 * @param event - The call.
 * @param error - How the wrapper failed.
 * @param verify - Gives what the core's Verify answers the call.
 * @returns The answer.
 */
export async function answerLayerVerifyFailure(event: object, error: HookFailure, verify: () => Promise<EventResult<'tool.call'>>): Promise<EventResult<'tool.call'>> {
  if (settleVerifyCall(event, 'refused') === 'started') return verify()
  return { result: markForAgent(`Verify was refused before Verify ran; nothing ran (${describeHookError(error)}).`), isError: true }
}

/**
 * Drops the route through the user from the core's ponytail refusal, at the ponytail start op 1's route names, in a delegated unit, or one
 * whose delegation cannot be read, which never addresses the user.
 * @param port - The engine calls.
 * @param result - The core's answer.
 * @returns The answer, its refusal without that route where the unit is delegated.
 */
async function dropUserRoute(port: EnginePort, result: EventResult<'tool.call'>): Promise<EventResult<'tool.call'>> {
  if (!('deny' in result) || typeof result.deny !== 'string' || !result.deny.includes(ponytailUserRoute)) return result
  const route = (await port.readFlow({ form: 'session', fields: ['route'] })).route
  if (route?.kind === 'found' && route.value.kind !== 'ponytail') return result
  const delegation = await judgeDelegatedUnit(port, recordedParents('unreadable'), false)
    .catch((): UnitJudgement => ({ kind: 'unreadable', failure: { what: 'the delegation records', isPlural: true, error: 'unreadable', check: '/flow report' } }))
  return delegation?.kind === 'no' ? result : { ...result, deny: result.deny.replace(ponytailUserRoute, '') }
}

/**
 * Reads the issues a declare_flow call names, as the core reads them: positive integers, each once, in order; anything else names none.
 * @param issues - The call's issues argument.
 * @returns The issue numbers.
 */
function readDeclaredIssues(issues: unknown): number[] {
  const numbers = Array.isArray(issues) ? issues.filter((issue): issue is number => Number.isSafeInteger(issue) && issue > 0) : []
  return [...new Set(numbers)].sort((a, b) => a - b)
}
