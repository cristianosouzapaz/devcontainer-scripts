import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { watchOwnScope } from '../core/scope-watch'
import { bestEffort, logFailure } from '../core/best-effort'
import { recoverClaim } from '../core/produced'
import { judgeLiveDelegated, recordedParents } from '../core/delegation-coverage'
import type { EnginePort } from '../core/engine-port'
import { escalateIdleUnits } from '../core/escalation'
import { readOwedCancels } from '../core/mailbox'
import { closeIdleUnits } from '../core/unit-close'
import { showSweep } from '../core/sweep-notices'
import { createReadPort } from '../core/read-port'
import { readWorkingTreeConfig } from '../core/verify-config'
import { syncIssues } from '../core/github-sync'
import { locatePosition } from '../core/position'
import { readVersionedSession } from '../core/session-records'
import { composeDelegatedLine } from '../domain/delegated-decision'
import { composeCancelLine, composeFlowLine } from '../domain/instruction'
import type { OwedCancels } from '../domain/instruction'
import { describeReadFailure } from '../domain/read-direction'
import { formatErrorLine, settle } from '../lib/result'
import { notDelegated } from '../domain/requirements'
import { emptyDoorbell } from '../domain/mail'
import { markForAgent } from '../domain/messages'
import { isUnitFinished, withStates } from '../domain/step-states'
import { handoffResumeLead } from '../features/handoff'
import { isCoordinatorSession } from '../domain/coordinator'

const noFlowLine = markForAgent('No flow is declared. Reading and talking need none, but before the first flow step (grilling, to-spec, triage…) or the first write in the repository, ' +
  'classify the work per AGENTS.md and call declare_flow; if unsure, ask the user with a multiple-choice question. ' +
  'If the user asks for a manager or coordinator session, call suggest_coordinate instead.')
const coordinatorLine = markForAgent('This session is the coordinator: it and its subagents never write in the repository — read, plan and route; ' +
  'every write happens in a unit session in its own herdr worktree. The mod\'s issue tools are its only way to write to GitHub. ' +
  'If the user says they delegate, call suggest_delegate with the issues they named; delegation is set only when they submit /flow delegate. ' +
  'A delegated unit session sends each decision it meets as a question, and each stop only you or the user can lift as a blocked: answer it with send, kind answer and in_reply_to its id, with the choice, the reason and the cost of going back (low/medium/high). ' +
  'A question only the user can answer, such as a ⛳, you forward with send, to user and forward its id, never answer yourself: the user answers it in /flow inbox, and the answer goes to the unit. ' +
  'Take a user\'s step for a unit only with its tool, which records its own delegated decision: give it alternatives, reason and cost, never a decision posted beforehand; ' +
  'approve_unit (/flow approve: the diagnosis comment URL, the unit\'s red command, and every change to the fix in amendments, never elsewhere), skip_unit (/flow skip <step>) or ' +
  'follow_up_unit (/flow follow-up #n). A plain approval at cost low is routine and asks no review; every other decision is required. ' +
  'A prose approval records nothing, unit_prompt refuses every slash command, and no agent types a /flow step through herdr.')
const delegatedLine = markForAgent('This unit is delegated: the user\'s steps /to-spec, /to-tickets, /flow approve <comment URL>, /flow skip and /flow follow-up are the coordinator\'s — ' +
  'where the flow says to ask the user for one, ask the coordinator for it with send; it relays the step with its own tools, and this session\'s mod checks the delegated decision and applies it itself, so you never type it. The commit tool waits for a diagnosis approval. The Verify config approval stays the user\'s, from their own terminal with the command the pane names. ' +
  'At Commit, once Verify passes on the tip tree, stage the finished work with git add and commit it with the commit tool, without stopping; never push. ' +
  'This overrides the Commit step\'s and AGENTS.md\'s rule that commits are the user\'s.')

/**
 * Words the notice of a repository config the installed mod rejects or cannot read, so the agent tells the user.
 * @param isInvalid - Whether the config was read and rejected, rather than unreadable.
 * @param fact - The validation error naming the field, or the failed read.
 * @returns The context line.
 */
const composeConfigLine = (isInvalid: boolean, fact: string): string => markForAgent(isInvalid
  ? `The repository config .claude/working-agreement.json is invalid for the installed mod (${fact}). Tell the user; /flow status shows the error, and Verify refuses until the file is fixed.`
  : `The repository config .claude/working-agreement.json cannot be read (${fact}). Tell the user; /flow status shows the error, and Verify refuses until it reads.`)

/**
 * Adds the flow's instruction or declaration reminder to a prompt the user submits, and a delegated unit's decision routing, and the
 * coordinator's escalation lines; a line the text already carries is not added again. The engine skips the calling hook for a prompt
 * the mod submits from inside a hook, so those never pass here and handleOwnPromptEntry adds the same lines as they enter; a command the
 * mod queued may pass here when it is dequeued, so a line added twice is harmless.
 *
 * @param engine - The engine calls.
 * @param event - The submitted prompt.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handlePromptSubmit(engine: EnginePort, event: Frozen<Args<'prompt.submit'>>, next: Next<'prompt.submit'>): Promise<EventResult<'prompt.submit'>> {
  const lines = (await composePromptLines(engine)).filter(line => !event.text.includes(line))
  return lines.length ? next({ ...event, context: [...(event.context ?? []), ...lines] }) : next(event)
}

/**
 * Adds to the mod's only own prompt, a handoff's continuation, as it enters, the lines handlePromptSubmit adds to the user's, from the
 * position at entry. A prompt that found no mail keeps only its no-mail line, and the user's prompts pass unchanged.
 *
 * @param engine - The engine calls.
 * @param event - The classic prompt submit, which fires for the mod's own prompts too.
 * @param next - The rest of the chain, which delivers the mail.
 * @returns What the chain answers, with the lines its text and context do not already carry.
 */
export async function handleOwnPromptEntry(engine: EnginePort, event: Frozen<Args<'classic.UserPromptSubmit'>>,
  next: (event: Frozen<Args<'classic.UserPromptSubmit'>>) => Promise<EventResult<'classic.UserPromptSubmit'>>): Promise<EventResult<'classic.UserPromptSubmit'>> {
  const result = await next(event)
  const isOwn = event.prompt.startsWith(handoffResumeLead)
  if (!isOwn || result.block || result.additionalContext?.includes(emptyDoorbell)) return result
  const carried = [event.prompt, ...result.additionalContext ?? []]
  const lines = (await bestEffort(engine, 'own prompt lines', () => composePromptLines(engine), []))
    .filter(line => !carried.some(text => text.includes(line)))
  return lines.length ? { ...result, additionalContext: [...result.additionalContext ?? [], ...lines] } : result
}

/**
 * Composes the lines a prompt enters with: a finished unit's only an invalid config's notice; otherwise the flow line, or the declaration
 * reminder or coordinator line with no flow, a delegated unit's decision routing, and the coordinator's escalation and close notices.
 * While the unit owes a cancel, or whether it does is unknown, its flow line says so instead of the step's next action. That state is
 * read first, from the engine state alone, so it survives the early returns and a later lookup that fails.
 *
 * @param engine - The engine calls.
 * @returns The lines.
 * @throws When a later lookup fails while no cancel is owed or unknown.
 */
async function composePromptLines(engine: EnginePort): Promise<string[]> {
  const owed = await readOwedCancels(engine).catch((error: unknown) => ({ kind: 'unreadable' as const,
    failure: { what: "this unit's owed cancels", error: formatErrorLine(error), check: '`git rev-parse --git-common-dir`' } }))
  const cancels: OwedCancels = owed.kind === 'unreadable' ? { unknown: describeReadFailure(owed.failure) } : owed.kind === 'found' ? owed.value.map(envelope => envelope.id) : []
  const cancelLine = composeCancelLine(cancels)
  try {
    return await composeFlowLines(engine, cancels, cancelLine)
  } catch (error) {
    if (cancelLine) return [cancelLine]
    throw error
  }
}

/**
 * Composes the prompt's lines once the cancel state is read.
 * @param engine - The engine calls.
 * @param cancels - The owed cancels' ids, or the read that left them unknown.
 * @param cancelLine - The cancel line an early return keeps, if a cancel is owed or unknown.
 * @returns The lines.
 */
async function composeFlowLines(engine: EnginePort, cancels: OwedCancels, cancelLine: string | undefined): Promise<string[]> {
  const port = createReadPort(engine)
  const config = await readWorkingTreeConfig(port)
  const configLines = config?.kind === 'invalid' || config?.kind === 'unreadable' ? [composeConfigLine(config.kind === 'invalid', config.fact)] : []
  const kept = cancelLine ? [cancelLine, ...configLines] : configLines
  // why: an uncertain claim is settled before the session is read, so a binding it makes is the declaration this prompt judges.
  const recovered = await settle(recoverClaim(engine))
  if (!recovered.isOk) logFailure(engine, 'claim recovery', recovered)
  const held = await readVersionedSession(port)
  const saved = held.session
  const located = saved.flow ? await locatePosition(port, saved) : null
  if (located?.isConcluded) return kept
  const session = saved.flow ? (await syncIssues(port, held)).session : saved
  const position = located ? withStates(located, session) : null
  if (isUnitFinished(position) && !position?.slice?.isRewritten) return kept
  // read site: prompt.composePromptLines
  const isDelegated = position ? await judgeLiveDelegated(port, session.issues, recordedParents('read', session.info)) : notDelegated
  const line = position ? composeFlowLine(position, session, isDelegated, cancels) : cancelLine ?? (isCoordinatorSession(session) ? coordinatorLine : noFlowLine)
  if (!position && isCoordinatorSession(session)) await bestEffort(engine, 'scope check', () => watchOwnScope(engine), undefined)
  // why: a unit's turn-end notice arrives here as a prompt, the first moment its coordinator's process sees it idle.
  const escalated = !position && isCoordinatorSession(session) ? await bestEffort(engine, 'escalation', async () => (await escalateIdleUnits(engine)).map(each => each.notice), []) : []
  // why: the notices ticks kept are shown beside the prompt's own sweep, which they never repeat.
  const closed = !position && isCoordinatorSession(session) ? showSweep(await bestEffort(engine, 'unit close', () => closeIdleUnits(engine), null)) : []
  return [line, ...[...escalated, ...closed].map(markForAgent), ...(isDelegated.kind === 'yes' ? [delegatedLine, composeDelegatedLine(session.issues)] : []), ...configLines]
}
