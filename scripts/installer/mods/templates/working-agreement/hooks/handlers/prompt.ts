import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { bestEffort, logFailure } from '../core/best-effort'
import { judgeBoundary } from '../core/boundary'
import { recoverClaim } from '../core/produced'
import type { EnginePort } from '../core/engine-port'
import { createReadPort } from '../core/read-port'
import { readWorkingTreeConfig } from '../core/config-reader'
import { syncIssues } from '../core/github-sync'
import { locatePosition } from '../core/position'
import { readVersionedSession } from '../core/session-records'
import { describeLandedUnit } from '../core/decision-branch'
import { readGit } from '../core/repository-pure'
import { resolveUnitBranch } from '../core/unit-state'
import type { Identity } from '../domain/records'
import { composeFlowLine } from '../domain/instruction'
import { settle } from '../lib/result'
import { describeNotLive, markForAgent } from '../domain/messages'
import { isUnitFinished, withStates } from '../domain/step-states'
import { noteContinuationEntered } from '../features/handoff'
import { handoffResumeLead } from '../domain/messages'

const noFlowLine = markForAgent('No flow is declared. Reading and talking need none, but before the first flow step (triage, to-spec, diagnosing-bugs…) or the first write in the repository, ' +
  'classify the work per AGENTS.md and call declare_flow; if unsure, ask the user with a multiple-choice question.')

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
 * Adds the flow's instruction or declaration reminder to a prompt the user submits, or only the not-live line on a copy that is not live; a
 * line the text already carries is not added again. The engine skips the calling hook for a prompt
 * the mod submits from inside a hook, so those never pass here and handleOwnPromptEntry adds the same lines as they enter; a command the
 * mod queued may pass here when it is dequeued, so a line added twice is harmless.
 *
 * @param engine - The engine calls.
 * @param event - The submitted prompt.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handlePromptSubmit(engine: EnginePort, event: Frozen<Args<'prompt.submit'>>, next: Next<'prompt.submit'>): Promise<EventResult<'prompt.submit'>> {
  const boundary = await judgeBoundary(engine)
  // why: the prompt's own work escalates and closes units, so a copy that is not live adds only its refusal line, which tells the agent before any write.
  if (boundary.kind === 'not-live') return next({ ...event, context: [...(event.context ?? []), markForAgent(describeNotLive(boundary.state, 'every write of the working agreement'))] })
  if (boundary.kind !== 'open') return next(event)
  const lines = (await composePromptLines(engine)).filter(line => !event.text.includes(line))
  return lines.length ? next({ ...event, context: [...(event.context ?? []), ...lines] }) : next(event)
}

/**
 * Adds to the mod's only own prompt, a handoff's continuation, the lines handlePromptSubmit adds to the user's, from the position at
 * entry; the user's prompts pass unchanged.
 *
 * @param engine - The engine calls.
 * @param event - The classic prompt submit, which fires for the mod's own prompts too.
 * @param next - The rest of the chain, which delivers the mail.
 * @returns What the chain answers, with the lines its text and context do not already carry.
 */
export async function handleOwnPromptEntry(engine: EnginePort, event: Frozen<Args<'classic.UserPromptSubmit'>>,
  next: (event: Frozen<Args<'classic.UserPromptSubmit'>>) => Promise<EventResult<'classic.UserPromptSubmit'>>): Promise<EventResult<'classic.UserPromptSubmit'>> {
  const isOwn = event.prompt.startsWith(handoffResumeLead)
  // why: the mail a handoff held back enters with its continuation, which is the first prompt to read the document.
  if (isOwn) noteContinuationEntered()
  const result = await next(event)
  if (!isOwn || result.block) return result
  const carried = [event.prompt, ...result.additionalContext ?? []]
  const lines = (await bestEffort(engine, 'own prompt lines', () => composePromptLines(engine), []))
    .filter(line => !carried.some(text => text.includes(line)))
  return lines.length ? { ...result, additionalContext: [...result.additionalContext ?? [], ...lines] } : result
}

/**
 * Composes the lines a prompt enters with: a finished unit's only an invalid config's notice; otherwise the flow line, or the declaration
 * reminder, then the unit's hold.
 * @param engine - The engine calls.
 * @returns The lines.
 */
async function composePromptLines(engine: EnginePort): Promise<string[]> {
  const port = createReadPort(engine)
  const config = await readWorkingTreeConfig(port)
  const configLines = config?.kind === 'invalid' || config?.kind === 'unreadable' ? [composeConfigLine(config.kind === 'invalid', config.fact)] : []
  // why: an uncertain claim is settled before the session is read, so a binding it makes is the declaration this prompt judges.
  const recovered = await settle(recoverClaim(engine))
  if (!recovered.isOk) logFailure(engine, 'claim recovery', recovered)
  const held = await readVersionedSession(port)
  const saved = held.session
  const located = saved.flow ? await locatePosition(port, saved) : null
  if (located?.isConcluded) return configLines
  const session = saved.flow ? (await syncIssues(port, held)).session : saved
  const position = located ? withStates(located, session) : null
  if (isUnitFinished(position) && !position?.slice?.isRewritten) return configLines
  const line = position ? composeFlowLine(position, session) : noFlowLine
  const unitLines = session.unit && position ? await describeUnitHold(engine, session.unit) : []
  return [line, ...unitLines.map(markForAgent), ...configLines]
}

/**
 * Words where a session's unit stands when its own branch holds nothing: a landed decision branch sends its issues to a new branch, and a
 * declaration on the default branch names each issue's unit branch elsewhere.
 * @param engine - The engine calls.
 * @param unit - The session's unit.
 * @returns The lines, none when the unit's branch holds its issues.
 */
async function describeUnitHold(engine: EnginePort, unit: Identity): Promise<string[]> {
  const landed = await describeLandedUnit(engine, unit)
  if (landed) return [landed]
  const git = await readGit(engine)
  if (git.kind !== 'found' || unit.branch !== git.value.base) return []
  const lines: string[] = []
  for (const issue of unit.issues) {
    const branch = await resolveUnitBranch(engine, issue, {})
    if (branch.kind === 'found') lines.push(`#${issue}'s unit branch is now ${branch.value.branch}; this session on ${git.value.base} holds nothing`)
  }
  return lines
}
