import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { bestEffort } from '../core/best-effort'
import { createFeaturePort } from '../core/feature-port'
import type { EnginePort } from '../core/engine-port'
import { takeMail } from '../core/mail-delivery'
import { noteMonitorFailed } from '../core/monitor-wake'
import { isTurnRunning, noteEnteringPrompt } from '../core/turn-evidence'
import { resendOwedDones } from '../core/owed-done'
import { emptyDoorbell, handoffHeldMail } from '../domain/mail'
import { markForAgent } from '../domain/messages'
import { recogniseWake } from '../domain/wake'
import { handoffResumeLead, isHandoffFreezingMail, noteContinuationEntered, recordContinuationEntry } from '../features/handoff'

/**
 * Delivers all unread mail with a submitted prompt, in one block of context, acknowledging it as it is injected. A wake prompt (a nudge,
 * the monitor's event or failure, spawn's start prompt) is not the user's: one that starts a turn gets a context that asks for nothing
 * when an earlier injection point already delivered the mail, and its turn is noted when it only delivered informs or found no mail; one
 * entering a running turn adds and notes nothing, and holds nothing. It first resends the dones this session's mod owes, naming one that
 * keeps failing.
 * @param port - The engine calls.
 * @param event - The classic prompt submit, which fires for the mod's own prompts too.
 * @param next - The rest of the chain.
 * @returns What the chain answers, with the mail block or the empty wake's context.
 */
export async function handleMailPromptSubmit(port: EnginePort, event: Frozen<Args<'classic.UserPromptSubmit'>>,
  next: Next<'classic.UserPromptSubmit'>): Promise<EventResult<'classic.UserPromptSubmit'>> {
  // why: read before the chain, as two wakes may enter at one tool boundary and the first takes the mail, so only a wake that starts a turn may tell it to end; a turn this load cannot rule out counts as running.
  const isStartingTurn = !isTurnRunning()
  // why: the mail a handoff held back enters with its continuation, which is the first prompt to read the document.
  if (event.prompt.startsWith(handoffResumeLead)) noteContinuationEntered()
  // why: a reload may have replaced the load that submitted the continuation, so whichever load hears it enter records the handoff completed.
  await bestEffort(port, 'continuation entry', () => recordContinuationEntry(createFeaturePort(port), event.prompt), undefined)
  const result = await next(event)
  const wake = recogniseWake(event.prompt)
  if (wake === 'monitor-failed') noteMonitorFailed(await port.now())
  // why: only a prompt names an owed done that keeps failing: a Stop or deny that carried it would be blocked again by the same note forever.
  const owed = (await bestEffort(port, 'owed dones', () => resendOwedDones(port, true), [])).map(markForAgent)
  const { block: mail, kinds } = await bestEffort(port, 'mail delivery', () => takeMail(port), { block: null, kinds: [] })
  const isWakeStart = wake !== null && isStartingTurn && !result.block
  // why: an inform asks for nothing, so a turn a wake started for informs alone owes the coordinator no message.
  const isInformOnly = isWakeStart && kinds.length > 0 && kinds.every(kind => kind === 'inform')
  // why: a block shows in the error colour and a queued wake cannot be withdrawn, so an empty one enters as a turn that asks for nothing.
  const isEmptyDoorbell = isWakeStart && !mail
  // why: every prompt replaces what an earlier one handed the next turn, a blocked one included, so a wake whose turn never started hands it nothing.
  noteEnteringPrompt(isStartingTurn && !result.block ? { isInformOnly, isEmptyDoorbell } : null)
  // why: an empty doorbell says no mail waits, which is false while a handoff holds it.
  const doorbell = isHandoffFreezingMail() ? handoffHeldMail : emptyDoorbell
  const added = [...mail ? [mail] : isEmptyDoorbell ? [doorbell] : [], ...owed]
  return added.length ? { ...result, additionalContext: [...result.additionalContext ?? [], ...added] } : result
}
