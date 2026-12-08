import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { bestEffort, logFailure } from '../core/best-effort'
import type { EnginePort } from '../core/engine-port'
import { createHerdrWorktree, isInsideHerdr, removeHerdrWorktree, sweepHerdrWorktrees } from '../core/herdr-worktrees'
import { describeEscalationStop } from '../core/escalation'
import { describeStaleVerify } from '../core/stale-verify'
import { takeMailBlock } from '../core/mail-delivery'
import { recordStop } from '../core/stop-record'
import { judgeTurnEnd } from '../core/turn-end'
import { noteWorked, readTurnFlags } from '../core/turn-evidence'
import { isHandoffTurn, noteHandoffStop } from '../features/handoff'
import { settle } from '../lib/result'

/**
 * Creates Claude Code's worktree through herdr inside herdr; outside it, or when herdr could not start and made nothing, git creates it as
 * unhooked; a herdr creation that may have acted blocks.
 * @param port - The engine calls.
 * @param event - The worktree creation.
 * @param next - The rest of the chain.
 * @returns The herdr checkout as the worktree path, a block naming what to check, or the chain's answer.
 */
export async function handleWorktreeCreate(port: EnginePort, event: Frozen<Args<'classic.WorktreeCreate'>>, next: Next<'classic.WorktreeCreate'>): Promise<EventResult<'classic.WorktreeCreate'>> {
  const created = await settle(createHerdrWorktree(port, event.name, event.cwd))
  // why: a failed hook is skipped and the default creator runs, so a creation that throws blocks instead.
  if (!created.isOk) return { block: `herdr worktree create for ${event.name} did not finish (${created.error}); check herdr workspace list and git worktree list before creating it again` }
  if (created.value.kind === 'created') return { worktreePath: created.value.path }
  return created.value.kind === 'blocked' ? { block: created.value.reason } : next(event)
}

/**
 * Removes a mod-created herdr worktree through herdr inside herdr; any other worktree, and every one outside herdr, is left to the chain.
 * @param port - The engine calls.
 * @param event - The worktree removal.
 * @param next - The rest of the chain.
 * @returns The chain's answer, once the herdr worktree is gone; a block naming herdr's answer when herdr cannot be read, which removes
 * nothing, or when its removal fails once started, which says the removal may be partial and what to check; a block saying whether the
 * path was removed is unknown when the removal throws.
 */
export async function handleWorktreeRemove(port: EnginePort, event: Frozen<Args<'classic.WorktreeRemove'>>, next: Next<'classic.WorktreeRemove'>): Promise<EventResult<'classic.WorktreeRemove'>> {
  if (!await isInsideHerdr(port)) return next(event)
  const removed = await settle(removeHerdrWorktree(port, event.worktree_path))
  // why: a failed hook is skipped and the chain's default removal runs, so a removal that throws blocks instead.
  if (!removed.isOk) {
    return { block: `herdr worktree removal of ${event.worktree_path} did not finish (${removed.error}), so whether it was removed is unknown; `
      + 'check `herdr workspace list` and `git worktree list`' }
  }
  if (removed.value.kind === 'blocked') return { block: removed.value.reason }
  return removed.value.kind === 'removed' ? {} : next(event)
}

/**
 * Blocks the main turn's stop once while the unit's passing Verify no longer matches its tree, or with the session's unread mail, which
 * the model then reads before the turn ends; else once per state for a delegated unit that ends its turn with no message; otherwise sweeps
 * this session's idle herdr worktrees when no subagent still runs in the background.
 * Claude Code runs no removal for a subagent's worktree, and a background subagent's worktree cannot be told apart.
 * @param port - The engine calls.
 * @param event - The main agent's stop.
 * @param next - The rest of the chain.
 * @returns The chain's answer, carrying the stale Verify's reason and the mail, or the request for a message, as a block.
 */
export async function handleStop(port: EnginePort, event: Frozen<Args<'classic.Stop'>>, next: Next<'classic.Stop'>): Promise<EventResult<'classic.Stop'>> {
  const result = await next(event)
  // why: every main-loop Stop is recorded, a blocked or handoff one included, before any return below; a blocked Stop's turn goes on, and herdr shows it working until the next Stop overwrites the record.
  logFailure(port, 'Stop record', await settle(recordStop(port, event.background_tasks, event.session_crons)))
  // why: a Stop carries no turn id, so it is the running turn's, as this load's turn start named it; recorded before any early return.
  const turnId = readTurnFlags()?.id ?? null
  noteHandoffStop(turnId, event.background_tasks, event.session_crons)
  // why: the /handoff turn ends as soon as its document is written; a block would continue it in a context about to be discarded.
  if (isHandoffTurn(turnId)) return result
  // why: A stop continuing from this block is let through, so an agent that cannot rerun Verify is never held in a loop; a failed read holds nothing; a unit refused Verify for its escalation cannot rerun it, and must end its turn for the sweep to raise it, so neither block holds it; a unit given only a note can rerun it.
  const isEscalating = await bestEffort(port, 'escalation stop', async () => (await describeEscalationStop(port))?.kind === 'refused', true)
  // why: a stop that continues from an earlier block still delivers mail, since each delivery marks it read and so cannot loop.
  const mail = await bestEffort(port, 'mail delivery', () => takeMailBlock(port), null)
  // why: mail a Stop delivers is work, so the turn no longer counts as an empty doorbell.
  if (mail) noteWorked()
  if (next.signal?.aborted) return result
  const stale = event.stop_hook_active || isEscalating || !!readTurnFlags()?.isEmptyDoorbell ? null
    : await bestEffort(port, 'stale Verify check', () => describeStaleVerify(port), null)
  if (next.signal?.aborted) return result
  if (stale || mail) return { ...result, block: [stale, mail].filter(Boolean).join('\n\n') }
  // why: asked only once nothing else continues the turn, since mail or a stale Verify may lead the agent to its message on its own.
  const turnEnd = isEscalating ? null : await bestEffort(port, 'turn end', () => judgeTurnEnd(port), null)
  if (turnEnd) return { ...result, block: turnEnd }
  if (!event.background_tasks?.some(task => task.type === 'subagent')) {
    // why: a sweep of several herdr and git calls can outlast the hook's budget, so it runs on a timer's dispatch.
    port.defer(() => { void bestEffort(port, 'worktree sweep', () => sweepHerdrWorktrees(port), undefined) })
  }
  return result
}
