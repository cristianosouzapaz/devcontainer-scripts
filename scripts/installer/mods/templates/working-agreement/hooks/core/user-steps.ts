import { composeStart, composeStartPrompt, readStartLead } from '../domain/instruction'
import type { DeclaredFlow, StartComposition } from '../domain/instruction'
import { mergeUnique, sameIdentity } from '../domain/records'
import { applyApproval } from '../features/approve'
import { runFollowUpCommand } from '../features/follow-up'
import { fail, formatError, formatErrorLine, settle, succeed } from '../lib/result'
import type { Result } from '../lib/result'
import type { EnginePort } from './engine-port'
import { clearFault } from './fault-registry'
import { createFeaturePort } from './feature-port'
import { refreshView } from './pane-view'
import { locatePosition, readUnitFlow } from './position'
import { createReadPort } from './read-port'
import { updateUnits } from './branch-units'
import { readSession } from './session-records'
import { offerStartPrompt } from './prompt-box'
import { withRecordLock } from './session-memory'

/** The fault key of a user step's skill whose step record failed, which has no reply to say so; the pane lists it among the process write faults. */
export const stepFault = 'process-write:step'

/**
 * Runs `/flow skip <step> <reason>`: records the skip, and the command in the unit's steps, then offers the start of the new current step.
 * The typed command and a coordinator's checked step both run it.
 * @param port - The engine calls.
 * @param tail - The words after `skip`.
 * @param via - What the step record adds after the command, such as the Remote Control note.
 * @param isStarted - Whether its start prompt is offered; a step a coordinator relayed gets none, as its mail is the unit's wake.
 * @returns The reply, or the refusal.
 */
export async function runSkipStep(port: EnginePort, tail: string, via = '', isStarted = true): Promise<Result<string>> {
  const id = tail.split(/\s+/)[0]?.toLowerCase() ?? ''
  const result = await withRecordLock(async (): Promise<Result<string>> => {
    const session = await readSession(port)
    // why: a skip must name a step the unit's flow runs (Integrate for a child unit, PR for any other), so the flow is read first.
    const flow = (await readUnitFlow(createReadPort(port), session))?.flow
    if (!flow) return fail('No flow declared — declare a flow before skipping a step.')
    const match = flow.steps.find(step => [step.id, step.label].some(name => tail.toLowerCase() === name.toLowerCase() || tail.toLowerCase().startsWith(`${name.toLowerCase()} `)))
    if (!match) return fail('Unknown step — use a step id or label from this flow.')
    const reason = tail.slice(tail.toLowerCase().startsWith(`${match.id.toLowerCase()} `) ? match.id.length : match.label.length).trim()
    if (!reason) return fail('A skip needs a non-empty reason.')
    await updateUnits(port, session, unit => ({ ...unit, skips: [...(unit.skips ?? []), { step: match.id, reason }] }))
    await refreshView(port, { isQuiet: true, isSynced: true })
    return succeed(`Skipped ${match.label}: ${reason}`)
  })
  const note = await noteStep(port, `${`/flow skip ${id}`.trim()}${via}`, result.isOk)
  return startAfter(port, result.isOk ? succeed(`${result.value}${note}`) : result, isStarted)
}

/**
 * Runs `/flow approve <diagnosis URL>`: approves the diagnosis, recorded in the unit's steps, then offers the start of the new current step.
 * @param port - The engine calls.
 * @param tail - The words after `approve`.
 * @param via - What the step record adds after the command, such as the Remote Control note.
 * @param isStarted - Whether its start prompt is offered; a step a coordinator relayed gets none, as its mail is the unit's wake.
 * @returns The reply, or the refusal.
 */
export async function runApproveStep(port: EnginePort, tail: string, via = '', isStarted = true): Promise<Result<string>> {
  const result = await applyApproval(createFeaturePort(port), tail)
  if (!result.isOk) return result
  // why: a repeat of the approved comment took no step, so it is neither recorded nor given a turn.
  if (!result.value.changed) return succeed(result.value.reply)
  return startAfter(port, succeed(`${result.value.reply}${await noteStep(port, `/flow approve${via}`, true)}`), isStarted)
}

/**
 * Runs `/flow follow-up #n`: declares the Follow-up flow, recorded in the unit's steps, then offers the start of its first step.
 * @param port - The engine calls.
 * @param tail - The words after `follow-up`.
 * @param via - What the step record adds after the command, such as the Remote Control note.
 * @param isStarted - Whether its start prompt is offered; a step a coordinator relayed gets none, as its mail is the unit's wake.
 * @returns The reply, or the refusal.
 */
export async function runFollowUpStep(port: EnginePort, tail: string, via = '', isStarted = true): Promise<Result<string>> {
  const result = await runFollowUpCommand(createFeaturePort(port), tail)
  const note = await noteStep(port, `/flow follow-up${via}`, result.isOk)
  return startStep(port, result.isOk ? succeed({ ...result.value, reply: `${result.value.reply}${note}` }) : result, isStarted)
}

/**
 * Records a reserved step that succeeded in the unit's steps, and repaints the pane.
 * @param port - The engine calls.
 * @param command - The step's command.
 * @param isApplied - Whether the step succeeded; a refused one records nothing.
 * @returns What the outcome adds when the record failed, from what reading the record back established; empty otherwise.
 */
async function noteStep(port: EnginePort, command: string, isApplied: boolean): Promise<string> {
  if (!isApplied) return ''
  // why: only the unit this write is for may confirm it, never an earlier unit of this session holding the same command.
  const unit = await port.readSessionState().then(snapshot => snapshot.value?.unit ?? null, () => null)
  const recorded = await settle(recordStep(port, command))
  if (recorded.isOk) {
    if (recorded.value) await refreshView(port, { isQuiet: true, isSynced: true })
    return ''
  }
  const error = recorded.error.split('\n')[0] ?? ''
  // why: the record is written before its copy on disk, so a failure leaves it written or not, which only the record itself tells.
  const held = await port.readSessionState().then(snapshot => snapshot.value, (failure: unknown) => new Error(formatErrorLine(failure)))
  if (held instanceof Error) return `; the mod could not confirm whether it was recorded in the unit's steps (${error}; reading this session's record back failed: ${held.message}); check /flow status`
  if (!unit) return `; the mod could not confirm whether it was recorded in the unit's steps (${error}; which unit it was for could not be read); check /flow status`
  return (held?.units ?? []).some(entry => sameIdentity(entry.identity, unit) && entry.steps?.includes(command))
    ? `; it was recorded in the unit's steps, but a later write failed (${error}), so the copy of this session's record that other sessions read may not hold it yet; check /flow status`
    : `; it was not recorded in the unit's steps (${error}); check /flow status`
}

/**
 * Records a reserved step the user's side applied in the session's unit's steps, with its via note, once.
 * @param port - The engine calls.
 * @param command - The step's command.
 * @returns Whether a unit was there to record it on.
 * @throws When the write fails, which may have landed.
 */
async function recordStep(port: EnginePort, command: string): Promise<boolean> {
  return withRecordLock(async () => {
    const session = await readSession(port)
    if (!session.unit) return false
    await updateUnits(port, session, unit => ({ ...unit, steps: mergeUnique(unit.steps ?? [], [command]) }))
    clearFault(stepFault)
    return true
  })
}

/**
 * Offers the start of the current step once a declaration succeeded.
 * @param port - The engine calls.
 * @param result - The declaration.
 * @param isStarted - Whether the start is offered.
 * @returns The declaration's reply, with how its start was offered, or its refusal.
 */
export async function startStep(port: EnginePort, result: Result<DeclaredFlow>, isStarted = true): Promise<Result<string>> {
  if (!result.isOk) return result
  const { reply, start } = result.value
  const lead = start ? readStartLead(start) : undefined
  return succeed(lead && isStarted ? `${reply}${await suggestStart(port, lead)}` : reply)
}

/**
 * Offers the start of the new current step once a command that moved the unit succeeded; its reply leads the prompt.
 * @param port - The engine calls.
 * @param result - The command's reply, or its refusal.
 * @param isStarted - Whether the start is offered.
 * @returns The result, with how its start was offered.
 */
async function startAfter(port: EnginePort, result: Result<string>, isStarted: boolean): Promise<Result<string>> {
  if (!result.isOk || !isStarted) return result
  return succeed(`${result.value}${await suggestStart(port, result.value)}`)
}

/**
 * Writes the current step's start prompt from the unit's position now, so it names the step current when the command answered.
 * @param port - The engine calls.
 * @param lead - The command's reply, which leads the prompt.
 * @returns The prompt, or why there is none.
 */
async function composeStartText(port: EnginePort, lead: string): Promise<StartComposition> {
  const session = await readSession(port)
  const position = await locatePosition(createReadPort(port), session)
  if (!position) return { kind: 'refused', isFinal: true, reason: 'the session has no flow declared' }
  const composed = composeStart(position, session, lead)
  return composed.kind === 'prompt' ? { kind: 'prompt', text: composeStartPrompt(composed.text) } : composed
}

/**
 * Puts a command's start prompt in the prompt box as a draft, never submitting it: the user enters it when the session is ready, so
 * nothing is kept, queued or entered later by the mod.
 * @param port - The engine calls.
 * @param lead - The command's reply, which leads the prompt.
 * @returns What the command's reply adds: where the prompt waits, or why the box does not hold it, with the prompt to send.
 */
async function suggestStart(port: EnginePort, lead: string): Promise<string> {
  const composed = await composeStartText(port, lead).catch((error: unknown) => ({ kind: 'refused' as const, isFinal: true, reason: `its composition failed (${formatError(error)})` }))
  return composed.kind === 'refused' ? `\nNo start prompt: ${composed.reason}.` : offerStartPrompt(port, composed.text)
}

/**
 * Records on the session's unit the user-step skills its agent may run itself, which the Skill guard then lets through in order; the
 * record goes with the unit's declaration. A session with no unit records nothing.
 * @param port - The engine calls.
 * @param skills - The skills, without their plugin prefix.
 * @returns Whether a unit was there to record them on.
 */
export async function authorizeSteps(port: EnginePort, skills: readonly string[]): Promise<boolean> {
  return withRecordLock(async () => {
    const session = await readSession(port)
    if (!session.unit) return false
    await updateUnits(port, session, unit => ({ ...unit, authorized: mergeUnique(unit.authorized ?? [], [...skills]) }))
    return true
  })
}
