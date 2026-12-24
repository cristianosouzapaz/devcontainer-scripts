import type { Args, EventResult, Frozen } from 'claude-code'

import { bestEffort, logFailure } from '../core/best-effort'
import { rebindLogged } from '../core/rebind'
import { judgeOwnCoordinator, readOwnScopeRecord } from '../core/delegation'
import { judgeLiveDelegated, recordedParents } from '../core/delegation-coverage'
import { describeLayerFaults } from '../core/delegation-faults'
import type { EnginePort } from '../core/engine-port'
import { escalateIdleUnits } from '../core/escalation'
import { createReadPort } from '../core/read-port'
import { watchOwnScope } from '../core/scope-watch'
import { showSweep } from '../core/sweep-notices'
import { closeIdleUnits } from '../core/unit-close'
import { composeDelegatedLines } from '../domain/delegated-steps'
import { describeUnreadableRole, describeUnreadableScope } from '../domain/delegation'
import type { DelegationScope } from '../domain/delegation'
import { markForAgent } from '../domain/messages'
import { describeReadFailure } from '../domain/read-direction'
import { contractRule } from '../domain/review-table'
import { matchRead } from '../lib/read'
import { firstLineOf, settle } from '../lib/result'
import { formatAction } from '../ui/pane-layout'
import { readBoundary } from './delegation-flow'

/** What a line on a fault asks of the agent: to say it once, to whoever it reports to. */
const sayOnce = 'Say so in your next report unless you already did, to your coordinator in a delegated unit and to the user otherwise; /flow report shows it until it clears.'

const coordinatorLine = markForAgent('This session is the coordinator, so the declaration reminder does not apply: it declares no flow, and it and its subagents never write in the repository — read, plan and route; ' +
  'every write happens in a unit session in its own worktree. The mod\'s issue tools are its only way to write to GitHub. ' +
  'Delegation is set only when the user types /flow delegate with the issues. ' +
  'A delegated unit session sends each decision it meets, and each stop only you or the user can lift, as a question: post the decision first with issue_comment on the unit\'s issue, then answer it with send, kind answer and in_reply_to its id, with the choice, the reason and the cost of going back (low/medium/high). ' +
  'A question only the user can decide, such as a ⛳, you ask the user in your own conversation, never answering it yourself, then answer it to the unit with send. ' +
  'Notices meant for the user, such as a unit at one of the user\'s steps, arrive in your mailbox: relay them to the user in chat. ' +
  'Take a user\'s step for a unit only with its tool, which records its own delegated decision: give it alternatives, reason and cost, never a decision posted beforehand; ' +
  'approve_unit (/flow approve: the diagnosis comment URL, the unit\'s red command, and every change to the fix in amendments, never elsewhere), skip_unit (/flow skip <step>) or ' +
  `follow_up_unit (/flow follow-up #n). ${contractRule} ` +
  'A prose approval records nothing, unit_prompt refuses every slash command, and no agent types a /flow step into another session.')

/**
 * Composes the lines the delegation layer adds to a prompt that enters a coordinator session: the coordinator line, then the notices of
 * the units its prompt escalates and closes; a role or a scope that cannot be read is said, and a session that is no coordinator gets none.
 * @param engine - The engine calls.
 * @returns The lines.
 */
async function composeCoordinatorLines(engine: EnginePort): Promise<string[]> {
  const role = await judgeOwnCoordinator(engine)
  if (role.kind === 'no') return []
  if (role.kind === 'unreadable') return [markForAgent(`${describeUnreadableRole(describeReadFailure(role.failure))}. ${sayOnce}`)]
  await bestEffort(engine, 'scope check', () => watchOwnScope(engine), undefined)
  // read site: delegation-prompt.composeCoordinatorLines
  const unread = matchRead<DelegationScope, string[]>(await readOwnScopeRecord(engine), { found: () => [], absent: () => [],
    unreadable: failure => [markForAgent(`Delegating: ${describeUnreadableScope(failure)}. ${sayOnce}`)] })
  // why: a unit's turn-end notice arrives here as a prompt, the first moment its coordinator's process sees it idle.
  const escalated = await bestEffort(engine, 'escalation', async () => (await escalateIdleUnits(engine)).map(each => each.notice), [])
  // why: the notices ticks kept are shown beside the prompt's own sweep, which they never repeat.
  const closed = showSweep(await bestEffort(engine, 'unit close', () => closeIdleUnits(engine), null))
  return [coordinatorLine, ...unread, ...[...escalated, ...closed].map(markForAgent)]
}

/**
 * Composes the lines the delegation layer adds to a prompt on a copy that is live: a session with no flow gets the coordinator's, a unit
 * those of its delegation, from op 1's route and position; lines that cannot be composed are logged, and one says that the delegation is unknown.
 * @param engine - The engine calls.
 * @returns The lines: none in an inactive session or on a copy that is not live, and the unknown one while the boundary cannot be read.
 */
async function composeLayerLines(engine: EnginePort): Promise<string[]> {
  const boundary = await readBoundary(engine)
  if (typeof boundary === 'object') return [unreadDelegationLine(boundary.why)]
  if (boundary !== 'open') return []
  // why: the classic hook that takes the mail runs beneath this one, so a handed-off unit's first prompt is rebound here, or its record would name the old session and its lines would be left out.
  await rebindLogged(engine)
  const lines = await settle(composeUnitLines(engine).then(own => own ?? composeCoordinatorLines(engine)))
  if (lines.isOk) return lines.value
  logFailure(engine, 'layer prompt lines', lines)
  return [unreadDelegationLine(firstLineOf(lines.error))]
}

/**
 * Words the line of a prompt whose delegation could not be read.
 * @param cause - Why it could not be read.
 * @returns The line, for the agent.
 */
export const unreadDelegationLine = (cause: string): string => markForAgent(`This session's delegation state is unknown (${cause}), so this prompt carries no delegation line; the next prompt tries again.`)

/**
 * Words every fault the layer holds, for the agent to report once; an informative row, which the prompt itself may clear, is left out.
 * @returns The lines.
 */
export const composeFaultLines = (): string[] => describeLayerFaults().filter(row => row.severity !== 'info')
  .map(row => markForAgent(`The delegation layer has a fault: ${row.key}: ${row.value}${row.action ? ` ${formatAction(row.action)}` : ''}. ${sayOnce}`))

/**
 * Adds the layer's lines to a prompt as it is submitted, before the core adds its own; a line the text already carries is not added again,
 * and lines that cannot be composed are logged and leave the prompt as it is.
 * @param engine - The engine calls.
 * @param event - The submitted prompt.
 * @param next - The core's prompt hook and the rest of the chain.
 * @returns What the chain answers.
 */
export async function handleLayerPromptSubmit(engine: EnginePort, event: Frozen<Args<'prompt.submit'>>,
  next: (event: Frozen<Args<'prompt.submit'>>) => Promise<EventResult<'prompt.submit'>>): Promise<EventResult<'prompt.submit'>> {
  const lines = await settle(composeLayerLines(engine))
  if (!lines.isOk) logFailure(engine, 'layer prompt lines', lines)
  const added = (lines.isOk ? lines.value : []).filter(line => !event.text.includes(line))
  return next(added.length ? { ...event, context: [...event.context ?? [], ...added] } : event)
}

/**
 * Composes a unit's lines from op 1: none for a finished unit whose slice was not rewritten, else its delegation's.
 * @param engine - The engine calls.
 * @returns The lines, or null in a session with no flow.
 * @throws When the session's unit, its route or its position cannot be read.
 */
async function composeUnitLines(engine: EnginePort): Promise<string[] | null> {
  const unit = (await engine.readFlow({ form: 'session', fields: ['unit.identity'] }))['unit.identity']
  if (unit?.kind === 'unreadable') throw new Error(unit.why)
  if (unit?.kind !== 'found' || !unit.value.flow) return null
  const issues = unit.value.identity.issues
  // read site: delegation-prompt.composeUnitLines
  const delegated = await judgeLiveDelegated(createReadPort(engine), issues, recordedParents('read'))
  // why: a unit no coordinator delegates gets no lines, so its texts cost no position read.
  if (delegated.kind === 'no') return []
  const read = await engine.readFlow({ form: 'session', fields: ['route', 'unit.position'] })
  const { route } = read
  const position = read['unit.position']
  if (route?.kind === 'unreadable') throw new Error(route.why)
  if (position?.kind === 'unreadable') throw new Error(position.why)
  const found = position?.kind === 'found' ? position.value : null
  if (found?.finished === 'yes' && !found.slice?.isRewritten) return []
  return composeDelegatedLines({ route: route?.kind === 'found' ? route.value : { kind: 'none' }, position: found, issues }, delegated)
}

/**
 * Appends a delegated unit's lines to a text of the core's it passes back, such as a refusal or a declaration's reply; lines that cannot
 * be composed are logged and leave the text as it is, since the refusal or the reply stands either way and the next prompt carries them.
 * @param engine - The engine calls.
 * @param text - The core's text.
 * @returns The text, then the lines it does not already carry, one per line.
 */
export async function appendUnitLines(engine: EnginePort, text: string): Promise<string> {
  const lines = await settle(composeUnitLines(engine))
  if (!lines.isOk) logFailure(engine, 'unit lines', lines)
  return [text, ...(lines.isOk ? lines.value ?? [] : []).filter(line => !text.includes(line))].join('\n')
}
