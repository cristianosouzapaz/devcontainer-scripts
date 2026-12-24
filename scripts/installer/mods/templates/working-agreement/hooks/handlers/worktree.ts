import type { Args, EventResult, Frozen, Next } from 'claude-code'

import { bestEffort } from '../core/best-effort'
import type { EnginePort } from '../core/engine-port'
import { createKitWorktree, removeKitWorktree, sweepKitWorktrees } from '../core/kit-worktrees'
import { describeStaleVerify } from '../core/stale-verify'
import { hasTurnCalledTool, readTurn } from '../core/turn-state'
import { isHandoffTurn } from '../features/handoff'
import { settle } from '../lib/result'

/**
 * Creates Claude Code's worktree under the kit's project root when the kit's schema marker is there, whatever the host; with no marker
 * the default creator runs.
 * @param port - The engine calls.
 * @param event - The worktree creation.
 * @param next - The rest of the chain.
 * @returns The kit checkout as the worktree path, a block naming what to check, or the chain's answer.
 */
export async function handleWorktreeCreate(port: EnginePort, event: Frozen<Args<'classic.WorktreeCreate'>>, next: Next<'classic.WorktreeCreate'>): Promise<EventResult<'classic.WorktreeCreate'>> {
  const created = await settle(createKitWorktree(port, event.name, event.cwd))
  // why: a failed hook is skipped and the default creator runs, so a creation that throws blocks instead.
  if (!created.isOk) return { block: `the worktree ${event.name} was not created (${created.error}); check \`git worktree list\` before creating it again` }
  if (created.value.kind === 'created') return { worktreePath: created.value.path }
  return created.value.kind === 'blocked' ? { block: created.value.reason } : next(event)
}

/**
 * Removes a worktree locked as this session's; any other worktree is left to the chain.
 * @param port - The engine calls.
 * @param event - The worktree removal.
 * @param next - The rest of the chain.
 * @returns The chain's answer, once this session's worktree is gone; a block naming what failed and what to check, or saying whether the
 * path was removed is unknown when the removal throws.
 */
export async function handleWorktreeRemove(port: EnginePort, event: Frozen<Args<'classic.WorktreeRemove'>>, next: Next<'classic.WorktreeRemove'>): Promise<EventResult<'classic.WorktreeRemove'>> {
  const removed = await settle(removeKitWorktree(port, event.worktree_path))
  // why: a failed hook is skipped and the chain's default removal runs, so a removal that throws blocks instead.
  if (!removed.isOk) return { block: `the removal of ${event.worktree_path} did not finish (${removed.error}), so whether it was removed is unknown; check \`git worktree list\`` }
  if (removed.value.kind === 'blocked') return { block: removed.value.reason }
  return removed.value.kind === 'removed' ? {} : next(event)
}

/**
 * Blocks the stop of a main turn that called a tool outside the mod's own, once, while the unit's passing Verify no longer matches its tree; otherwise sweeps this session's idle kit
 * worktrees when no subagent still runs in the background.
 * Claude Code runs no removal for a subagent's worktree, and a background subagent's worktree cannot be told apart.
 * @param port - The engine calls.
 * @param event - The main agent's stop.
 * @param next - The rest of the chain.
 * @returns The chain's answer, carrying the stale Verify's reason as a block.
 */
export async function handleStop(port: EnginePort, event: Frozen<Args<'classic.Stop'>>, next: Next<'classic.Stop'>): Promise<EventResult<'classic.Stop'>> {
  const result = await next(event)
  // why: a Stop carries no turn id, so it is the running turn's, as this load's turn start named it.
  const turnId = readTurn()?.id ?? null
  // why: the /handoff turn ends as soon as its document is written; a block would continue it in a context about to be discarded.
  if (isHandoffTurn(turnId)) return result
  // why: A stop continuing from this block is let through, so an agent that cannot rerun Verify is never held in a loop; a turn that called no tool outside the mod's own changed nothing Verify needs, so it is not held; a failed read holds nothing.
  const stale = event.stop_hook_active || !hasTurnCalledTool() ? null : await bestEffort(port, 'stale Verify check', () => describeStaleVerify(port), null)
  if (next.signal?.aborted) return result
  if (stale) return { ...result, block: stale }
  if (!event.background_tasks?.some(task => task.type === 'subagent')) {
    // why: a sweep of several git calls can outlast the hook's budget, so it runs on a timer's dispatch.
    port.defer(() => { void bestEffort(port, 'worktree sweep', () => sweepKitWorktrees(port), undefined) })
  }
  return result
}
