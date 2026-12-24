import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { bestEffort, logFailure } from '../core/best-effort'
import type { EnginePort } from '../core/engine-port'
import { readHandoffHold, takeMail, takeMailBlock, unknownHold } from '../core/mail-delivery'
import { describeEscalationStop } from '../core/escalation'
import { isOwnSpawnedUnit, openOwnMailboxes } from '../core/mailbox'
import { judgeTurnEnd } from '../core/turn-end'
import { noteMonitorFailed } from '../core/monitor-wake'
import { isLayerTurnRunning, noteEnteringPrompt, noteWorked, readTurnFlags } from '../core/turn-evidence'
import { resendOwedDones } from '../core/owed-done'
import { recordStop } from '../core/stop-record'
import { rebindLogged } from '../core/rebind'
import { emptyDoorbell, handoffHeldMail, unknownHoldMail } from '../domain/mail'
import { markForAgent } from '../domain/messages'
import { recogniseWake } from '../domain/wake'
import { settle } from '../lib/result'
import { readBoundary } from './delegation-flow'

/**
 * Delivers all unread mail with a prompt that starts a turn, in one block of context, acknowledging it as it is injected; a prompt entering
 * a running turn takes none. A wake prompt (a nudge, the monitor's event or failure, spawn's start prompt) is not the user's: one that
 * starts a turn gets a context that asks for nothing when an earlier injection point already delivered the mail, and its turn is noted
 * when it only delivered informs or found no mail; one entering a running turn adds and notes nothing, and holds nothing. It first resends the dones this session's mod owes, naming one that
 * keeps failing.
 * @param port - The engine calls.
 * @param event - The classic prompt submit, which fires for the mod's own prompts too.
 * @param next - The rest of the chain.
 * @returns What the chain answers, with the mail block or the empty wake's context.
 */
export async function handleMailPromptSubmit(port: EnginePort, event: Frozen<Args<'classic.UserPromptSubmit'>>,
  next: Next<'classic.UserPromptSubmit'>): Promise<EventResult<'classic.UserPromptSubmit'>> {
  // why: read before the chain, as two wakes may enter at one tool boundary and the first takes the mail, so only a wake that starts a turn may tell it to end; a turn this load cannot rule out counts as running.
  const isStartingTurn = !isLayerTurnRunning()
  const result = await next(event)
  const wake = recogniseWake(event.prompt)
  if (wake === 'monitor-failed') noteMonitorFailed(await port.now())
  // why: only a prompt names an owed done that keeps failing: a Stop or deny that carried it would be blocked again by the same note forever.
  const owed = (await bestEffort(port, 'owed dones', () => resendOwedDones(port, true), [])).map(markForAgent)
  // why: read once, so the mail taken, the doorbell and the unknown note all follow one answer: a second read could ring an empty doorbell over mail a failed first read left waiting.
  const hold = await bestEffort(port, 'handoff hold', () => readHandoffHold(port), unknownHold)
  // why: mail is taken only at a turn's boundaries, so a wake entering a running turn leaves it, and any step it carries, for the turn's Stop.
  const { block: mail, kinds } = isStartingTurn && !hold.isMailFrozen
    ? await bestEffort(port, 'mail delivery', () => takeMail(port, false, hold), { block: null, kinds: [] }) : { block: null, kinds: [] }
  const isWakeStart = wake !== null && isStartingTurn && !result.block
  // why: an inform asks for nothing, so a turn a wake started for informs alone owes the coordinator no message.
  const isInformOnly = isWakeStart && kinds.length > 0 && kinds.every(kind => kind === 'inform')
  // why: a block shows in the error colour and a queued wake cannot be withdrawn, so an empty one enters as a turn that asks for nothing.
  const isEmptyDoorbell = isWakeStart && !mail
  // why: every prompt replaces what an earlier one handed the next turn, a blocked one included, so a wake whose turn never started hands it nothing.
  noteEnteringPrompt(isStartingTurn && !result.block ? { isInformOnly, isEmptyDoorbell } : null)
  // why: an empty doorbell says no mail waits, which is false while a handoff holds it, and unknown while the hold cannot be read.
  const doorbell = hold.isUnknown ? null : hold.isMailFrozen ? handoffHeldMail : emptyDoorbell
  // why: a hold that cannot be read takes no mail, which a turn must never read as no mail waiting.
  const unknown = isStartingTurn && hold.isUnknown ? [unknownHoldMail] : []
  const added = [...mail ? [mail] : isEmptyDoorbell && doorbell ? [doorbell] : [], ...unknown, ...owed]
  return added.length ? { ...result, additionalContext: [...result.additionalContext ?? [], ...added] } : result
}

/**
 * Takes the session's unread mail at the main turn's Stop, after the core's chain answered, and blocks with it, joined after the core's
 * block, so the model reads it before the turn ends; with no block, asks a delegated unit that ends its turn with no message for one,
 * once per state. A unit's Stop that lists a running background subagent is no turn boundary and takes nothing; in any other session
 * every Stop is one. An aborted Stop takes nothing, nor does one of a session not governed on a live copy, or whose boundary cannot be read.
 * @param port - The engine calls.
 * @param event - The main agent's stop.
 * @param next - The core's Stop.
 * @param signal - The hook's abort signal.
 * @returns The core's answer, with the mail or the request for a message as its block.
 */
export async function handleLayerStop(port: EnginePort, event: Frozen<Args<'classic.Stop'>>,
  next: (event: Frozen<Args<'classic.Stop'>>) => Promise<EventResult<'classic.Stop'>>, signal?: AbortSignal): Promise<EventResult<'classic.Stop'>> {
  const result = await next(event)
  const boundary = await readBoundary(port)
  const turnId = readTurnFlags()?.id ?? null
  // why: a carried unit's session that ends turns with no prompt intake is rebound here too, but never on a copy that is not live, or that cannot be judged.
  if (boundary === 'open') await rebindLogged(port)
  // why: every main-loop Stop is recorded, a blocked or handoff one included, before any return below; a blocked Stop's turn goes on, and the unit host shows it working until the next Stop overwrites the record.
  logFailure(port, 'Stop record', await settle(recordStop(port, event.background_tasks, event.session_crons, turnId)))
  // why: the abort is read before any mail is taken, so an aborted Stop acknowledges none; nor does one whose boundary is not open or cannot be read, whose mail waits for the next.
  if (signal?.aborted || boundary !== 'open') return result
  const hold = await bestEffort(port, 'handoff hold', () => readHandoffHold(port), unknownHold)
  // why: a Stop carries no turn id, so a turn this load did not see start may be the /handoff turn, whose mail would leave with its discarded context; an unread hold may be that turn too.
  if (hold.isUnknown || hold.turnId !== null && (turnId === null || hold.turnId === turnId)) return result
  // why: a background subagent's report wakes the unit's turn again, so its Stop now is mid-work, and a step taken here would land before that report.
  const isUnitMidWork = event.background_tasks?.some(task => task.type === 'subagent')
    && await bestEffort(port, 'own addresses', () => isOwnSpawnedUnit(port), false)
  if (isUnitMidWork) return result
  // why: a stop that continues from an earlier block still delivers mail, since each delivery marks it read and so cannot loop.
  const mail = await bestEffort(port, 'mail delivery', () => takeMailBlock(port, hold), null)
  // why: mail a Stop delivers is work, so the turn no longer counts as an empty doorbell.
  if (mail) noteWorked()
  if (mail || result.block) return mail ? { ...result, block: [result.block, mail].filter(Boolean).join('\n\n') } : result
  // why: a unit refused Verify for its escalation must end its turn for the sweep to raise it, so it is not asked for a message.
  const isEscalating = await bestEffort(port, 'escalation stop', async () => (await describeEscalationStop(port))?.kind === 'refused', true)
  // why: asked only once nothing else continues the turn, since mail or a stale Verify may lead the agent to its message on its own.
  const turnEnd = isEscalating ? null : await bestEffort(port, 'turn end', () => judgeTurnEnd(port), null)
  return turnEnd ? { ...result, block: turnEnd } : result
}

/**
 * Opens this session's own mailboxes once the core's session start answered.
 * @param port - The engine calls.
 * @param event - The classic session start.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleMailboxStart(port: EnginePort, event: Frozen<Args<'classic.SessionStart'>>,
  next: Next<'classic.SessionStart'>): Promise<EventResult<'classic.SessionStart'>> {
  const result = await next(event)
  await bestEffort(port, 'mailboxes', () => openOwnMailboxes(port), undefined)
  return result
}
