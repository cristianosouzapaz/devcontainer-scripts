import type { Args, EventResult, Frozen, HookFailure } from 'claude-code'
import type { WorkingAgreementFlow } from '../../types'

import { readPushGuard, readSigning } from '../core/delegated-commits'
import { runDelegate } from '../core/delegation-write'
import { readDelegation, recordedParents } from '../core/delegation-coverage'
import type { EnginePort } from '../core/engine-port'
import { findMissingReviewLabel } from '../core/decision-write'
import { composeFlowReport } from '../core/report'
import { describeRetirement, planRetirement, retireUnit } from '../core/retire'
import { askCore, readOwnRecord, readOwnSession } from '../core/core-read'
import { isOwnCoordinator, judgeOwnCoordinator, readOwnScopeRecord, writeCoordinatorRecord } from '../core/delegation'
import { findHeldIssue } from '../core/delegation-liveness'
import { delegationMemory, withLayerLock } from '../core/delegation-memory'
import { offerStartPrompt } from '../core/prompt-box'
import { composeCoordinatePrompt } from '../domain/coordinator'
import { describeSigning } from '../domain/delegated-commits'
import { reviewLabel, reviewLabelSpec } from '../domain/delegated-decision'
import { composeDelegatePrompt, describeScope, describeUnreadableRole, describeUnreadableScope, parseDelegateRequest } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { isAnswered } from '../domain/flow-subcommands'
import type { FlowSubcommands } from '../domain/flow-subcommands'
import { triageLabels } from '../domain/issue-fields'
import { describeOutcome, describeUnknown, unknown } from '../domain/outcome'
import { describeReadFailure } from '../domain/read-direction'
import { readIssue, runGh } from '../lib/github'
import { isLinkedWorktree, readWorktrees } from '../lib/git'
import { isIssueNumber } from '../lib/guards'
import { assertNever, matchRead } from '../lib/read'
import type { Read } from '../lib/read'
import { fail, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import { describeHookError, describeInactiveAnswer, describeNotLive, markForAgent } from '../domain/messages'
import { refuseOrigin, remoteNote } from '../domain/remote-commands'
import { keyedLine } from '../ui/status-text'
import { logStep } from '../core/best-effort'
import { showOwnState } from './own-display'

/** What every layer entry judges first: whether the session is governed on a live copy, or why that cannot be read. */
export type BoundaryRead = 'inactive' | 'not-live' | 'open' | { why: string }

/** The `/flow` subcommands the delegation layer answers. */
const layerFlowSubcommands: FlowSubcommands = {
  reads: ['report'],
  humanOnly: ['coordinate', 'delegate', 'retire'],
  ownState: ['coordinate'],
  displayOnly: ['report'],
}

/** What a coordinator session's `/flow` and `/flow status` say it is. */
const coordinatorMessage = 'Coordinator: this session never writes in the repository, nor do its subagents — writes happen in unit sessions, each in its own worktree.'

/**
 * Answers the delegation layer's `/flow` subcommands, through its own gate for origin, boundary and turn, then shows what the session is to
 * delegation and, once it took the coordinator's role, has the core open its pane; adds the coordinator's lines after the core's answer to
 * bare `/flow` and `/flow status`; and passes any other on down the chain.
 * @param port - The engine calls.
 * @param event - The command run.
 * @param next - The rest of the chain: the core's `/flow`.
 * @returns The answer.
 */
export async function handleLayerFlowCommand(port: EnginePort, event: Frozen<Args<'command.run'>>,
  next: (event: Frozen<Args<'command.run'>>) => Promise<EventResult<'command.run'>>): Promise<EventResult<'command.run'>> {
  const [subcommand = ''] = event.args.trim().split(/\s+/)
  if (subcommand === '' || subcommand === 'status') return withCoordinatorLines(port, await next(event))
  if (subcommand === 'setup-labels') return withReviewLabel(port, await next(event))
  // why: outside a repository, or on a copy that is not live, the core answers first, as it did when the check was the core's declaration's.
  const boundary = subcommand === 'follow-up' ? await readBoundary(port) : null
  // why: a follow-up another session's unit may hold is never passed on while whether this session is governed is unknown.
  if (typeof boundary === 'object' && boundary !== null) return { text: describeUnjudged(`/flow ${event.args.trim()}`, boundary.why) }
  if (boundary === 'open') {
    // why: a running delegated unit holds its issues from its spawn, so another session's follow-up on one is refused before the core declares it.
    const issue = Number(event.args.trim().slice(subcommand.length).trim().replace('#', ''))
    const held = Number.isSafeInteger(issue) && issue > 0 ? await findHeldIssue(port, [issue]) : null
    if (held) return { text: held }
  }
  if (!isAnswered(layerFlowSubcommands, subcommand)) return next(event)
  const answer = await answerLayerFlow(port, event)
  // why: a subcommand may have changed what this session is, so both surfaces follow it; never awaited, since a wait behind another display counts as this hook's own time, and one that runs out would answer that the command did not finish.
  void logStep(port, 'own display', () => showOwnState(port, () => readBoundary(port)))
  // why: the command is the person's own, so the core beneath opens its pane for it; the answer stays the layer's.
  if (answer.text.startsWith(coordinatorMessage)) await logStep(port, 'flow pane', () => next({ ...event, args: '' }))
  return answer
}

/**
 * Tells whether a layer `/flow` answer is for the person alone.
 * @param args - The command's arguments.
 * @returns Whether its text is display-only.
 */
function isLayerDisplayOnlyFlow(args: string): boolean {
  return layerFlowSubcommands.displayOnly.includes(args.trim())
}

/**
 * Answers a `/flow` whose layer hook failed: one of the layer's own subcommands may have run, and so may a follow-up the layer had not yet
 * passed on, since whether another session's unit holds its issue is then unjudged; any other gets the core's answer.
 * @param event - The command run.
 * @param next - The core's `/flow`, which carries how the hook failed and whether it had called the chain.
 * @returns The answer.
 */
export async function answerFailedLayerFlow(event: Frozen<Args<'command.run'>>,
  next: ((event: Frozen<Args<'command.run'>>) => Promise<EventResult<'command.run'>>) & { readonly error: HookFailure; readonly called: boolean }): Promise<EventResult<'command.run'>> {
  const [subcommand = '', number = ''] = event.args.trim().split(/\s+/)
  // why: /flow status shows no retirement, while the retirement's own preview lists what is left of it.
  const check = subcommand === 'retire' ? `/flow retire ${number.replace(/^#/, '') || '<n>'}` : '/flow status'
  if (!isAnswered(layerFlowSubcommands, subcommand) && (subcommand !== 'follow-up' || next.called)) return next(event)
  return { ...isLayerDisplayOnlyFlow(event.args) ? { isTextDisplayOnly: true as const } : {},
    text: describeUnknown(`/flow ${subcommand}`, describeHookError(next.error), check, next.error.kind === 'timeout') }
}

/**
 * Reads the boundary through op 1; it never throws, so every entry judges an unread boundary itself.
 * @param port - The engine calls.
 * @returns Its kind, or why it cannot be read.
 */
export async function readBoundary(port: EnginePort): Promise<BoundaryRead> {
  try {
    return takeBoundary(await askCore(port, { form: 'session', fields: ['boundary'] }))
  } catch (error) {
    return { why: formatErrorLine(error) }
  }
}

/**
 * Takes the boundary out of an op-1 answer.
 * @param answer - The session form's answer.
 * @returns Its kind, or why it cannot be read.
 */
export function takeBoundary({ boundary }: WorkingAgreementFlow): BoundaryRead {
  return boundary?.kind === 'found' ? boundary.value : { why: boundary?.kind === 'unreadable' ? boundary.why : 'op 1 answered no boundary' }
}

/**
 * Words the refusal of a tool or a command while whether this session is governed is unknown.
 * @param what - The tool or the command.
 * @param why - Why the boundary cannot be read.
 * @returns The refusal.
 */
export const describeUnjudged = (what: string, why: string): string => `${what} could not judge whether this session is in a repository (${why}): nothing ran; see /flow status.`

/**
 * Words the refusal of a write on a copy that is not live, naming the marker's state.
 * @param port - The engine calls.
 * @param what - The refused tool or command.
 * @returns The refusal.
 */
export async function refuseNotLive(port: EnginePort, what: string): Promise<string> {
  // why: read only here, since the marker's state is one more record read, which every other call would pay for.
  const read = await settle(port.readFlow({ form: 'session', fields: ['liveCopy'] }))
  const live = read.isOk ? read.value.liveCopy : undefined
  return describeNotLive(live?.kind === 'found' && live.value.kind === 'not-live' ? live.value.state : 'unreadable', what)
}

/**
 * Refuses a coordinator or a delegation while hooks modules run ahead of the core: the engine takes the outermost hook's
 * verdict in either direction, over the core's deny and over settings deny rules alike, so the guards would not hold.
 * @param ahead - The hooks modules the engine nests outside the core, outermost first.
 * @returns The refusal, or undefined when the core is the outermost module.
 */
function refuseModulesAhead(ahead: readonly string[] | null): string | undefined {
  if (ahead === null) return 'Refused: the hooks module order is unknown until a new session, as after a plugin refresh, so a module ahead could override the mod\'s guards. Start a new session.'
  return ahead.length ? `Refused: ${ahead.join(', ')} ${ahead.length === 1 ? 'is a hooks module' : 'are hooks modules'} ahead of the working-agreement mod, and a hook ahead overrides its guards. Disable or uninstall ${ahead.length === 1 ? 'it' : 'them'}, then start a new session.` : undefined
}

/**
 * Refuses a coordinator or a delegation while a hooks module runs ahead of the core, whose list holds every module ahead of the layer and
 * leaves the layer itself out.
 * @param port - The engine calls.
 * @returns The refusal, or undefined when none does.
 */
async function refuseOuterModules(port: EnginePort): Promise<string | undefined> {
  const read = await settle(askCore(port, { form: 'session', fields: ['modulesAhead'] }))
  if (!read.isOk) return `Refused: whether a hooks module runs ahead of the mod could not be read (${read.error}); nothing ran.`
  const ahead = read.value.modulesAhead
  return refuseModulesAhead(ahead?.kind === 'found' ? ahead.value : null)
}

/**
 * Answers one of the layer's subcommands: inactive outside every repository, refused on a copy that is not live unless it only reads,
 * refused from an origin a human-only subcommand does not take, and refused mid-turn when it changes this session's own role; a
 * display-only subcommand's text is marked for the person alone. A refusal is unmarked when it may be addressed to the agent that typed it.
 * @param port - The engine calls.
 * @param event - The command run.
 * @returns The answer.
 */
async function answerLayerFlow(port: EnginePort, event: Frozen<Args<'command.run'>>): Promise<{ text: string; isTextDisplayOnly?: true }> {
  const [subcommand = ''] = event.args.trim().split(/\s+/)
  const command = `/flow ${event.args.trim()}`.trim()
  const boundary = await readBoundary(port)
  // why: a subcommand that only reads answers on an unread boundary, since its rows are then the one place that shows the fault behind it.
  if (typeof boundary === 'object' && !layerFlowSubcommands.reads.includes(subcommand)) return { text: describeUnjudged(command, boundary.why) }
  if (boundary === 'inactive') return { text: describeInactiveAnswer(command) }
  if (boundary === 'not-live' && !layerFlowSubcommands.reads.includes(subcommand)) return { text: markForAgent(await refuseNotLive(port, command)) }
  const isHumanOnly = layerFlowSubcommands.humanOnly.includes(subcommand)
  const refusal = isHumanOnly ? await refuseOrigin(subcommand, event.origin, () => port.readAllowRemoteCommands()) : null
  if (refusal) return { text: markForAgent(refusal) }
  const midTurn = await refuseMidTurn(port, subcommand)
  if (midTurn) return { text: midTurn, isTextDisplayOnly: true }
  const text = `${await runLayerSubcommand(port, event)}${isHumanOnly && event.origin.kind === 'bridge' ? remoteNote : ''}`
  return isLayerDisplayOnlyFlow(event.args) ? { text, isTextDisplayOnly: true } : { text }
}

/**
 * Refuses, mid-turn, a subcommand that changes this session's own role: `/flow` runs at once, and the running turn's guards judge against
 * it. A turn the layer saw start decides alone; one it cannot rule out, as after a reload, is ruled out only by the engine's `idle` status.
 * @param port - The engine calls.
 * @param subcommand - The subcommand.
 * @returns The refusal, or null when the subcommand may run.
 */
async function refuseMidTurn(port: EnginePort, subcommand: string): Promise<string | null> {
  const turn = delegationMemory.turn
  if (!layerFlowSubcommands.ownState.includes(subcommand) || turn === null) return null
  const why = `/flow ${subcommand} changes this session's own flow, step or role, which the running turn's guards judge`
  if (turn.isVouched) return `Refused: ${why}, and a turn is running. Run it again once the turn ends.`
  const status = await (port.readSessionStatus?.() ?? Promise.resolve(undefined)).then(read => ({ read }), (error: unknown) => ({ error: formatErrorLine(error) }))
  if ('read' in status && status.read === 'idle') return null
  const seen = 'read' in status ? `session status ${typeof status.read === 'string' ? status.read : 'absent'}` : `the session status read failed (${status.error})`
  return `Refused: ${why}, and since the mod reloaded it cannot tell whether a turn is running (${seen}). Send any prompt, then run it again.`
}

/**
 * Adds a coordinator's lines after the core's answer to bare `/flow` and `/flow status`: what it is, the scope it delegates and the
 * signing commands; a role that cannot be read is answered as unknown, never as no coordinator. A session with a flow gets none.
 * @param port - The engine calls.
 * @param answer - The core's answer.
 * @returns The answer, with the lines.
 */
async function withCoordinatorLines(port: EnginePort, answer: EventResult<'command.run'>): Promise<EventResult<'command.run'>> {
  if (answer.text === undefined || await readBoundary(port) === 'inactive') return answer
  const withUnknownRole = (why: string): EventResult<'command.run'> => ({ ...answer, text: `${answer.text}\n\n${keyedLine('Flow', describeUnreadableRole(why))}` })
  const read = await settle(port.readFlow({ form: 'session', fields: ['unit.identity'] }))
  // why: a core that is missing or denies the call throws here, and the hook's .catch would then give the core's answer with no word of the role.
  if (!read.isOk) return withUnknownRole(read.error)
  const unit = read.value['unit.identity']
  if (unit?.kind === 'found' && unit.value.flow) return answer
  const role = await judgeOwnCoordinator(port)
  if (role.kind === 'no') return answer
  if (role.kind === 'unreadable') return withUnknownRole(describeReadFailure(role.failure))
  // read site: delegation-flow.withCoordinatorLines
  const scope = matchRead(await readOwnScopeRecord(port), { found: owned => describeScope(owned), absent: () => null, unreadable: describeUnreadableScope })
  return { ...answer, text: `${answer.text}\n\n${coordinatorMessage}${scope ? `\n${keyedLine('Delegating', scope)}` : ''}${describeSigning(await readSigning(port))}` }
}

/**
 * Adds the layer's review label to the set the core's `/flow setup-labels` created: only after the core's command ran, so its
 * refusals stand; re-running changes nothing.
 * @param port - The engine calls.
 * @param answer - The core's answer.
 * @returns The answer, with the label's outcome.
 */
async function withReviewLabel(port: EnginePort, answer: EventResult<'command.run'>): Promise<EventResult<'command.run'>> {
  if (!answer.text?.startsWith('Labels set up:')) return answer
  const set = await runGh(port.processes, ['label', 'create', reviewLabel, '--force', '--color', reviewLabelSpec.color, '--description', reviewLabelSpec.description])
  return { ...answer, text: `${answer.text}\n${set.isOk ? `Layer label set up: ${reviewLabel}` : `gh label create ${reviewLabel} failed: ${set.error}`}` }
}

/**
 * Exposes both successful command replies and failures as user-facing text: the user reads a refusal as plainly as an answer.
 * @param result - The command result.
 * @returns The reply or failure text.
 */
function unwrap(result: Result<string>): string {
  return result.isOk ? result.value : result.error
}

/**
 * Runs one of the layer's `/flow` subcommands once its origin was accepted.
 * @param port - The engine calls.
 * @param event - The command run.
 * @returns The text the command answers.
 */
async function runLayerSubcommand(port: EnginePort, event: Frozen<Args<'command.run'>>): Promise<string> {
  const [subcommand = '', ...rest] = event.args.trim().split(/\s+/)
  // why: free text is passed on verbatim, so it is cut from the raw arguments rather than rejoined from the split words.
  const text = event.args.trim().slice(subcommand.length).trim()
  if (subcommand === 'retire') return runRetireCommand(port, rest)
  if (subcommand === 'report') return composeFlowReport(port)
  const outerRefusal = await refuseOuterModules(port)
  if (subcommand === 'coordinate') return outerRefusal ?? runCoordinate(port, text)
  const request = parseDelegateRequest(text)
  if (!request.isOk) return request.error
  if (request.value.kind !== 'stop' && outerRefusal) return outerRefusal
  const pushGuard = request.value.kind === 'stop' ? { kind: 'yes' as const } : await readPushGuard(port)
  const result = await runDelegate(port, request.value, pushGuard)
  const added = request.value
  const isAdded = result.isOk && added.kind === 'add'
  const unready = isAdded && !added.isTriage ? await listUnready(port, added.issues) : ''
  const missing = isAdded ? await findMissingReviewLabel(port.processes) : undefined
  // why: the user is back once they stop the delegation, so they get the commands that sign and push what the units committed.
  const signing = result.isOk && added.kind === 'stop' ? await readSigning(port) : { kind: 'absent' as const }
  const started = isAdded ? await offerStartPrompt(port, composeDelegatePrompt(added.issues, added.instructions)) : ''
  return `${unwrap(result)}${unready}${missing ? `
${missing}` : ''}${describeSigning(signing)}${started}`
}

/**
 * Runs the user's `/flow coordinate`: records the coordinator role on a session with no flow, then suggests the start prompt.
 * @param port - The engine calls.
 * @param text - The user's free text, appended to the start prompt verbatim.
 * @returns The answer.
 */
async function runCoordinate(port: EnginePort, text: string): Promise<string> {
  // why: the unit host starts worktree actions only from the repository's parent workspace, so a coordinator in a linked worktree could not spawn a unit.
  if (await isLinkedWorktree(port.processes)) {
    const main = (await readWorktrees(port.processes))?.[0]?.root ?? 'the first checkout git worktree list names'
    return `Refused: this session runs in a linked worktree, where spawn cannot create unit worktrees. Start the coordinator from the main checkout: ${main}`
  }
  const result = await withLayerLock(async () => {
    if ((await readOwnSession(port)).flow) return fail('This session has a declared flow — a coordinator starts from a session with none; open a fresh one.')
    if (!await isOwnCoordinator(port)) {
      await writeCoordinatorRecord(port)
    }
    return succeed(coordinatorMessage)
  })
  return `${unwrap(result)}${result.isOk ? await offerStartPrompt(port, composeCoordinatePrompt(text)) : ''}`
}


/**
 * Words the refusal of `/flow retire` in a unit that is, or may be, delegated.
 * @param why - Why the unit may be delegated, or null when it is.
 * @returns The refusal.
 */
function refuseDelegatedRetire(why: string | null): string {
  // why: Text typed into a unit's pane through the unit host reads as the user's, so in a delegated unit a typed retire cannot be told from the coordinator's, and retiring is the user's step.
  return `Retiring a unit is the user's and is never taken in a ${why === null ? 'delegated unit' : `unit that may be delegated (${why})`}: `
    + 'run /flow retire from a session whose unit is not delegated, such as the coordinator.'
}

/**
 * Tells whether the session's unit is delegated, counting an unreadable delegation or an issue with no recorded parent as maybe
 * delegated: the commands it guards are the user's alone, and the guard never reads GitHub.
 * @param port - The engine calls.
 * @returns The refusal when a scope covers the unit or may cover it, else null.
 */
async function refuseIfDelegated(port: EnginePort): Promise<string | null> {
  // read site: flow-command.refuseIfDelegated
  const judged = await readOwnRecord(port).then(({ issues }) => readDelegation(port, issues, recordedParents('unreadable')))
    .catch((error: unknown): Read<DelegationScope> => ({ kind: 'unreadable', failure: { what: 'the delegation records', isPlural: true, error: formatErrorLine(error), check: '/flow report' } }))
  switch (judged.kind) {
    case 'found': return refuseDelegatedRetire(null)
    case 'absent': return null
    case 'unreadable': return refuseDelegatedRetire(describeReadFailure(judged.failure))
    default: return assertNever(judged)
  }
}

/**
 * Runs the user's `/flow retire`: without an id it shows what retiring the issue's unit keeps, moves aside and removes; with the id it
 * showed, the branch tip the preview read, it retires the unit, refusing when the branch has moved since.
 * @param port - The engine calls.
 * @param words - The arguments after the subcommand.
 * @returns The preview, the retirement, the refusal, or where a retirement under way stopped and how to finish it.
 */
async function runRetireCommand(port: EnginePort, words: string[]): Promise<string> {
  const [number = '', id, ...extra] = words
  const issue = Number(number.replace(/^#/, ''))
  if (!isIssueNumber(issue) || extra.length) return 'Usage: /flow retire #n [id].'
  const delegated = await refuseIfDelegated(port)
  if (delegated) return delegated
  if (id === undefined) {
    const plan = await planRetirement(port, issue).catch((error: unknown) => fail(formatErrorLine(error)))
    return plan.isOk ? `${describeRetirement(plan.value)}\nRun /flow retire ${issue} ${plan.value.tip.slice(0, 7)} to retire it.` : describeOutcome('/flow retire', plan)
  }
  const retired = await retireUnit(port, issue, plan => id.length >= Math.min(7, plan.tip.length) && plan.tip.startsWith(id.toLowerCase()) ? succeed(undefined)
    : fail(`${plan.branch} is at ${plan.tip.slice(0, 7)}, not ${id}: run /flow retire ${issue} to review it again`), async () => succeed(''))
    .catch((error: unknown) => unknown(formatErrorLine(error), `/flow retire ${issue}, whose preview lists what the retirement left`))
  return describeOutcome('/flow retire', retired)
}

/**
 * Names the delegated issues that are not ready-for-agent, which spawn refuses until the user triages them.
 * @param port - The engine calls.
 * @param issues - The issues just delegated.
 * @returns One line per such issue, each after a newline, or empty when all are ready.
 */
async function listUnready(port: EnginePort, issues: number[]): Promise<string> {
  const lines = await Promise.all(issues.map(async issue => {
    const read = await readIssue(port.processes, issue)
    if (!read.isOk) return `#${issue}: its triage cannot be read (${read.error})`
    const triage = read.value.labels.find(label => triageLabels.includes(label))
    return triage === 'ready-for-agent' ? '' : `#${issue} ${triage ?? 'has no triage label'}: not started until you triage it`
  }))
  return lines.filter(Boolean).map(line => `\n${line}`).join('')
}
