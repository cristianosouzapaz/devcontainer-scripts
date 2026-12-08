import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { bestEffort, logFailure } from '../core/best-effort'
import { settle } from '../lib/result'
import { noticePermission, noticeToolsFailure, noticeTurnEnd } from '../core/coordinator-notice'
import { checkTurnEnd, watchTurnStart } from '../core/default-branch-watch'
import type { EnginePort } from '../core/engine-port'
import { createFeaturePort } from '../core/feature-port'
import { reread } from '../core/pane-view'
import { recordTurnStart } from '../core/stop-record'
import { endTurn, startTurn } from '../core/turn-evidence'
import { withRecordLock } from '../core/session-memory'
import { armHandoffTurn, checkAdoptedTurn, endHandoffTurn, judgeAutoHandoff, noteHandoffFailure, noteHandoffPrompt, noteHandoffTrail, recordHandoffTurn, trackSessionLength }
  from '../features/handoff'

/**
 * Starts the main agent's turn: fails a handoff adopted after a reload whose /handoff turn it is not, binds it to a queued handoff whose
 * document its text names, or to the continuation that entered; while it runs, the unit still works, so no wait is shown yet;
 * the pane and the sidebar are redrawn at once.
 * @param port - The engine calls.
 * @param event - The starting turn.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleTurnStart(port: EnginePort, event: Frozen<Args<'turn.start'>>, next: Next<'turn.start'>): Promise<EventResult<'turn.start'>> {
  if (event.agentId) return next(event)
  // why: only the main loop's start and end name the turn, since a tool event carries no turn id and also comes from subagents.
  startTurn(event.turnId)
  const isBound = armHandoffTurn(event.turnId, event.text)
  const started = `turn.start ${event.turnId} ${JSON.stringify(event.text.slice(0, 80))} ${isBound ? 'bound' : 'unbound'}`
  logFailure(port, 'handoff trail', await settle(noteHandoffTrail(createFeaturePort(port), started)))
  logFailure(port, 'handoff turn', await settle(checkAdoptedTurn(createFeaturePort(port), event.turnId)))
  // why: recorded before the turn's other work, so a reload during it finds the /handoff turn bound on the record.
  logFailure(port, 'handoff turn', await settle(recordHandoffTurn(createFeaturePort(port))))
  // why: the coordinator's idle judgement reads a running record as a turn it cannot see end, so the last Stop's lists stop counting here.
  logFailure(port, 'Stop record', await settle(recordTurnStart(port)))
  await bestEffort(port, 'turn start reread', () => reread(port, false), undefined)
  // why: a Bash edit or a script's commit on the default branch is seen by no preventive check, so the turn's end compares against this.
  await watchTurnStart(port, event.turnId)
  return next(event)
}

/**
 * Ends the main agent's turn: fails a handoff adopted after a reload whose /handoff turn it is not, reports the end of a /handoff turn to the handoff,
 * and otherwise checks whether the session has grown long and, in a delegated unit at a safe end, starts its handoff; then, in a
 * delegated unit, notifies its coordinator.
 *
 * @param port - The engine calls.
 * @param event - The completed turn.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleTurnComplete(port: EnginePort, event: Frozen<Args<'turn.complete'>>, next: Next<'turn.complete'>): Promise<EventResult<'turn.complete'>> {
  if (event.agentId) return next(event)
  endTurn(event.turnId)
  const done = await next(event)
  await checkTurnEnd(port, event.turnId)
  logFailure(port, 'handoff turn', await settle(checkAdoptedTurn(createFeaturePort(port), event.turnId)))
  logFailure(port, 'handoff trail', await settle(noteHandoffTrail(createFeaturePort(port), `turn.complete ${event.turnId} ${event.reason}`)))
  if (!endHandoffTurn(event.turnId, event.reason)) {
    await withRecordLock(() => trackSessionLength(createFeaturePort(port)))
    // why: outside the record lock, which the handoff's start takes itself.
    const judged = await settle(judgeAutoHandoff(createFeaturePort(port), event.turnId, event.reason))
    logFailure(port, 'automatic handoff', judged)
    if (judged.isOk && judged.value.kind === 'held' && judged.value.isWatched) port.logDebug(`working-agreement: no automatic handoff at this turn end: ${judged.value.gate}`)
  }
  logFailure(port, 'tools notice', await settle(noticeToolsFailure(port)))
  await bestEffort(port, 'coordinator notice', () => noticeTurnEnd(port, { reason: event.reason }), undefined)
  await reread(port, true)
  return done
}

/**
 * Takes the prompt id of a main-agent prompt, which binds a queued handoff's `/handoff` prompt to the API errors of its turn.
 * @param port - The engine calls.
 * @param event - The entering prompt.
 */
export async function notePromptEntry(port: EnginePort, event: Frozen<Args<'classic.UserPromptSubmit'>>): Promise<void> {
  if (event.agent_id) return
  logFailure(port, 'handoff prompt', await settle(noteHandoffPrompt(createFeaturePort(port), event.prompt, event.prompt_id)))
}

/**
 * Hands the kind of an API error that ended a main-agent turn to the handoff, which takes only its own /handoff prompt's.
 * @param port - The engine calls.
 * @param event - The failure.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleStopFailure(port: EnginePort, event: Frozen<Args<'classic.StopFailure'>>, next: Next<'classic.StopFailure'>): Promise<EventResult<'classic.StopFailure'>> {
  const done = await next(event)
  if (!event.agent_id) logFailure(port, 'handoff trail', await settle(noteHandoffTrail(createFeaturePort(port), `StopFailure ${event.error || 'no kind'}`)))
  if (!event.agent_id) logFailure(port, 'handoff failure kind', await settle(noteHandoffFailure(createFeaturePort(port), event.error, event.prompt_id)))
  return done
}

/**
 * Notifies a delegated unit's coordinator of a permission dialog, which holds the unit mid-turn.
 * @param port - The engine calls.
 * @param event - The notification.
 * @param next - The rest of the chain.
 * @returns What the chain answers.
 */
export async function handleNotification(port: EnginePort, event: Frozen<Args<'classic.Notification'>>, next: Next<'classic.Notification'>): Promise<EventResult<'classic.Notification'>> {
  const done = await next(event)
  if (event.notification_type === 'permission_prompt') {
    await bestEffort(port, 'coordinator notice', () => noticePermission(port, event.message), undefined)
  }
  return done
}
